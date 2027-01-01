/**
 * Test row, column and cell operations with undo on a real store.
 */

import { describe, expect, it, vi } from "vitest";
import { query } from "../../api/query.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";
import {
  fuzzTable,
  randomTableFile,
  type Cells,
  type TableSubject,
} from "../../../test-utils/table-fuzz.js";
import type { Attention } from "../../types/attention.js";
import { byteLength, byteOffset, type AttentionID } from "../../types/branded.js";
import { pstackFromArray, pstackToArray } from "../../types/state.js";
import type {
  DocumentState,
  DocumentStoreConfig,
  HistoryEntry,
  HistoryTextChange,
  LineIndexNode,
} from "../../types/state.js";
import type { ReconcilableDocumentStore, TableStore } from "../../types/store.js";
import type { LogicalHistoryChange, TableEdit } from "../../types/table.js";
import * as attentions from "../core/attention.js";
import { resolveAllAttentions } from "../core/attention.js";
import { TableFormatError } from "../core/cell-format.js";
import { keySpan, loadedLengthAtOrBelow } from "../core/chunk-anchor.js";
import { collectLines } from "../core/line-index-query.js";
import { getText } from "../core/piece-table.js";
import { PersistentMap } from "../core/persistent-map.js";
import { unwrapReadonlyMap, unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";
import { withState } from "../core/state.js";
import { validateAction } from "../../types/actions.js";
import { deserializeAction, DocumentActions, serializeAction } from "./actions.js";
import { encodeCheckpoint } from "./checkpoint.js";
import { chunkHoldReason, loadedChunkBytes } from "./chunk-actions.js";
import { historyEntrySize } from "./history-group.js";
import { getRedoCount, getUndoCount } from "./history.js";
import { documentReducer, reduceDocument } from "./reducer.js";
import {
  createDocumentStore,
  createDocumentStoreFromCheckpoint,
  withTransaction,
} from "./store.js";

const RUNS = Number(process.env.TABLE_FUZZ_RUNS ?? 25);
const US = "\u001f";
const encode = (text: string) => new TextEncoder().encode(text);
const show = (text: string) => text.replaceAll(US, "|").replaceAll("\u0010", "~");
const textOf = ({ pieceTable }: DocumentState) =>
  getText(pieceTable, byteOffset(0), byteOffset(pieceTable.totalLength));

type Store = ReconcilableDocumentStore & TableStore;

/** The rows of a table that is all in memory. */
function cellsOf(state: DocumentState): Cells {
  const rows = textOf(state).split("\n");
  if (rows.pop() !== "") throw new Error("the text does not end with LF");
  return rows.map((row) => row.split(US));
}

/** Fails unless both are the same as JSON. Much faster than `expect` in a loop. */
function same(actual: unknown, expected: unknown): void {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`expected ${b} but got ${a}`);
}

/** The text of every line node seen, which never changes (docs/invariants.md, 2.7). */
type SeenLines = Map<LineIndexNode, string>;

/** Check that the parts of a state agree with its text and with each other. */
function checkState(state: DocumentState, seen: SeenLines): void {
  const { pieceTable, lineIndex } = state;
  const lines = textOf(state).split("\n");
  if (pieceTable.totalLength > 0) {
    const texts = lines.map((line, i) => (i < lines.length - 1 ? `${line}\n` : line));
    const nodes = collectLines(lineIndex.root);
    same(
      nodes.map((n) => [n.lineLength, n.charLength]),
      texts.map((text) => [encode(text).length, text.length]),
    );
    nodes.forEach((node, i) => {
      same(texts[i], seen.get(node) ?? texts[i]);
      seen.set(node, texts[i]!);
    });
  }
  const columns = query.getColumnCount(state);
  const rows = lines.slice(0, -1).map((line) => line.split(US));
  same(query.getRowCount(state).resident, rows.length);
  rows.forEach((cells, row) => {
    same(cells.length, columns);
    same(
      cells.map((_, col) => query.getCellText(state, row, col)),
      cells,
    );
    const ref = query.getRowRef(state, row)!;
    const fileRow = query.toFileLine(state, row)!.startLine;
    same(query.findRow(state, ref), { status: "visible", row, fileRow });
    same(query.getRowRefAtFileRow(state, fileRow), ref);
  });
  let loaded = 0;
  for (const [chunk, bytes] of pieceTable.chunkMap) {
    loaded += bytes.length;
    if (chunkHoldReason(state, chunk) === "edits") continue;
    // An unedited chunk counts as long as it is.
    const base =
      loadedLengthAtOrBelow(pieceTable, chunk) - loadedLengthAtOrBelow(pieceTable, chunk - 1);
    same(base, bytes.length);
  }
  for (const { columns: shown, hidden } of state.table!.chunkColumns.values()) {
    for (const [column, bytes] of hidden) {
      same(
        shown.some(({ ref }) => ref === column),
        false,
      );
      loaded += bytes.length;
    }
  }
  same(loadedChunkBytes(state), loaded);
}

/**
 * Check that the changes of the entry applied (1) or undone (-1) between two states
 * tell how many bytes each placement key gained, apart from what the chunks did.
 */
function checkDeltas(before: DocumentState, after: DocumentState, sign: 1 | -1): void {
  const stack = sign > 0 ? "undoStack" : "redoStack";
  const entry = after.history[stack]?.top;
  // Undo can drop entries and find none to undo.
  if (entry === undefined || entry === before.history[stack]?.top) {
    same(textOf(after), textOf(before));
    return;
  }
  const { changes } = entry;
  if (changes.some((change) => !("keyDeltas" in change))) return;
  /** Edited bytes up to the end of chunk `chunk`. */
  const added = ({ pieceTable }: DocumentState, chunk: number) =>
    pieceTable.chunked
      ? keySpan(pieceTable.root, chunk).start - loadedLengthAtOrBelow(pieceTable, chunk)
      : pieceTable.totalLength;
  const last = after.pieceTable.chunked ? after.pieceTable.chunkMetadata.size : 0;
  for (let chunk = 0; chunk <= last; chunk++) {
    let sum = 0;
    for (const { keyDeltas } of changes as readonly LogicalHistoryChange[]) {
      const keys = keyDeltas.map(([key]) => key);
      same(
        keys,
        [...new Set(keys)].sort((a, b) => a - b),
      );
      for (const [key, bytes] of keyDeltas) if (key < chunk) sum += sign * bytes;
    }
    if (after.pieceTable.chunked) same(added(after, chunk) - added(before, chunk), sum);
  }
}

/** The parts of a state that have to survive a checkpoint, in an order that is fixed. */
function comparable({
  pieceTable,
  lineIndex,
  table,
  history,
  attention,
  selection,
}: DocumentState) {
  const byKey = <V>(map: ReadonlyMap<number | string, V>, show: (value: V) => unknown) =>
    [...map]
      .map(([key, value]) => [key, show(value)] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1));
  const asIs = (value: unknown) => value;
  const entry = ({ changes, selectionBefore, selectionAfter }: HistoryEntry) => [
    changes,
    selectionBefore,
    selectionAfter,
  ];
  const { operations, blocks, hidden, chunkColumns, ...rest } = table!;
  return {
    rest,
    operations: byKey(operations, ({ id, reverted, columns, rows, block }) => ({
      id,
      reverted,
      columns,
      block: rows.some(({ first }) => first[0] === id) ? block : null,
      rows: rows
        .flatMap(({ first, count }) =>
          Array.from({ length: count }, (_, i) => `${first[0]} ${first[1] + i}`),
        )
        .sort(),
    })),
    blocks: byKey(blocks, asIs),
    hidden: byKey(hidden, ({ rows, cells }) => [
      byKey(rows, ({ row, columns, text }) => [row, columns.map(({ ref }) => ref), text]),
      byKey(cells, asIs),
    ]),
    chunkColumns: byKey(chunkColumns, ({ columns, hidden: cells }) => [
      columns.map(({ ref }) => ref),
      byKey(cells, (bytes) => [...unwrapReadonlyUint8Array(bytes)]),
    ]),
    lines: collectLines(lineIndex.root).map((n) => [n.lineLength, n.charLength]),
    base: [...pieceTable.chunkMetadata.keys()].map((chunk) =>
      loadedLengthAtOrBelow(pieceTable, chunk),
    ),
    undo: pstackToArray(history.undoStack).map(entry),
    redo: pstackToArray(history.redoStack).map(entry),
    attention: [...attention.attentions],
    selection,
  };
}

/** A store with the state of `store` after a checkpoint. Fails when they differ. */
function reopened(store: Store): Store {
  const before = store.getEagerSnapshot();
  const restored = createDocumentStoreFromCheckpoint(JSON.parse(encodeCheckpoint(before)), {
    reconcileMode: "none",
    table: { validateOnLoad: "eager" },
  });
  const [actual, expected] = [comparable(restored.getSnapshot()), comparable(before)];
  for (const part of Object.keys(expected) as (keyof typeof expected)[]) {
    same([part, actual[part]], [part, expected[part]]);
  }
  return restored;
}

/** With `reopen`, every third check of the contents goes on with a restored store. */
function subjectFor(opened: Store, data: readonly Uint8Array[], reopen = false): TableSubject {
  let store = opened;
  let checks = 0;
  const state = () => store.getSnapshot();
  /** The byte at character `offset` of a cell. */
  const cellStart = (row: number, col: number, offset: number) =>
    byteOffset(
      query.getCellRange(state(), row, col)!.start +
        encode(query.getCellText(state(), row, col)!.slice(0, offset)).length,
    );
  const isLoaded = (chunk: number) => state().pieceTable.chunkMap.has(chunk);
  const seen: SeenLines = new Map();
  let grouped = false;
  const checked =
    <A extends unknown[]>(edit: (...args: A) => void, sign: 1 | -1 = 1) =>
    (...args: A): void => {
      const before = state();
      edit(...args);
      if (!grouped) checkDeltas(before, state(), sign);
    };
  return {
    chunkCount: Math.max(1, data.length),
    isLoaded,
    load: (chunk) => {
      if (data.length > 0) store.dispatch(DocumentActions.loadChunk(chunk, data[chunk]!));
    },
    evict: (chunk) => {
      const loaded = isLoaded(chunk);
      store.dispatch(DocumentActions.evictChunk(chunk));
      return loaded && !isLoaded(chunk);
    },
    rowCount: () => query.getRowCount(state()).resident,
    columnCount: () => query.getColumnCount(state()),
    fileRow: (row) => query.toFileLine(state(), row)!.startLine,
    type: (row, col, start, end, text) =>
      void store.dispatch(
        DocumentActions.replace(cellStart(row, col, start), cellStart(row, col, end), text),
      ),
    typeRemote: (row, col, start, end, text) => {
      const at = cellStart(row, col, start);
      store.dispatch(
        DocumentActions.applyRemote([
          { type: "delete", start: at, length: byteLength(cellStart(row, col, end) - at) },
          { type: "insert", start: at, text },
        ]),
      );
    },
    setCells: checked((row, col, cells) => store.table.pasteCells(row, col, cells)),
    insertRows: checked((row, rows, side) => store.table.insertRows(row, rows, { side })),
    deleteRows: checked((row, count) => store.table.deleteRow(row, count)),
    insertColumns: checked((col, count, value) => store.table.insertColumn(col, { count, value })),
    deleteColumns: checked((col, count) => store.table.deleteColumn(col, count)),
    group: (edit) => {
      grouped = true;
      withTransaction(store, edit, { groupHistory: true });
      grouped = false;
    },
    undo: checked(() => void store.dispatch(DocumentActions.undo()), -1),
    redo: checked(() => void store.dispatch(DocumentActions.redo())),
    undoCount: () => getUndoCount(state()),
    redoCount: () => getRedoCount(state()),
    contents: () => {
      checkState(state(), seen);
      if (reopen && checks++ % 3 === 0) store = reopened(store);
      return cellsOf(
        data.reduce(
          (loaded, bytes, chunk) =>
            documentReducer(loaded, DocumentActions.loadChunk(chunk, bytes)),
          state(),
        ),
      );
    },
  };
}

const rowsText = (rows: Cells) => rows.map((row) => row.join(US) + "\n").join("");
const BASE_CONFIG = { undoGroupTimeout: 0, reconcileMode: "none" } as const;

/** A store that loads `file` in chunks. Any warning fails the test. */
function chunkedTable(
  file: readonly Cells[],
  config: Partial<DocumentStoreConfig> = {},
  reopen = false,
) {
  const data = file.map((rows) => encode(rowsText(rows)));
  const store = createDocumentStore({
    ...BASE_CONFIG,
    chunked: true,
    table: { validateOnLoad: "eager" },
    totalFileSize: data.reduce((sum, { length }) => sum + length, 0),
    historyEvictionPolicy: "pin",
    logger: {
      warn: (message: string) => {
        throw new Error(message);
      },
      error: () => {},
    },
    ...config,
  } as DocumentStoreConfig & { readonly table: object });
  const metadata = data.map(({ length }, chunkIndex) => ({
    chunkIndex,
    byteLength: length,
    lineCount: file[chunkIndex]!.length,
  }));
  store.dispatch(DocumentActions.declareChunkMetadata(metadata, file[0]![0]!.length));
  const subject = subjectFor(store, data, reopen);
  return { store, subject, table: store.table, text: () => show(textOf(store.getSnapshot())) };
}

/** A store that holds `rows` from the start. */
function wholeTable(rows: Cells, config: Partial<DocumentStoreConfig> = {}, reopen = false) {
  const store = createDocumentStore({
    ...BASE_CONFIG,
    content: rowsText(rows),
    table: {},
    ...config,
  } as DocumentStoreConfig & { readonly table: object });
  const subject = subjectFor(store, [], reopen);
  return { store, subject, table: store.table, text: () => show(textOf(store.getSnapshot())) };
}

const parse = (text: string): Cells => text.split(" ").map((row) => row.split("|"));

