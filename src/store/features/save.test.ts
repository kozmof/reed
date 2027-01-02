/**
 * Test the save lifecycle reported by MARK_SAVED.
 *
 * The caller persists the document before dispatching MARK_SAVED. Reed clears
 * isDirty and emits save events but performs no I/O. These events report the
 * caller's successful save rather than verifying durable storage.
 */

import { describe, expect, it, vi } from "vitest";
import { store } from "../../api/store.js";
import { byteOffset } from "../../types/branded.js";
import { DocumentActions } from "./actions.js";
import { createDocumentStore, createDocumentStoreWithEvents, withTransaction } from "./store.js";
import { documentReducer } from "./reducer.js";
import { createInitialState } from "../core/state.js";
import { validateAction } from "../../types/actions.js";

describe("store.saveText", () => {
  it("keeps a newer edit dirty when an earlier write finishes", async () => {
    const doc = createDocumentStoreWithEvents({ content: "a" });
    const saved = vi.fn();
    doc.addEventListener("save", saved);
    doc.dispatch(DocumentActions.insert(byteOffset(1), "b"));
    let finish!: () => void;
    const write = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = store.saveText(doc, write);
    expect(write).toHaveBeenCalledWith("ab");
    doc.dispatch(DocumentActions.insert(byteOffset(2), "c"));
    await expect(store.saveText(doc, write)).rejects.toThrow(/already in progress/);
    expect(write).toHaveBeenCalledTimes(1);
    const edited = doc.getSnapshot();
    finish();
    expect(await pending).toBe(false);
    expect(doc.getSnapshot()).toBe(edited);
    expect(edited.metadata.isDirty).toBe(true);
    expect(saved).not.toHaveBeenCalled();
    const retry = vi.fn();
    expect(await store.saveText(doc, retry)).toBe(true);
    expect(retry).toHaveBeenCalledWith("abc");
    expect(saved).toHaveBeenCalledTimes(1);
    expect(doc.getSnapshot().metadata.isDirty).toBe(false);
    doc.dispose();
  });

  it("preserves a BOM and allows selection and line maintenance during a write", async () => {
    const doc = createDocumentStore({ content: "\ufeffa\nb", reconcileMode: "none" });
    doc.dispatch(DocumentActions.insert(byteOffset(3), "😀"));
    const saved = await store.saveText(doc, (text) => {
      expect(text).toBe("\ufeff😀a\nb");
      doc.dispatch(DocumentActions.setSelection([{ anchor: byteOffset(3), head: byteOffset(3) }]));
      doc.reconcileNow();
    });
    expect(saved).toBe(true);
    expect(doc.getSnapshot().metadata.isDirty).toBe(false);
    doc.dispose();
  });

  it("rejects failed writes and never saves provisional edits", async () => {
    const doc = createDocumentStore();
    doc.dispatch(DocumentActions.insert(byteOffset(0), "draft"));
    const before = doc.getSnapshot();
    await expect(
      store.saveText(doc, async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(doc.getSnapshot()).toBe(before);
    const pending = store.saveText(doc, () => {});
    doc.beginTransaction();
    expect(await pending).toBe(false);
    const write = vi.fn();
    await expect(store.saveText(doc, write)).rejects.toThrow(/transaction/);
    expect(write).not.toHaveBeenCalled();
    doc.rollbackTransaction();
    expect(doc.getSnapshot().metadata.isDirty).toBe(true);
    doc.dispose();
  });

  it("requires a known layout and every chunk, even without line counts", async () => {
    const doc = createDocumentStore({ chunked: true, totalFileSize: 4 });
    const write = vi.fn();
    const bytes = new TextEncoder().encode("😀");
    doc.dispatch(DocumentActions.loadChunk(0, bytes.slice(0, 2)));
    await expect(store.saveText(doc, write)).rejects.toThrow(/complete layout/);
    doc.dispatch(
      DocumentActions.declareChunkMetadata([
        { chunkIndex: 0, byteLength: 2 },
        { chunkIndex: 1, byteLength: 2 },
      ]),
    );
    await expect(store.saveText(doc, write)).rejects.toThrow(/load every chunk/);
    expect(write).not.toHaveBeenCalled();
    doc.dispatch(DocumentActions.loadChunk(1, bytes.slice(2)));
    expect(await store.saveText(doc, write)).toBe(true);
    expect(write).toHaveBeenCalledWith("😀");
    doc.dispose();
  });

  it("rejects table data and malformed UTF-8 before writing", async () => {
    const table = createDocumentStore({ table: {}, content: "a\n" });
    const doc = createDocumentStore({ chunked: true, totalFileSize: 1 });
    doc.dispatch(DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 1 }]));
    doc.dispatch(DocumentActions.loadChunk(0, new Uint8Array([0xff])));
    const write = vi.fn();
    await expect(store.saveText(table, write)).rejects.toThrow(/exportTable/);
    await expect(store.saveText(doc, write)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    table.dispose();
    doc.dispose();
  });
});

