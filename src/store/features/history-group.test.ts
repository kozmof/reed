/**
 * Test `groupHistory`, `applyEdits`, and the history limits: `historyLimit: 0`,
 * `historyMaxBytes`, and the `history-drop` events the limits fire.
 */

import { describe, it, expect } from "vitest";
import {
  createDocumentStore,
  createDocumentStoreFromCheckpoint,
  createDocumentStoreWithEvents,
  withTransaction,
} from "./store.js";
import { applyEdits } from "./apply-edits.js";
import type { TextEdit } from "../../types/actions.js";
import { DocumentActions } from "./actions.js";
import { createCheckpoint } from "./checkpoint.js";
import { getRedoCount, getUndoCount } from "./history.js";
import { HISTORY_CHANGE_OVERHEAD, HISTORY_ENTRY_OVERHEAD } from "./history-group.js";
import { getValue } from "../core/piece-table.js";
import { byteOffset } from "../../types/branded.js";
import type { DocumentStoreConfigBase, HistoryTextChange } from "../../types/state.js";
import type { DocumentStore, ReconcilableDocumentStore } from "../../types/store.js";
import type { ContentChangeEvent, HistoryDropEvent } from "./events.js";

const text = (store: DocumentStore) => getValue(store.getSnapshot().pieceTable);
const undoCount = (store: DocumentStore) => getUndoCount(store.getSnapshot());
const insert = (store: DocumentStore, at: number, value: string, timestamp?: number) =>
  store.dispatch({
    ...DocumentActions.insert(byteOffset(at), value),
    ...(timestamp !== undefined && { timestamp }),
  });
const undo = (store: DocumentStore) => store.dispatch(DocumentActions.undo());
const redo = (store: DocumentStore) => store.dispatch(DocumentActions.redo());
const edit = (start: number, end: number, value: string): TextEdit => ({
  start: byteOffset(start),
  end: byteOffset(end),
  text: value,
});
const grouped = { groupHistory: true } as const;
const encode = (value: string) => new TextEncoder().encode(value);

type TestConfig = DocumentStoreConfigBase & { reconcileMode?: "none" };
const factories: [string, (config: TestConfig) => ReconcilableDocumentStore][] = [
  ["createDocumentStore", createDocumentStore],
  ["createDocumentStoreWithEvents", createDocumentStoreWithEvents],
];