// Under V8 coverage these come close to the default limit of 5 s.
describe("random operations", { timeout: 30_000 }, () => {
  interface RunOptions {
    readonly historyLimit?: number;
    readonly remote?: boolean;
    readonly reopen?: boolean;
    readonly texts?: readonly string[];
    readonly prepare?: (store: Store, seed: number) => void;
  }
  const run = (open: typeof chunkedTable | null, options: RunOptions, first: number) => {
    const { historyLimit, prepare, reopen, ...rest } = options;
    const config = historyLimit === undefined ? {} : { historyLimit };
    for (let seed = first; seed < first + RUNS; seed++) {
      const file = randomTableFile(seed);
      const { store, subject } =
        open === null ? wholeTable(file.flat(), config, reopen) : open(file, config, reopen);
      prepare?.(store, seed);
      const twin = options.remote ? chunkedTable(file).subject : undefined;
      const limit = historyLimit === undefined ? {} : { historyLimit };
      const failure = fuzzTable(subject, file.flat(), { seed, steps: 40, ...rest, ...limit }, twin);
      if (failure !== null) throw new Error(failure);
    }
  };

  it("match a table that is always loaded", () => run(chunkedTable, {}, 1));
  it("match it with a short history", () => run(chunkedTable, { historyLimit: 4 }, 10_001));
  it("match it with edits by another user", () => run(chunkedTable, { remote: true }, 20_001));
  it("match it with multibyte text", () =>
    run(chunkedTable, { texts: ["é", "日本", "~"] }, 30_001));
  it("match it without chunks", () => run(null, {}, 40_001));
  it.each([
    ["in chunks", chunkedTable, {}, 60_001],
    ["with edits by another user", chunkedTable, { remote: true }, 70_001],
    ["with a short history", chunkedTable, { historyLimit: 4 }, 80_001],
    ["without chunks", null, {}, 90_001],
  ] as const)("match it %s when saved and restored in between", (_, open, options, seed) =>
    run(open, { ...options, reopen: true }, seed),
  );
  it("match it with an attention in the text", () => {
    const prepare = (store: Store, seed: number) => {
      const rng = makeDeterministicRng(seed);
      const end = store.getSnapshot().pieceTable.totalLength;
      const start = randomInt(rng, 0, end - 2);
      store.dispatch(DocumentActions.createAttention(byteOffset(start), byteOffset(start + 1)));
    };
    run(null, { prepare }, 50_001);
  });
});

describe("table functions", () => {
  const open = () => wholeTable(parse("a|b c|d e|f"));

  it("set cells to plain values", () => {
    const { store, table, text } = open();
    table.setCell(1, 0, "x\ny");
    expect(text()).toBe("a|b\nx~ny|d\ne|f\n");
    expect(query.getCellText(store.getSnapshot(), 1, 0, { decode: true })).toBe("x\ny");
    table.pasteCells(1, 0, [["1", "2"], [], []].slice(0, 2));
    table.pasteCells(0, 1, [["p"], ["q"], ["r"]]);
    expect(text()).toBe("a|p\n1|q\ne|r\n");
    expect(getUndoCount(store.getSnapshot())).toBe(3);
  });

  it("do nothing when nothing changes", () => {
    const { store, table } = open();
    const before = store.getSnapshot();
    table.setCell(0, 0, "a");
    table.pasteCells(0, 0, []);
    table.insertRows(0, []);
    expect(store.getSnapshot()).toBe(before);
  });

  it("insert and delete rows", () => {
    const { table, text } = open();
    table.insertRow(0);
    table.insertRow(3, ["g"], { side: "after" });
    table.insertRows(2, [["1", "2"], ["3"]]);
    expect(text()).toBe("|\na|b\n1|2\n3|\nc|d\ne|f\ng|\n");
    table.deleteRow(5, 2);
    table.deleteRow(0);
    expect(text()).toBe("a|b\n1|2\n3|\nc|d\n");
  });

  it("insert and delete columns", () => {
    const { table, text } = open();
    table.insertColumn(2, { value: "z" });
    table.insertColumn(0, { count: 2 });
    expect(text()).toBe("||a|b|z\n||c|d|z\n||e|f|z\n");
    table.deleteColumn(1, 3);
    expect(text()).toBe("|z\n|z\n|z\n");
    table.insertColumn(1, { count: 2, values: [["1", "2"], [], ["3"]] });
    expect(text()).toBe("|1|2|z\n|||z\n|3||z\n");
  });

  it("throw for a row that is not valid, and change nothing", () => {
    const { store, table } = wholeTable(parse("a|b c d|~ e|f"));
    const before = store.getSnapshot();
    expect(() => table.deleteRow(1)).toThrow("row 1 is not valid: it has 1 cells");
    expect(() => table.deleteRow(0, 2)).toThrow("row 1 is not valid");
    expect(() => table.insertColumn(0)).toThrow("row 1 is not valid");
    expect(() => table.setCell(1, 0, "x")).toThrow("row 1 is not valid");
    expect(store.getSnapshot()).toBe(before);
    table.deleteRow(3);
    table.deleteRow(0);
    expect(() => table.deleteRow(0)).toThrow("row 0 is not valid");
  });

  it("delete scattered rows in one change", () => {
    const { store, text } = wholeTable(parse("a b c d e f"));
    const range = (row: number, count = 1) => ({ first: [0, row] as const, count });
    const remove = (id: string, ...rows: ReturnType<typeof range>[]) =>
      store.dispatch(DocumentActions.applyTableChanges([{ type: "row-delete", id, rows }]));
    remove("1", range(4), range(1));
    expect(text()).toBe("a\nc\nd\nf\n");
    expect(() => remove("2", range(3, 2))).toThrow("not in the text");
    expect(() => remove("2", range(2, 2), range(3))).toThrow("listed twice");
    remove("2", range(5), range(2, 2));
    expect(text()).toBe("a\n");
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a\nc\nd\nf\n");
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a\nb\nc\nd\ne\nf\n");
  });

  it("delete scattered rows that were inserted together or one at a time", () => {
    const { store, table, text } = wholeTable(parse("a"));
    table.insertRows(0, parse("1 2 3 4 5 6 7 8"), { side: "after" });
    for (const value of ["x", "y", "z"]) table.insertRow(0, [value], { side: "after" });
    const refs = Array.from({ length: 12 }, (_, row) => query.getRowRef(store.getSnapshot(), row)!);
    const remove = (id: string, ...rows: [row: number, count: number][]) =>
      store.dispatch(
        DocumentActions.applyTableChanges([
          {
            type: "row-delete",
            id,
            rows: rows.map(([row, count]) => ({ first: refs[row]!, count })),
          },
        ]),
      );
    const texts = [text()];
    remove("1", [9, 1], [5, 2], [2, 1]);
    texts.push(text());
    expect(text()).toBe("a\nz\nx\n1\n4\n5\n7\n8\n");
    // A range over segments that an earlier change split, but only the visible ones.
    remove("2", [7, 2], [4, 1], [11, 1], [1, 1], [3, 1]);
    texts.push(text());
    expect(text()).toBe("a\n7\n");
    for (const step of [1, 0]) {
      store.dispatch(DocumentActions.undo());
      expect(text()).toBe(texts[step]);
    }
    for (const step of [1, 2]) {
      store.dispatch(DocumentActions.redo());
      expect(text()).toBe(texts[step]);
    }
  });

  it("insert next to rows that were inserted at the end", () => {
    const opened = chunkedTable([parse("a|b")]);
    opened.subject.load(0);
    opened.table.insertRow(0, ["1"], { side: "after" });
    opened.table.insertRow(1, ["2"], { side: "after" });
    expect(opened.text()).toBe("a|b\n1|\n2|\n");
  });

  it("start a table from nothing", () => {
    const { store, table, text } = wholeTable([]);
    expect(() => table.insertRow(0)).toThrow("needs a column before");
    table.insertColumn(0, { count: 2, value: "v" });
    table.insertRow(0, ["a", "b"]);
    expect(text()).toBe("a|b\n");
    for (let i = 0; i < 2; i++) store.dispatch(DocumentActions.undo());
    expect(query.getColumnCount(store.getSnapshot())).toBe(0);
    for (let i = 0; i < 2; i++) store.dispatch(DocumentActions.redo());
    expect(text()).toBe("a|b\n");
  });

  it("insert into a table whose rows are all deleted", () => {
    const { table, text } = open();
    table.deleteRow(0, 3);
    expect(text()).toBe("");
    expect(() => table.insertRow(1)).toThrow(RangeError);
    table.insertRow(0, ["x"]);
    expect(text()).toBe("x|\n");
  });

  it.each<[string, (table: Store["table"]) => void]>([
    ["a row that is not there", (t) => t.setCell(3, 0, "x")],
    ["a column that is not there", (t) => t.setCell(0, 2, "x")],
    ["a fraction of a row", (t) => t.setCell(0.5, 0, "x")],
    ["cells below the table", (t) => t.pasteCells(2, 0, [["x"], ["x"]])],
    ["cells beside the table", (t) => t.pasteCells(0, 1, [["x", "x"]])],
    ["a row with too many values", (t) => t.insertRow(0, ["x", "x", "x"])],
    ["a row next to nothing", (t) => t.insertRow(3)],
    ["deleting too many rows", (t) => t.deleteRow(1, 3)],
    ["deleting no rows", (t) => t.deleteRow(1, 0)],
    ["a column far away", (t) => t.insertColumn(3)],
    ["inserting no columns", (t) => t.insertColumn(0, { count: 0 })],
    ["values for other rows", (t) => t.insertColumn(0, { values: [["x"]] })],
    ["too many values for a row", (t) => t.insertColumn(0, { values: [["x", "x"], [], []] })],
    ["deleting too many columns", (t) => t.deleteColumn(1, 2)],
    ["deleting every column", (t) => t.deleteColumn(0, 2)],
  ])("reject %s", (_, edit) => {
    const { store, table } = open();
    const before = store.getSnapshot();
    expect(() => edit(table)).toThrow(RangeError);
    expect(store.getSnapshot()).toBe(before);
  });

  it("are one undo entry each, which typing does not join", () => {
    const { store, table, text } = wholeTable(parse("a|b"), { undoGroupTimeout: 60_000 });
    store.dispatch(DocumentActions.insert(byteOffset(1), "x"));
    table.insertColumn(0);
    store.dispatch(DocumentActions.insert(byteOffset(0), "y"));
    store.dispatch(DocumentActions.insert(byteOffset(1), "z"));
    const texts = ["yz|ax|b\n", "|ax|b\n", "ax|b\n", "a|b\n"];
    for (const expected of texts) {
      expect(text()).toBe(expected);
      store.dispatch(DocumentActions.undo());
    }
    expect(store.getSnapshot().metadata.isDirty).toBe(true);
  });
});

