/**
 * Test checkpoints of tables. `table-changes.test.ts` saves and restores random ones.
 */

import { describe, expect, it, vi } from "vitest";
import * as rebuild from "../core/row-rebuild.js";
import { query } from "../../api/query.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";
import {
  CheckpointError,
  type CheckpointErrorCode,
  type DocumentCheckpoint,
} from "../../types/checkpoint.js";
import type { DocumentAction } from "../../types/actions.js";
import { byteOffset } from "../../types/branded.js";
import type {
  DocumentState,
  DocumentStoreConfig,
  DocumentStoreRestoreConfig,
} from "../../types/state.js";
import type { ReconcilableDocumentStore } from "../../types/store.js";
import { TableFormatError } from "../core/cell-format.js";
import { getText } from "../core/piece-table.js";
import { DocumentActions } from "./actions.js";
import { createCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import { getRedoCount, getUndoCount } from "./history.js";
import * as history from "./history.js";
import {
  createDocumentStore,
  createDocumentStoreFromCheckpoint,
  createDocumentStoreWithEventsFromCheckpoint,
} from "./store.js";

const RUNS = Number(process.env.TABLE_FUZZ_RUNS ?? 300);
const FIRST = Number(process.env.TABLE_FUZZ_FIRST ?? 1);
const US = "\u001f";
const encode = (text: string) => new TextEncoder().encode(text);
const toText = (rows: string) => rows.replaceAll("|", US).replaceAll(" ", "\n") + "\n";
const CONFIG = { undoGroupTimeout: 0, reconcileMode: "none" } as const;

const textOf = ({ pieceTable }: DocumentState) =>
  getText(pieceTable, byteOffset(0), byteOffset(pieceTable.totalLength));
const show = (store: Pick<ReconcilableDocumentStore, "getSnapshot">) =>
  textOf(store.getSnapshot()).replaceAll(US, "|").replaceAll("\n", " ").trimEnd();
const at = (store: ReconcilableDocumentStore) =>
  store.getSnapshot().selection.ranges[0].head as number;

const save = (store: ReconcilableDocumentStore): DocumentCheckpoint =>
  JSON.parse(JSON.stringify(createCheckpoint(store.getEagerSnapshot()))) as DocumentCheckpoint;
const restoreTable = (checkpoint: unknown) =>
  createDocumentStoreFromCheckpoint(checkpoint, { table: {}, reconcileMode: "none" });

const wholeTable = (rows: string, config: Partial<DocumentStoreConfig> = {}) =>
  createDocumentStore({
    ...CONFIG,
    content: toText(rows),
    table: {},
    ...config,
  } as DocumentStoreConfig & { readonly table: object });

/** Chunks "a0|b0", "a1|b1 a2|b2" and "a3|b3". */
const CHUNKS = ["a0|b0", "a1|b1 a2|b2", "a3|b3"].map((rows) => encode(toText(rows)));
const METADATA = CHUNKS.map((data, chunkIndex) => ({
  chunkIndex,
  byteLength: data.length,
  lineCount: data.filter((byte) => byte === 0x0a).length,
}));
const CHUNK_CONFIG = {
  ...CONFIG,
  chunked: true,
  totalFileSize: CHUNKS.reduce((sum, { length }) => sum + length, 0),
} as const;
const load = (store: ReconcilableDocumentStore, ...chunks: number[]) => {
  for (const chunk of chunks) store.dispatch(DocumentActions.loadChunk(chunk, CHUNKS[chunk]!));
};
function chunkedTable() {
  const store = createDocumentStore({ ...CHUNK_CONFIG, table: {} });
  store.dispatch(DocumentActions.declareChunkMetadata(METADATA, 2));
  return store;
}

it("applies the new store's column limit to saved and converted tables", () => {
  const store = createDocumentStore({ ...CONFIG, content: toText("a"), table: { maxColumns: 2 } });
  store.table.insertColumn(1);
  store.table.deleteColumn(1);
  const saved = save(store);
  const small = { table: { maxColumns: 1 } };
  const plain = save(createDocumentStore({ ...CONFIG, content: toText("a|b") }));
  const chunks = createDocumentStore(CHUNK_CONFIG);
  chunks.dispatch(DocumentActions.declareChunkMetadata(METADATA));
  load(chunks, 0);
  for (const checkpoint of [saved, plain, save(chunks)]) {
    expect(failure(() => createDocumentStoreFromCheckpoint(checkpoint, small)).code).toBe(
      "RESOURCE_LIMIT",
    );
  }
  const reopened = createDocumentStoreWithEventsFromCheckpoint(saved, {
    reconcileMode: "none",
    table: { maxColumns: 3 },
  });
  reopened.table.insertColumn(0);
  expect(() => reopened.table.insertColumn(0)).toThrow(/maxColumns/);
});

function failure(run: () => unknown): { code: CheckpointErrorCode; message: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof CheckpointError) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error("nothing was thrown");
}

