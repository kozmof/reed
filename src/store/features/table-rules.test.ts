/**
 * Test stores that edit a table: what they accept, and where text goes when chunks
 * are missing.
 */

import { describe, expect, it, vi } from "vitest";
import { store as storeApi } from "../../api/store.js";
import { query } from "../../api/query.js";
import { validateAction, type DocumentAction } from "../../types/actions.js";
import { byteLength, byteOffset } from "../../types/branded.js";
import type { DocumentStoreConfig } from "../../types/state.js";
import { TableFormatError } from "../core/cell-format.js";
import * as pieces from "../core/piece-table.js";
import { getValue } from "../core/piece-table.js";
import { deserializeAction, DocumentActions, serializeAction } from "./actions.js";
import { assertCellEdit } from "./table-rules.js";
import { documentReducer } from "./reducer.js";
import { createStreamingDocumentLoader } from "./streaming-loader.js";
import { createDocumentStore } from "./store.js";

const encode = (text: string) => new TextEncoder().encode(text);
/** Write a table with "|" for US and "~" for DLE. */
const table = (text: string) => text.replaceAll("|", "\u001f").replaceAll("~", "\u0010");
const show = (text: string) => text.replaceAll("\u001f", "|").replaceAll("\u0010", "~");
const at = byteOffset;

const open = (text: string, config: DocumentStoreConfig["table"] = {}) =>
  createDocumentStore({ content: table(text), table: config, reconcileMode: "none" });

/** A store for the rows in `chunks`, and the warnings it gives. */
function openChunks(
  chunks: readonly string[],
  columns = 2,
  config: DocumentStoreConfig["table"] = {},
) {
  const warnings: string[] = [];
  const data = chunks.map((chunk) => encode(table(chunk)));
  const store = createDocumentStore({
    chunked: true,
    table: config,
    totalFileSize: data.reduce((sum, { length }) => sum + length, 0),
    reconcileMode: "none",
    logger: { warn: (message: string) => warnings.push(message), error: () => {} },
  });
  const metadata = data.map(({ length }, chunkIndex) => ({
    chunkIndex,
    byteLength: length,
    lineCount: chunks[chunkIndex]!.split("\n").length - 1,
  }));
  store.dispatch(DocumentActions.declareChunkMetadata(metadata, columns));
  return {
    store,
    warnings,
    data,
    metadata,
    load: (index: number) => store.dispatch(DocumentActions.loadChunk(index, data[index]!)),
    text: () => show(getValue(store.getSnapshot().pieceTable)),
  };
}