describe("APPLY_TABLE_CHANGES", () => {
  const cell = (row: number, column: number, value: string): TableEdit => ({
    type: "cell-set",
    row: [0, row],
    column,
    value,
  });
  const insert = {
    type: "row-insert",
    id: "op",
    anchor: [0, 0],
    side: "after",
    afterChunk: -1,
    columns: [0, 1],
    rows: [`x${US}y`],
  } as const;

  it.each<[string, TableEdit[]]>([
    ["text that is not encoded", [cell(0, 0, "x\ny")]],
    ["a surrogate without its pair", [cell(0, 0, "x\ud800")]],
    ["a row with a surrogate without its pair", [{ ...insert, rows: [`\udc00${US}y`] }]],
    ["a broken escape", [cell(0, 0, "\u0010")]],
    ["an unknown row", [cell(9, 0, "x")]],
    ["an unknown column", [cell(0, 9, "x")]],
    ["an empty name", [{ ...insert, id: "" }]],
    ["a name with a control character", [{ ...insert, id: "a\nb" }]],
    ["a name used twice", [insert, insert]],
    ["a wrong placement key", [{ ...insert, afterChunk: 0 }]],
    ["an unknown anchor", [{ ...insert, anchor: ["gone", 0] }]],
    ["a row with too few cells", [{ ...insert, rows: ["x"] }]],
    ["row text without columns", [{ ...insert, columns: [], rows: ["", "lost"] }]],
    ["a column given twice", [{ ...insert, columns: [1, 1] }]],
    ["values for an unknown column", [{ ...insert, columns: [0, 7] }]],
    ["no rows to insert", [{ ...insert, rows: [] }]],
    ["no rows to delete", [{ type: "row-delete", id: "op", rows: [] }]],
    [
      "rows deleted twice",
      [{ type: "row-delete", id: "op", rows: [0, 0].map((r) => ({ first: [0, r], count: 1 })) }],
    ],
    ["rows past the end", [{ type: "row-delete", id: "op", rows: [{ first: [0, 1], count: 2 }] }]],
    ["an unknown place", [{ type: "column-insert", id: "op", before: 9, count: 1 }]],
    [
      "a delimiter as a value",
      [{ type: "column-insert", id: "op", before: 0, count: 1, value: US }],
    ],
    ["no columns to delete", [{ type: "column-delete", id: "op", columns: [] }]],
    ["a column deleted twice", [{ type: "column-delete", id: "op", columns: [0, 0] }]],
    ["one bad change of several", [cell(0, 0, "x"), cell(9, 0, "x")]],
  ])("rejects %s", (_, changes) => {
    const { store } = wholeTable(parse("a|b c|d"));
    const before = store.getSnapshot();
    expect(() => store.dispatch(DocumentActions.applyTableChanges(changes))).toThrow(RangeError);
    expect(store.getSnapshot()).toBe(before);
  });

  it("protects operation targets across snapshots, undo and restore", () => {
    const { store } = wholeTable(parse("a|b"));
    const inserted = store.dispatch(DocumentActions.applyTableChanges([insert]));
    const targets = query.getOperationTargets(inserted, insert.id)!;
    expect(() => Object.assign(targets.rows[0]!, { count: 9 })).toThrow(TypeError);
    expect(() => Object.assign(targets.rows[0]!.first, { 0: "other" })).toThrow(TypeError);
    expect(() => Object.assign(targets.columns, { 0: 1 })).toThrow(TypeError);
    const restored = reopened(store);
    for (const doc of [store, restored]) {
      const before = doc.getSnapshot();
      expect(query.getOperationTargets(before, insert.id)).toEqual(targets);
      expect(show(textOf(doc.dispatch(DocumentActions.undo())))).toBe("a|b\n");
      expect(show(textOf(doc.dispatch(DocumentActions.redo())))).toBe("a|b\nx|y\n");
      expect(show(textOf(before))).toBe("a|b\nx|y\n");
      doc.dispose();
    }
  });

  it("freezes byte deltas and unused targets for both axes on undo and redo", () => {
    const { store, table } = wholeTable(parse("a|b"));
    table.insertColumn(0, { value: "new" });
    table.deleteRow(0);
    for (const action of ["undo", "undo", "redo", "redo"] as const) {
      const state = store.dispatch(DocumentActions[action]());
      const stack = action === "undo" ? state.history.redoStack : state.history.undoStack;
      const change = stack!.top.changes[0]!;
      if (change.type !== "operation") throw new Error("expected a table operation");
      expect(change.keyDeltas.length).toBeGreaterThan(0);
      expect(Object.isFrozen(change.keyDeltas[0])).toBe(true);
      const targets = query.getOperationTargets(state, change.id)!;
      expect(Object.isFrozen(targets.rows)).toBe(true);
      expect(Object.isFrozen(targets.columns)).toBe(true);
    }
    store.dispose();
  });

  it("gives cells that are not named the value of their column", () => {
    const { store, table, text } = wholeTable(parse("a|b c|d"));
    table.insertColumn(1, { value: "v" });
    store.dispatch(DocumentActions.applyTableChanges([{ ...insert, columns: [1, 0] }]));
    store.dispatch(
      DocumentActions.applyTableChanges([{ ...insert, id: "op2", columns: [], rows: [""] }]),
    );
    expect(text()).toBe("a|v|b\n|v|\ny|v|x\nc|v|d\n");
  });

  it("maps multiple wide rows with reordered and omitted columns", () => {
    const width = 4096;
    const original = US.repeat(width - 1) + "\n";
    const store = createDocumentStore({ content: original, table: {}, reconcileMode: "none" });
    const columns = Array.from({ length: width / 2 }, (_, i) => width - 1 - 2 * i);
    const rows = ["a", "b"].map((prefix) => columns.map((col) => prefix + col).join(US));
    const expected = ["a", "b"].map(
      (prefix) =>
        Array.from({ length: width }, (_, col) => (col % 2 ? prefix + col : "")).join(US) + "\n",
    );
    store.dispatch(DocumentActions.applyTableChanges([{ ...insert, columns, rows }]));
    expect(textOf(store.getSnapshot())).toBe(original + expected.join(""));
    expect(textOf(store.dispatch(DocumentActions.undo()))).toBe(original);
    expect(textOf(store.dispatch(DocumentActions.redo()))).toBe(original + expected.join(""));
  });

  it("gives the same state through the reducer as through the store", () => {
    const { store } = wholeTable(parse("a|b c|d"));
    let state = store.getSnapshot();
    for (const action of [
      DocumentActions.applyTableChanges([insert, cell(1, 0, "z")]),
      DocumentActions.insert(byteOffset(1), "w"),
      DocumentActions.applyTableChanges([
        { type: "column-insert", id: "op2", before: 1, count: 1, value: "v" },
      ]),
      DocumentActions.applyTableChanges([{ type: "column-delete", id: "op3", columns: [0] }]),
      DocumentActions.undo(),
      DocumentActions.undo(),
      DocumentActions.redo(),
      DocumentActions.undo(),
      DocumentActions.undo(),
      DocumentActions.undo(),
      DocumentActions.redo(),
    ]) {
      store.dispatch(action);
      const before = state;
      state = documentReducer(state, action);
      expect(state).not.toBe(before);
      expect(textOf(state)).toBe(textOf(store.getSnapshot()));
      expect(encodeCheckpoint(state)).toBe(encodeCheckpoint(store.getSnapshot()));
    }
  });

  it("applies each change to the table that the last one left", () => {
    const { store, text } = wholeTable(parse("a|b c|d"));
    store.dispatch(
      DocumentActions.applyTableChanges([
        cell(0, 0, "1"),
        cell(0, 0, "2"),
        { type: "column-insert", id: "new", before: null, count: 1 },
        { type: "cell-set", row: [0, 1], column: ["new", 0], value: "3" },
      ]),
    );
    expect(text()).toBe("2|b|\nc|d|3\n");
    expect(getUndoCount(store.getSnapshot())).toBe(1);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a|b\nc|d\n");
    store.dispatch(DocumentActions.redo());
    expect(text()).toBe("2|b|\nc|d|3\n");
  });

  it("keeps no references of the caller", () => {
    const { store, table, text } = wholeTable(parse("a|b"));
    table.insertColumn(2, { count: 2 });
    const [id] = query.getColumnRef(store.getSnapshot(), 2) as readonly [string, number];
    const ref: [string, number] = [id, 0];
    // Without the action creator, which copies what it gets.
    const apply = (change: TableEdit) =>
      store.dispatch({ type: "APPLY_TABLE_CHANGES", changes: [change] });
    apply({ type: "cell-set", row: [0, 0], column: ref, value: "v0" });
    ref[1] = 1;
    apply({ type: "cell-set", row: [0, 0], column: ref, value: "v1" });
    expect(text()).toBe("a|b|v0|v1\n");
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a|b|v0|\n");
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a|b||\n");

    apply({ type: "column-delete", id: "gone", columns: [ref] });
    ref[1] = 0;
    expect(store.getSnapshot().table!.operations.get("gone")!.columns).toEqual([[id, 1]]);
  });

  it("needs a table", () => {
    const store = createDocumentStore({ content: "a\n" });
    expect(() => store.dispatch(DocumentActions.applyTableChanges([cell(0, 0, "x")]))).toThrow(
      "requires a store created with the table option",
    );
    expect("table" in store).toBe(false);
  });

  it("survives being written as JSON", () => {
    const action = DocumentActions.applyTableChanges([insert, cell(0, 0, "x")], 5);
    expect(deserializeAction(serializeAction(action))).toEqual(action);
    const defaults = DocumentActions.applyTableChanges([{ ...insert, columns: [], rows: [""] }]);
    expect(deserializeAction(serializeAction(defaults))).toEqual(defaults);
    for (const change of [
      null,
      { type: "other" },
      { ...insert, side: "left" },
      { ...insert, anchor: 3 },
      { ...insert, columns: [], rows: ["lost"] },
      { type: "row-delete", id: "op", rows: [null] },
      { type: "column-insert", id: "op", before: null, count: 0 },
      { type: "column-delete", id: "op", columns: ["a"] },
      { type: "cell-set", row: [0, -1], column: 0, value: "x" },
    ]) {
      const { valid } = validateAction({ type: "APPLY_TABLE_CHANGES", changes: [change] });
      expect(valid).toBe(false);
    }
  });
});

describe("chunks that are not loaded", () => {
  const file = [parse("a0|b0 a1|b1"), parse("a2|b2"), parse("a3|b3")];
  const loadAll = ({ subject }: ReturnType<typeof chunkedTable>) => {
    for (let chunk = 0; chunk < 3; chunk++) subject.load(chunk);
  };

  it("shares unchanged blocks and hidden values across row edits", () => {
    const opened = chunkedTable(file);
    loadAll(opened);
    const { store, table, text } = opened;
    table.setCell(0, 0, "edited");
    table.deleteRow(0);
    const before = store.getSnapshot().table!;
    table.insertRow(1, ["new"]);
    const inserted = store.getSnapshot().table!;
    expect(unwrapReadonlyMap(inserted.blocks)).toBeInstanceOf(PersistentMap);
    expect(inserted.blocks.get(0)).toBe(before.blocks.get(0));
    expect(before.blocks.has(1)).toBe(false);
    expect(unwrapReadonlyMap(inserted.hidden)).toBeInstanceOf(PersistentMap);
    expect(inserted.hidden.get(0)).toBe(before.hidden.get(0));

    table.deleteRow(1, 3);
    const deleted = store.getSnapshot().table!;
    expect(unwrapReadonlyMap(deleted.blocks)).toBeInstanceOf(PersistentMap);
    expect(deleted.blocks.get(0)).toBe(before.blocks.get(0));
    expect(inserted.blocks.has(2)).toBe(false);
    expect(text()).toBe("a1|b1\n");
    for (let i = 0; i < 3; i++) store.dispatch(DocumentActions.undo());
    expect(text()).toBe("edited|b0\na1|b1\na2|b2\na3|b3\n");
    store.dispose();
  });

  it("keeps row deletion deltas in ascending key order across chunks", () => {
    const opened = chunkedTable(file);
    loadAll(opened);
    const { store, table, text } = opened;
    const original = text();
    table.deleteRow(0, 4);
    const deltas = [
      [-1, -12],
      [0, -6],
      [1, -6],
    ];
    expect(store.getSnapshot().history.undoStack!.top.changes[0]).toMatchObject({
      keyDeltas: deltas,
    });
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe(original);
    store.dispatch(DocumentActions.redo());
    expect(text()).toBe("");
    expect(store.getSnapshot().history.undoStack!.top.changes[0]).toMatchObject({
      keyDeltas: deltas,
    });
    store.dispose();
  });

  it("put a new row on the side it was inserted on", () => {
    for (const [row, side, expected] of [
      [1, "after", "a0|b0\na1|b1\nx|\na2|b2\na3|b3\n"],
      [2, "before", "a0|b0\na1|b1\na2|b2\nx|\na3|b3\n"],
      [2, "after", "a0|b0\na1|b1\na2|b2\na3|b3\nx|\n"],
    ] as const) {
      const opened = chunkedTable(file);
      opened.subject.load(0);
      opened.subject.load(2);
      opened.table.insertRow(row, ["x"], { side });
      loadAll(opened);
      expect(opened.text()).toBe(expected);
    }
  });

  it("get the columns of the table when they load", () => {
    const opened = chunkedTable(file);
    const { store, table, text } = opened;
    table.insertColumn(1, { value: "v" });
    table.deleteColumn(0);
    expect(query.getColumnCount(store.getSnapshot())).toBe(2);
    loadAll(opened);
    expect(text()).toBe("v|b0\nv|b1\nv|b2\nv|b3\n");
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a0|v|b0\na1|v|b1\na2|v|b2\na3|v|b3\n");
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a0|b0\na1|b1\na2|b2\na3|b3\n");
    expect(store.getSnapshot().table!.chunkColumns.size).toBe(0);
  });

  it("can still leave after a column operation", () => {
    const opened = chunkedTable(file);
    const { store, subject, table } = opened;
    loadAll(opened);
    table.deleteColumn(1);
    const bytes = loadedChunkBytes(store.getSnapshot());
    // Deleted cells stay beside their chunk, and count.
    expect(bytes).toBe(24);
    for (let chunk = 0; chunk < 3; chunk++) expect(subject.evict(chunk)).toBe(true);
    expect(loadedChunkBytes(store.getSnapshot())).toBe(0);
  });

  it("need a row to insert next to, and every row for different values", () => {
    const { store, table } = chunkedTable(file);
    expect(() => table.insertRow(0)).toThrow("load a chunk before");
    expect(() => table.insertColumn(0, { values: [] })).toThrow("needs every row loaded");
    const change = { type: "row-insert", id: "op", anchor: null, side: "after" } as const;
    const action = { ...change, afterChunk: 2, columns: [], rows: [""] };
    expect(() => store.dispatch(DocumentActions.applyTableChanges([action]))).toThrow(
      "while rows are not loaded",
    );
  });

  it("need their declaration before the columns change", () => {
    const store = createDocumentStore({ chunked: true, table: {}, totalFileSize: 5 });
    expect(() => store.table.insertColumn(0)).toThrow("chunks declared");
  });

  it("are refused when a row does not fit the columns they get", () => {
    const warnings: string[] = [];
    const logger = { warn: (message: string) => warnings.push(message), error: () => {} };
    const { store, table } = chunkedTable(file, { table: {}, logger });
    const bad = encode(`a0-b0\na1${US}b1\n`);
    table.insertColumn(0);
    store.dispatch(DocumentActions.loadChunk(0, bad));
    expect(store.getSnapshot().pieceTable.totalLength).toBe(0);
    expect(warnings[0]).toContain("chunk 0: row 0 is not valid");
  });

  it("throw when a loaded row turns out not to fit", () => {
    const { store, subject, table } = chunkedTable(file, { table: {} });
    store.dispatch(DocumentActions.loadChunk(0, encode(`a0-b0\na1${US}b1\n`)));
    subject.load(1);
    const before = store.getSnapshot();
    expect(() => table.insertColumn(0)).toThrow(TableFormatError);
    expect(() => table.setCell(0, 0, "x")).toThrow(TableFormatError);
    expect(store.getSnapshot()).toBe(before);
  });

  it.each(["pin", "drop"] as const)("stay when a row was inserted in them (%s)", (policy) => {
    const opened = chunkedTable(file, { historyEvictionPolicy: policy });
    const { store, subject, table, text } = opened;
    loadAll(opened);
    table.insertRow(0, ["x"], { side: "after" });
    store.dispatch(DocumentActions.undo());
    store.dispatch(DocumentActions.historyClear());
    // The mark of the row stays, and says where it was in the chunk.
    expect(subject.evict(0)).toBe(false);
    expect(chunkHoldReason(store.getSnapshot(), 0)).toBe("edits");
    table.insertRow(2, ["y"]);
    expect(subject.evict(1)).toBe(true);
    expect(text()).toBe("a0|b0\na1|b1\ny|\na3|b3\n");
    subject.load(1);
    expect(text()).toBe("a0|b0\na1|b1\ny|\na2|b2\na3|b3\n");
  });

  it("can go after a column operation when an attention on them is gone", () => {
    const steps: ((table: Store["table"]) => void)[] = [
      (table) => table.insertColumn(0, { value: "n" }),
      (table) => table.insertColumn(1, { value: "n" }),
      (table) => table.deleteColumn(0),
      (table) => table.deleteColumn(1),
    ];
    for (const step of steps) {
      const opened = chunkedTable(file);
      const { store, subject, table, text } = opened;
      loadAll(opened);
      // In chunk 0, over the chunks 0 and 1, and at the start of chunk 2.
      for (const [start, end] of [
        [6, 8],
        [3, 14],
        [18, 20],
      ] as const) {
        store.dispatch(DocumentActions.createAttention(byteOffset(start), byteOffset(end)));
      }
      step(table);
      expect(subject.evict(0)).toBe(false);
      const changed = text();
      for (const id of store.getSnapshot().attention.attentions.keys()) {
        store.dispatch(DocumentActions.deleteAttention(id));
      }
      for (let chunk = 0; chunk < 3; chunk++) {
        expect(chunkHoldReason(store.getSnapshot(), chunk)).toBe(null);
        expect(subject.evict(chunk)).toBe(true);
      }
      loadAll(opened);
      expect(text()).toBe(changed);
      store.dispatch(DocumentActions.undo());
      expect(text()).toBe("a0|b0\na1|b1\na2|b2\na3|b3\n");
    }
  });

  it("stay for text that undo changes, also where a column made them shorter", () => {
    const opened = chunkedTable([parse("a0|b0|longest a1|b1|longest"), parse("a2|b2|c2")]);
    const { store, subject, table, text } = opened;
    subject.load(0);
    subject.load(1);
    const before = text();
    store.dispatch(DocumentActions.insert(byteOffset(27), "x"));
    store.dispatch(DocumentActions.delete(byteOffset(27), byteOffset(28)));
    expect(text()).toBe(before);
    table.deleteColumn(2);
    expect(subject.evict(0)).toBe(false);
    for (let i = 0; i < 3; i++) store.dispatch(DocumentActions.undo());
    expect(text()).toBe(before);
  });

  it("stay for the value of a hidden cell when their own text is as it was", () => {
    const opened = chunkedTable(file, { historyEvictionPolicy: "drop" });
    const { store, subject, table, text } = opened;
    loadAll(opened);
    // An edited chunk is not built again for the new column.
    store.dispatch(DocumentActions.insert(byteOffset(12), "e"));
    table.insertColumn(0);
    table.setCell(2, 0, "v");
    table.deleteColumn(0);
    store.dispatch(DocumentActions.delete(byteOffset(12), byteOffset(13)));
    expect(text()).toBe("a0|b0\na1|b1\na2|b2\na3|b3\n");
    expect(subject.evict(1)).toBe(false);
    for (let i = 0; i < 2; i++) store.dispatch(DocumentActions.undo());
    expect(text()).toContain("v|ea2|b2\n");
  });

  it("stay when a hidden column holds an edited value of theirs", () => {
    const opened = chunkedTable(file, { historyEvictionPolicy: "drop" });
    const { store, subject, table, text } = opened;
    loadAll(opened);
    table.insertColumn(0);
    // Evict and load again, so that nothing but the new column is edited.
    table.setCell(2, 0, "x");
    table.deleteColumn(0);
    store.dispatch(DocumentActions.evictChunk(1));
    expect(subject.isLoaded(1)).toBe(true);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("|a0|b0\n|a1|b1\nx|a2|b2\n|a3|b3\n");
  });

  it("keep the history of a replaced cell", () => {
    const opened = chunkedTable(file);
    const { store, subject, table, text } = opened;
    loadAll(opened);
    table.setCell(2, 0, "x");
    store.dispatch(DocumentActions.undo());
    expect(subject.evict(1)).toBe(false);
    store.dispatch(DocumentActions.redo());
    expect(text()).toContain("x|b2\n");
  });
});