describe("inserted column defaults", () => {
  it("drops defaults immediately without history and preserves other columns from the same insert", () => {
    const store = wholeTable("a|b", { historyLimit: 0 });
    store.table.insertColumn(1, { count: 2, value: "default" });
    store.table.deleteColumn(1);
    const restored = restoreTable(save(store));
    expect(restored.getSnapshot().table!.columns.map((column) => column.value)).toEqual([
      "",
      "",
      "default",
      "",
    ]);
    expect(show(restored)).toBe("a|default|b");
  });

  it("forgets a deleted default while preserving the reference and older snapshots", () => {
    const store = wholeTable("a|b");
    const value = "unused default";
    store.table.insertColumn(1, { value });
    const before = store.getSnapshot();
    const ref = query.getColumnRef(before, 1)!;
    store.table.deleteColumn(1);
    const undoable = restoreTable(save(store));
    undoable.dispatch(DocumentActions.undo());
    expect(show(undoable)).toBe("a|unused default|b");
    store.dispatch(DocumentActions.historyClear());
    expect(before.table!.columns[1]!.value).toBe(value);
    expect(store.getSnapshot().table!.columns[1]!.value).toBe("");
    const saved = save(store);
    expect(JSON.stringify(saved.table)).not.toContain(value);
    const restored = restoreTable(saved);
    expect(query.findColumn(restored.getSnapshot(), ref)?.status).toBe("deleted");
    expect(show(restored)).toBe("a|b");
  });

  it("forgets a reverted insertion when a new edit discards redo", () => {
    const store = wholeTable("a|b");
    store.table.insertColumn(1, { value: "default" });
    store.dispatch(DocumentActions.undo());
    expect(store.getSnapshot().table!.columns[1]!.value).toBe("default");
    store.table.setCell(0, 0, "changed");
    expect(store.getSnapshot().table!.columns[1]!.value).toBe("");
  });

  it("keeps a default needed to reconstruct the backing bytes of an edited chunk", () => {
    const store = chunkedTable();
    store.table.insertColumn(1, { value: "default" });
    load(store, 1);
    store.table.setCell(0, 0, "changed");
    store.table.deleteColumn(1);
    store.dispatch(DocumentActions.historyClear());
    expect(show(restoreTable(save(store)))).toBe("changed|b1 a2|b2");
  });
});