describe("creating a table store", () => {
  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 32])("rejects maxColumns %s", (maxColumns) => {
    expect(() => open("", { maxColumns })).toThrow(/table.maxColumns/);
  });

  it("checks the width before creating columns from text or a chunk declaration", () => {
    expect(() => open("a|b\n", { maxColumns: 1 })).toThrow(/maxColumns/);
    const rejected = openChunks(["a|b\n"], 2, { maxColumns: 1 });
    expect(rejected.warnings[0]).toMatch(/maxColumns/);
    expect(rejected.store.getSnapshot().pieceTable.chunkMetadata.size).toBe(0);
    expect(rejected.store.getSnapshot().table?.fileColumns).toBeNull();
    const accepted = openChunks(["a|b\n"], 2, { maxColumns: 2 });
    expect(query.getColumnCount(accepted.store.getSnapshot())).toBe(2);
    expect(() => accepted.store.table.insertColumn(0)).toThrow(/maxColumns/);
  });

  it("bounds column insertion by default", () => {
    const store = open("a\n");
    const before = store.getSnapshot();
    expect(() => store.table.insertColumn(0, { count: 65_536 })).toThrow(/maxColumns/);
    expect(store.getSnapshot()).toBe(before);
  });

  it("counts hidden columns and checks each insertion in a batch before publishing", () => {
    const store = open("a\n", { maxColumns: 3 });
    const before = store.getSnapshot();
    const action = DocumentActions.applyTableChanges([
      { type: "column-insert", id: "a", before: null, count: 1 },
      { type: "column-insert", id: "b", before: null, count: 2 },
    ]);
    expect(() => documentReducer(before, action)).toThrow(/maxColumns/);
    expect(() => storeApi.dispatchValidated(store, action)).toThrow(/maxColumns/);
    expect(store.getSnapshot()).toBe(before);
    store.table.insertColumn(0, { count: 2 });
    store.table.deleteColumn(0);
    expect(() => store.table.insertColumn(0)).toThrow(/maxColumns/);
    store.dispatch(DocumentActions.undo());
    expect(query.getColumnCount(store.getSnapshot())).toBe(3);
  });

  it("keeps a record only in the state of a table", () => {
    const plain = createDocumentStore({ content: "a\n" });
    expect("table" in plain).toBe(false);
    expect("table" in plain.getSnapshot()).toBe(false);
    expect(open("a|b\nc|d\n").getSnapshot().table).toMatchObject({ fileColumns: 2, fileRows: 2 });
    expect(open("").getSnapshot().table).toMatchObject({ fileColumns: 0, fileRows: 0 });
  });

  it.each([
    [{ content: "a" }, TableFormatError],
    [{ content: "a\rb\nc\n" }, /cannot hold a CR/],
    [{ normalizeInsertedLineEndings: true }, /cannot be combined/],
    [{ chunked: true }, /requires totalFileSize/],
    [{ table: { validateOnLoad: "never" } }, /'lazy' or 'eager'/],
    [{ table: 1 }, TypeError],
  ])("rejects %o", (config, error) => {
    expect(() => createDocumentStore({ table: {}, ...config } as DocumentStoreConfig)).toThrow(
      error,
    );
  });

  it("checks the content at once only with validateOnLoad: eager", () => {
    for (const [text, problem] of [
      ["a|b\nc\n", "row 1 is not valid: it has 1 cells in a table of 2 columns"],
      ["a\n~x\n", "row 1 is not valid: it holds an unknown escape"],
      ["~\n", "row 0 is not valid: it holds an unknown escape"],
    ] as const) {
      expect(() => open(text, { validateOnLoad: "eager" })).toThrow(problem);
      const store = open(text);
      expect(() => {
        for (let row = 0; row < 2; row++) query.getCellCount(store.getSnapshot(), row);
      }).toThrow(problem);
    }
    expect(() => open("a|~~~n~~x\n", { validateOnLoad: "eager" })).not.toThrow();
  });
});

