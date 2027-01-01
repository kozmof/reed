import { afterEach, describe, expect, it, vi } from "vitest";
import { createDocumentStore } from "./store.js";
import type { ReconciliationSchedulerOptions } from "./reconciliation-scheduler.js";
import { DocumentActions } from "./actions.js";
import { byteOffset } from "../../types/branded.js";
import { getValue } from "../core/piece-table.js";
import { collectLines } from "../core/line-index.js";
import { createInitialState } from "../core/state.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function idleQueue(): Array<IdleRequestCallback> {
  const callbacks: IdleRequestCallback[] = [];
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => callbacks.push(callback));
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  return callbacks;
}
const deadline = { didTimeout: false, timeRemaining: () => 50 } as IdleDeadline;
function flush(callbacks: Array<IdleRequestCallback>): void {
  let iterations = 0;
  while (callbacks.length) {
    callbacks.shift()!(deadline);
    expect(++iterations).toBeLessThan(500);
  }
}
describe("transactional reconciliation", () => {
  it.each(["line repair", "compaction"])(
    "defers %s when a yield callback opens a transaction",
    (work) => {
      let performWork!: ReconciliationSchedulerOptions["performWork"];
      const store = createDocumentStore({
        content: "a\nb",
        scheduler(options) {
          performWork = options.performWork;
          return { schedule() {}, cancel() {}, runNow() {}, isRunning: false };
        },
      });
      if (work === "compaction") {
        store.dispatch(DocumentActions.insert(byteOffset(0), "x".repeat(20000)));
        store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(15000)));
        store.getEagerSnapshot();
      } else {
        store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
      }
      const before = store.getSnapshot();
      const listener = vi.fn();
      store.subscribe(listener);
      performWork(() => {
        if (!store.isInTransaction()) store.beginTransaction();
        return false;
      });
      expect(store.isInTransaction()).toBe(true);
      expect(listener).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toBe(before);
      store.commitTransaction();
      expect(performWork(() => false)).toBe(false);
      expect(store.getSnapshot()).not.toBe(before);
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(false);
      if (work === "compaction") expect(store.getSnapshot().pieceTable.addBuffer.length).toBe(5000);
      store.dispose();
    },
  );

  it("finishes reconciliation even when every idle callback has a short deadline", async () => {
    const callbacks = idleQueue();
    const store = createDocumentStore({ content: "one\ntwo\nthree" });
    store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
    const pending = store.whenReconciled();
    const short = { didTimeout: false, timeRemaining: () => 2 };
    store.beginTransaction();
    for (let i = 0; i < 10; i++) callbacks.shift()!(short);
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
    store.commitTransaction();
    for (let i = 0; i < 20 && callbacks.length; i++) callbacks.shift()!(short);
    expect(callbacks).toHaveLength(0);
    expect((await pending).lineIndex.rebuildPending).toBe(false);
    store.dispose();
  });

  it.each(["rollbackTransaction", "emergencyReset"] as const)(
    "resumes idle work after %s and never exposes discarded edits",
    async (restore) => {
      vi.useFakeTimers();
      vi.stubGlobal("requestIdleCallback", undefined);
      const store = createDocumentStore({ content: "a\nb" });
      store.dispatch(DocumentActions.insert(byteOffset(0), "saved\n"));
      const pending = store.whenReconciled();
      store.beginTransaction();
      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(0), "discard\n"));
      store.reconcileNow();
      store.commitTransaction();
      store[restore]();
      await vi.runAllTimersAsync();
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(false);
      expect(await pending).toBe(store.getSnapshot());
      expect(getValue(store.getSnapshot().pieceTable)).toBe("saved\na\nb");
      store.dispose();
    },
  );

  it.each(["none", "sync", "idle"] as const)(
    "waits for the outer commit in %s mode",
    async (reconcileMode) => {
      const store = createDocumentStore({ reconcileMode });
      store.beginTransaction();
      const waiting = store.whenReconciled();
      store.dispatch(DocumentActions.insert(byteOffset(0), "first\nsecond"));
      store.commitTransaction();
      const eager = await waiting;
      expect(eager).toBe(store.getSnapshot());
      expect(eager.lineIndex.rebuildPending).toBe(false);
      store.dispose();
    },
  );

  it("rejects pending and direct requests if custom scheduling fails", async () => {
    const failure = new Error("scheduler failed");
    const error = vi.fn();
    const store = createDocumentStore({
      logger: { error },
      scheduler: {
        schedule() {
          throw failure;
        },
        cancel() {},
        runNow() {},
        isRunning: false,
      },
    });
    store.beginTransaction();
    store.dispatch(DocumentActions.insert(byteOffset(0), "a\nb"));
    const waiting = store.whenReconciled();
    store.commitTransaction();
    await expect(waiting).rejects.toBe(failure);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/scheduler/i), failure);
    await expect(store.whenReconciled()).rejects.toBe(failure);
    expect(getValue(store.getEagerSnapshot().pieceTable)).toBe("a\nb");
    store.dispose();
  });

  it("rejects deferred waiters on disposal even after in-transaction reconciliation", async () => {
    const store = createDocumentStore();
    store.dispatch(DocumentActions.insert(byteOffset(0), "a\nb"));
    const waiting = store.whenReconciled();
    store.beginTransaction();
    store.getEagerSnapshot();
    store.dispose();
    await expect(waiting).rejects.toThrow(/disposed/);
  });
});