describe.each(factories)("groupHistory with %s", (_, create) => {
  const make = (config: DocumentStoreConfigBase = {}) =>
    create({ content: "abc", reconcileMode: "none", ...config });

  it("records the edits of a transaction as one entry", () => {
    const store = make();
    withTransaction(
      store,
      () => {
        insert(store, 0, "1");
        store.dispatch(DocumentActions.delete(byteOffset(1), byteOffset(2)));
        store.dispatch(DocumentActions.replace(byteOffset(1), byteOffset(2), "XY"));
      },
      grouped,
    );
    expect(text(store)).toBe("1XYc");
    expect(undoCount(store)).toBe(1);
    expect(store.getSnapshot().history.group).toBeUndefined();
    undo(store);
    expect(text(store)).toBe("abc");
    redo(store);
    expect(text(store)).toBe("1XYc");
  });

  it("keeps one entry per edit without the option", () => {
    const store = make();
    withTransaction(store, () => {
      insert(store, 0, "1");
      insert(store, 0, "2");
    });
    expect(undoCount(store)).toBe(2);
  });

  it("keeps older history when a group makes more edits than historyLimit", () => {
    const store = make({ historyLimit: 3 });
    insert(store, 0, "z");
    withTransaction(
      store,
      () => {
        for (let i = 0; i < 20; i++) insert(store, 0, "x");
      },
      grouped,
    );
    expect(undoCount(store)).toBe(2);
    undo(store);
    expect(text(store)).toBe("zabc");
    undo(store);
    expect(text(store)).toBe("abc");
  });

  it("lets nested transactions join the group", () => {
    const store = make();
    store.beginTransaction(grouped);
    insert(store, 0, "1");
    withTransaction(store, () => insert(store, 0, "2"));
    withTransaction(store, () => insert(store, 0, "3"), grouped);
    insert(store, 0, "4");
    store.commitTransaction();
    expect(undoCount(store)).toBe(1);
  });

  it("opens a group for a nested transaction inside a plain one", () => {
    const store = make();
    store.beginTransaction();
    insert(store, 0, "1");
    withTransaction(
      store,
      () => {
        insert(store, 0, "2");
        insert(store, 0, "3");
      },
      grouped,
    );
    insert(store, 0, "4");
    store.commitTransaction();
    expect(undoCount(store)).toBe(3);
  });

  it("restores the group when an inner transaction rolls back", () => {
    const store = make();
    store.beginTransaction(grouped);
    insert(store, 0, "1");
    store.beginTransaction();
    insert(store, 0, "2");
    store.rollbackTransaction();
    insert(store, 0, "3");
    store.commitTransaction();
    expect(text(store)).toBe("31abc");
    expect(undoCount(store)).toBe(1);
    expect(store.getSnapshot().history.undoStack!.last.changes).toHaveLength(2);
    undo(store);
    expect(text(store)).toBe("abc");
  });

  it("closes the group when its own transaction rolls back or the store resets", () => {
    const store = make();
    const before = store.getSnapshot();
    store.beginTransaction(grouped);
    insert(store, 0, "1");
    store.rollbackTransaction();
    expect(store.getSnapshot()).toBe(before);
    store.beginTransaction(grouped);
    insert(store, 0, "1");
    store.emergencyReset();
    expect(store.getSnapshot()).toBe(before);
    insert(store, 0, "1");
    insert(store, 0, "2");
    expect(undoCount(store)).toBe(2);
  });

  it("keeps the snapshot when a group changes nothing", () => {
    const store = make();
    insert(store, 0, "1");
    const before = store.getSnapshot();
    withTransaction(store, () => {}, grouped);
    expect(store.getSnapshot()).toBe(before);
  });

  it("does not change snapshots taken while the group was open", () => {
    const store = make();
    store.beginTransaction(grouped);
    insert(store, 0, "1");
    const early = store.getSnapshot();
    insert(store, 0, "2");
    const late = store.getSnapshot();
    insert(store, 0, "3");
    store.commitTransaction();
    expect(early.history.undoStack!.last.changes.map((c) => (c as HistoryTextChange).text)).toEqual(
      ["1"],
    );
    expect(late.history.undoStack!.last.changes.map((c) => (c as HistoryTextChange).text)).toEqual([
      "1",
      "2",
    ]);
  });

  it("starts a new entry after UNDO inside the group", () => {
    const store = make();
    withTransaction(
      store,
      () => {
        insert(store, 0, "1");
        insert(store, 0, "2");
        undo(store);
        expect(text(store)).toBe("abc");
        redo(store);
        insert(store, 0, "3");
        insert(store, 0, "4");
      },
      grouped,
    );
    expect(text(store)).toBe("4321abc");
    expect(undoCount(store)).toBe(2);
    undo(store);
    expect(text(store)).toBe("21abc");
    undo(store);
    expect(text(store)).toBe("abc");
  });

  it("leaves the group alone when REDO has nothing to redo", () => {
    const store = make();
    withTransaction(
      store,
      () => {
        insert(store, 0, "1");
        const before = store.getSnapshot();
        expect(redo(store)).toBe(before);
        insert(store, 0, "2");
      },
      grouped,
    );
    expect(undoCount(store)).toBe(1);
  });

  it.each([
    [
      "APPLY_REMOTE",
      DocumentActions.applyRemote([{ type: "insert", start: byteOffset(0), text: "R" }]),
    ],
    ["HISTORY_CLEAR", DocumentActions.historyClear()],
  ])("starts a new entry after %s inside the group", (_name, action) => {
    const store = make({ historyMaxBytes: 5000 });
    let middle = "";
    withTransaction(
      store,
      () => {
        insert(store, 0, "1");
        store.dispatch(action);
        middle = text(store);
        insert(store, 0, "2");
        insert(store, 0, "3");
      },
      grouped,
    );
    expect(undoCount(store)).toBe(1);
    undo(store);
    expect(text(store)).toBe(middle);
    expect(store.getSnapshot().history.maxBytes).toBe(5000);
  });

  it("does not coalesce typing across the start or the end of a group", () => {
    const store = make({ undoGroupTimeout: 1000 });
    insert(store, 0, "1", 1);
    withTransaction(
      store,
      () => {
        insert(store, 1, "2", 2);
        insert(store, 2, "3", 3);
      },
      grouped,
    );
    insert(store, 3, "4", 4);
    insert(store, 4, "5", 5);
    expect(undoCount(store)).toBe(3);
    undo(store);
    expect(text(store)).toBe("123abc");
    undo(store);
    expect(text(store)).toBe("1abc");
  });

  it("does not coalesce into a redone group", () => {
    const store = make({ undoGroupTimeout: 1000 });
    withTransaction(store, () => insert(store, 0, "1", 1), grouped);
    undo(store);
    redo(store);
    insert(store, 1, "2", 2);
    expect(undoCount(store)).toBe(2);
  });

  it("restores the selection from when the group opened, and the last one on redo", () => {
    const store = make({ content: "abcdef" });
    const at = (n: number) => ({ anchor: byteOffset(n), head: byteOffset(n) });
    store.dispatch(DocumentActions.setSelection([at(5)]));
    withTransaction(
      store,
      () => {
        store.dispatch(DocumentActions.setSelection([at(1)]));
        insert(store, 1, "X");
        insert(store, 2, "Y");
      },
      grouped,
    );
    undo(store);
    expect(store.getSnapshot().selection.ranges).toEqual([at(5)]);
    redo(store);
    expect(store.getSnapshot().selection.ranges).toEqual([at(3)]);
  });

  it("captures a checkpoint inside a group and restores a group's entry", () => {
    const store = make();
    store.beginTransaction(grouped);
    insert(store, 0, "1");
    insert(store, 0, "2");
    const during = createCheckpoint(store.getEagerSnapshot());
    store.commitTransaction();
    const after = createCheckpoint(store.getEagerSnapshot());
    for (const checkpoint of [during, after]) {
      const restored = createDocumentStoreFromCheckpoint(JSON.parse(JSON.stringify(checkpoint)));
      expect(restored.getSnapshot().history.group).toBeUndefined();
      expect(undoCount(restored)).toBe(1);
      undo(restored);
      expect(text(restored)).toBe("abc");
    }
  });
});