describe("text edits of a table", () => {
  const text = "a|b~~\n|~n\n";
  const cases: readonly (readonly [string, DocumentAction, string | null])[] = [
    ["typing in a cell", DocumentActions.insert(at(1), "x"), "ax|b~~\n|~n\n"],
    ["typing in an empty cell", DocumentActions.insert(at(6), "x"), "a|b~~\nx|~n\n"],
    ["typing before an escape", DocumentActions.insert(at(3), "x"), "a|bx~~\n|~n\n"],
    ["typing after an escape", DocumentActions.insert(at(5), "x"), "a|b~~x\n|~n\n"],
    ["replacing an escape", DocumentActions.replace(at(3), at(5), "x"), "a|bx\n|~n\n"],
    ["a line break", DocumentActions.insert(at(1), "\n"), null],
    ["a CR", DocumentActions.replace(at(0), at(1), "\r"), null],
    ["a delimiter", DocumentActions.insert(at(1), "\u001f"), null],
    ["an escape", DocumentActions.insert(at(1), "\u0010n"), null],
    ["typing inside an escape", DocumentActions.insert(at(4), "x"), null],
    ["deleting half an escape", DocumentActions.delete(at(3), at(4)), null],
    ["deleting a delimiter", DocumentActions.delete(at(1), at(2)), null],
    ["replacing across a line break", DocumentActions.replace(at(4), at(6), ""), null],
    ["typing after the last row", DocumentActions.insert(at(10), "x"), null],
    [
      "one bad edit of several",
      DocumentActions.applyEdits([
        { start: at(0), end: at(1), text: "x" },
        { start: at(1), end: at(2), text: "" },
      ]),
      null,
    ],
    [
      "remote text with an escape",
      DocumentActions.applyRemote([{ type: "insert", start: at(1), text: "\u0010n" }]),
      "a~n|b~~\n|~n\n",
    ],
    [
      "remote text with a broken escape",
      DocumentActions.applyRemote([{ type: "insert", start: at(1), text: "\u0010" }]),
      null,
    ],
    [
      "a remote change that joins rows",
      DocumentActions.applyRemote([
        { type: "insert", start: at(1), text: "x" },
        { type: "delete", start: at(6), length: byteLength(1) },
      ]),
      null,
    ],
  ];

  it.each(cases)("%s", (_, action, expected) => {
    const store = open(text);
    const before = store.getSnapshot();
    if (expected === null) {
      expect(() => store.dispatch(action)).toThrow(RangeError);
      expect(store.getSnapshot()).toBe(before);
    } else {
      store.dispatch(action);
      expect(show(getValue(store.getSnapshot().pieceTable))).toBe(expected);
    }
  });

  it("checks long escape runs across pieces without a lookup per byte", () => {
    const run = "~".repeat(8194);
    const store = open("x" + run + "\n");
    store.dispatch(
      DocumentActions.applyRemote([{ type: "insert", start: at(1), text: table("~~") }]),
    );
    const state = store.getSnapshot();
    const end = state.pieceTable.totalLength - 1;
    const reads = vi.spyOn(pieces, "getRawByte");
    try {
      expect(() => assertCellEdit(state, end, end, "y")).not.toThrow();
      expect(() => assertCellEdit(state, end - 1, end - 1, "y")).toThrow(/inside an escape/);
      expect(reads.mock.calls.length).toBeLessThan(10);
    } finally {
      reads.mockRestore();
      store.dispose();
    }
  });

  it("scans a shared escape prefix once for a batch and still rejects a split pair", () => {
    const store = open("~".repeat(8192) + "\n");
    const before = store.getSnapshot();
    const edits = Array.from({ length: 128 }, (_, i) => {
      const start = at(4096 + i * 2);
      return { start, end: start, text: "x" };
    });
    edits.push({ start: at(4351), end: at(4351), text: "y" });
    const reads = vi.spyOn(pieces, "getBytes");
    try {
      expect(() => store.dispatch(DocumentActions.applyEdits(edits))).toThrow(/4351.*escape/);
      const scanned = reads.mock.calls.reduce((sum, [, from, to]) => sum + to - from, 0);
      expect(scanned).toBeLessThanOrEqual(4351);
      expect(store.getSnapshot()).toBe(before);
    } finally {
      reads.mockRestore();
      store.dispose();
    }
  });

  it("keeps only the unchanged escape prefix as remote edits move in either direction", () => {
    const store = open("~~a~~~~~~\n");
    const before = store.getSnapshot();
    const changes = [
      { type: "insert", start: at(9), text: "x" },
      { type: "insert", start: at(5), text: "y" },
      { type: "delete", start: at(2), length: byteLength(1) },
    ] as const;
    expect(() =>
      store.dispatch(
        DocumentActions.applyRemote([...changes, { type: "insert", start: at(6), text: "z" }]),
      ),
    ).toThrow(/6.*escape/);
    expect(store.getSnapshot()).toBe(before);
    store.dispatch(DocumentActions.applyRemote(changes));
    expect(show(getValue(store.getSnapshot().pieceTable))).toBe("~~~~y~~~~x\n");
    store.dispose();
  });

  it("checks deletion across pieces without copying the range", () => {
    const store = open("a~~|b\n" + "x".repeat(100_000) + "|c\n");
    store.dispatch(
      DocumentActions.applyRemote([{ type: "insert", start: at(1), text: table("~~") }]),
    );
    const state = store.getSnapshot();
    const reads = vi.spyOn(pieces, "getBytes");
    try {
      expect(() => assertCellEdit(state, 0, 5, "")).not.toThrow();
      expect(() => assertCellEdit(state, 0, 4, "")).toThrow(/4.*escape/);
      expect(() => assertCellEdit(state, 0, state.pieceTable.totalLength, "")).toThrow(
        /past one cell/,
      );
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      store.dispose();
    }
  });

  it("rejects typing into an empty table", () => {
    expect(() => open("").dispatch(DocumentActions.insert(at(0), "x"))).toThrow(RangeError);
  });
});

it("copies only the declared fields of table edits, even with cyclic metadata", () => {
  const store = open("a|b\n");
  const metadata: Record<string, unknown> = {};
  metadata.self = metadata;
  const cell = { type: "cell-set", row: [0, 0], column: 0, value: "new" } as const;
  const changes = [{ ...cell, metadata }];
  storeApi.dispatchValidated(store, { type: "APPLY_TABLE_CHANGES", changes });
  expect(query.getCellText(store.getSnapshot(), 0, 0)).toBe("new");
  expect(DocumentActions.applyTableChanges(changes).changes).toStrictEqual([cell]);
});