describe("undo", () => {
  describe("when a row that is not valid loaded since", () => {
    const file = [parse("a|b"), parse("c|d e|f")];

    it("drops the entries that need it instead of throwing", () => {
      const { store, subject, table, text } = chunkedTable(file, { table: {} });
      subject.load(0);
      table.setCell(0, 0, "x");
      table.insertColumn(0);
      // An unknown escape. Loading only counts the cells.
      store.dispatch(DocumentActions.loadChunk(1, encode(`c${US}d\n\u0010${US}f\n`)));
      table.setCell(1, 1, "y");
      store.dispatch(DocumentActions.undo());
      expect(text()).toBe("|x|b\n|c|d\n|~|f\n");
      expect(getUndoCount(store.getSnapshot())).toBe(2);

      const { historyDropped } = reduceDocument(store.getSnapshot(), DocumentActions.undo());
      expect(historyDropped).toMatchObject({ undo: 2, redo: 0, reason: "stale" });
      store.dispatch(DocumentActions.undo());
      expect(text()).toBe("|x|b\n|c|d\n|~|f\n");
      expect(getUndoCount(store.getSnapshot())).toBe(0);
      // Edits of the valid rows go on, and can be undone.
      table.setCell(0, 1, "z");
      store.dispatch(DocumentActions.undo());
      expect(text()).toBe("|x|b\n|c|d\n|~|f\n");
    });

    it("drops redo that needs it, and keeps undo", () => {
      const { store, subject, table, text } = chunkedTable(file, { table: {} });
      subject.load(0);
      table.setCell(0, 0, "x");
      table.insertColumn(0);
      store.dispatch(DocumentActions.undo());
      store.dispatch(DocumentActions.loadChunk(1, encode(`c${US}d\ne-f\n`)));
      store.dispatch(DocumentActions.redo());
      expect(getRedoCount(store.getSnapshot())).toBe(0);
      expect(text()).toBe("x|b\nc|d\ne-f\n");
      store.dispatch(DocumentActions.undo());
      expect(text()).toBe("a|b\nc|d\ne-f\n");
    });
  });

  it("finds typed text after a column came and went (rule 4 of the plan)", () => {
    const opened = chunkedTable([parse("a0|b0 a1|b1"), parse("a2|b2")]);
    const { store, subject, table, text } = opened;
    subject.load(0);
    subject.load(1);
    store.dispatch(DocumentActions.insert(byteOffset(13), "E"));
    expect(text()).toBe("a0|b0\na1|b1\naE2|b2\n");
    table.insertColumn(0);
    expect(store.getSnapshot().pieceTable.baseLengths).not.toBeNull();
    store.dispatch(DocumentActions.undo());
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a0|b0\na1|b1\na2|b2\n");
    expect(store.getSnapshot().pieceTable.baseLengths).toBeNull();
  });

  it("brings back edited values of deleted rows and columns", () => {
    const { store, table, text } = wholeTable(parse("a|b c|d"));
    table.setCell(0, 1, "日本");
    table.deleteColumn(1);
    table.deleteRow(0);
    expect(text()).toBe("c\n");
    store.dispatch(DocumentActions.undo());
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a|日本\nc|d\n");
  });

  it("shows a row in the columns there are now", () => {
    const { store, table, text } = wholeTable(parse("a|b|c d|e|f"));
    table.pasteCells(0, 0, [["1", "2", "3"]]);
    table.deleteRow(0);
    table.deleteColumn(1);
    table.insertColumn(0, { value: "v" });
    // Undo of one operation of several takes them out of order.
    const state = store.getSnapshot();
    const [set, rows, column, insert] = pstackToArray(state.history.undoStack);
    const reordered = withState(state, {
      history: { ...state.history, undoStack: pstackFromArray([set!, insert!, column!, rows!]) },
    });
    const undo = (from: DocumentState) => documentReducer(from, DocumentActions.undo());
    const shown = undo(reordered);
    expect(show(textOf(shown))).toBe("v|1|3\nv|d|f\n");
    expect(show(textOf(undo(shown)))).toBe("v|1|2|3\nv|d|e|f\n");
    expect(show(textOf(undo(undo(undo(shown)))))).toBe("a|b|c\nd|e|f\n");
    expect(text()).toBe("v|d|f\n");
  });

  it("forgets hidden values of entries that it cannot undo", () => {
    const { store, table } = wholeTable(parse("a|b c|d"));
    table.setCell(0, 0, "x");
    table.deleteRow(0);
    store.dispatch(DocumentActions.insert(byteOffset(3), "x"));
    const state = store.getSnapshot();
    const entries = pstackToArray(state.history.undoStack);
    const typed = entries.pop()!;
    const change = { ...typed.changes[0], position: byteOffset(99) } as HistoryTextChange;
    const undoStack = pstackFromArray([...entries, { ...typed, changes: [change] as const }]);
    const stale = withState(state, { history: { ...state.history, undoStack } });
    const { state: next, historyDropped } = reduceDocument(stale, DocumentActions.undo());
    expect(historyDropped).toMatchObject({ undo: 3, reason: "stale" });
    expect(next.table!.hidden.size).toBe(0);
  });

  it("starts a new entry after a remote edit in a group", () => {
    const { store, table, text } = wholeTable(parse("a|b"));
    withTransaction(
      store,
      () => {
        table.setCell(0, 0, "x");
        store.dispatch(
          DocumentActions.applyRemote([{ type: "insert", start: byteOffset(3), text: "!" }]),
        );
        table.insertColumn(2);
      },
      { groupHistory: true },
    );
    expect(getUndoCount(store.getSnapshot())).toBe(2);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("x|b!\n");
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("a|b!\n");
  });

  it("leaves a cell alone that another user changed", () => {
    const { store, table, text } = wholeTable(parse("a|b c|d"));
    const type = (offset: number) =>
      store.dispatch(
        DocumentActions.applyRemote([{ type: "insert", start: byteOffset(offset), text: "!" }]),
      );
    table.setCell(1, 1, "old");
    table.pasteCells(0, 0, [["1", "2"]]);
    type(1);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("1!|b\nc|old\n");
    store.dispatch(DocumentActions.redo());
    expect(text()).toBe("1!|2\nc|old\n");
    store.dispatch(DocumentActions.undo());
    // Nothing is left to undo in the older entry, so the one below it is undone.
    table.setCell(0, 0, "x");
    type(1);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("x!|b\nc|d\n");
    expect(getUndoCount(store.getSnapshot())).toBe(0);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("x!|b\nc|d\n");
  });

  it("drops an entry with nothing left to undo", () => {
    const { store, table } = wholeTable(parse("a|b"));
    table.setCell(0, 0, "x");
    store.dispatch(
      DocumentActions.applyRemote([{ type: "insert", start: byteOffset(0), text: "!" }]),
    );
    const { state, historyDropped } = reduceDocument(store.getSnapshot(), DocumentActions.undo());
    expect(historyDropped).toMatchObject({ undo: 1, redo: 0, reason: "stale" });
    expect(getUndoCount(state) + getRedoCount(state)).toBe(0);
  });

  it("does not report an earlier history loss for a no-op remote action", () => {
    const { store } = wholeTable(parse("a|b"));
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    const remote = DocumentActions.applyRemote([
      { type: "insert", start: byteOffset(0), text: "!" },
    ]);
    const first = reduceDocument(store.getSnapshot(), remote);
    expect(first.historyDropped).toMatchObject({ reason: "remote", undo: 1 });
    const next = reduceDocument(first.state, DocumentActions.applyRemote([]));
    expect(next.state).toBe(first.state);
    expect(next.historyDropped).toBeNull();
  });

  it("keeps table changes when a remote edit ends the text changes", () => {
    const { store, table, text } = wholeTable(parse("a|b"));
    withTransaction(
      store,
      () => {
        store.dispatch(DocumentActions.insert(byteOffset(1), "1"));
        table.insertColumn(0);
      },
      { groupHistory: true },
    );
    store.dispatch(DocumentActions.insert(byteOffset(0), "2"));
    const remote = DocumentActions.applyRemote([
      { type: "insert", start: byteOffset(2), text: "!" },
    ]);
    const { historyDropped } = reduceDocument(store.getSnapshot(), remote);
    expect(historyDropped).toMatchObject({ undo: 1, redo: 0, reason: "remote", grouped: false });
    store.dispatch(remote);
    expect(getUndoCount(store.getSnapshot())).toBe(1);
    store.dispatch(DocumentActions.undo());
    expect(text()).toBe("!a1|b\n");
  });

  it("forgets hidden values that no undo can show, but not their marks", () => {
    const { store, table } = wholeTable(parse("a|b c|d e|f"));
    const hidden = () => {
      const { hidden: blocks } = store.getSnapshot().table!;
      return [...blocks.values()].reduce((n, { rows, cells }) => n + rows.size + cells.size, 0);
    };
    const row = query.getRowRef(store.getSnapshot(), 0)!;
    table.pasteCells(0, 0, [
      ["1", "2"],
      ["3", "4"],
    ]);
    table.deleteRow(0);
    table.deleteColumn(0);
    expect(hidden()).toBe(2);
    store.dispatch(DocumentActions.historyClear());
    expect(hidden()).toBe(0);
    expect(query.findRow(store.getSnapshot(), row)).toEqual({ status: "deleted", fileRow: 0 });

    table.insertRow(0, ["x"]);
    store.dispatch(DocumentActions.undo());
    expect(hidden()).toBe(1);
    // A new edit ends redo, and with it the inserted row.
    table.deleteRow(1);
    expect(hidden()).toBe(0);
    store.dispatch(DocumentActions.undo());
    expect(show(textOf(store.getSnapshot()))).toBe("4\nf\n");
  });

  it("forgets them at once without history", () => {
    const { store, table } = wholeTable(parse("a|b c|d"), { historyLimit: 0 });
    table.setCell(0, 0, "x");
    table.deleteRow(0);
    expect(store.getSnapshot().table!.hidden.size).toBe(0);
  });

  it.each(["", "z"])("forgets the hidden value %o, so its chunk can leave", (value) => {
    const { store, subject, table } = chunkedTable([parse("a|b"), parse("c|d")]);
    subject.load(0);
    subject.load(1);
    store.dispatch(DocumentActions.insert(byteOffset(4), "x"));
    table.insertColumn(1, { value: "q" });
    table.setCell(1, 1, value);
    table.deleteColumn(1);
    store.dispatch(DocumentActions.delete(byteOffset(4), byteOffset(5)));
    expect(subject.evict(1)).toBe(false);
    store.dispatch(DocumentActions.historyClear());
    expect(store.getSnapshot().table!.hidden.size).toBe(0);
    expect(subject.evict(1)).toBe(true);
  });

  it("counts the values it keeps toward historyMaxBytes", () => {
    const { store, table } = wholeTable(parse("a|b c|d"), { historyMaxBytes: 5000 });
    table.setCell(0, 0, "x".repeat(1000));
    table.deleteRow(0);
    expect(getUndoCount(store.getSnapshot())).toBe(2);
    table.setCell(0, 0, "y".repeat(1500));
    expect(getUndoCount(store.getSnapshot())).toBe(2);
  });
});