describe("applyEdits", () => {
  const make = (content = "one two three", config: DocumentStoreConfigBase = {}) =>
    createDocumentStoreWithEvents({ content, reconcileMode: "none", ...config });

  it("applies edits given in the offsets of the original document, as one entry", () => {
    const store = make();
    const state = applyEdits(store, [edit(0, 3, "1"), edit(4, 4, "+"), edit(8, 13, "")]);
    expect(state).toBe(store.getSnapshot());
    expect(text(store)).toBe("1 +two ");
    expect(undoCount(store)).toBe(1);
    undo(store);
    expect(text(store)).toBe("one two three");
    redo(store);
    expect(text(store)).toBe("1 +two ");
  });

  it("keeps the order of edits at the same offset and allows touching ranges", () => {
    const store = make("abcd");
    applyEdits(store, [edit(1, 1, "1"), edit(1, 1, "2"), edit(1, 2, "B"), edit(2, 3, "C")]);
    expect(text(store)).toBe("a12BCd");
  });

  it("makes one entry inside a plain transaction and joins an open group", () => {
    const store = make("abcd");
    withTransaction(store, () => {
      insert(store, 0, "0");
      applyEdits(store, [edit(1, 1, "x"), edit(2, 2, "y")]);
    });
    expect(undoCount(store)).toBe(2);
    withTransaction(
      store,
      () => {
        insert(store, 0, "0");
        applyEdits(store, [edit(1, 1, "x"), edit(2, 2, "y")]);
      },
      grouped,
    );
    expect(undoCount(store)).toBe(3);
  });

  it("notifies once and emits one content-change with a range for each edit", () => {
    const store = make("abcdef");
    let notified = 0;
    const events: ContentChangeEvent[] = [];
    store.subscribe(() => notified++);
    store.addEventListener("content-change", (event) => events.push(event));
    applyEdits(store, [edit(0, 0, "é"), edit(1, 3, ""), edit(3, 3, ""), edit(4, 5, "yz")]);
    expect(text(store)).toBe("éadyzf");
    expect(notified).toBe(1);
    expect(events.map((event) => event.affectedRanges)).toEqual([
      [
        [0, 2],
        [3, 3],
        [4, 6],
      ],
    ]);
    expect(events[0]!.action.type).toBe("APPLY_EDITS");
  });

  it.each([
    ["overlap", [edit(0, 3, "x"), edit(2, 4, "y")]],
    ["are out of order", [edit(4, 5, "x"), edit(0, 1, "y")]],
    ["end before they start", [edit(3, 1, "x")]],
    ["reach past the document", [edit(0, 1, "x"), edit(4, 99, "y")]],
    ["start below zero", [edit(0, 1, "x"), { ...edit(0, 1, "y"), start: -1 as never }]],
    ["are not integers", [{ ...edit(0, 1, "y"), end: 0.5 as never }]],
  ])("throws RangeError and changes nothing when edits %s", (_, edits) => {
    const store = make();
    const before = store.getSnapshot();
    expect(() => applyEdits(store, edits)).toThrow(RangeError);
    expect(store.getSnapshot()).toBe(before);
  });

  it("rolls every edit back when one is inside a character", () => {
    const store = make("é and more");
    const before = store.getSnapshot();
    expect(() => applyEdits(store, [edit(1, 1, "x"), edit(4, 4, "y")])).toThrow(RangeError);
    expect(store.getSnapshot()).toBe(before);
  });

  it("does nothing for no edits and for edits that change nothing", () => {
    const store = make();
    const before = store.getSnapshot();
    let notified = 0;
    store.subscribe(() => notified++);
    expect(applyEdits(store, [])).toBe(before);
    expect(applyEdits(store, [edit(2, 2, "")])).toBe(before);
    expect(notified).toBe(0);
  });
});