describe("a restored table", () => {
  it("tracks earlier edits and column lengths across a gap on both history stacks", () => {
    const store = chunkedTable();
    load(store, 0, 2);
    store.dispatch(DocumentActions.insert(byteOffset(6), "😀"));
    store.table.setCell(0, 1, "longer");
    store.table.insertColumn(0, { value: "漢" });
    store.dispatch(DocumentActions.insert(query.getCellRange(store.getSnapshot(), 1, 2)!.end, "!"));
    const edited = show(store);
    store.dispatch(DocumentActions.undo());
    store.dispatch(DocumentActions.undo());
    const restored = restoreTable(save(store));
    expect(show(restored)).toBe("a0|longer 😀a3|b3");
    for (let i = 0; i < 2; i++) restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a0|b0 a3|b3");
    for (let i = 0; i < 4; i++) restored.dispatch(DocumentActions.redo());
    expect(show(restored)).toBe(edited);
  });

  it("checks column history without rebuilding every chunk for each operation", () => {
    const store = chunkedTable();
    load(store, 0, 1, 2);
    store.dispatch(DocumentActions.insert(byteOffset(1), "typed"));
    for (let i = 0; i < 12; i++) store.table.insertColumn(1, { value: "v" });
    const saved = save(store);
    const lengths = vi.spyOn(rebuild, "rebuiltLength");
    try {
      const restored = restoreTable(saved);
      expect(lengths.mock.calls.length).toBeLessThanOrEqual(2 * CHUNKS.length + 1);
      for (let i = 0; i < 13; i++) restored.dispatch(DocumentActions.undo());
      expect(show(restored)).toBe("a0|b0 a1|b1 a2|b2 a3|b3");
    } finally {
      lengths.mockRestore();
    }
  });

  it("has its table functions and can undo", () => {
    const store = wholeTable("a|b c|d");
    store.table.deleteColumn(0);
    store.table.setCell(1, 0, "x");
    const restored = restoreTable(save(store));
    expect(show(restored)).toBe("b x");
    restored.dispatch(DocumentActions.undo());
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a|b c|d");
    restored.table.insertRow(1, ["e", "f"]);
    expect(show(restored)).toBe("a|b e|f c|d");
  });

  it("applies the operations to chunks that load later", () => {
    const store = chunkedTable();
    load(store, 1);
    store.table.deleteColumn(0);
    store.table.insertColumn(1, { value: "new" });
    const checkpoint = save(store);
    // The checkpoint holds the bytes of the file.
    expect(checkpoint.pieceTable.chunks).toEqual([[1, btoa(toText("a1|b1 a2|b2"))]]);
    const restored = restoreTable(checkpoint);
    load(restored, 0, 2);
    expect(show(restored)).toBe("b0|new b1|new b2|new b3|new");
    restored.dispatch(DocumentActions.undo());
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a0|b0 a1|b1 a2|b2 a3|b3");
  });

  it("evicts a chunk and loads it again", () => {
    const store = chunkedTable();
    load(store, 0, 1, 2);
    store.table.deleteColumn(0);
    const restored = restoreTable(save(store));
    restored.dispatch(DocumentActions.evictChunk(1));
    expect(show(restored)).toBe("b0 b3");
    load(restored, 1);
    expect(show(restored)).toBe("b0 b1 b2 b3");
  });

  it("restores the table of an empty file", () => {
    const store = createDocumentStore({ ...CHUNK_CONFIG, totalFileSize: 0, table: {} });
    const empty = restoreTable(save(store));
    expect(empty.getSnapshot().pieceTable).toMatchObject({ chunked: true, chunkOffsets: [0] });
    expect(empty.getSnapshot().table).toMatchObject({ fileColumns: 0 });
    empty.table.insertColumn(0, { count: 2 });
    empty.table.insertRow(0, ["a", "b"]);
    const restored = restoreTable(save(empty));
    expect(show(restored)).toBe("a|b");
    restored.table.insertRow(0, ["c"], { side: "after" });
    expect(show(restored)).toBe("a|b c|");
    for (let i = 0; i < 3; i++) restored.dispatch(DocumentActions.undo());
    expect(query.getColumnCount(restored.getSnapshot())).toBe(0);

    // Without the option, a size of 0 means that it is not known, as for any document.
    const plain = createDocumentStoreFromCheckpoint(save(store)).getSnapshot();
    expect(plain.pieceTable).toMatchObject({ chunked: true, chunkOffsets: null });

    for (const corrupt of [
      (d: Draft) => (d.table.fileColumns = null),
      (d: Draft) => {
        d.table.fileColumns = 1;
        d.table.columns = [[0, "", []]];
      },
      (d: Draft) => (d.pieceTable.chunkMetadata = [[0, 2, 1]]),
      (d: Draft) => {
        d.pieceTable.loadedChunks = [0];
        d.pieceTable.nextExpectedChunk = 1;
      },
    ]) {
      const draft = save(store) as unknown as Draft;
      corrupt(draft);
      expect(failure(() => restoreTable(draft)).code).toBe("MALFORMED");
    }
  });

  it("restores before its chunks are declared", () => {
    const restored = restoreTable(save(createDocumentStore({ ...CHUNK_CONFIG, table: {} })));
    restored.dispatch(DocumentActions.declareChunkMetadata(METADATA, 2));
    load(restored, 0);
    expect(show(restored)).toBe("a0|b0");
  });

  it("restores without any rows", () => {
    const store = wholeTable("a|b");
    store.table.deleteRow(0);
    const restored = restoreTable(save(store));
    expect(show(restored)).toBe("");
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a|b");
    expect(show(restoreTable(save(createDocumentStore({ ...CONFIG, table: {} }))))).toBe("");
  });

  it("keeps rows that are not valid, as the store did", () => {
    const content = `a${US}b\nc\n`;
    const restored = restoreTable(save(createDocumentStore({ ...CONFIG, content, table: {} })));
    expect(textOf(restored.getSnapshot())).toBe(content);
    expect(() => query.getCellText(restored.getSnapshot(), 1, 0)).toThrow(TableFormatError);
  });

  it("keeps history that a row of the file that is not valid stops", () => {
    const store = chunkedTable();
    store.table.insertColumn(0);
    store.dispatch(DocumentActions.undo());
    const bad = CHUNKS[0]!.map((byte) => (byte === 0x1f ? 0x78 : byte));
    store.dispatch(DocumentActions.loadChunk(0, bad));
    expect(getRedoCount(restoreTable(save(store)).getSnapshot())).toBe(1);
  });

  it("does not open when typed text holds a CR", () => {
    const store = wholeTable("a|b c|d");
    store.dispatch(DocumentActions.insert(byteOffset(3), "x"));
    const checkpoint = JSON.parse(JSON.stringify(save(store)));
    expect(atob(checkpoint.pieceTable.addBuffer)).toBe("x");
    checkpoint.pieceTable.addBuffer = btoa("\r");
    expect(failure(() => restoreTable(checkpoint)).message).toContain("text of a table holds a CR");
  });

  it("saves a table after a row that is not valid was not deleted", () => {
    const store = wholeTable("a|b c e|f");
    store.dispatch(DocumentActions.insert(byteOffset(4), "z"));
    expect(() => store.table.deleteRow(1)).toThrow(TableFormatError);
    store.table.deleteRow(2);
    expect(show(restoreTable(save(store)))).toBe("a|b zc");
  });

  it("checks all of its text with validateOnLoad: eager", () => {
    const eager = (checkpoint: unknown) => () =>
      createDocumentStoreFromCheckpoint(checkpoint, { table: { validateOnLoad: "eager" } });
    expect(failure(eager(save(wholeTable("a|b c")))).message).toContain("row 1 of the file");
    // Undo can bring back a row that is hidden now.
    const hidden = wholeTable("a|b c|d");
    hidden.table.deleteRow(1);
    const file = (text: string) => {
      const checkpoint = JSON.parse(JSON.stringify(save(hidden)));
      checkpoint.pieceTable.originalBuffer = btoa(toText(text));
      return checkpoint;
    };
    expect(eager(file("a|b c|d"))).not.toThrow();
    expect(failure(eager(file("a|b cxd"))).message).toContain("row 1 of the file");
    expect(failure(() => restoreTable(file("a|b c\rd"))).message).toContain("holds a CR");

    const store = chunkedTable();
    const bad = CHUNKS[0]!.map((byte) => (byte === 0x1f ? 0x78 : byte));
    store.dispatch(DocumentActions.loadChunk(0, bad));
    expect(failure(eager(save(store))).message).toContain("row 0 of chunk 0");

    const good = chunkedTable();
    load(good, 0);
    good.table.deleteColumn(1);
    expect(show(eager(save(good))())).toBe("a0");
  });

  it("reports events", () => {
    const store = wholeTable("a|b");
    const checkpoint = save(store);
    const restored = createDocumentStoreWithEventsFromCheckpoint(checkpoint, { table: {} });
    const changes: string[] = [];
    restored.addEventListener("table-change", (event) => {
      changes.push(...event.changes.map(({ type }) => type));
    });
    restored.table.insertColumn(0);
    expect(changes).toEqual(["column-insert"]);
  });

  it("can be saved as normalized until it has row or column operations", () => {
    const store = wholeTable("a|b c|d");
    store.table.setCell(0, 0, "xyz");
    const normalized = createCheckpoint(store.getEagerSnapshot(), { mode: "normalized" });
    const restored = restoreTable(normalized);
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a|b c|d");
    // The file now starts with "xyz", so "a" counts as edited.
    restored.table.deleteColumn(0);
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a|b c|d");
    store.table.insertRow(0);
    const { code } = failure(() =>
      createCheckpoint(store.getEagerSnapshot(), { mode: "normalized" }),
    );
    expect(code).toBe("TABLE_NORMALIZE");
  });
});