describe("the size of history", () => {
  const sizeOf = ({ history }: DocumentState) =>
    [...pstackToArray(history.undoStack), ...pstackToArray(history.redoStack)].reduce(
      (sum, entry) => sum + historyEntrySize(entry),
      0,
    );
  const long = "x".repeat(100_000);

  it("charges an operation for each chunk delta when enforcing the byte limit", () => {
    const file = Array.from({ length: 16 }, () => parse("a|b"));
    const { store, subject, table } = chunkedTable(file, { historyMaxBytes: 1000 });
    file.forEach((_, i) => subject.load(i));
    table.deleteRow(0, file.length);
    expect(query.getRowCount(store.getSnapshot()).resident).toBe(0);
    expect(getUndoCount(store.getSnapshot())).toBe(0);
  });

  it("charges a shared column default once per operation, including after replay", () => {
    const value = "界".repeat(100);
    const { store, table } = wholeTable(parse("a b"), { historyMaxBytes: 5000 });
    const empty = wholeTable(parse("a b"), { historyMaxBytes: 5000 });
    table.insertColumn(0, { count: 3, value });
    empty.table.insertColumn(0, { count: 3 });
    const extra = () => sizeOf(store.getSnapshot()) - sizeOf(empty.store.getSnapshot());
    const bytes = encode(value).length;
    expect(extra()).toBe(bytes);
    table.deleteColumn(0, 3);
    empty.table.deleteColumn(0, 3);
    for (const action of ["undo", "undo", "redo", "redo"] as const) {
      store.dispatch(DocumentActions[action]());
      empty.store.dispatch(DocumentActions[action]());
      expect(extra()).toBe(2 * bytes);
    }
  });

  it("applies the history budget to column defaults on insertion and deletion", () => {
    const { store, table } = wholeTable(parse("a"), { historyMaxBytes: 5000 });
    table.insertColumn(1, { value: long });
    expect(getUndoCount(store.getSnapshot())).toBe(0);
    expect(query.getCellText(store.getSnapshot(), 0, 1)).toBe(long);
    table.deleteColumn(1);
    expect(getUndoCount(store.getSnapshot())).toBe(0);
    expect(store.getSnapshot().table!.columns[1]!.value).toBe("");
  });

  it("counts the values of an inserted row from the start", () => {
    const { store, table } = wholeTable(parse("a|b"), { historyMaxBytes: 200_000 });
    table.insertRow(0, [long]);
    const size = sizeOf(store.getSnapshot());
    expect(size).toBeGreaterThan(100_000);
    table.insertRow(0, ["y"]);
    for (const action of ["undo", "undo", "redo", "redo"] as const) {
      const before = sizeOf(store.getSnapshot());
      store.dispatch(DocumentActions[action]());
      expect(sizeOf(store.getSnapshot())).toBe(before);
    }
    // The oldest entry goes, since the two long values do not fit together.
    table.insertRow(0, [long]);
    expect(getUndoCount(store.getSnapshot())).toBe(2);
  });

  it("keeps no values over the limit after undo", () => {
    const { store, table } = wholeTable(parse("a|b"), { historyMaxBytes: 5000 });
    table.setCell(0, 0, "c");
    table.insertRow(0, [long]);
    expect(getUndoCount(store.getSnapshot())).toBe(0);
    store.dispatch(DocumentActions.undo());
    expect(store.getSnapshot().table!.hidden.size).toBe(0);
    expect(sizeOf(store.getSnapshot())).toBeLessThanOrEqual(5000);
  });

  it("stays as it is through undo and redo of random operations", () => {
    for (let seed = 1; seed <= RUNS * 4; seed++) {
      const rng = makeDeterministicRng(seed);
      const pick = (low: number, high: number) => randomInt(rng, low, high);
      const value = () => ["", "x", "value"][pick(0, 2)]!;
      const { store, table } = wholeTable(parse("a|b|c d|e|f g|h|i"));
      for (let step = 0; step < 10; step++) {
        const rows = query.getRowCount(store.getSnapshot()).resident;
        const columns = query.getColumnCount(store.getSnapshot());
        const kind = pick(0, 4);
        if (kind === 0) table.insertRow(pick(0, rows - 1), [value(), value()].slice(0, columns));
        else if (kind === 1 && rows > 1) table.deleteRow(pick(0, rows - 1));
        else if (kind === 2) table.insertColumn(pick(0, columns), { value: value() });
        else if (kind === 3 && columns > 1) table.deleteColumn(pick(0, columns - 1));
        else table.setCell(pick(0, rows - 1), pick(0, columns - 1), value());
      }
      const size = sizeOf(store.getSnapshot());
      for (let i = 0; i < 25; i++) {
        store.dispatch(DocumentActions[rng() < 0.6 ? "undo" : "redo"]());
        expect(sizeOf(store.getSnapshot()), `seed ${seed}`).toBe(size);
      }
    }
  });
});

describe("ranges over cells that go", () => {
  type Opened = ReturnType<typeof chunkedTable>;
  const LOAD = [0, 2];
  /** The text of the selection and of the attention, once chunk 1 is loaded. */
  const covered = ({ store }: Opened, file: readonly Cells[]) => {
    const load = DocumentActions.loadChunk(1, encode(rowsText(file[1]!)));
    const state = documentReducer(store.getSnapshot(), load);
    const { pieceTable, attention, selection } = state;
    const { anchor, head } = selection.ranges[0];
    const [mark] = [...resolveAllAttentions(pieceTable.root, attention).values()];
    return [
      [anchor, head],
      [mark!.startOffset, mark!.endOffset],
    ].map(([a, b]) => {
      const [start, end] = [Math.min(a!, b!), Math.max(a!, b!)];
      // An end behind a missing chunk also takes in the line break before it.
      return show(getText(pieceTable, byteOffset(start), byteOffset(end))).replace(/^\n|\n$/g, "");
    });
  };
  /** A table with chunk 1 missing and one with all chunks, both with the range. */
  const openBoth = (
    file: readonly Cells[],
    from: readonly [row: number, col: number],
    to: readonly [row: number, col: number],
  ) =>
    [LOAD, [0, 1, 2]].map((chunks) => {
      const opened = chunkedTable(file);
      for (const chunk of chunks) opened.subject.load(chunk);
      const state = opened.store.getSnapshot();
      const missing = file[1]!.length;
      const line = (row: number) =>
        row >= file[0]!.length && !chunks.includes(1) ? row - missing : row;
      const { start } = query.getCellRange(state, line(from[0]), from[1])!;
      const { end } = query.getCellRange(state, line(to[0]), to[1])!;
      opened.store.dispatch(DocumentActions.setSelection([{ anchor: start, head: end }]));
      opened.store.dispatch(DocumentActions.createAttention(start, end));
      return opened;
    });

  const file = [parse("a|b c|d"), parse("e|f"), parse("g|h i|j")];
  it.each<[string, [number, number], [number, number], (t: Store["table"]) => void, string]>([
    ["the row before the gap", [1, 0], [3, 1], (t) => t.deleteRow(1), "e|f\ng|h"],
    ["the row after the gap", [1, 0], [3, 1], (t) => t.deleteRow(2), "c|d\ne|f"],
    ["the rows on both sides of the gap", [1, 0], [3, 1], (t) => t.deleteRow(1, 2), "e|f"],
    ["the last cell before the gap", [1, 1], [3, 1], (t) => t.deleteColumn(1), "e\ng"],
    ["the first cell after the gap", [1, 0], [3, 0], (t) => t.deleteColumn(0), "d\nf"],
  ])("keep a missing chunk without %s", (_, from, to, step, expected) => {
    for (const opened of openBoth(file, from, to)) {
      const full = opened.subject.isLoaded(1);
      if (full && expected.startsWith("e|f")) opened.table.deleteRow(1);
      if (full && expected.endsWith("e|f")) {
        const row = query.findRow(opened.store.getSnapshot(), [2, 0]) as { row: number };
        opened.table.deleteRow(row.row);
      }
      if (!full || !expected.includes("e|f")) step(opened.table);
      expect(covered(opened, file)).toEqual([expected, expected]);
      // What comes next to the range later stays out of it.
      if (!full) {
        opened.table.insertColumn(0, { value: "N" });
        opened.table.deleteColumn(0);
        expect(covered(opened, file)).toEqual([expected, expected]);
      }
    }
  });

  it("are the same as in a table that is all loaded", { timeout: 30_000 }, () => {
    let held = 0;
    /** Whether a range starts or ends in chunk 1, which `store` has. */
    const endsInChunk1 = ({ store }: Opened) => {
      const state = store.getSnapshot();
      const { anchor, head } = state.selection.ranges[0];
      const [mark] = [...resolveAllAttentions(state.pieceTable.root, state.attention).values()];
      return [anchor, head, mark!.startOffset, mark!.endOffset].some((offset) => {
        const cell = query.findCellAtPosition(state, offset);
        return cell !== null && query.getRowRef(state, cell.row)![0] === 1;
      });
    };
    for (let seed = 1; seed <= RUNS * 12; seed++) {
      const rng = makeDeterministicRng(seed);
      const pick = (low: number, high: number) => randomInt(rng, low, high);
      const width = pick(1, 3);
      let next = 0;
      const value = () => `v${next++}`;
      const cells = [pick(1, 3), pick(1, 2), pick(1, 3)].map((rows) =>
        Array.from({ length: rows }, () => Array.from({ length: width }, value)),
      );
      const [before, missing, after] = cells.map((rows) => rows.length) as [number, number, number];
      const resident = [
        ...Array.from({ length: before }, (_, i) => i),
        ...Array.from({ length: after }, (_, i) => before + missing + i),
      ];
      const first = pick(0, resident.length - 1);
      const last = pick(first, resident.length - 1);
      const from = [resident[first]!, pick(0, width - 1)] as const;
      const to = [resident[last]!, pick(first === last ? from[1] : 0, width - 1)] as const;
      const both = openBoth(cells, from, to);
      const [partial] = both as [Opened, Opened];
      const log = [`seed ${seed}: ${JSON.stringify(cells)} ${from} to ${to}`];
      const dispatch = (action: Parameters<Store["dispatch"]>[0]) =>
        both.forEach(({ store }) => store.dispatch(action));
      let atGap = false;
      let comparesSelection = true;
      for (let step = 0; step < 8; step++) {
        const state = partial.store.getSnapshot();
        const id = `s${step}`;
        const columns = state.table!.visibleColumns.map(({ ref }) => ref);
        // Rows of the file, but not the first and the last one, which hold the ends of
        // the text: a range that starts or ends there has no text left to stay with.
        const lines = Array.from(
          { length: query.getRowCount(state).resident },
          (_, row) => query.getRowRef(state, row)!,
        );
        const rows = lines.filter(([source]) => typeof source === "number");
        const row = rows[pick(0, rows.length - 1)]!;
        const kind = pick(0, 6);
        // A range that ends at the missing chunk is in none of its cells, so it cannot
        // tell which of them a change of the columns takes.
        if (atGap && kind !== 0 && kind !== 1 && kind !== 4) break;
        const change: TableEdit | null =
          kind <= 1
            ? row === rows[0] || row === rows.at(-1)
              ? null
              : { type: "row-delete", id, rows: [{ first: row, count: 1 }] }
            : kind === 2
              ? columns.length === 1
                ? null
                : { type: "column-delete", id, columns: [columns[pick(0, columns.length - 1)]!] }
              : kind === 3
                ? {
                    type: "column-insert",
                    id,
                    before: columns[pick(0, columns.length)] ?? null,
                    count: 1,
                    value: value(),
                  }
                : kind === 4
                  ? {
                      type: "row-insert",
                      id,
                      anchor: row,
                      side: "before",
                      afterChunk: (row[0] as number) - 1,
                      columns,
                      rows: [columns.map(value).join(US)],
                    }
                  : null;
        if (kind >= 5) dispatch(kind === 5 ? DocumentActions.undo() : DocumentActions.redo());
        else if (change !== null) dispatch(DocumentActions.applyTableChanges([change]));
        else continue;
        log.push(change === null ? `${kind}` : JSON.stringify(change));
        // A selection that ends at the start of a row takes in a row that comes there.
        // One that ends in the missing chunk only does in the table without it.
        if (atGap && kind === 4) comparesSelection = false;
        const [actual, expected] = both.map((opened) =>
          covered(opened, cells).slice(comparesSelection ? 0 : 1),
        );
        expect(actual, log.join("\n")).toEqual(expected);
        atGap = endsInChunk1(both[1]!);
        if (cells[1]!.flat().some((cell) => expected!.at(-1)!.includes(cell))) held++;
      }
    }
    expect(held).toBeGreaterThan(RUNS * 5);
  });
});