describe("idle maintenance slices", () => {
  it("preserves scheduled compaction when reconcileNow resolves the line index", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const store = createDocumentStore({ content: "a\nb" });
    store.dispatch(DocumentActions.insert(byteOffset(0), "x".repeat(20000)));
    store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(15000)));
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
    const eager = store.reconcileNow();
    expect(eager.lineIndex.rebuildPending).toBe(false);
    expect(eager.pieceTable.addBuffer.length).toBe(20000);
    vi.runAllTimers();
    const compacted = store.getSnapshot();
    expect(compacted.pieceTable.addBuffer.length).toBe(5000);
    expect(getValue(compacted.pieceTable)).toBe(getValue(eager.pieceTable));
    store.dispose();
  });

  it("yields, discards stale work, and resolves waiters only on a complete current index", async () => {
    const callbacks = idleQueue();
    // Advance the clock on each read to force the first callback to yield
    // before work finishes, independent of CPU speed.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 0.01));
    const store = createDocumentStore({ content: "abc\n".repeat(6000) });
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    const pending = store.whenReconciled();
    callbacks.shift()!(deadline);
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
    store.dispatch(DocumentActions.insert(byteOffset(2), "漢\n"));
    const text = getValue(store.getSnapshot().pieceTable);
    flush(callbacks);
    const eager = await pending;
    expect(getValue(eager.pieceTable)).toBe(text);
    const expected = createInitialState({ content: text });
    expect(collectLines(eager.lineIndex.root).map((n) => [n.documentOffset, n.lineLength])).toEqual(
      collectLines(expected.lineIndex.root).map((n) => [n.documentOffset, n.lineLength]),
    );
    store.dispose();
  });
  it("restarts compaction after an intervening edit and preserves its content", () => {
    const callbacks = idleQueue();
    const store = createDocumentStore();
    store.dispatch(DocumentActions.insert(byteOffset(0), "x".repeat(1000000)));
    store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(600000)));
    // Finish any line repair, then start compaction with a one-unit deadline.
    while (store.getSnapshot().lineIndex.rebuildPending) callbacks.shift()!(deadline);
    let reads = 0;
    callbacks.shift()!({
      didTimeout: false,
      timeRemaining: () => (++reads === 1 ? 50 : 0),
    } as IdleDeadline);
    const old = store.getSnapshot();
    store.dispatch(DocumentActions.insert(byteOffset(1), "changed"));
    const expected = getValue(store.getSnapshot().pieceTable);
    flush(callbacks);
    expect(getValue(store.getSnapshot().pieceTable)).toBe(expected);
    expect(getValue(old.pieceTable)).toBe("x".repeat(400000));
    expect(store.getSnapshot().pieceTable.addBuffer.length).toBe(400007);
    store.dispose();
  });
  it("does not reschedule after disposal from a maintenance notification", () => {
    const callbacks = idleQueue();
    const store = createDocumentStore({ content: "a\n" });
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    store.subscribe(() => store.dispose());
    flush(callbacks);
    expect(callbacks).toHaveLength(0);
  });
  it("keeps working past the step cap while the callback has budget", () => {
    const callbacks = idleQueue();
    // 0.001 ms per clock read: the 5 ms budget outlasts many step-cap batches.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 0.001));
    const store = createDocumentStore({ content: "a\n".repeat(4000) });
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
    callbacks.shift()!(deadline);
    // Shifting every line offset takes well over 1,024 steps, yet one callback finishes it.
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(false);
    expect(callbacks).toHaveLength(0);
    store.dispose();
  });
  it("uses prompt continuation timers after the initial fallback delay", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    // Advance the clock on each read to force the first callback to yield
    // before work finishes.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 0.01));
    const store = createDocumentStore({ content: "a\n".repeat(4000) });
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    vi.advanceTimersByTime(200);
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
    vi.advanceTimersByTime(20);
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(false);
    await store.whenReconciled();
    store.dispose();
  });
});

it("makes reconciliation and compaction progress while tail edits continue", () => {
  const callbacks = idleQueue();
  const store = createDocumentStore({ content: "abc\n".repeat(10_000) });
  store.dispatch(DocumentActions.insert(byteOffset(0), "x".repeat(100_000)));
  store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(60_000)));
  let compacted = false;
  let reconciled = false;
  for (let tick = 0; tick < 80 && !(compacted && reconciled); tick++) {
    const end = store.getSnapshot().pieceTable.totalLength;
    store.dispatch(DocumentActions.insert(byteOffset(end), "z"));
    callbacks.shift()!(deadline);
    compacted ||= store.getSnapshot().pieceTable.addBuffer.length < 60_000;
    reconciled ||= !store.getSnapshot().lineIndex.rebuildPending;
  }
  expect(compacted).toBe(true);
  expect(reconciled).toBe(true);
  const state = store.getSnapshot();
  const expected = createInitialState({ content: getValue(state.pieceTable) });
  flush(callbacks);
  expect(
    collectLines(store.getSnapshot().lineIndex.root).map((n) => [
      n.documentOffset,
      n.lineLength,
      n.charLength,
    ]),
  ).toEqual(
    collectLines(expected.lineIndex.root).map((n) => [
      n.documentOffset,
      n.lineLength,
      n.charLength,
    ]),
  );
  store.dispose();
});