describe("a store without the table option", () => {
  it("rejects structural operations before replaying text history", () => {
    const store = wholeTable("a|b");
    store.table.insertColumn(0);
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    const checkpoint = save(store);
    const undo = vi.spyOn(history, "historyUndo");
    try {
      expect(failure(() => createDocumentStoreFromCheckpoint(checkpoint)).code).toBe(
        "TABLE_REQUIRED",
      );
      expect(undo).not.toHaveBeenCalled();
    } finally {
      undo.mockRestore();
      store.dispose();
    }
  });

  it("rejects the changes of a table", () => {
    const code = (store: ReconcilableDocumentStore) =>
      failure(() => createDocumentStoreFromCheckpoint(save(store))).code;
    const store = wholeTable("a|b");
    store.table.setCell(0, 0, "x");
    expect(code(store)).toBe("TABLE_REQUIRED");
    store.dispatch(DocumentActions.undo());
    expect(code(store)).toBe("TABLE_REQUIRED");
    store.dispatch(DocumentActions.historyClear());
    expect(show(createDocumentStoreFromCheckpoint(save(store)))).toBe("a|b");
    store.table.insertColumn(0);
    store.dispatch(DocumentActions.historyClear());
    expect(code(store)).toBe("TABLE_REQUIRED");
  });

  it("takes text and its history, with the selections", () => {
    const store = wholeTable("ab|cd ef|gh");
    const select = (offset: number) =>
      store.dispatch(
        DocumentActions.setSelection([{ anchor: byteOffset(offset), head: byteOffset(offset) }]),
      );
    select(7);
    store.dispatch(DocumentActions.insert(byteOffset(7), "xyz"));
    select(1);
    store.dispatch(DocumentActions.insert(byteOffset(1), "12"));
    store.dispatch(DocumentActions.insert(byteOffset(3), "3"));
    store.dispatch(DocumentActions.undo());
    const restored = createDocumentStoreFromCheckpoint(save(store), { reconcileMode: "none" });
    expect(restored.getSnapshot()).not.toHaveProperty("table");
    expect(restored).not.toHaveProperty("table");
    const steps: [DocumentAction, string, number][] = [
      [DocumentActions.redo(), "a123b|cd ef|gh".replace("ef", "exyzf"), 4],
      [DocumentActions.undo(), "a12b|cd exyzf|gh", 3],
      [DocumentActions.undo(), "ab|cd exyzf|gh", 1],
      [DocumentActions.undo(), "ab|cd ef|gh", 7],
      [DocumentActions.redo(), "ab|cd exyzf|gh", 10],
    ];
    for (const [action, text, caret] of steps) {
      store.dispatch(action);
      restored.dispatch(action);
      expect([show(restored), at(restored)]).toEqual([text, caret]);
      expect([show(store), at(store)]).toEqual([text, caret]);
    }
    // Text is free again.
    restored.dispatch(DocumentActions.insert(byteOffset(0), "\n"));
    expect(textOf(restored.getSnapshot())[0]).toBe("\n");
  });

  it("takes a table with chunks", () => {
    const store = chunkedTable();
    load(store, 0, 1);
    store.dispatch(DocumentActions.insert(byteOffset(7), "x"));
    const restored = createDocumentStoreFromCheckpoint(save(store));
    expect(restored.getSnapshot().pieceTable.rowAligned).toBe(false);
    load(restored, 2);
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a0|b0 a1|b1 a2|b2 a3|b3");
  });
});

describe("a caret next to a missing chunk", () => {
  const caret = (offset: number) =>
    DocumentActions.setSelection([{ anchor: byteOffset(offset), head: byteOffset(offset) }]);

  it("stays on its side when a table opens without the table option", () => {
    const store = chunkedTable();
    load(store, 0, 2);
    store.dispatch(caret(6));
    const checkpoint = save(store);
    for (const restored of [
      restoreTable(checkpoint),
      createDocumentStoreFromCheckpoint(checkpoint),
      createDocumentStoreFromCheckpoint(save(createDocumentStoreFromCheckpoint(checkpoint))),
    ]) {
      expect(at(restored)).toBe(6);
      load(restored, 1);
      expect(at(restored)).toBe(18);
    }
    const typed = createDocumentStoreFromCheckpoint(checkpoint);
    typed.dispatch(DocumentActions.insert(byteOffset(6), "x"));
    load(typed, 1);
    expect(show(typed)).toBe("a0|b0 a1|b1 a2|b2 xa3|b3");
  });

  it("stays on its side when another document opens as a table", () => {
    const store = createDocumentStore(CHUNK_CONFIG);
    store.dispatch(DocumentActions.declareChunkMetadata(METADATA));
    load(store, 0, 2);
    store.dispatch(caret(6));
    const checkpoint = save(store);
    for (const restored of [
      createDocumentStoreFromCheckpoint(checkpoint),
      restoreTable(checkpoint),
      restoreTable(save(restoreTable(checkpoint))),
    ]) {
      load(restored, 1);
      expect(at(restored)).toBe(6);
    }
  });
});