it("ignores history preconditions on ordinary cell assignments", () => {
  const store = open("a|b\n");
  const cell = {
    type: "cell-set",
    row: [0, 0],
    column: 0,
    value: "new",
    expected: "stale",
  } as const;
  const action = { type: "APPLY_TABLE_CHANGES", changes: [cell] } as const;
  storeApi.dispatchValidated(store, action);
  expect(query.getCellText(store.getSnapshot(), 0, 0)).toBe("new");
  store.dispatch(DocumentActions.undo());
  expect(query.getCellText(store.getSnapshot(), 0, 0)).toBe("a");
  store.dispatch(action);
  expect(query.getCellText(store.getSnapshot(), 0, 0)).toBe("new");
});

describe("chunks of a table", () => {
  const chunks = ["a0|b0\n", "a1|b1\na2|b2\n", "a3|b3\n"];

  it("has its columns before any row loads", () => {
    const { store } = openChunks(chunks);
    expect(query.getColumnCount(store.getSnapshot())).toBe(2);
    expect(query.getRowCount(store.getSnapshot())).toEqual({ resident: 0, total: 4 });
  });

  it("rejects impossible row widths before committing metadata and accepts the exact minimum", () => {
    const warnings: string[] = [];
    const store = createDocumentStore({
      chunked: true,
      table: {},
      totalFileSize: 6,
      logger: { warn: (message) => warnings.push(message), error: () => {} },
    });
    const before = store.getSnapshot();
    const metadata = [{ chunkIndex: 0, byteLength: 6, lineCount: 2 }];
    const source = { loadChunk: async () => encode(table("||\n||\n")) };
    expect(() => createStreamingDocumentLoader(store, source, metadata, { columns: 4 })).toThrow(
      /chunk 0.*cannot fit/,
    );
    store.dispatch(DocumentActions.declareChunkMetadata(metadata, 4));
    expect(warnings[0]).toMatch(/chunk 0.*cannot fit/);
    expect(store.getSnapshot()).toBe(before);
    store.dispatch(DocumentActions.declareChunkMetadata(metadata, 3));
    store.dispatch(DocumentActions.loadChunk(0, encode(table("||\n||\n"))));
    expect(query.getRowCount(store.getSnapshot())).toEqual({ resident: 2, total: 2 });
  });

  it("needs a whole declaration first", () => {
    const { data, metadata } = openChunks(chunks);
    const declare = (entries: typeof metadata, columns?: number) => {
      const warnings: string[] = [];
      const store = createDocumentStore({
        chunked: true,
        table: {},
        totalFileSize: 24,
        logger: { warn: (message: string) => warnings.push(message), error: () => {} },
      });
      store.dispatch(DocumentActions.declareChunkMetadata(entries, columns));
      store.dispatch(DocumentActions.loadChunk(0, data[0]!));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(0);
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toContain("needs all of its chunks declared first");
      return warnings[0];
    };
    expect(declare(metadata)).toContain("needs its number of columns");
    expect(declare(metadata, 0)).toContain("columns must be a positive integer");
    expect(declare(metadata.slice(1), 2)).toContain("every chunk declared at once");
    for (const lineCount of [undefined, 0]) {
      const entries = [metadata[0]!, { ...metadata[1]!, lineCount: lineCount! }, metadata[2]!];
      expect(declare(entries, 2)).toContain("chunk 1 of a table needs its number of rows");
    }
  });

  it("opens an empty file", () => {
    const { store, warnings } = openChunks([], 0);
    const whole = open("");
    const check = () => {
      const [state, expected] = [store.getSnapshot(), whole.getSnapshot()];
      expect(getValue(state.pieceTable)).toBe(getValue(expected.pieceTable));
      expect(query.getRowCount(state)).toEqual(query.getRowCount(expected));
      expect(query.getColumnCount(state)).toBe(query.getColumnCount(expected));
    };
    check();
    expect(store.getSnapshot().pieceTable.chunkOffsets).toEqual([0]);
    expect(query.toFileLine(store.getSnapshot(), 0)).toEqual(
      query.toFileLine(whole.getSnapshot(), 0),
    );
    for (const { table: api } of [store, whole]) {
      api.insertColumn(0, { count: 2, value: "v" });
      api.insertRow(0, ["a"]);
      api.insertRow(0, ["b"], { side: "after" });
      api.setCell(1, 1, "x");
      api.deleteRow(0);
    }
    check();
    expect(show(getValue(store.getSnapshot().pieceTable))).toBe("b|x\n");
    for (let i = 0; i < 5; i++) {
      for (const { dispatch } of [store, whole]) dispatch(DocumentActions.undo());
      check();
    }
    expect(store.getSnapshot().pieceTable.totalLength).toBe(0);
    expect(warnings).toEqual([]);
    // The file has no chunks and no columns, whatever is declared later.
    store.dispatch(DocumentActions.loadChunk(0, encode("a\n")));
    expect(warnings.pop()).toContain("chunk 0");
    store.dispatch(
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 2, lineCount: 1 }], 1),
    );
    expect(warnings.pop()).toContain("out of range for 0 chunks");
    store.dispatch(DocumentActions.declareChunkMetadata([], 1));
    expect(warnings.pop()).toContain("already declared with 0 columns");
    expect(store.getSnapshot().pieceTable.totalLength).toBe(0);
  });

  it("opens an empty file with a loader", () => {
    const { store, warnings } = openChunks([], 0);
    const loadChunk = () => Promise.reject(new Error("there is no chunk"));
    createStreamingDocumentLoader(store, { loadChunk }, [], { columns: 0 }).dispose();
    expect(warnings).toEqual([]);
  });

  it("takes 0 columns only without chunks", () => {
    const action = DocumentActions.declareChunkMetadata([], 0);
    expect(validateAction(action)).toEqual({ valid: true, errors: [] });
    expect(deserializeAction(serializeAction(action))).toEqual(action);
    const chunk = { chunkIndex: 0, byteLength: 2, lineCount: 1 };
    expect(validateAction({ ...action, metadata: [chunk] }).valid).toBe(false);
  });

  it("does not change its columns", () => {
    const { store, warnings, metadata } = openChunks(chunks);
    store.dispatch(DocumentActions.declareChunkMetadata(metadata, 2));
    expect(warnings).toEqual([]);
    store.dispatch(DocumentActions.declareChunkMetadata(metadata, 3));
    expect(warnings[0]).toContain("already declared with 2 columns");
    expect(query.getColumnCount(store.getSnapshot())).toBe(2);
  });

  it("rejects a chunk that does not hold the declared rows", () => {
    const { store, warnings } = openChunks(chunks);
    const load = (index: number, text: string) => {
      store.dispatch(DocumentActions.loadChunk(index, encode(table(text))));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(0);
      return warnings.pop();
    };
    expect(load(0, "a0|b01")).toContain("chunk 0 does not end with LF");
    expect(load(1, "a1|b1xa2|b2\n")).toContain("chunk 1 has 1 rows, but 2 are declared");
    expect(load(0, "a|\r|b\n")).toContain("chunk 0 holds a CR");
  });

  it.each(["lazy", "eager"] as const)(
    "uses the first occurrence of each chunk in %s mode",
    (validateOnLoad) => {
      const { store, data, warnings, text } = openChunks(chunks, 2, { validateOnLoad });
      const first = { chunkIndex: 0, data: data[0]! };
      const bad = { chunkIndex: 0, data: encode("a0-b0\n") };
      const other = { chunkIndex: 2, data: data[2]! };
      store.dispatch(DocumentActions.loadChunks([first, bad, other]));
      expect(text()).toBe("a0|b0\na3|b3\n");
      expect(warnings).toEqual([]);
    },
  );

  it("rejects the whole batch when the first occurrence fails eager validation", () => {
    const { store, data, warnings, text } = openChunks(chunks, 2, { validateOnLoad: "eager" });
    store.dispatch(
      DocumentActions.loadChunks([
        { chunkIndex: 2, data: data[2]! },
        { chunkIndex: 0, data: encode("a0-b0\n") },
        { chunkIndex: 0, data: data[0]! },
      ]),
    );
    expect(text()).toBe("");
    expect(warnings[0]).toContain("row 0 of chunk 0 is not valid");
  });

  it("checks rows on load only with validateOnLoad: eager", () => {
    const bad = ["a0|b0\n", "a1|b1\na2|b2\n", "a3bb3\n"];
    const eager = openChunks(bad, 2, { validateOnLoad: "eager" });
    eager.load(0);
    eager.load(2);
    expect(eager.text()).toBe("a0|b0\n");
    expect(eager.warnings[0]).toContain("row 0 of chunk 2 is not valid: it has 1 cells");
    eager.store.dispatch(
      DocumentActions.loadChunk(
        1,
        Uint8Array.from([97, 31, 98, 10, 97, 31, 255, 51, 52, 53, 54, 10]),
      ),
    );
    expect(eager.warnings[1]).toContain("row 1 of chunk 1 is not valid: it is not valid UTF-8");
    const lazy = openChunks(bad);
    lazy.load(2);
    expect(() => query.getCellText(lazy.store.getSnapshot(), 0, 0)).toThrow(TableFormatError);
  });

  it("takes its columns from the config of a loader", async () => {
    const { data, metadata } = openChunks(chunks);
    const store = createDocumentStore({ chunked: true, table: {}, totalFileSize: 24 });
    const source = { loadChunk: async (index: number) => data[index]! };
    expect(() => createStreamingDocumentLoader(store, source, metadata)).toThrow(
      "needs its number of columns",
    );
    const loader = createStreamingDocumentLoader(store, source, metadata, { columns: 2 });
    await loader.setViewport(1, 1);
    expect(show(getValue(store.getSnapshot().pieceTable))).toContain("a1|b1\na2|b2\n");
    loader.dispose();
  });

  it.each([
    ["without placing the caret", false],
    ["at the caret", true],
  ])("keeps text typed after a gap in its row, %s", (_, caret) => {
    const { store, load, text } = openChunks(chunks);
    load(0);
    load(2);
    const start = at(6);
    if (caret) store.dispatch(DocumentActions.setSelection([{ anchor: start, head: start }]));
    store.dispatch(DocumentActions.insert(start, "X"));
    expect(text()).toBe("a0|b0\nXa3|b3\n");
    load(1);
    expect(text()).toBe("a0|b0\na1|b1\na2|b2\nXa3|b3\n");
    if (caret) expect(store.getSnapshot().selection.ranges[0].head).toBe(19);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe(chunks.join(""));
  });

  it("keeps a caret with the row after a gap", () => {
    const { store, load } = openChunks(chunks);
    load(0);
    load(2);
    expect(query.getCellCount(store.getSnapshot(), 1)).toEqual({ count: 2, complete: true });
    store.dispatch(DocumentActions.setSelection([{ anchor: at(6), head: at(6) }]));
    load(1);
    expect(store.getSnapshot().selection.ranges[0].head).toBe(18);
  });

  it("evicts a chunk next to edited rows, but not an edited one", () => {
    const { store, load, text } = openChunks(chunks);
    for (const index of [0, 1, 2]) load(index);
    store.dispatch(DocumentActions.insert(at(6), "X"));
    for (const index of [0, 1, 2]) store.dispatch(DocumentActions.evictChunk(index));
    expect(text()).toBe("Xa1|b1\na2|b2\n");
    store.dispatch(DocumentActions.undo());
    // Redo would need the chunk, though its text is what was loaded.
    store.dispatch(DocumentActions.evictChunk(1));
    expect(text()).toBe("a1|b1\na2|b2\n");
    store.dispatch(DocumentActions.redo());
    expect(text()).toBe("Xa1|b1\na2|b2\n");
  });

  it("refuses to evict a chunk joined to the text before it", () => {
    const { store, load } = openChunks(chunks);
    load(0);
    load(1);
    // Only a state edited without the checks can have joined rows.
    const { table: record, ...plain } = store.getSnapshot();
    const deleted = documentReducer(plain, DocumentActions.delete(at(5), at(6)));
    const joined = { ...deleted, table: record! };
    for (const chunk of [0, 1]) {
      expect(documentReducer(joined, DocumentActions.evictChunk(chunk, true))).toBe(joined);
    }
    const undone = { ...documentReducer(deleted, DocumentActions.undo()), table: record! };
    expect(documentReducer(undone, DocumentActions.evictChunk(1))).not.toBe(undone);
  });
});