describe("historyLimit: 0", () => {
  it("records no history, grouped or not", () => {
    const store = createDocumentStoreWithEvents({ content: "abc", historyLimit: 0 });
    let drops = 0;
    store.addEventListener("history-drop", () => drops++);
    insert(store, 0, "1");
    applyEdits(store, [edit(0, 0, "2"), edit(1, 1, "3")]);
    expect(text(store)).toBe("213abc");
    expect(undoCount(store)).toBe(0);
    expect(text((undo(store), store))).toBe("213abc");
    expect(store.getSnapshot().metadata.isDirty).toBe(true);
    expect(drops).toBe(0);
  });

  it("round-trips through a checkpoint", () => {
    const store = createDocumentStore({ content: "abc", historyLimit: 0 });
    const restored = createDocumentStoreFromCheckpoint(createCheckpoint(store.getEagerSnapshot()));
    insert(restored, 0, "1");
    expect(restored.getSnapshot().history.limit).toBe(0);
    expect(undoCount(restored)).toBe(0);
  });
});

describe("history limits", () => {
  /** Size of an entry of `changes` one-byte inserts. */
  const sizeOf = (changes: number) =>
    HISTORY_ENTRY_OVERHEAD + changes * (HISTORY_CHANGE_OVERHEAD + 1);
  const ONE = sizeOf(1);
  const withDrops = (config: DocumentStoreConfigBase) => {
    const store = createDocumentStoreWithEvents({
      content: "abc",
      reconcileMode: "none",
      ...config,
    });
    const drops: HistoryDropEvent[] = [];
    store.addEventListener("history-drop", (event) => drops.push(event));
    const summary = () =>
      drops.map((d) => [d.reason, d.undoDropped, d.redoDropped, d.grouped, d.bytesDropped]);
    return { store, summary };
  };

  it("discards the oldest entries past historyMaxBytes and reports them", () => {
    const { store, summary } = withDrops({ historyMaxBytes: ONE * 3 });
    for (let i = 0; i < 3; i++) insert(store, 0, "x");
    expect(summary()).toEqual([]);
    insert(store, 0, "x");
    expect(undoCount(store)).toBe(3);
    insert(store, 0, "x".repeat(1 + ONE));
    expect(undoCount(store)).toBe(2);
    expect(summary()).toEqual([
      ["byte-limit", 1, 0, false, ONE],
      ["byte-limit", 2, 0, false, ONE * 2],
    ]);
  });

  it("counts UTF-8 bytes, and both texts of a replacement", () => {
    const { store, summary } = withDrops({
      historyMaxBytes: ONE + 3,
    });
    store.dispatch(DocumentActions.replace(byteOffset(0), byteOffset(1), "あ"));
    expect(undoCount(store)).toBe(1);
    store.dispatch(DocumentActions.replace(byteOffset(0), byteOffset(3), "ab"));
    expect(undoCount(store)).toBe(0);
    expect(summary()).toEqual([["byte-limit", 2, 0, false, ONE + 3 + ONE + 4]]);
  });

  it("discards an entry too large by itself, and keeps recording later ones", () => {
    const { store } = withDrops({ historyMaxBytes: ONE });
    insert(store, 0, "too large");
    expect(undoCount(store)).toBe(0);
    insert(store, 0, "x");
    expect(undoCount(store)).toBe(1);
  });

  it("applies the limit to coalesced typing", () => {
    const { store, summary } = withDrops({ historyMaxBytes: ONE + 1, undoGroupTimeout: 1000 });
    for (let i = 0; i < 3; i++) insert(store, i, "x", i);
    expect(undoCount(store)).toBe(0);
    expect(summary()).toEqual([["byte-limit", 1, 0, false, ONE + 2]]);
  });

  it("never leaves part of a group undoable when the group is too large", () => {
    const { store, summary } = withDrops({ historyMaxBytes: sizeOf(3) });
    insert(store, 0, "z");
    withTransaction(
      store,
      () => {
        for (let i = 0; i < 10; i++) insert(store, 0, "x");
        undo(store);
        expect(undoCount(store)).toBe(0);
        insert(store, 0, "x");
      },
      grouped,
    );
    expect(text(store)).toBe("x".repeat(11) + "zabc");
    expect(undoCount(store)).toBe(0);
    expect(summary()).toEqual([
      ["byte-limit", 1, 0, false, ONE],
      ["byte-limit", 1, 0, true, sizeOf(4)],
    ]);
    insert(store, 0, "y");
    expect(undoCount(store)).toBe(1);
  });

  it("records the group again when the edits that exceeded the limit roll back", () => {
    const { store, summary } = withDrops({ historyMaxBytes: sizeOf(3) });
    store.beginTransaction(grouped);
    insert(store, 0, "1");
    store.beginTransaction();
    for (let i = 0; i < 5; i++) insert(store, 0, "x");
    store.rollbackTransaction();
    insert(store, 0, "2");
    store.commitTransaction();
    expect(summary()).toEqual([]);
    undo(store);
    expect(text(store)).toBe("abc");
  });

  it("reports an entry the entry limit discards only when it was grouped", () => {
    const { store, summary } = withDrops({ historyLimit: 2 });
    for (let i = 0; i < 5; i++) insert(store, 0, "x");
    expect(summary()).toEqual([]);
    applyEdits(store, [edit(0, 0, "a"), edit(1, 1, "b")]);
    insert(store, 0, "x");
    expect(summary()).toEqual([]);
    insert(store, 0, "x");
    expect(summary()).toEqual([["entry-limit", 1, 0, true, sizeOf(2)]]);
    // An action that leaves history alone does not report it again.
    store.dispatch(DocumentActions.setSelection([{ anchor: byteOffset(1), head: byteOffset(1) }]));
    expect(summary()).toHaveLength(1);
  });

  it("gives the reason for history cleared and size of what it held", () => {
    const { store, summary } = withDrops({});
    insert(store, 0, "x");
    insert(store, 0, "x");
    undo(store);
    store.dispatch(DocumentActions.historyClear());
    insert(store, 0, "x");
    store.dispatch(
      DocumentActions.applyRemote([{ type: "insert", start: byteOffset(0), text: "R" }]),
    );
    expect(summary()).toEqual([
      ["clear", 1, 1, false, ONE * 2],
      ["remote", 1, 0, false, ONE],
    ]);
  });

  it("saves historyMaxBytes, and trims to one given on restore at the next edit", () => {
    const { store } = withDrops({ historyMaxBytes: ONE * 10 });
    for (let i = 0; i < 5; i++) insert(store, 0, "x");
    const checkpoint = createCheckpoint(store.getEagerSnapshot());
    const same = createDocumentStoreFromCheckpoint(checkpoint);
    expect(same.getSnapshot().history.maxBytes).toBe(ONE * 10);
    for (const maxBytes of [0, 1.5, "9"]) {
      const history = { ...checkpoint.history, maxBytes };
      expect(() => createDocumentStoreFromCheckpoint({ ...checkpoint, history })).toThrow(
        "history.maxBytes must be a positive safe integer",
      );
    }
    const restored = createDocumentStoreFromCheckpoint(checkpoint, { historyMaxBytes: ONE * 2 });
    expect(undoCount(restored)).toBe(5);
    insert(restored, 0, "x");
    expect(undoCount(restored)).toBe(2);
    expect(() => createDocumentStoreFromCheckpoint(checkpoint, { historyMaxBytes: 0 })).toThrow(
      "historyMaxBytes",
    );
  });
});