describe("a document that was not a table", () => {
  const plain = (content: string, config: DocumentStoreConfig = {}) =>
    createDocumentStore({ ...CONFIG, content, ...config } as DocumentStoreConfig);
  const chunked = (declare = true) => {
    const store = createDocumentStore(CHUNK_CONFIG);
    if (declare) store.dispatch(DocumentActions.declareChunkMetadata(METADATA));
    return store;
  };
  const problem = (store: ReconcilableDocumentStore) =>
    failure(() => restoreTable(save(store))).message;

  it("opens as one", () => {
    const store = plain(toText("a|b c|d"));
    store.dispatch(DocumentActions.insert(byteOffset(0), toText("new|row")));
    store.dispatch(DocumentActions.createAttention(byteOffset(8), byteOffset(9)));
    const restored = restoreTable(save(store));
    expect(query.getRowRef(restored.getSnapshot(), 0)).toEqual([0, 0]);
    expect(restored.getSnapshot().attention.attentions.size).toBe(1);
    restored.table.deleteColumn(0);
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("new|row a|b c|d");
    // The inserted row was text then, so undo cannot take it back now.
    expect(getUndoCount(restored.getSnapshot())).toBe(1);
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("new|row a|b c|d");
    expect(getUndoCount(restored.getSnapshot())).toBe(0);
  });

  it("undoes the text it typed inside cells", () => {
    const store = plain(toText("a|b"));
    store.dispatch(DocumentActions.insert(byteOffset(1), "xy"));
    const restored = restoreTable(save(store));
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("a|b");
  });

  it("opens empty", () => {
    expect(query.getColumnCount(restoreTable(save(plain(""))).getSnapshot())).toBe(0);
  });

  it("opens with chunks that nobody edited", () => {
    const store = chunked();
    load(store, 0, 1);
    const restored = restoreTable(save(store));
    restored.table.deleteColumn(0);
    load(restored, 2);
    expect(show(restored)).toBe("b0 b1 b2 b3");

    const undeclared = restoreTable(save(chunked(false)));
    undeclared.dispatch(DocumentActions.declareChunkMetadata(METADATA, 2));
    load(undeclared, 0);
    expect(show(undeclared)).toBe("a0|b0");
  });

  it("keeps a chunk that history points into", () => {
    const store = chunked();
    load(store, 0, 1);
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    store.dispatch(DocumentActions.undo());
    const pinned = save(store) as { history: { evictionPolicy: string } };
    const restored = restoreTable({
      ...pinned,
      history: { ...pinned.history, evictionPolicy: "pin" },
    });
    restored.dispatch(DocumentActions.evictChunk(0));
    expect(restored.getSnapshot().pieceTable.chunkMap.has(0)).toBe(true);
    restored.dispatch(DocumentActions.redo());
    expect(show(restored)).toBe("xa0|b0 a1|b1 a2|b2");
  });

  it("drops history of text between chunks that belongs to no row", () => {
    const store = chunked();
    load(store, 0, 2);
    store.dispatch(DocumentActions.setSelection([{ anchor: byteOffset(6), head: byteOffset(6) }]));
    store.dispatch(DocumentActions.insert(byteOffset(6), "x"));
    store.dispatch(DocumentActions.undo());
    const restored = restoreTable(save(store));
    expect(getRedoCount(restored.getSnapshot())).toBe(1);
    restored.dispatch(DocumentActions.redo());
    expect(show(restored)).toBe("a0|b0 a3|b3");
    expect(getRedoCount(restored.getSnapshot())).toBe(0);
    expect(query.getRowRef(restored.getSnapshot(), 1)).toEqual([2, 0]);
  });

  it("does not open when its text is not a table", () => {
    expect(problem(plain("a"))).toContain("does not end with LF");
    expect(problem(plain("a\r\n"))).toContain("holds a CR");
    expect(problem(plain("a\n", { normalizeInsertedLineEndings: true }))).toContain(
      "normalizeInsertedLineEndings",
    );
    expect(
      failure(() =>
        createDocumentStoreFromCheckpoint(save(plain(toText("a|b c"))), {
          table: { validateOnLoad: "eager" },
        }),
      ).message,
    ).toContain("row 1");
  });

  it("does not open when its chunks do not say where its rows are", () => {
    expect(problem(chunked())).toContain("needs a loaded chunk");
    const edited = chunked();
    load(edited, 0, 1);
    edited.dispatch(DocumentActions.insert(byteOffset(1), "x"));
    expect(problem(edited)).toContain("chunk 0 was edited");
    const beside = chunked();
    beside.dispatch(DocumentActions.insert(byteOffset(0), "x|y\n"));
    load(beside, 2);
    expect(problem(beside)).toContain("chunk 2 was edited");
    const early = chunked(false);
    early.dispatch(DocumentActions.insert(byteOffset(0), "x|y\n"));
    expect(problem(early)).toContain("text was added");
    const uncounted = createDocumentStore(CHUNK_CONFIG);
    uncounted.dispatch(
      DocumentActions.declareChunkMetadata(
        METADATA.map(({ chunkIndex, byteLength }) => ({ chunkIndex, byteLength })),
      ),
    );
    load(uncounted, 0);
    expect(problem(uncounted)).toContain("not a table");
    const partial = createDocumentStore(CHUNK_CONFIG);
    partial.dispatch(DocumentActions.declareChunkMetadata([METADATA[0]!]));
    load(partial, 0);
    expect(problem(partial)).toContain("every chunk declared");
    const loose = createDocumentStore({ ...CONFIG, chunked: true });
    expect(problem(loose)).toContain("requires totalFileSize");
  });

  it("does not open when chunks loaded that were never declared", () => {
    const store = chunked(false);
    load(store, 0);
    expect(problem(store)).toContain("every chunk declared");
    store.dispatch(DocumentActions.evictChunk(0));
    expect(store.getSnapshot().pieceTable.chunkMap.size).toBe(0);
    expect(problem(store)).toContain("every chunk declared");
  });
});