describe("MARK_SAVED reducer", () => {
  it("clears the dirty flag and stamps the save time", () => {
    let state = createInitialState({ content: "reed" });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "x"));
    expect(state.metadata.isDirty).toBe(true);

    const saved = documentReducer(state, DocumentActions.markSaved(1_700_000_000_000));

    expect(saved.metadata.isDirty).toBe(false);
    expect(saved.metadata.lastSaved).toBe(1_700_000_000_000);
    expect(saved.revision).toBe(state.revision + 1);
  });

  it("captures the default timestamp when the action is created", () => {
    const before = Date.now();
    const action = DocumentActions.markSaved();
    const after = Date.now();
    let state = createInitialState({ content: "reed" });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "x"));
    const saved = documentReducer(state, action);

    expect(action.timestamp).toBeGreaterThanOrEqual(before);
    expect(action.timestamp).toBeLessThanOrEqual(after);
    expect(saved.metadata.lastSaved).toBe(action.timestamp);
  });

  it("replays the same action deterministically", () => {
    let state = createInitialState({ content: "reed" });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "x"));
    const action = DocumentActions.markSaved(1234);

    const first = documentReducer(state, action);
    const replayed = documentReducer(state, action);

    expect(replayed).toEqual(first);
    expect(replayed.metadata.lastSaved).toBe(1234);
  });

  it("is a no-op when the document is already clean at the same timestamp", () => {
    let state = createInitialState({ content: "reed" });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "x"));
    const saved = documentReducer(state, DocumentActions.markSaved(42));
    const again = documentReducer(saved, DocumentActions.markSaved(42));

    expect(again, "repeated save must not churn the revision").toBe(saved);
  });

  it("re-dirties on a local edit after a save", () => {
    let state = createInitialState({ content: "reed" });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "x"));
    state = documentReducer(state, DocumentActions.markSaved(1));
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "y"));

    expect(state.metadata.isDirty, "an edit after a save re-dirties").toBe(true);
    expect(state.metadata.lastSaved, "the save time survives later edits").toBe(1);
  });

  it("re-dirties on a remote change applied after a save", () => {
    let state = createInitialState({ content: "abc" });
    state = documentReducer(state, DocumentActions.markSaved(1));
    state = documentReducer(
      state,
      DocumentActions.applyRemote([{ type: "insert", start: byteOffset(0), text: "X" }]),
    );

    expect(state.metadata.isDirty).toBe(true);
  });
});

describe("MARK_SAVED validation", () => {
  it("requires a valid timestamp", () => {
    expect(validateAction({ type: "MARK_SAVED" }).valid).toBe(false);
    expect(validateAction({ type: "MARK_SAVED", timestamp: 0 }).valid).toBe(true);
  });

  it("rejects a non-finite or negative timestamp", () => {
    expect(validateAction({ type: "MARK_SAVED", timestamp: Number.NaN }).valid).toBe(false);
    expect(validateAction({ type: "MARK_SAVED", timestamp: -1 }).valid).toBe(false);
    expect(validateAction({ type: "MARK_SAVED", timestamp: "now" }).valid).toBe(false);
  });
});