describe("the selection", () => {
  const open = () => {
    const opened = wholeTable(parse("a|bcd e|f"));
    const { store } = opened;
    const at = () => store.getSnapshot().selection.ranges[0].head as number;
    const select = (anchor: number, head = anchor) =>
      store.dispatch(
        DocumentActions.setSelection([{ anchor: byteOffset(anchor), head: byteOffset(head) }]),
      );
    return { ...opened, at, select };
  };

  it("stays in its cell", () => {
    const { store, table, at, select } = open();
    select(3, 4);
    table.insertRow(0, ["new"]);
    table.insertColumn(1);
    // "new||\na||bcd\n": two bytes into "bcd".
    expect(at()).toBe(11);
    expect(store.getSnapshot().selection.ranges[0].anchor).toBe(10);
    store.dispatch(DocumentActions.undo());
    store.dispatch(DocumentActions.undo());
    expect(store.getSnapshot().selection.ranges[0]).toEqual({ anchor: 3, head: 4 });
    store.dispatch(DocumentActions.redo());
    expect(at()).toBe(9);
  });

  it("moves to the next column when its own goes", () => {
    const { store, table } = wholeTable(parse("ab|cd|ef gh|ij|kl"));
    store.dispatch(DocumentActions.setSelection([{ anchor: byteOffset(1), head: byteOffset(1) }]));
    table.deleteColumn(0);
    expect(store.getSnapshot().selection.ranges[0].head).toBe(0);
  });

  it("is recorded in a row with too many cells", () => {
    const wide = chunkedTable([parse("a|b"), parse("cd|e")], { table: {} });
    wide.store.dispatch(DocumentActions.loadChunk(1, encode(`c${US}d${US}\n`)));
    wide.store.dispatch(
      DocumentActions.setSelection([{ anchor: byteOffset(4), head: byteOffset(4) }]),
    );
    wide.store.dispatch(DocumentActions.insert(byteOffset(4), "x"));
    wide.store.dispatch(DocumentActions.undo());
    expect(wide.text()).toBe("c|d|\n");
    // The end of the second cell, as no column goes with the third.
    expect(wide.store.getSnapshot().selection.ranges[0].head).toBe(3);
  });

  it("moves to the nearest place when its cell goes", () => {
    const { store, table, at, select } = open();
    select(4);
    table.deleteColumn(1);
    // "a\ne\n": the end of the row has no column after it, so the one before.
    expect(at()).toBe(0);
    store.dispatch(DocumentActions.undo());
    expect(at()).toBe(4);
    table.deleteColumn(0);
    expect(at()).toBe(2);
    table.deleteRow(0);
    expect(at()).toBe(0);
    table.deleteRow(0);
    expect(at()).toBe(0);
    for (let i = 0; i < 3; i++) store.dispatch(DocumentActions.undo());
    expect(at()).toBe(4);
  });

  it.each<[string, string, (table: Store["table"]) => void, string]>([
    ["its row goes", "a|b [c|d] e|f", (t) => t.deleteRow(1), ""],
    ["its last row goes", "a|b [c|d]", (t) => t.deleteRow(1), ""],
    ["its first row goes", "a|[b c]|d", (t) => t.deleteRow(0), "c"],
    ["its first cell goes", "a|[b c]|d", (t) => t.deleteColumn(1), "c"],
    ["its last cell goes", "a|[b c]|d", (t) => t.deleteColumn(0), "b"],
    ["its last row goes", "a|[b c|d] e|f", (t) => t.deleteRow(1), "b"],
    ["its last column goes", "[a|b]|c", (t) => t.deleteColumn(1), "a"],
    ["its only cell goes", "a|[b]|c", (t) => t.deleteColumn(1), ""],
    ["the row after its line break goes", "[a|b ]c|d e|f", (t) => t.deleteRow(1), "a|b\n"],
    ["the first column goes", "[a|b ]c|d", (t) => t.deleteColumn(0), "b\n"],
    ["a column comes into it", "[a|b]", (t) => t.insertColumn(1, { value: "N" }), "a|N|b"],
  ])("covers no other cells when %s", (_, text, step, expected) => {
    const [start, end] = [text.indexOf("["), text.indexOf("]") - 1];
    for (const [anchor, head] of [
      [start, end],
      [end, start],
    ] as const) {
      const { store, table } = wholeTable(parse(text.replace(/[[\]]/g, "")));
      const range = [{ anchor: byteOffset(anchor), head: byteOffset(head) }] as const;
      store.dispatch(DocumentActions.setSelection([...range]));
      step(table);
      const check = () => {
        const { selection, pieceTable } = store.getSnapshot();
        const { anchor: from, head: to } = selection.ranges[0];
        const [low, high] = anchor < head ? [from, to] : [to, from];
        expect(high).toBeGreaterThanOrEqual(low);
        expect(show(getText(pieceTable, low, high))).toBe(expected);
      };
      check();
      store.dispatch(DocumentActions.undo());
      expect(store.getSnapshot().selection.ranges[0]).toEqual(range[0]);
      store.dispatch(DocumentActions.redo());
      check();
    }
  });

  it("does not stop inside a character or an escape", () => {
    const { table, at, select } = open();
    select(3);
    table.setCell(0, 1, "é");
    expect(at()).toBe(2);
    select(4);
    table.setCell(0, 1, "\n\n");
    expect(at()).toBe(4);
    select(5);
    table.setCell(0, 1, "é\n");
    expect(at()).toBe(4);
  });

  it("keeps the end of the text", () => {
    const { table, store, at, select } = open();
    select(store.getSnapshot().pieceTable.totalLength);
    table.insertRow(0);
    expect(at()).toBe(store.getSnapshot().pieceTable.totalLength);
  });

  it("goes where a chunk was that left", () => {
    const opened = chunkedTable([parse("a|b"), parse("c|d"), parse("e|f")]);
    const { store, subject, table } = opened;
    for (let chunk = 0; chunk < 3; chunk++) subject.load(chunk);
    store.dispatch(DocumentActions.setSelection([{ anchor: byteOffset(6), head: byteOffset(6) }]));
    table.insertColumn(0);
    expect(subject.evict(1)).toBe(true);
    store.dispatch(DocumentActions.undo());
    expect(store.getSnapshot().selection.ranges[0].head).toBe(4);
    subject.load(1);
    // The caret waits in front of its row.
    expect(store.getSnapshot().selection.ranges[0].head).toBe(4);
  });

  describe("next to chunks that are not loaded", () => {
    type Step = (opened: ReturnType<typeof chunkedTable>) => void;
    const undo: Step = ({ store }) => store.dispatch(DocumentActions.undo());
    const steps: [string, Step][] = [
      ["setting a cell", ({ table }) => table.setCell(0, 0, "Zz")],
      ["inserting a column", ({ table }) => table.insertColumn(2)],
      ["inserting a row", ({ table }) => table.insertRow(0, ["x", "y"])],
      ["undo", (opened) => (opened.table.insertColumn(0), undo(opened))],
      [
        "undo and redo",
        (opened) => {
          opened.table.deleteColumn(0);
          undo(opened);
          opened.store.dispatch(DocumentActions.redo());
        },
      ],
    ];
    /** The selection as rows of the file, or "end". */
    const rowsOf = ({ store }: { store: Store }) => {
      const state = store.getSnapshot();
      const { anchor, head } = state.selection.ranges[0];
      return [anchor, head].map((offset) => {
        const at = query.findCellAtPosition(state, offset);
        return at === null ? "end" : query.toFileLine(state, at.row)!.startLine;
      });
    };
    const open = (anchor: number, head: number, evicted: readonly number[]) => {
      const opened = chunkedTable([
        parse("a|b c|d"),
        parse("e|f g|h"),
        parse("i|j k|l"),
        parse("m|n o|p"),
      ]);
      for (let chunk = 0; chunk < 4; chunk++) opened.subject.load(chunk);
      opened.store.dispatch(
        DocumentActions.setSelection([{ anchor: byteOffset(anchor), head: byteOffset(head) }]),
      );
      for (const chunk of evicted) expect(opened.subject.evict(chunk)).toBe(true);
      return opened;
    };

    it.each(steps)("stays there after %s", (_, step) => {
      for (const [anchor, head, evicted] of [
        // A caret in a chunk that left, alone, with others, and at the end of the file.
        [12, 12, [1]],
        [12, 12, [1, 2]],
        [20, 20, [1, 2]],
        [28, 28, [3]],
        [32, 32, [3]],
        [32, 32, [2, 3]],
        // Ranges that end or start where a chunk was.
        [0, 8, [1]],
        [0, 16, [1]],
        [16, 24, [1]],
        [8, 24, [1]],
        [20, 0, [1, 2]],
      ] as const) {
        const moved = open(anchor, head, evicted);
        const still = open(anchor, head, evicted);
        step(moved);
        // The selection that a checkpoint keeps has the same place.
        const copy = reopened(moved.store);
        for (const chunk of evicted) {
          moved.subject.load(chunk);
          still.subject.load(chunk);
        }
        const added = query.getRowCount(moved.store.getSnapshot()).resident - 8;
        expect(rowsOf(moved)).toEqual(
          rowsOf(still).map((row) => (typeof row === "number" ? row + added : row)),
        );
        expect(copy.getSnapshot().selection.ranges).toHaveLength(1);
      }
    });

    it("is where it was when every chunk is evicted", () => {
      const opened = open(20, 20, [0, 1, 2, 3]);
      opened.table.insertColumn(0);
      undo(opened);
      for (let chunk = 0; chunk < 4; chunk++) opened.subject.load(chunk);
      expect(rowsOf(opened)).toEqual([4, 4]);
    });
  });
});