/** Random edits that a table does not always allow, on states a store can hold. */
describe("random tables that were not made as tables", { timeout: 30_000 }, () => {
  // Each run saves and restores the table many times.
  const runs = Math.ceil(RUNS / 4);
  const same = (actual: unknown, expected: unknown, what: string) => {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
  };
  /** Every row has a name that leads back to it. */
  const checkRows = (store: ReconcilableDocumentStore, what: string) => {
    const state = store.getSnapshot();
    const { resident } = query.getRowCount(state);
    same(textOf(state).split("\n").length - 1, resident, `${what}, rows`);
    for (let row = 0; row < resident; row++) {
      const ref = query.getRowRef(state, row);
      if (ref === null) throw new Error(`${what}: row ${row} has no name`);
      same((query.findRow(state, ref) as { row?: number }).row, row, `${what}, row ${row}`);
    }
  };
  type Table = ReturnType<typeof restoreTable>;
  const editTable = (store: Table, pick: (low: number, high: number) => number) => {
    const state = store.getSnapshot();
    const rows = query.getRowCount(state).resident;
    const columns = query.getColumnCount(state);
    const row = pick(0, Math.max(0, rows - 1));
    const kind = pick(0, 7);
    if (kind === 0) store.table.deleteRow(row, pick(1, 2));
    else if (kind === 1) store.table.insertRow(row, ["n"], { side: "after" });
    else if (kind === 2) store.table.insertColumn(pick(0, columns), { value: "v" });
    else if (kind === 3) store.table.deleteColumn(pick(0, columns - 1));
    else if (kind === 4) store.table.setCell(row, pick(0, columns - 1), ["", "s"][pick(0, 1)]!);
    else if (kind === 5) store.dispatch(DocumentActions.redo());
    else if (kind === 6) store.dispatch(DocumentActions.undo());
    else {
      const start = pick(0, state.pieceTable.totalLength);
      store.dispatch(DocumentActions.insert(byteOffset(start), "t"));
    }
  };
  /** Edit `store`. An edit that throws changes nothing, and every state can be saved. */
  const run = (opened: Table, pick: (low: number, high: number) => number, what: string) => {
    let store = opened;
    for (let step = 0; step < 15; step++) {
      const before = store.getSnapshot();
      try {
        editTable(store, pick);
      } catch (error) {
        if (!(error instanceof RangeError || error instanceof TableFormatError)) throw error;
        if (store.getSnapshot() !== before) throw new Error(`${what}: changed and threw`);
      }
      checkRows(store, `${what}, step ${step}`);
      const restored = restoreTable(save(store));
      same(show(restored), show(store), `${what}, step ${step}, restored`);
      if (step % 5 === 4) store = restored;
    }
    return store;
  };

  it("work with rows that are not valid", () => {
    for (let seed = FIRST; seed < FIRST + runs; seed++) {
      const rng = makeDeterministicRng(seed);
      const pick = (low: number, high: number) => randomInt(rng, low, high);
      const row = () => (rng() < 0.2 ? ["c", "a|b|c", "a|\u0010x"][pick(0, 2)]! : "a|b");
      const rows = ["a|b", ...Array.from({ length: pick(1, 5) }, row)].join(" ");
      const store = run(wholeTable(rows), pick, `seed ${seed}`);
      while (getUndoCount(store.getSnapshot()) > 0) store.dispatch(DocumentActions.undo());
      same(show(store), toText(rows).replaceAll(US, "|").replaceAll("\n", " ").trimEnd(), "undone");
    }
  });

  it("work with history from before, whatever is loaded", () => {
    let opened = 0;
    for (let seed = FIRST; seed < FIRST + runs; seed++) {
      const rng = makeDeterministicRng(seed);
      const pick = (low: number, high: number) => randomInt(rng, low, high);
      const plain = createDocumentStore(CHUNK_CONFIG);
      plain.dispatch(DocumentActions.declareChunkMetadata(METADATA));
      load(plain, pick(0, 2));
      for (let i = 0; i < 8; i++) {
        const state = plain.getSnapshot();
        const end = state.pieceTable.totalLength;
        const at = byteOffset(rng() < 0.5 ? 6 * pick(0, Math.floor(end / 6)) : pick(0, end));
        const kind = pick(0, 4);
        if (kind === 0) load(plain, pick(0, 2));
        else if (kind === 1) plain.dispatch(DocumentActions.undo());
        else if (kind === 2)
          plain.dispatch(DocumentActions.setSelection([{ anchor: at, head: at }]));
        else if (kind === 3 && at < end) {
          plain.dispatch(DocumentActions.delete(at, byteOffset(at + 1)));
        } else plain.dispatch(DocumentActions.insert(at, ["x", "|", "\n"][pick(0, 2)]!));
      }
      while (getUndoCount(plain.getSnapshot()) > 0) plain.dispatch(DocumentActions.undo());
      let restored: Table;
      try {
        restored = restoreTable(save(plain));
      } catch (error) {
        // Undoing a delete leaves the chunk edited.
        if (error instanceof CheckpointError && /was edited/.test(error.message)) continue;
        throw error;
      }
      opened++;
      run(restored, pick, `seed ${seed}`);
    }
    expect(opened).toBeGreaterThan(runs / 4);
  });
});

type Draft = { [key: string]: any } & any[];