describe("eviction inside a group", () => {
  const CHUNK = 8;
  const make = () => {
    const store = createDocumentStoreWithEvents({
      chunked: true,
      totalFileSize: CHUNK * 2,
      reconcileMode: "none",
    });
    store.dispatch(DocumentActions.loadChunk(0, encode("aaaaaaaa")));
    store.dispatch(DocumentActions.loadChunk(1, encode("bbbbbbbb")));
    return store;
  };

  it("records nothing more once an eviction discards the group's entry", () => {
    const store = make();
    const drops: HistoryDropEvent[] = [];
    store.addEventListener("history-drop", (event) => drops.push(event));
    withTransaction(
      store,
      () => {
        insert(store, 2, "X");
        store.dispatch(DocumentActions.delete(byteOffset(2), byteOffset(3)));
        store.dispatch(DocumentActions.evictChunk(0, true));
        expect(store.getSnapshot().pieceTable.chunkMap.has(0)).toBe(false);
        insert(store, 1, "Y");
      },
      grouped,
    );
    expect(undoCount(store)).toBe(0);
    expect(drops.map((d) => [d.reason, d.undoDropped, d.grouped])).toEqual([["eviction", 1, true]]);
  });

  it("keeps the group when the eviction discards only older entries", () => {
    const store = make();
    insert(store, 2, "X");
    store.dispatch(DocumentActions.delete(byteOffset(2), byteOffset(3)));
    withTransaction(
      store,
      () => {
        insert(store, 12, "Y");
        store.dispatch(DocumentActions.evictChunk(0, true));
        insert(store, 1, "Z");
      },
      grouped,
    );
    expect(undoCount(store)).toBe(1);
    undo(store);
    expect(text(store)).toBe("bbbbbbbb");
  });
});