describe("attention", () => {
  const marksOf = ({ getSnapshot }: Store) => {
    const { pieceTable, attention } = getSnapshot();
    return [...resolveAllAttentions(pieceTable.root, attention).values()].map(
      ({ startOffset, endOffset }) => show(getText(pieceTable, startOffset, endOffset)),
    );
  };
  /** Tables with an attention on the text in brackets, in memory and in chunks of a row. */
  const marked = (text: string) => {
    const start = text.indexOf("[");
    const end = text.indexOf("]") - 1;
    const rows = parse(text.replace(/[[\]]/g, ""));
    const chunked = chunkedTable(rows.map((row) => [row]));
    rows.forEach((_, chunk) => chunked.subject.load(chunk));
    return [wholeTable(rows), chunked].map((opened) => {
      opened.store.dispatch(DocumentActions.createAttention(byteOffset(start), byteOffset(end)));
      return opened;
    });
  };
  const undo = ({ store }: { store: Store }) => void store.dispatch(DocumentActions.undo());
  const redo = ({ store }: { store: Store }) => void store.dispatch(DocumentActions.redo());

  it.each<[string, string, (table: Store["table"]) => void, string, string]>([
    ["a column goes after it", "a|[b]|c", (t) => t.deleteColumn(2), "b", "b"],
    ["a column goes before it", "a|[b]|c", (t) => t.deleteColumn(0), "b", "b"],
    ["a column comes before it", "a|[b]|c", (t) => t.insertColumn(1, { value: "N" }), "b", "b"],
    ["a column comes after it", "a|[b]|c", (t) => t.insertColumn(2, { value: "N" }), "b", "b"],
    ["a column comes first", "[a]|b", (t) => t.insertColumn(0, { value: "N" }), "a", "a"],
    ["a column comes last", "a|[b]", (t) => t.insertColumn(2, { value: "N" }), "b", "b"],
    ["a column comes into it", "[a|b]|c", (t) => t.insertColumn(1, { value: "N" }), "a|N|b", "a|b"],
    ["the last of its columns goes", "[a|b]|c", (t) => t.deleteColumn(1), "a", "a"],
    ["a column comes after its delimiter", "[a|]b", (t) => t.insertColumn(1), "a|", "a|"],
    [
      "a column comes first in rows of several chunks",
      "[a|b c|d ]e|f",
      (t) => t.insertColumn(0, { value: "N" }),
      "a|b\nN|c|d\n",
      "a|b\nc|d\n",
    ],
    ["a column comes before its empty cell", "[a|]", (t) => t.insertColumn(1), "a||", "a|"],
    ["a column comes before its row", "a|b [c|d ]e|f", (t) => t.insertColumn(0), "c|d\n", "c|d\n"],
    ["a row comes before it", "a|b [c]|d", (t) => t.insertRow(1, ["x", "y"]), "c", "c"],
    ["a row comes after it", "[a|b ]c|d", (t) => t.insertRow(1, ["x", "y"]), "a|b\n", "a|b\n"],
    ["the row after it goes", "[a|b ]c|d", (t) => t.deleteRow(1), "a|b\n", "a|b\n"],
    ["the row before it goes", "a|b [c]|d", (t) => t.deleteRow(0), "c", "c"],
    [
      "a row comes into it",
      "[a|b c|d ]e|f",
      (t) => t.insertRow(1, ["x", "y"]),
      "a|b\nx|y\nc|d\n",
      "a|b\nc|d\n",
    ],
    ["its cell is set", "a|[b]|c", (t) => t.setCell(0, 1, "new"), "new", "b"],
    ["its cell is cleared", "a|[b]|c", (t) => t.setCell(0, 1, ""), "", "b"],
    ["its empty cell is set", "a|[]|c", (t) => t.setCell(0, 1, "new"), "new", ""],
    ["a part of its cell is replaced", "a|b[c]d", (t) => t.setCell(0, 1, "new"), "", ""],
    [
      "the cell after its rows is set",
      "[a|b ]c|d",
      (t) => t.setCell(1, 0, "new"),
      "a|b\n",
      "a|b\n",
    ],
    ["the cell before it is set", "a|[b]", (t) => t.setCell(0, 0, "new"), "b", "b"],
    ["the end of its first row goes", "a|[b c|d]", (t) => t.deleteColumn(1), "c", "c"],
    ["the start of its last row goes", "a|[b c]|d", (t) => t.deleteColumn(0), "b", "b"],
    ["its last row goes", "[a|b c]|d", (t) => t.deleteRow(1), "a|b", "a|b"],
    ["its last row goes with the break", "[a|b c|d ]e|f", (t) => t.deleteRow(1), "a|b\n", "a|b\n"],
    ["its cell and the row break go", "a|[b ]c|d", (t) => t.deleteColumn(1), "", ""],
  ])("stays on its cells when %s", (_, text, step, done, undone) => {
    for (const opened of marked(text)) {
      const { store } = opened;
      step(store.table);
      expect(marksOf(store)).toEqual([done]);
      for (let i = 0; i < 2; i++) {
        undo(opened);
        expect(marksOf(store)).toEqual([undone]);
        redo(opened);
        expect(marksOf(store)).toEqual([done]);
      }
      expect(marksOf(reopened(store))).toEqual([done]);
    }
  });

  it("moves once when a change deletes many rows", () => {
    const spy = vi.spyOn(attentions, "attentionEndsTouched");
    const rows = parse("a b c  d e f");
    const remove = (opened: { store: Store }, ...gone: number[]) => {
      const state = opened.store.getSnapshot();
      const ranges = gone.map((row) => ({ first: query.getRowRef(state, row)!, count: 1 }));
      opened.store.dispatch(
        DocumentActions.applyTableChanges([{ type: "row-delete", id: "gone", rows: ranges }]),
      );
    };
    for (const [text, gone, expected] of [
      ["a [b c  d e] f", [0, 2, 4], "b\n\ne"],
      ["a [b c  d e] f", [1, 3, 5], "c\nd"],
      // The end goes past the empty row, which goes too, to the end of the row before it.
      ["a [b c  d] e f", [3, 4], "b\nc"],
      ["a b [c  d] e f", [2, 3, 5], "d"],
      ["a b [c  d] e f", [0, 2, 3, 4], ""],
      ["[a b c  d e f]", [0, 1, 3, 5, 6], "c\nd"],
    ] as const) {
      for (const opened of marked(text)) {
        spy.mockClear();
        remove(opened, ...gone);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(marksOf(opened.store), text).toEqual([expected]);
        // Rows that come back go between the ends when they were there.
        undo(opened);
        expect(spy).toHaveBeenCalledTimes(2);
        redo(opened);
        expect(marksOf(opened.store), text).toEqual([expected]);
        undo(opened);
        expect(opened.text()).toBe(show(rowsText(rows)));
      }
    }
    spy.mockRestore();
  });

  it("keeps a missing chunk when one change deletes rows on both sides of it", () => {
    const file = [parse("a b c"), parse("m"), parse("d e f")];
    // From `b` to `e`.
    for (const [gone, expected] of [
      [
        [
          [0, 1],
          [2, 0],
        ],
        "c\nm\ne",
      ],
      [
        [
          [0, 2],
          [2, 0],
        ],
        "b\nm\ne",
      ],
      [
        [
          [0, 1],
          [0, 2],
          [2, 0],
          [2, 1],
        ],
        "m\n",
      ],
    ] as const) {
      const { store, subject } = chunkedTable(file);
      subject.load(0);
      subject.load(2);
      store.dispatch(DocumentActions.createAttention(byteOffset(2), byteOffset(9)));
      const rows = gone.map((first) => ({ first, count: 1 }));
      store.dispatch(DocumentActions.applyTableChanges([{ type: "row-delete", id: "gone", rows }]));
      subject.load(1);
      expect(marksOf(store)).toEqual([expected]);
    }
  });

  it.each<[string, (table: Store["table"]) => void]>([
    ["a cell after it changes", (table) => table.setCell(2, 0, "Q")],
    ["a cell before it changes", (table) => table.setCell(0, 0, "Q")],
    ["a row comes after it", (table) => table.insertRow(2, ["Q"], { side: "after" })],
    ["a row comes before it", (table) => table.insertRow(0, ["Q"])],
    ["a row after it goes", (table) => table.deleteRow(2)],
  ])("stays on a missing chunk when %s", (_, step) => {
    const { store, subject, table } = chunkedTable([parse("a b"), parse("m"), parse("x y z")]);
    subject.load(0);
    subject.load(2);
    // From `b` to `x`. Without these rows, only the missing chunk is left.
    store.dispatch(DocumentActions.createAttention(byteOffset(2), byteOffset(5)));
    table.deleteRow(2);
    table.deleteRow(1);
    step(table);
    for (const action of [null, DocumentActions.undo(), DocumentActions.redo()]) {
      if (action !== null) store.dispatch(action);
      const load = DocumentActions.loadChunk(1, encode("m\n"));
      const { pieceTable, attention } = documentReducer(store.getSnapshot(), load);
      const [mark] = [...resolveAllAttentions(pieceTable.root, attention).values()];
      expect(getText(pieceTable, mark!.startOffset, mark!.endOffset)).toBe("m\n");
    }
  });

  it("is left alone when it points at nothing", () => {
    const { store } = wholeTable(parse("a b c"));
    store.dispatch(DocumentActions.createAttention(byteOffset(0), byteOffset(1)));
    const state = store.getSnapshot();
    const [[id, mark]] = [...state.attention.attentions] as [[AttentionID, Attention]];
    const nowhere = { ...mark.start, boundary: 99 };
    const attentions = new Map([[id, { ...mark, start: nowhere, end: nowhere }]]);
    const next = documentReducer(
      withState(state, { attention: { ...state.attention, attentions } }),
      DocumentActions.applyTableChanges([
        { type: "cell-set", row: [0, 1], column: 0, value: "x" },
        { type: "row-delete", id: "gone", rows: [{ first: [0, 0], count: 1 }] },
      ]),
    );
    expect(textOf(next)).toBe("x\nc\n");
    expect(next.attention.attentions.get(id)!.start).toEqual(nowhere);
  });

  it("does not take in what comes next to it after cells at its ends went", () => {
    for (const opened of marked("a0|[b0 a1|b1] a2|b2")) {
      opened.table.deleteColumn(1);
      opened.table.insertRow(1, ["new"]);
      expect(marksOf(opened.store)).toEqual(["a1"]);
    }
    for (const opened of marked("[a0|b0 a1]|b1 a2|b2")) {
      opened.table.deleteRow(1);
      opened.table.insertColumn(2, { value: "new" });
      expect(marksOf(opened.store)).toEqual(["a0|b0"]);
    }
    for (const opened of marked("a0|[b0 a1|b1] a2|b2")) {
      opened.table.deleteRow(1);
      opened.table.deleteColumn(1);
      expect(marksOf(opened.store)).toEqual([""]);
      undo(opened);
      undo(opened);
      expect(marksOf(opened.store)).toEqual([""]);
    }
  });

  describe("that became empty", () => {
    const rangesOf = (state: DocumentState) =>
      [...resolveAllAttentions(state.pieceTable.root, state.attention).values()].map(
        ({ startOffset, endOffset }): [number, number] => [startOffset, endOffset],
      );

    it.each<[string, string, (table: Store["table"]) => void, number]>([
      ["its last row goes", "a|[ b]|", (t) => t.deleteRow(1), 2],
      ["its last column goes", "a|[|b]", (t) => t.deleteColumn(2), 2],
      ["its cell is cleared", "a|[b]|c", (t) => t.setCell(0, 1, ""), 2],
      ["its first cell is cleared", "[a]|b", (t) => t.setCell(0, 0, ""), 0],
    ])("keeps its ends in order when %s and text is typed there", (_, text, step, at) => {
      for (const { store, table } of marked(text)) {
        step(table);
        expect(rangesOf(store.getSnapshot())).toEqual([[at, at]]);
        store.dispatch(DocumentActions.insert(byteOffset(at), "X"));
        const [[start, end]] = rangesOf(store.getSnapshot()) as [[number, number]];
        expect(end).toBe(start);
      }
    });

    it.each<[string, number, [number, number], (table: Store["table"]) => void, number]>([
      ["its last row goes", 1, [2, 4], (t) => t.deleteRow(1), 2],
      ["its cell is cleared", 0, [1, 2], (t) => t.setCell(0, 1, ""), 1],
    ])(
      "keeps its ends in order next to a new column when %s",
      (_, column, [from, to], step, at) => {
        const { store, table } = wholeTable(parse("a b"));
        table.insertColumn(column);
        store.dispatch(DocumentActions.createAttention(byteOffset(from), byteOffset(to)));
        step(table);
        expect(rangesOf(store.getSnapshot())).toEqual([[at, at]]);
        store.dispatch(DocumentActions.insert(byteOffset(at), "X"));
        const [[start, end]] = rangesOf(store.getSnapshot()) as [[number, number]];
        expect(end).toBe(start);
      },
    );

    it("keeps its ends in order when a chunk loads there", () => {
      const { store, subject, table } = chunkedTable([
        parse("a|b|c"),
        parse("d|e|f"),
        parse("|g|h"),
      ]);
      subject.load(0);
      subject.load(2);
      // From the empty first cell of chunk 2 into the cell after it, which goes.
      store.dispatch(DocumentActions.createAttention(byteOffset(6), byteOffset(8)));
      table.deleteColumn(1);
      expect(rangesOf(store.getSnapshot())).toEqual([[4, 4]]);
      subject.load(1);
      expect(rangesOf(store.getSnapshot())).toEqual([[8, 8]]);
    });

    it("keeps its ends in order through random edits", { timeout: 30_000 }, () => {
      let typed = 0;
      for (let seed = 1; seed <= RUNS * 20; seed++) {
        const rng = makeDeterministicRng(seed);
        const pick = (low: number, high: number) => randomInt(rng, low, high);
        const value = () => ["", "", "x", "yz"][pick(0, 3)]!;
        const width = pick(1, 3);
        const file = Array.from({ length: pick(1, 3) }, () =>
          Array.from({ length: pick(1, 2) }, () => Array.from({ length: width }, value)),
        );
        const { store, subject, table } =
          seed % 2 === 0 ? wholeTable(file.flat()) : chunkedTable(file);
        const missing = seed % 2 === 1 && file.length > 1 ? pick(0, file.length - 1) : -1;
        if (seed % 2 === 1) file.forEach((_, chunk) => chunk !== missing && subject.load(chunk));
        const state = () => store.getSnapshot();
        const log: string[] = [];
        for (let i = 0; i < 4; i++) {
          const start = pick(0, state().pieceTable.totalLength);
          const end = pick(start, state().pieceTable.totalLength);
          store.dispatch(DocumentActions.createAttention(byteOffset(start), byteOffset(end)));
          log.push(`${start}-${end}`);
        }
        const inOrder = (at: DocumentState, what: string) => {
          for (const [start, end] of rangesOf(at)) {
            const message = `seed ${seed}: ${JSON.stringify(file)} ${log.join(" ")} ${what}`;
            expect(end, message).toBeGreaterThanOrEqual(start);
          }
        };
        for (let step = 0; step < 8; step++) {
          const rows = query.getRowCount(state()).resident;
          const columns = query.getColumnCount(state());
          if (rows === 0) break;
          const row = pick(0, rows - 1);
          const column = pick(0, columns - 1);
          const kind = pick(0, 7);
          log.push(`${kind}@${row},${column}`);
          if (kind === 0)
            table.insertRow(row, [value()], { side: rng() < 0.5 ? "before" : "after" });
          else if (kind === 1 && rows > 1) table.deleteRow(row);
          else if (kind === 2) table.insertColumn(column, { value: value() });
          else if (kind === 3 && columns > 1) table.deleteColumn(column);
          else if (kind <= 5) table.setCell(row, column, value());
          else if (kind === 6) store.dispatch(DocumentActions.undo());
          else store.dispatch(DocumentActions.redo());
          inOrder(state(), "");
          // Type where each empty attention is, and load the missing chunk.
          for (const [start, end] of rangesOf(state())) {
            if (start !== end || start >= state().pieceTable.totalLength) continue;
            inOrder(documentReducer(state(), DocumentActions.insert(byteOffset(start), "T")), "T");
            typed++;
          }
          if (missing >= 0) {
            const load = DocumentActions.loadChunk(missing, encode(rowsText(file[missing]!)));
            inOrder(documentReducer(state(), load), "load");
          }
        }
      }
      expect(typed).toBeGreaterThan(RUNS * 20);
    });
  });

  it.each([
    ["an unknown escape", [0x63, 0x10, 0x1f, 0x64, 0x0a]],
    ["bytes that are not UTF-8", [0x63, 0xe9, 0x1f, 0x64, 0x0a]],
  ])("does not stop a column operation on a row with %s", (_, row) => {
    const { store, table } = chunkedTable([parse("a|b"), parse("cc|d")], { table: {} });
    store.dispatch(DocumentActions.loadChunk(0, encode(`a${US}b\n`)));
    store.dispatch(DocumentActions.loadChunk(1, new Uint8Array(row)));
    // On the last cell of the row.
    store.dispatch(DocumentActions.createAttention(byteOffset(7), byteOffset(8)));
    table.insertColumn(0, { value: "N" });
    table.insertColumn(1, { value: "M" });
    expect(marksOf(store)).toEqual(["d"]);
    for (const [action, undo] of [
      ["undo", 1],
      ["undo", 0],
      ["redo", 1],
    ] as const) {
      store.dispatch(DocumentActions[action]());
      expect(getUndoCount(store.getSnapshot())).toBe(undo);
      expect(getRedoCount(store.getSnapshot())).toBe(2 - undo);
      expect(marksOf(store)).toEqual(["d"]);
    }
    // The cell that is not valid goes, and the attention stays on the next one.
    table.deleteColumn(1);
    expect(marksOf(store)).toEqual(["d"]);
  });

  it("does not change why a column operation fails", () => {
    const { store, table } = chunkedTable([parse("a|b"), parse("c|d")], { table: {} });
    store.dispatch(DocumentActions.loadChunk(1, encode("c-d\n")));
    store.dispatch(DocumentActions.createAttention(byteOffset(2), byteOffset(3)));
    const before = store.getSnapshot();
    expect(() => table.insertColumn(1)).toThrow(TableFormatError);
    expect(store.getSnapshot()).toBe(before);
  });

  it("starts in the next row when an empty cell is between two columns that go", () => {
    for (const { store } of marked("a|b||[c d|e|f|g]")) {
      const columns = [1, 3];
      store.dispatch(
        DocumentActions.applyTableChanges([{ type: "column-delete", id: "gone", columns }]),
      );
      expect(marksOf(store)).toEqual(["d|f"]);
    }
  });

  it("covers rows that load inside it after its first cells went", () => {
    const { store, subject, table } = chunkedTable([parse("a|b"), parse("c|d"), parse("e|f")]);
    subject.load(0);
    subject.load(2);
    store.dispatch(DocumentActions.createAttention(byteOffset(2), byteOffset(5)));
    expect(marksOf(store)).toEqual(["b\ne"]);
    table.deleteColumn(1);
    expect(marksOf(store)).toEqual(["e"]);
    subject.load(1);
    expect(marksOf(store)).toEqual(["c\ne"]);
  });

  it("follows its cells through random operations", { timeout: 30_000 }, () => {
    type Cell = readonly [row: string, column: string];
    /** An end in a cell, `skip` bytes from its outer side. The end of a whole row has no column. */
    type End = { readonly row: string; readonly column: string | null; readonly skip: number };
    let moved = 0;
    let emptied = 0;
    for (let seed = 1; seed <= RUNS * 20; seed++) {
      const rng = makeDeterministicRng(seed);
      const pick = (low: number, high: number) => randomInt(rng, low, high);
      const value = () => ["x", "yz", "four"][pick(0, 2)]!;
      const width = pick(1, 4);
      const row = () => Array.from({ length: width }, value);
      const file = Array.from({ length: pick(1, 3) }, () =>
        Array.from({ length: pick(1, 3) }, row),
      );
      const { store, subject, table } =
        seed % 2 === 0 ? wholeTable(file.flat()) : chunkedTable(file);
      if (seed % 2 === 1) file.forEach((_, chunk) => subject.load(chunk));
      const state = () => store.getSnapshot();
      const name = (ref: unknown) => JSON.stringify(ref);
      const grid = () => {
        const { resident } = query.getRowCount(state());
        const rows = Array.from({ length: resident }, (_, i) => name(query.getRowRef(state(), i)));
        const columns = state().table!.visibleColumns.map(({ ref }) => name(ref));
        const cells = rows.flatMap((r) => columns.map((c): Cell => [r, c]));
        return { rows, columns, cells };
      };
      const log: string[] = [];

      let before = grid();
      const from = pick(0, before.cells.length - 1);
      const to = pick(from, before.cells.length - 1);
      const endAt = ([r, column]: Cell, skip = 0): End => ({ row: r, column, skip });
      const inside = (cell: number) =>
        from !== to && file.flat(2)[cell]!.length > 1 ? pick(0, 1) : 0;
      let start: End = endAt(before.cells[from]!, inside(from));
      let end: End = endAt(before.cells[to]!, inside(to));
      if (rng() < 0.3) end = { ...end, column: null };
      let isEmpty = false;
      /** The offsets that `start` and `end` stand for. */
      const range = (): [number, number] => {
        const { rows, columns } = grid();
        const cell = ({ row: r, column }: End) =>
          query.getCellRange(state(), rows.indexOf(r), columns.indexOf(column!))!;
        const last = rows.indexOf(end.row);
        return [
          cell(start).start + start.skip,
          end.column === null
            ? query.getCellRange(state(), last, columns.length - 1)!.end + 1
            : cell(end).end - end.skip,
        ];
      };
      const [first, last] = range();
      store.dispatch(DocumentActions.createAttention(byteOffset(first), byteOffset(last)));

      for (let step = 0; step < 14; step++) {
        const { rows, columns } = before;
        if (rows.length === 0) break;
        const at = pick(0, rows.length - 1);
        const kind = pick(0, 7);
        log.push(`${kind}@${at}`);
        if (kind === 0) {
          table.insertRow(at, columns.map(value), { side: rng() < 0.5 ? "before" : "after" });
        } else if (kind === 1 && rows.length > 1) {
          // Rows next to each other and apart from each other, each in a range of its own.
          const share = rng();
          const gone = rows.flatMap((_, i) => (i !== at && rng() < share ? [i] : []));
          store.dispatch(
            DocumentActions.applyTableChanges([
              {
                type: "row-delete",
                id: `${seed}-${step}`,
                rows: (gone.length === 0 ? [at] : gone).map((i) => ({
                  first: query.getRowRef(state(), i)!,
                  count: 1,
                })),
              },
            ]),
          );
        } else if (kind === 2) table.insertColumn(pick(0, columns.length), { value: value() });
        else if (kind <= 4 && columns.length > 1) {
          // Two columns at once can take cells at both ends of a row.
          const gone = new Set([pick(0, columns.length - 1), pick(0, columns.length - 1)]);
          if (gone.size === columns.length) continue;
          const refs = [...gone].map((column) => query.getColumnRef(state(), column)!);
          store.dispatch(
            DocumentActions.applyTableChanges([
              { type: "column-delete", id: `${seed}-${step}`, columns: refs },
            ]),
          );
        } else if (kind <= 6) store.dispatch(DocumentActions.undo());
        else store.dispatch(DocumentActions.redo());

        // An end whose cell went is at the nearest cell inside the range that stays.
        const after = grid();
        const stays = new Set(after.cells.map(name));
        const indexIn = ({ cells }: typeof after, { row: r, column }: End) =>
          column === null
            ? cells.map((cell) => cell[0]).lastIndexOf(r)
            : cells.findIndex((cell) => cell[0] === r && cell[1] === column);
        const was: [number, number] = [indexIn(before, start), indexIn(before, end)];
        if (!isEmpty) {
          if (!stays.has(name([start.row, start.column]))) {
            const next = before.cells.slice(was[0]).find((cell) => stays.has(name(cell)));
            if (next === undefined) isEmpty = true;
            else start = endAt(next);
            moved++;
          }
          if (end.column === null) {
            const kept = before.rows
              .slice(0, before.rows.indexOf(end.row) + 1)
              .reverse()
              .find((r) => after.rows.includes(r));
            if (kept === undefined) isEmpty = true;
            else end = { ...end, row: kept };
          } else if (!stays.has(name([end.row, end.column]))) {
            const next = before.cells
              .slice(0, was[1] + 1)
              .reverse()
              .find((cell) => stays.has(name(cell)));
            if (next === undefined) isEmpty = true;
            else end = endAt(next);
            moved++;
          }
          isEmpty ||= indexIn(after, start) > indexIn(after, end);
          if (isEmpty) emptied++;
        }
        before = after;
        const { pieceTable, attention } = state();
        const [mark] = [...resolveAllAttentions(pieceTable.root, attention).values()];
        const text = `seed ${seed}: ${JSON.stringify(file)} ${first}-${last} ${log.join(" ")}`;
        if (isEmpty) expect(mark!.startOffset, text).toBe(mark!.endOffset);
        else expect([mark!.startOffset, mark!.endOffset], text).toEqual(range());
      }
    }
    expect(moved).toBeGreaterThan(RUNS * 5);
    expect(emptied).toBeGreaterThan(RUNS);
  });

  it("stays on a cleared cell when a chunk loads in front of its row", () => {
    const { store, subject, table } = chunkedTable([parse("a|b"), parse("c|d"), parse("e|f")]);
    subject.load(0);
    subject.load(2);
    store.dispatch(DocumentActions.createAttention(byteOffset(4), byteOffset(5)));
    expect(marksOf(store)).toEqual(["e"]);
    table.setCell(1, 0, "");
    subject.load(1);
    expect(marksOf(store)).toEqual([""]);
    table.setCell(2, 0, "new");
    expect(marksOf(store)).toEqual(["new"]);
  });

  it("stays on its text when cells around it change", () => {
    for (const open of [
      () => wholeTable(parse("a0|b0 a1|b1 a2|b2")),
      () => {
        const opened = chunkedTable([parse("a0|b0 a1|b1"), parse("a2|b2")]);
        opened.subject.load(0);
        opened.subject.load(1);
        return opened;
      },
    ]) {
      const { store, table } = open();
      const marked = () => {
        const state = store.getSnapshot();
        return [...resolveAllAttentions(state.pieceTable.root, state.attention).values()].map(
          ({ startOffset, endOffset }) => show(getText(state.pieceTable, startOffset, endOffset)),
        );
      };
      store.dispatch(DocumentActions.createAttention(byteOffset(9), byteOffset(11)));
      store.dispatch(DocumentActions.createAttention(byteOffset(12), byteOffset(17)));
      expect(marked()).toEqual(["b1", "a2|b2"]);
      table.insertColumn(1, { value: "v" });
      expect(marked()).toEqual(["b1", "a2|v|b2"]);
      table.deleteColumn(0);
      table.setCell(0, 0, "long");
      expect(marked()).toEqual(["b1", "v|b2"]);
      table.insertRow(1, ["x", "y"]);
      expect(marked()).toEqual(["b1", "v|b2"]);
      for (let i = 0; i < 4; i++) store.dispatch(DocumentActions.undo());
      // The first cell of the second range went, and its start moved on from there.
      expect(marked()).toEqual(["b1", "b2"]);
    }
  });

  it.each([
    ["first", 0, "d\n"],
    ["last", 1, "c\n"],
  ])("ends where its chunk ends when the %s column goes", (_, column, left) => {
    const chunked = chunkedTable([parse("a|b c|d"), parse("e|f g|h")]);
    const whole = wholeTable(parse("a|b c|d e|f g|h"));
    const marked = ({ getSnapshot }: Store) => {
      const { pieceTable, attention } = getSnapshot();
      return [...resolveAllAttentions(pieceTable.root, attention).values()].map(
        ({ startOffset, endOffset }) => show(getText(pieceTable, startOffset, endOffset)),
      );
    };
    // The whole last row of chunk 0, up to where chunk 1 will load.
    const mark = DocumentActions.createAttention(byteOffset(4), byteOffset(8));
    chunked.subject.load(0);
    chunked.store.dispatch(mark);
    chunked.subject.load(1);
    whole.store.dispatch(mark);
    const steps: ((opened: { store: Store }) => void)[] = [
      ({ store }) => store.table.deleteColumn(column),
      ({ store }) => void store.dispatch(DocumentActions.undo()),
      ({ store }) => void store.dispatch(DocumentActions.redo()),
    ];
    steps.forEach((step, i) => {
      step(chunked);
      step(whole);
      const expected = marked(whole.store);
      expect(expected).toHaveLength(1);
      if (i !== 1) expect(expected).toEqual([left]);
      expect(marked(chunked.store)).toEqual(expected);
      expect(marked(reopened(chunked.store))).toEqual(expected);
    });
  });
});