describe("a checkpoint that was changed by hand", () => {
  /** Column 0 is deleted, a row is inserted and deleted, and cells were edited. */
  const example = () => {
    const store = chunkedTable();
    load(store, 0, 1);
    store.table.setCell(0, 0, "edited");
    store.table.deleteColumn(0);
    store.table.insertColumn(1, { value: "v" });
    store.table.insertRows(1, [["r", "s"]]);
    store.table.setCell(1, 0, "t");
    store.table.deleteRow(1);
    store.table.deleteRow(2);
    store.dispatch(DocumentActions.undo());
    store.dispatch(DocumentActions.insert(byteOffset(1), "typed"));
    return save(store);
  };

  it("restores as it is", () => {
    const { table } = example();
    expect(table!.operations.map(([, reverted]) => reverted)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(show(restoreTable(example()))).toBe("btyped0|v b1|v b2|v");
  });

  const table = (change: (table: Draft) => void) => (draft: Draft) => change(draft.table);
  it.each<[string, (draft: Draft) => void, RegExp]>([
    ["table is not an object", (d) => (d.table = 1), /table must be an object/],
    ["no columns", table((t) => (t.fileColumns = null)), /table\.columns has 2 columns/],
    ["other columns", table((t) => (t.fileColumns = 3)), /table\.columns has 2 columns/],
    ["bad name", table((t) => (t.operations[0][0] = "a\n")), /not a name/],
    ["empty name", table((t) => (t.operations[0][0] = "")), /not a name/],
    ["same name", table((t) => (t.operations[1] = t.operations[0])), /repeats operation/],
    ["unused", table((t) => t.operations.push(["z", false])), /changes no row or column/],
    ["unknown", table((t) => (t.columns[0][2] = ["z"])), /unknown operation/],
    [
      "two kinds",
      table((t) => (t.columns[0][2] = [t.operations[2][0]])),
      /deletes columns with operation .*, which inserts|inserts rows with operation/,
    ],
    ["deleted twice", table((t) => t.columns[0][2].push(t.columns[0][2][0])), /repeats an/],
    ["column order", table((t) => t.columns.reverse()), /is not column 0 of the file/],
    ["file value", table((t) => (t.columns[0][1] = "x")), /is not column 0 of the file/],
    ["cell text", table((t) => (t.columns.at(-1)[1] = "a\nb")), /not the text of a cell/],
    ["column surrogate", table((t) => (t.columns.at(-1)[1] = "\ud800")), /not the text of a cell/],
    ["hidden surrogate", table((t) => (t.hidden[0][2][0][2] = "\udc00")), /not the text of a cell/],
    [
      "hidden row surrogate",
      table((t) => (t.hidden.find((b: Draft) => b[1].length)[1][0][2] += "\ud800")),
      /not the text of a row/,
    ],
    [
      "undo surrogate",
      (d) => (d.history.undo[0].changes[0][3] = "\ud800"),
      /not the text of a cell/,
    ],
    [
      "redo value surrogate",
      (d) => (d.history.undo[0].changes[0][4] = "\udc00"),
      /not the text of a cell/,
    ],
    ["column number", table((t) => (t.columns.at(-1)[0][1] = 1)), /out of order/],
    ["chunk twice", table((t) => t.chunkColumns.push(t.chunkColumns[0])), /repeats chunk/],
    ["chunk missing", table((t) => (t.chunkColumns[0][0] = 2)), /not loaded|disagree|covers/],
    ["no chunk columns", table((t) => (t.chunkColumns[0][1] = [])), /one or more columns/],
    ["chunk column twice", table((t) => (t.chunkColumns[0][1] = [1, 1])), /each once/],
    ["chunk extra", table((t) => t.chunkColumns.push([2, [1]])), /chunk that is not loaded/],
    ["chunk columns", table((t) => (t.chunkColumns[0][1] = [7])), /not a column of the table/],
    ["block order", table((t) => t.blocks.push(t.blocks[0])), /out of order, or past/],
    ["block past", table((t) => (t.blocks.at(-1)[0] = 9)), /out of order, or past/],
    ["fewer rows", table((t) => t.blocks[0][1].pop()), /rows of the file/],
    ["no rows", table((t) => (t.blocks[0][1][0][1] = 0)), /at least 1/],
    ["hidden twice", table((t) => t.hidden.push(t.hidden[0])), /repeats block/],
    ["hidden block", table((t) => (t.hidden[0][0] = 2)), /is not a row of block 2/],
    ["hidden cell twice", table((t) => t.hidden[0][2].push(t.hidden[0][2][0])), /listed twice/],
    ["hidden cell shown", table((t) => (t.hidden[0][2][0][1] = 1)), /is not hidden/],
    ["hidden cell unknown", table((t) => (t.hidden[0][2][0][1] = 9)), /is not hidden/],
    ["undeclared", (d) => (d.pieceTable.chunkMetadata = []), /./],
    ["uncounted", (d) => d.pieceTable.chunkMetadata[1].pop(), /number of rows/],
    [
      "uncounted and not loaded",
      (d) => {
        d.pieceTable.chunkMetadata[2].pop();
        d.lineIndex.unloadedLineCounts = [];
      },
      /number of rows/,
    ],
    [
      "impossible unloaded row width",
      (d) => {
        d.pieceTable.chunkMetadata[2][2] = 4;
        d.lineIndex.unloadedLineCounts = [[2, 4]];
      },
      /chunk 2.*cannot fit/,
    ],
    ["row count", (d) => (d.pieceTable.chunkMetadata[1][2] = 1), /has 2 rows, but 1/],
    ["history name", (d) => (d.history.undo[1].changes[0][1] = "z"), /operation z/],
    ["history cell", (d) => (d.history.undo[0].changes[0][1] = [9, 9]), /does not have/],
    ["history column", (d) => (d.history.undo[0].changes[0][2] = 9), /does not have/],
    ["history deltas", (d) => (d.history.undo[0].changes[0][5] = [[5, 1]]), /ascending keys/],
    ["history order", (d) => d.history.undo.push(d.history.undo[1]), /is not there to replay/],
    ["history stack", (d) => (d.history.redo = [d.history.undo[1]]), /is not there to replay/],
    ["typed before", (d) => (d.history.undo.at(-1).changes[0][1] = -50), /outside the text/],
    ["typed position", (d) => (d.history.undo.at(-1).changes[0][1] = 90), /outside the text/],
    [
      "selected row",
      (d) => (d.history.undo[0].selectionBefore.cells[0][0] = [[9, 9], 0, 0]),
      /does not have/,
    ],
    ["no selection", (d) => (d.history.undo[0].selectionBefore.cells = []), /none of 0/],
  ])("does not restore: %s", (_, change, message) => {
    const draft = example() as unknown as Draft;
    change(draft);
    expect(failure(() => restoreTable(draft)).message).toMatch(message);
  });

  it("does not restore a hidden row that has other cells than its columns", () => {
    const store = wholeTable("a|b c|d");
    store.table.setCell(0, 0, "x");
    store.table.deleteRow(0);
    const draft = save(store) as unknown as Draft;
    draft.table.hidden[0][1][0][2] = "x";
    expect(failure(() => restoreTable(draft)).message).toContain("not the text of a row");
    const twice = save(store) as unknown as Draft;
    twice.table.hidden[0][1].push(twice.table.hidden[0][1][0]);
    expect(failure(() => restoreTable(twice)).message).toContain("listed twice");
    const cells = save(store) as unknown as Draft;
    cells.table.fileColumns = 1;
    cells.table.columns.pop();
    cells.table.hidden = [];
    expect(failure(() => restoreTable(cells)).message).toContain("cells in the first row");
    const lines = save(store) as unknown as Draft;
    lines.table.blocks = [];
    lines.table.operations = [];
    lines.table.hidden = [];
    expect(failure(() => restoreTable(lines)).message).toContain("does not have 2 rows");
  });

  it("does not restore rows of the file that are out of order", () => {
    const store = wholeTable("a b c");
    store.table.deleteRow(1);
    const draft = save(store) as unknown as Draft;
    draft.table.blocks[0][1].reverse();
    expect(failure(() => restoreTable(draft)).message).toContain("among the rows of the file");
  });

  it("does not restore rows in another block than their text", () => {
    const store = chunkedTable();
    load(store, 0, 1);
    store.table.insertRows(0, [["r"], ["s"]], { side: "after" });
    const keyed = save(store) as unknown as Draft;
    keyed.pieceTable.pieces.find((piece: Draft) => piece[1] === "a")[4] = -1;
    expect(failure(() => restoreTable(keyed)).message).toContain("the text before chunk 1");

    const split = save(store) as unknown as Draft;
    const inserted = split.table.blocks[0][1].shift();
    const [[id]] = inserted;
    split.table.blocks[0][1].unshift([[id, 0], 1, []]);
    split.table.blocks.push([
      2,
      [
        [[id, 1], 1, []],
        [[2, 0], 1, []],
      ],
    ]);
    expect(failure(() => restoreTable(split)).message).toContain(`among the rows of ${id}`);
  });

  it("does not restore rows between those of a chunk that is not loaded", () => {
    const store = chunkedTable();
    load(store, 0, 1);
    store.table.insertRows(1, [["r"]], { side: "after" });
    store.dispatch(DocumentActions.undo());
    const draft = save(store) as unknown as Draft;
    const { pieceTable, lineIndex } = draft;
    pieceTable.chunks.pop();
    pieceTable.pieces = pieceTable.pieces.filter((piece: Draft) => piece[4] !== 1);
    pieceTable.totalLength = CHUNKS[0]!.length;
    lineIndex.lines.splice(1, 2);
    lineIndex.unloadedLineCounts.unshift([1, 2]);
    draft.selection.ranges = [[0, 0]];
    expect(failure(() => restoreTable(draft)).message).toContain("chunk 1 holds changes");
  });

  it("does not restore text after the last row", () => {
    const text = createDocumentStore({ ...CONFIG, content: `a${US}b\nx` });
    const draft = { ...save(text), table: save(wholeTable("a|b")).table };
    expect(failure(() => restoreTable(draft)).message).toContain("does not have 1 rows");
  });

  it("does not take a table without chunks declared that has loaded some", () => {
    const draft = save(createDocumentStore({ ...CHUNK_CONFIG, table: {} })) as unknown as Draft;
    draft.pieceTable.loadedChunks = [0];
    draft.pieceTable.nextExpectedChunk = 1;
    expect(failure(() => restoreTable(draft)).message).toContain("together with its chunks");
  });

  it("drops history that would leave no columns", () => {
    const store = wholeTable("a b");
    store.table.insertColumn(0);
    store.table.deleteColumn(1);
    const draft = save(store) as unknown as Draft;
    draft.history.undo.reverse();
    const restored = restoreTable(draft);
    const before = show(restored);
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe(before);
    expect(getUndoCount(restored.getSnapshot())).toBe(0);
  });

  it("drops typed text that is not in one cell", () => {
    const store = wholeTable("a|b");
    store.dispatch(DocumentActions.insert(byteOffset(1), "x"));
    const draft = save(store) as unknown as Draft;
    draft.history.undo[0].changes[0][1] = 2;
    const restored = restoreTable(draft);
    restored.dispatch(DocumentActions.undo());
    expect(show(restored)).toBe("ax|b");
    expect(getUndoCount(restored.getSnapshot())).toBe(0);
    const text = createDocumentStoreFromCheckpoint(draft);
    expect(getUndoCount(text.getSnapshot())).toBe(0);
  });

  it("does not take logical history without the record of the table", () => {
    const draft = example() as unknown as Draft;
    delete draft.table;
    expect(() => restoreCheckpoint(draft)).toThrow(CheckpointError);
  });

  it("counts the bytes that inserted columns add to a chunk", () => {
    const store = chunkedTable();
    load(store, 0, 1);
    store.table.insertColumn(0, { value: "x".repeat(1000) });
    const checkpoint = save(store);
    const restore = (maxBufferBytes: number) => () =>
      restoreCheckpoint(checkpoint, { maxBufferBytes });
    // Each chunk fits below 2,500 bytes, but not both.
    expect(failure(restore(2500)).code).toBe("RESOURCE_LIMIT");
    expect(restore(4000)).not.toThrow();
  });

  // Any other error, or a state that breaks later, is a bug.
  it("restores to a table that works, or throws a CheckpointError", () => {
    const values = [0, 1, 2, -1, 1e15, "", "x", "a\nb", US, null, [], [0, 0], {}, true];
    const config: DocumentStoreRestoreConfig & { readonly table: object } = {
      reconcileMode: "none",
      table: {},
      logger: { warn: () => {}, error: () => {} },
    };
    const text = JSON.stringify(example());
    let restoredCount = 0;
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
      const rng = makeDeterministicRng(seed);
      const pick = <T>(list: readonly T[]): T => list[randomInt(rng, 0, list.length - 1)]!;
      const draft = JSON.parse(text) as Draft;
      let node: Draft = rng() < 0.7 ? draft.table : draft.history;
      let key = pick(Object.keys(node));
      while (typeof node[key] === "object" && node[key] !== null && rng() < 0.85) {
        const keys = Object.keys(node[key]);
        if (keys.length === 0) break;
        node = node[key];
        key = pick(keys);
      }
      const kind = rng();
      if (Array.isArray(node) && kind < 0.2) node.splice(Number(key), 1);
      else if (Array.isArray(node) && kind < 0.4) node.push(node[Number(key)]);
      else node[key] = pick(values);
      let store;
      try {
        store = createDocumentStoreFromCheckpoint(draft, config, { maxLines: 100 });
      } catch (error) {
        if (error instanceof CheckpointError) continue;
        throw new Error(`seed ${seed}`, { cause: error });
      }
      restoredCount++;
      try {
        load(store, 2);
        while (getUndoCount(store.getSnapshot()) > 0) store.dispatch(DocumentActions.undo());
        while (getRedoCount(store.getSnapshot()) > 0) store.dispatch(DocumentActions.redo());
        const state = store.getSnapshot();
        const { resident } = query.getRowCount(state);
        for (let row = 0; row < resident; row++) {
          for (let col = 0; col < query.getColumnCount(state); col++) {
            query.getCellText(state, row, col);
          }
        }
        save(store);
      } catch (error) {
        throw new Error(`seed ${seed} after the restore`, { cause: error });
      }
    }
    expect(restoredCount).toBeGreaterThan(0);
  });
});