/** Small deterministic generator, so a failing seed can be replayed. */
function makeRng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (n: number) => Math.floor(next() * n);
}

/**
 * Run the same random edits and rollbacks in nested transactions, some of
 * them grouped, against a list of the texts each undo should reach. Chunks
 * load and evict in between, so texts compare with every chunk loaded.
 */
describe("randomized groups", () => {
  const CHUNK = 8;
  const FILE = "one,two\nthree,4\nfive,six";
  const loadAll = (store: DocumentStore) => {
    for (let i = 0; i * CHUNK < FILE.length; i++) {
      store.dispatch(DocumentActions.loadChunk(i, encode(FILE.slice(i * CHUNK, (i + 1) * CHUNK))));
    }
    return text(store);
  };

  it.each([
    ["plain", false],
    ["chunked", true],
  ])(
    "undoes and redoes exactly the grouped steps in a %s document",
    (_, chunked) => {
      for (let seed = 1; seed <= 300; seed++) {
        const rng = makeRng(seed);
        const store = createDocumentStore(
          chunked
            ? {
                chunked: true,
                totalFileSize: FILE.length,
                historyEvictionPolicy: "pin",
                reconcileMode: "none",
              }
            : { content: FILE, reconcileMode: "none" },
        );
        if (chunked) loadAll(store);
        const full = () => (chunked ? loadAll(store) : text(store));
        // Texts from the start of the document to now, one for each undo.
        let timeline = [full()];
        const step = () => {
          const length = store.getSnapshot().pieceTable.totalLength;
          const at = rng(length + 1);
          const end = Math.min(length, at + rng(4));
          const before = store.getSnapshot().pieceTable;
          if (rng(2) === 0) insert(store, at, String.fromCharCode(97 + rng(26)).repeat(1 + rng(3)));
          else store.dispatch(DocumentActions.delete(byteOffset(at), byteOffset(end)));
          return store.getSnapshot().pieceTable !== before;
        };
        const shuffleChunks = () => {
          if (!chunked) return;
          const chunk = rng(3);
          if (rng(2) === 0) store.dispatch(DocumentActions.evictChunk(chunk));
          else loadAll(store);
        };
        /** Returns whether the transaction left an edit. */
        const transact = (group: boolean, joined: boolean, depth: number): boolean => {
          const saved = timeline;
          store.beginTransaction(group ? grouped : undefined);
          let edited = false;
          const steps = 1 + rng(4);
          for (let i = 0; i < steps; i++) {
            shuffleChunks();
            if (depth < 3 && rng(3) === 0) {
              const inner = rng(2) === 0;
              edited = transact(inner, joined || group, depth + 1) || edited;
            } else if (step()) {
              edited = true;
              if (!joined && !group) timeline = [...timeline, full()];
            }
          }
          if (rng(4) === 0) {
            store.rollbackTransaction();
            timeline = saved;
            return false;
          }
          store.commitTransaction();
          if (group && !joined && edited) timeline = [...timeline, full()];
          return edited;
        };
        for (let i = 0; i < 8; i++) {
          if (rng(4) === 0 && step()) timeline = [...timeline, full()];
          else transact(rng(2) === 0, false, 0);
          shuffleChunks();
        }

        expect(undoCount(store), `seed ${seed}`).toBe(timeline.length - 1);
        for (let i = timeline.length - 2; i >= 0; i--) {
          shuffleChunks();
          undo(store);
          expect(full(), `seed ${seed}, undo to ${i}`).toBe(timeline[i]);
        }
        expect(getRedoCount(store.getSnapshot())).toBe(timeline.length - 1);
        for (let i = 1; i < timeline.length; i++) {
          shuffleChunks();
          redo(store);
          expect(full(), `seed ${seed}, redo to ${i}`).toBe(timeline[i]);
        }
      }
    },
    30_000,
  );
});