describe("names of rows and columns", () => {
  it("find rows and columns wherever they went", () => {
    const { store, subject, table } = chunkedTable([parse("a|b c|d"), parse("e|f"), parse("g|h")]);
    const state = () => store.getSnapshot();
    subject.load(0);
    table.insertRow(0, ["x"], { side: "after" });
    table.insertColumn(1);
    const column = query.getColumnRef(state(), 1)!;
    const inserted = query.getRowRef(state(), 1)!;
    expect(typeof inserted[0]).toBe("string");
    expect(query.findRow(state(), [1, 0])).toEqual({
      status: "unloaded",
      chunkIndex: 1,
      fileRow: 3,
    });
    expect([0, 1, 2, 3, 4, 5].map((row) => query.getRowRefAtFileRow(state(), row))).toEqual([
      [0, 0],
      inserted,
      [0, 1],
      [1, 0],
      [2, 0],
      null,
    ]);
    expect(query.findColumn(state(), column)).toEqual({ status: "visible", column: 1 });

    table.deleteColumn(0, 2);
    table.deleteRow(1);
    expect(query.findColumn(state(), column)).toEqual({ status: "deleted", column: 0 });
    expect(query.findColumn(state(), 1)).toEqual({ status: "visible", column: 0 });
    expect(query.findRow(state(), inserted)).toEqual({ status: "deleted", fileRow: 1 });
    expect(query.findRow(state(), [2, 0])).toMatchObject({ fileRow: 3 });
    expect(query.getOperationTargets(state(), inserted[0] as string)).toEqual({
      rows: [{ first: inserted, count: 1 }],
      columns: [],
    });
  });

  it("are null for what is not there", () => {
    const { store } = wholeTable(parse("a|b"));
    const state = store.getSnapshot();
    expect(query.getRowRef(state, 1)).toBeNull();
    expect(query.getRowRef(state, -1)).toBeNull();
    expect(query.getColumnRef(state, 2)).toBeNull();
    expect(query.getRowRefAtFileRow(state, 1)).toBeNull();
    expect(query.getRowRefAtFileRow(state, 0.5)).toBeNull();
    for (const ref of [
      [0, 1],
      [1, 0],
      ["op", 0],
      [0, -1],
    ] as const) {
      expect(query.findRow(state, ref)).toBeNull();
    }
    expect(query.findColumn(state, 2)).toBeNull();
    expect(query.getOperationTargets(state, "op")).toBeNull();

    const plain = createDocumentStore({ content: "a\n" }).getSnapshot();
    expect(query.getRowRef(plain, 0)).toBeNull();
    expect(query.getColumnRef(plain, 0)).toBeNull();
    expect(query.getRowRefAtFileRow(plain, 0)).toBeNull();
    expect(query.findRow(plain, [0, 0])).toBeNull();
    expect(query.findColumn(plain, 0)).toBeNull();
    expect(query.getOperationTargets(plain, "op")).toBeNull();

    const undeclared = createDocumentStore({ chunked: true, table: {}, totalFileSize: 4 });
    expect(query.getRowRefAtFileRow(undeclared.getSnapshot(), 0)).toBeNull();
  });
});