describe("save events", () => {
  it("emits save then dirty-change, in that order", () => {
    const store = createDocumentStoreWithEvents({ content: "reed", reconcileMode: "none" });
    const order: string[] = [];
    store.addEventListener("save", () => order.push("save"));
    store.addEventListener("dirty-change", () => order.push("dirty-change"));

    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    order.length = 0;
    store.dispatch(DocumentActions.markSaved());

    expect(order).toEqual(["save", "dirty-change"]);
    store.dispose();
  });

  it("emits save even when the document was already clean", () => {
    const store = createDocumentStoreWithEvents({ content: "reed", reconcileMode: "none" });
    const save = vi.fn();
    const dirty = vi.fn();
    store.addEventListener("save", save);
    store.addEventListener("dirty-change", dirty);

    store.dispatch(DocumentActions.markSaved(1));

    // Saving a clean document still emits save without a dirty
    // transition to report.
    expect(save).toHaveBeenCalledTimes(1);
    expect(dirty).not.toHaveBeenCalled();
    store.dispose();
  });

  it("never emits save for an ordinary edit", () => {
    const store = createDocumentStoreWithEvents({ content: "reed", reconcileMode: "none" });
    const save = vi.fn();
    store.addEventListener("save", save);

    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(1)));

    expect(save, "save is reported by the caller, never inferred").not.toHaveBeenCalled();
    store.dispose();
  });

  it("carries the committed state on the event", () => {
    const store = createDocumentStoreWithEvents({ content: "reed", reconcileMode: "none" });
    const save = vi.fn();
    store.addEventListener("save", save);

    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    store.dispatch(DocumentActions.markSaved(99));

    expect(save.mock.calls[0]![0].state.metadata.isDirty).toBe(false);
    expect(save.mock.calls[0]![0].state.metadata.lastSaved).toBe(99);
    store.dispose();
  });

  it("isolates a throwing save listener from the transition", () => {
    const store = createDocumentStoreWithEvents({ content: "reed", reconcileMode: "none" });
    store.addEventListener("save", () => {
      throw new Error("listener failure");
    });
    const later = vi.fn();
    store.addEventListener("dirty-change", later);

    // The insert itself flips clean -> dirty, so discard that first
    // dirty-change and count only the one the save causes.
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    later.mockClear();

    expect(() => store.dispatch(DocumentActions.markSaved())).not.toThrow();

    expect(store.getSnapshot().metadata.isDirty, "state still committed").toBe(false);
    expect(later, "a failing listener must not starve the next one").toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it("defers the save event until a transaction commits", () => {
    const store = createDocumentStoreWithEvents({ content: "reed", reconcileMode: "none" });
    const save = vi.fn();
    store.addEventListener("save", save);

    store.beginTransaction();
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    store.dispatch(DocumentActions.markSaved());
    expect(save, "buffered until commit").not.toHaveBeenCalled();

    store.commitTransaction();
    expect(save).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it("drops the save event and the clean state when a transaction rolls back", () => {
    const store = createDocumentStoreWithEvents({ content: "reed", reconcileMode: "none" });
    const save = vi.fn();
    store.addEventListener("save", save);
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));

    expect(() =>
      withTransaction(store, (inner) => {
        inner.dispatch(DocumentActions.markSaved());
        throw new Error("persist failed");
      }),
    ).toThrow("persist failed");

    expect(save, "a rolled-back save never happened").not.toHaveBeenCalled();
    expect(store.getSnapshot().metadata.isDirty, "document stays dirty").toBe(true);
    store.dispose();
  });
});

describe("save round trip", () => {
  it("survives action serialization", () => {
    const action = DocumentActions.markSaved(1234);
    const roundTripped = JSON.parse(JSON.stringify(action)) as typeof action;

    const store = createDocumentStore({ content: "reed", reconcileMode: "none" });
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    store.dispatch(roundTripped);

    expect(store.getSnapshot().metadata.isDirty).toBe(false);
    expect(store.getSnapshot().metadata.lastSaved).toBe(1234);
    store.dispose();
  });
});
