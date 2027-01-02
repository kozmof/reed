/**
 * Test the events of a store with `table`, and that they are enough to keep values
 * that refer to cells up to date.
 */

import { describe, expect, it, vi } from "vitest";
import { query } from "../../api/query.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";
import { byteLength, byteOffset } from "../../types/branded.js";
import type { RemoteChange } from "../../types/actions.js";
import type { DocumentState } from "../../types/state.js";
import type { ColumnRef, RowRef, TableChange } from "../../types/table.js";
import { cellKey } from "../core/table-state.js";
import { getText } from "../core/piece-table.js";
import * as pieces from "../core/piece-table.js";
import { TableFormatError } from "../core/cell-format.js";
import * as tableCells from "./table-cells.js";
import * as edit from "./edit.js";
import { cellPositionAt } from "./table-selection.js";
import { DocumentActions } from "./actions.js";
import { getAffectedRanges, type ContentChangeEvent, type TableChangeEvent } from "./events.js";
import { createDocumentStoreWithEvents, withTransaction } from "./store.js";

const RUNS = Number(process.env.TABLE_FUZZ_RUNS ?? 25);
const US = "\u001f";
const encode = (text: string) => new TextEncoder().encode(text);
const toText = (table: string) => table.replaceAll("|", US).replaceAll(" ", "\n") + "\n";
const show = (text: string) => text.replaceAll(US, "|");

const open = (table: string) =>
  createDocumentStoreWithEvents({
    content: toText(table),
    table: {},
    undoGroupTimeout: 0,
    reconcileMode: "none",
  });

/** A store of chunks, none of them loaded. */
function openChunks(chunks: readonly string[]) {
  const data = chunks.map((chunk) => encode(toText(chunk)));
  const store = createDocumentStoreWithEvents({
    chunked: true,
    table: {},
    totalFileSize: data.reduce((sum, { length }) => sum + length, 0),
    undoGroupTimeout: 0,
    reconcileMode: "none",
  });
  store.dispatch(
    DocumentActions.declareChunkMetadata(
      data.map(({ length }, chunkIndex) => ({
        chunkIndex,
        byteLength: length,
        lineCount: chunks[chunkIndex]!.split(" ").length,
      })),
      chunks[0]!.split(" ")[0]!.split("|").length,
    ),
  );
  return { store, data };
}

describe("table-change", () => {
  const listen = (store: ReturnType<typeof open>) => {
    const events: TableChangeEvent[] = [];
    store.addEventListener("table-change", (event) => events.push(event));
    return () => events.splice(0).map(({ changes, remote }) => ({ changes, remote }));
  };
  const local = (...changes: object[]) => [{ changes, remote: false }];

  it("owns direct table edits before subscribers run and through deferred reads", () => {
    const store = open("a|b");
    const events: TableChangeEvent[] = [];
    store.addEventListener("table-change", (event) => events.push(event));
    const row: [number, number] = [0, 0];
    const cell = { type: "cell-set" as const, row, column: 0, value: "new" };
    const action = Object.freeze({ type: "APPLY_TABLE_CHANGES" as const, changes: [cell] });
    const unsubscribe = store.subscribe(() => {
      cell.value = "later";
      row[1] = 5;
    });
    store.dispatch(action);
    unsubscribe();
    action.changes.length = 0;
    const committed = [{ type: "cell-set", row: [0, 0], column: 0, value: "new" }];
    expect(events[0]!.changes).toEqual(committed);
    expect(events[0]!.origin!.action).toEqual({ type: action.type, changes: committed });
    expect(Object.isFrozen(events[0]!.changes)).toBe(true);
    expect(Object.isFrozen(events[0]!.changes[0])).toBe(true);
    expect(query.getCellText(store.getSnapshot(), 0, 0)).toBe("new");

    const insert = { type: "insert" as const, start: byteOffset(0), text: "!" };
    store.beginTransaction();
    store.dispatch({ type: "APPLY_REMOTE", changes: [insert] });
    insert.text = "changed";
    store.commitTransaction();
    expect(events[1]!.changes[0]).toMatchObject({ type: "cell-edit", text: "!" });
    expect(events[1]!.origin!.action).toMatchObject({ changes: [{ text: "!" }] });
    store.dispose();
  });

  it("reports the text actually encoded for typed, replayed and remote changes", () => {
    const store = open("a|b");
    const taken = listen(store);
    const cell = { type: "cell-edit", row: [0, 0], column: 0, start: 0, end: 0 };
    const action = DocumentActions.insert(byteOffset(0), "\uD800😀");
    store.dispatch(action);
    expect(action.text).toBe("\uD800😀");
    expect(query.getCellText(store.getSnapshot(), 0, 0)).toBe("\uFFFD😀a");
    expect(taken()).toEqual(local({ ...cell, text: "\uFFFD😀" }));
    store.dispatch(DocumentActions.undo());
    expect(taken()).toEqual(local({ ...cell, end: 7, text: "" }));
    store.dispatch(DocumentActions.redo());
    expect(taken()).toEqual(local({ ...cell, text: "\uFFFD😀" }));
    store.dispatch(
      DocumentActions.applyRemote([
        { type: "insert", start: byteOffset(0), text: "\uDC00\u0010n" },
        { type: "insert", start: byteOffset(5), text: "!" },
      ]),
    );
    expect(taken()).toEqual([
      {
        remote: true,
        changes: [
          { ...cell, text: "\uFFFD\u0010n" },
          { ...cell, start: 5, end: 5, text: "!" },
        ],
      },
    ]);
  });

  it("shares delimiter lookups on a wide row without skipping lazy validation", () => {
    const state = open("a|b " + "x".repeat(8192) + "|y|z").getSnapshot();
    const reads = vi.spyOn(pieces, "getBytes");
    try {
      const start = 4 + 8192;
      expect(cellPositionAt(state, start)).toEqual({ row: [0, 1], column: 0, offset: 8192 });
      expect(cellPositionAt(state, start + 1)).toEqual({ row: [0, 1], column: 1, offset: 0 });
      expect(cellPositionAt(state, start + 3)).toEqual({ row: [0, 1], column: 1, offset: 2 });
      expect(reads).toHaveBeenCalledTimes(1);
      expect(() => query.getCellText(state, 1, 1)).toThrow(TableFormatError);
    } finally {
      reads.mockRestore();
    }
  });

  it("resolves a remote batch once, even when reading its changes later", () => {
    const store = open("a|b c|d");
    const taken = listen(store);
    store.dispatch(
      DocumentActions.applyRemote([
        { type: "insert", start: byteOffset(1), text: "abc" },
        { type: "insert", start: byteOffset(2), text: "X" },
        { type: "delete", start: byteOffset(0), length: byteLength(5) },
        { type: "insert", start: byteOffset(1), text: "Y" },
      ]),
    );
    const apply = vi.spyOn(edit, "applyUntrackedEdit");
    try {
      const cell = { type: "cell-edit", row: [0, 0], column: 0 };
      expect(taken()).toEqual([
        {
          remote: true,
          changes: [
            { ...cell, start: 1, end: 1, text: "abc" },
            { ...cell, start: 2, end: 2, text: "X" },
            { ...cell, start: 0, end: 5, text: "" },
            { ...cell, column: 1, start: 0, end: 0, text: "Y" },
          ],
        },
      ]);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      apply.mockRestore();
    }
  });

  it("matches individual remote edits across rows and changing cell widths", () => {
    const rng = makeDeterministicRng(71);
    const table = "a|bb|ccc d||ee fff|g|h";
    const single = open(table);
    const batch = open(table);
    const singles = listen(single);
    const batches = listen(batch);
    const changes: RemoteChange[] = [];
    for (let i = 0; i < 250; i++) {
      const range = query.getCellRange(
        single.getSnapshot(),
        randomInt(rng, 0, 2),
        randomInt(rng, 0, 2),
      )!;
      const start = byteOffset(randomInt(rng, range.start, range.end));
      const change: RemoteChange =
        start < range.end && rng() < 0.5
          ? { type: "delete", start, length: byteLength(randomInt(rng, 1, range.end - start)) }
          : { type: "insert", start, text: "x".repeat(randomInt(rng, 0, 4)) };
      changes.push(change);
      single.dispatch(DocumentActions.applyRemote([change]));
    }
    batch.dispatch(DocumentActions.applyRemote(changes));
    expect(batches()).toEqual([{ remote: true, changes: singles().flatMap((e) => e.changes) }]);
  });

  it("names the cell of a text edit", () => {
    const store = open("ab|cd ef|gh");
    const taken = listen(store);
    const at = { type: "cell-edit", row: [0, 1], column: 1 };
    store.dispatch(DocumentActions.insert(byteOffset(10), "x"));
    expect(taken()).toEqual(local({ ...at, start: 1, end: 1, text: "x" }));
    store.dispatch(DocumentActions.replace(byteOffset(9), byteOffset(11), "yz"));
    expect(taken()).toEqual(local({ ...at, start: 0, end: 2, text: "yz" }));
    store.dispatch(DocumentActions.delete(byteOffset(11), byteOffset(12)));
    expect(taken()).toEqual(local({ ...at, start: 2, end: 3, text: "" }));
    store.dispatch(DocumentActions.undo());
    expect(taken()).toEqual(local({ ...at, start: 2, end: 2, text: "h" }));
    store.dispatch(DocumentActions.undo());
    expect(taken()).toEqual(local({ ...at, start: 0, end: 2, text: "gx" }));
    store.dispatch(DocumentActions.undo());
    expect(taken()).toEqual(local({ ...at, start: 1, end: 2, text: "" }));
    store.dispatch(DocumentActions.redo());
    expect(taken()).toEqual(local({ ...at, start: 1, end: 1, text: "x" }));
    store.dispatch(DocumentActions.redo());
    store.dispatch(DocumentActions.redo());
    expect(taken()).toHaveLength(2);
  });

  it("lists several edits so that each applies after those before it", () => {
    const store = open("ab|cd ef|gh");
    const taken = listen(store);
    store.dispatch(
      DocumentActions.applyEdits([
        { start: byteOffset(0), end: byteOffset(1), text: "123" },
        { start: byteOffset(2), end: byteOffset(2), text: "4" },
      ]),
    );
    const cell = { type: "cell-edit", row: [0, 0], column: 0 };
    expect(taken()).toEqual(
      local({ ...cell, start: 2, end: 2, text: "4" }, { ...cell, start: 0, end: 1, text: "123" }),
    );
    store.dispatch(
      DocumentActions.applyRemote([
        { type: "insert", start: byteOffset(1), text: "++" },
        { type: "delete", start: byteOffset(2), length: byteLength(1) },
        { type: "insert", start: byteOffset(8), text: "!" },
      ]),
    );
    expect(show(getText(store.getSnapshot().pieceTable, byteOffset(0), byteOffset(10)))).toBe(
      "1+23b4|c!d",
    );
    expect(taken()).toEqual([
      {
        changes: [
          { ...cell, start: 1, end: 1, text: "++" },
          { ...cell, start: 2, end: 3, text: "" },
          { ...cell, column: 1, start: 1, end: 1, text: "!" },
        ],
        remote: true,
      },
    ]);
  });

  it("names the part of an edit that is inside the document", () => {
    const store = open("ab|c");
    const taken = listen(store);
    const cell = { type: "cell-edit", row: [0, 0], column: 0 };
    const at = (offset: number) => offset as ReturnType<typeof byteOffset>;
    store.dispatch({ type: "INSERT", start: at(-3), text: "Q" });
    expect(taken()).toEqual(local({ ...cell, start: 0, end: 0, text: "Q" }));
    store.dispatch({ type: "REPLACE", start: at(-3), end: at(1), text: "R" });
    expect(taken()).toEqual(local({ ...cell, start: 0, end: 1, text: "R" }));
    store.dispatch({ type: "DELETE", start: at(-3), end: at(1) });
    expect(taken()).toEqual(local({ ...cell, start: 0, end: 1, text: "" }));
    store.dispatch(
      DocumentActions.applyRemote([
        { type: "delete", start: at(-3), length: byteLength(4) },
        { type: "insert", start: at(-1), text: "S" },
      ]),
    );
    expect(taken()).toEqual([
      {
        changes: [
          { ...cell, start: 0, end: 1, text: "" },
          { ...cell, start: 0, end: 0, text: "S" },
        ],
        remote: true,
      },
    ]);
    expect(show(getText(store.getSnapshot().pieceTable, byteOffset(0), byteOffset(4)))).toBe(
      "Sb|c",
    );
  });

  it("batches cell replay only up to the last text edit when reading a grouped event", () => {
    const store = open("a|b|c");
    const taken = listen(store);
    withTransaction(
      store,
      () => {
        store.table.pasteCells(0, 0, [["long", "xx"]]);
        store.dispatch(DocumentActions.insert(byteOffset(8), "!"));
        store.table.pasteCells(0, 0, [["y", "z"]]);
      },
      { groupHistory: true },
    );
    taken();
    const set = vi.spyOn(tableCells, "setCells");
    try {
      for (const action of [DocumentActions.undo(), DocumentActions.redo()]) {
        store.dispatch(action);
        set.mockClear();
        const changes = taken()[0]!.changes;
        expect(changes).toHaveLength(5);
        expect(changes[2]).toMatchObject({
          type: "cell-edit",
          column: 2,
          start: 0,
          end: action.type === "UNDO" ? 1 : 0,
          text: action.type === "UNDO" ? "" : "!",
        });
        expect(set).toHaveBeenCalledTimes(1);
        expect(set.mock.calls[0]![1]).toHaveLength(2);
      }
    } finally {
      set.mockRestore();
      store.dispose();
    }
  });

  it("reports operations, and undo of them by name", () => {
    const store = open("ab|cd");
    const taken = listen(store);
    withTransaction(
      store,
      () => {
        store.table.insertColumn(0);
        store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
        store.table.setCell(0, 1, "y");
      },
      { groupHistory: true },
    );
    const events = taken();
    const [insert] = events[0]!.changes as [Extract<TableChange, { type: "column-insert" }>];
    expect(insert).toMatchObject({ type: "column-insert", before: 0, count: 1 });
    const column = [insert.id, 0];
    const edit = { type: "cell-edit", row: [0, 0], column };
    const set = { type: "cell-set", row: [0, 0], column: 0 };
    expect(events.slice(1).map(({ changes }) => changes)).toEqual([
      [{ ...edit, start: 0, end: 0, text: "x" }],
      [{ ...set, value: "y" }],
    ]);
    store.dispatch(DocumentActions.undo());
    expect(taken()).toEqual(
      local(
        { ...set, value: "ab" },
        { ...edit, start: 0, end: 1, text: "" },
        { type: "revert", target: insert.id, reverted: true },
      ),
    );
    store.dispatch(DocumentActions.redo());
    expect(taken()).toEqual(
      local(
        { type: "revert", target: insert.id, reverted: false },
        { ...edit, start: 0, end: 0, text: "x" },
        { ...set, value: "y" },
      ),
    );
  });

  it("omits unchanged cells from mixed pastes and preserves the submitted action", () => {
    const store = open("a|b");
    const taken = listen(store);
    const content: ContentChangeEvent[] = [];
    store.addEventListener("content-change", (event) => content.push(event));
    store.table.pasteCells(0, 0, [["a", "xyz"]]);
    const cell = { type: "cell-set", row: [0, 0], column: 1 };
    expect(taken()).toEqual(local({ ...cell, value: "xyz" }));
    expect(content).toHaveLength(1);
    const { action, prevState, nextState, affectedRanges } = content[0]!;
    expect(affectedRanges).toEqual([[2, 5]]);
    expect(getAffectedRanges(action, prevState, nextState)).toEqual(affectedRanges);
    expect(action).toMatchObject({ changes: [{ value: "a" }, { value: "xyz" }] });
    store.dispatch(DocumentActions.undo());
    expect(taken()).toEqual(local({ ...cell, value: "b" }));
    store.dispose();
  });

  it("compares repeated assignments with the preceding edit even without history", () => {
    const store = createDocumentStoreWithEvents({ content: "a\n", table: {}, historyLimit: 0 });
    const taken = listen(store);
    const set = (value: string) => ({ type: "cell-set", row: [0, 0], column: 0, value }) as const;
    store.dispatch(DocumentActions.applyTableChanges(["a", "b", "b", "a"].map(set)));
    expect(taken()).toEqual(local(set("b"), set("a")));
    store.dispose();
  });

  it("does not fire when the table stays the same", () => {
    const { store, data } = openChunks(["a|b", "c|d"]);
    const taken = listen(store);
    store.dispatch(DocumentActions.loadChunk(0, data[0]!));
    store.dispatch(DocumentActions.evictChunk(0));
    store.dispatch(DocumentActions.loadChunk(0, data[0]!));
    store.dispatch(DocumentActions.undo());
    store.table.setCell(0, 0, "a");
    expect(taken()).toEqual([]);
    // Someone else changed the cell, so undo finds nothing to do. Redo still can.
    store.table.setCell(0, 0, "x");
    store.table.setCell(0, 1, "y");
    store.dispatch(DocumentActions.undo());
    store.dispatch(
      DocumentActions.applyRemote([{ type: "insert", start: byteOffset(0), text: "!" }]),
    );
    expect(taken()).toHaveLength(4);
    store.dispatch(DocumentActions.undo());
    expect(taken()).toEqual([]);
    store.dispatch(DocumentActions.redo());
    expect(taken()).toHaveLength(1);

    const plain = createDocumentStoreWithEvents({ content: "a" });
    const heard = vi.fn();
    plain.addEventListener("table-change", heard);
    plain.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    expect(heard).not.toHaveBeenCalled();
  });

  it("works out its changes once", () => {
    const store = open("ab|cd");
    const heard = vi.fn<(event: TableChangeEvent) => void>();
    store.addEventListener("table-change", heard);
    store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    const [event] = heard.mock.calls[0]!;
    expect(event.changes).toHaveLength(1);
    expect(event.changes).toBe(event.changes);
    expect(Object.isFrozen(event) && Object.isFrozen(event.changes)).toBe(true);
  });

  it("follows content-change", () => {
    const store = open("ab|cd");
    const types: string[] = [];
    const add = (event: { type: string; origin: { types: readonly string[] } }) =>
      types.push(`${event.type} of ${event.origin.types.join()}`);
    store.addEventListener("content-change", add);
    store.addEventListener("table-change", add);
    store.table.deleteColumn(0);
    const all = "content-change,table-change,dirty-change";
    expect(types).toEqual([`content-change of ${all}`, `table-change of ${all}`]);
  });
});

describe("history-drop", () => {
  it("reports a standalone table edit as grouped when it reaches the entry limit", () => {
    const store = createDocumentStoreWithEvents({ content: "a\n", table: {}, historyLimit: 1 });
    const dropped = vi.fn();
    store.addEventListener("history-drop", dropped);
    store.table.setCell(0, 0, "b");
    store.table.setCell(0, 0, "c");
    expect(dropped).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: "entry-limit", grouped: true, undoDropped: 1 }),
    );
  });

  it("reports entries that undo passes over", () => {
    const store = open("a|b");
    const events: unknown[] = [];
    store.addEventListener("history-drop", (e) =>
      events.push([e.undoDropped, e.redoDropped, e.reason, e.grouped, e.origin!.types]),
    );
    store.addEventListener("history-change", ({ direction }) => events.push(direction));
    store.table.setCell(0, 1, "x");
    store.table.setCell(0, 0, "y");
    store.dispatch(
      DocumentActions.applyRemote([
        { type: "delete", start: byteOffset(0), length: byteLength(1) },
        { type: "insert", start: byteOffset(0), text: "z" },
      ]),
    );
    store.dispatch(DocumentActions.undo());
    expect(show(getText(store.getSnapshot().pieceTable, byteOffset(0), byteOffset(3)))).toBe("z|b");
    const types = ["content-change", "table-change", "history-drop", "history-change"];
    expect(events[0]).toEqual([1, 0, "stale", true, types.slice(1)]);
    expect(events.slice(1)).toEqual(["undo"]);
    store.dispatch(DocumentActions.redo());
    expect(events.slice(2)).toEqual(["redo"]);
  });
});

describe("content-change", () => {
  const rangesOf = (edit: (store: ReturnType<typeof open>) => void) => {
    const store = open("ab|cd ef|gh ij|kl");
    const found: unknown[] = [];
    store.addEventListener("content-change", ({ affectedRanges, nextState }) => {
      for (const [start, end] of affectedRanges) {
        found.push([start as number, show(getText(nextState.pieceTable, start, end))]);
      }
    });
    edit(store);
    return found;
  };

  it("lists the cells and rows that a table operation changed", () => {
    expect(rangesOf(({ table }) => table.setCell(1, 1, "new"))).toEqual([[9, "new"]]);
    expect(
      rangesOf(({ table }) =>
        table.pasteCells(0, 0, [
          ["1", "2"],
          ["", "4"],
        ]),
      ),
    ).toEqual([
      [0, "1"],
      [2, "2"],
      [4, ""],
      [5, "4"],
    ]);
    expect(rangesOf(({ table }) => table.insertRows(1, [["x"], ["y"]]))).toEqual([[6, "x|\ny|\n"]]);
    expect(rangesOf(({ table }) => table.deleteRow(1))).toEqual([[6, ""]]);
    expect(rangesOf(({ table }) => table.insertColumn(1))).toEqual([
      [0, "ab||cd\nef||gh\nij||kl\n"],
    ]);
  });

  it("lists rows of one operation that came apart", () => {
    const cells = (id: string, row: number) => ({ anchor: [id, row] as const, columns: [] });
    const insert = { type: "row-insert", side: "after", afterChunk: -1 } as const;
    expect(
      rangesOf((store) =>
        store.dispatch(
          DocumentActions.applyTableChanges([
            { ...insert, id: "a", anchor: [0, 0], columns: [0], rows: ["1", "2", "3"] },
            { type: "row-delete", id: "b", rows: [{ first: ["a", 1], count: 1 }] },
            { ...insert, id: "c", ...cells("a", 0), rows: [""] },
          ]),
        ),
      ),
    ).toEqual([[6, "1|\n|\n3|\n"]]);
  });

  it("lists many ranges of rows, in chunks and of rows that are hidden again", () => {
    const { store, data } = openChunks(["a|b c|d e|f", "g|h i|j", "k|l"]);
    for (const chunk of [0, 2]) store.dispatch(DocumentActions.loadChunk(chunk, data[chunk]!));
    const found: unknown[] = [];
    store.addEventListener("content-change", ({ affectedRanges, nextState }) => {
      for (const [start, end] of affectedRanges) {
        found.push([start as number, show(getText(nextState.pieceTable, start, end))]);
      }
    });
    const rows = (...refs: RowRef[]) => refs.map((first) => ({ first, count: 1 }));
    const insert = { type: "row-insert", side: "before", columns: [0] } as const;
    // Not in order, and with a row that comes and goes at once.
    store.dispatch(
      DocumentActions.applyTableChanges([
        { type: "row-delete", id: "x", rows: rows([2, 0], [0, 2], [0, 0]) },
        { ...insert, id: "y", anchor: [0, 1], afterChunk: -1, rows: ["1", "2", "3"] },
        { type: "row-delete", id: "z", rows: rows(["y", 1]) },
      ]),
    );
    expect(show(getText(store.getSnapshot().pieceTable, byteOffset(0), byteOffset(10)))).toBe(
      "1|\n3|\nc|d\n",
    );
    expect(found).toEqual([
      [0, "1|\n3|\n"],
      [10, ""],
    ]);
  });

  it("does not fire when no row is loaded", () => {
    const { store } = openChunks(["a|b"]);
    const content = vi.fn();
    const table = vi.fn();
    store.addEventListener("content-change", content);
    store.addEventListener("table-change", table);
    store.table.insertColumn(0);
    expect(content).not.toHaveBeenCalled();
    expect(table).toHaveBeenCalledTimes(1);
  });
});

// §A.10.5 of docs/roadmap/reed-cell-editing-plan.md
describe("a layer of values that refer to cells", () => {
  interface Cell {
    readonly row: RowRef;
    readonly column: ColumnRef;
  }
  type Range = readonly [Cell, Cell];

  function valueOf(state: DocumentState, { row, column }: Cell): string {
    const at = query.findRow(state, row)!;
    const col = query.findColumn(state, column)!;
    if (at.status === "deleted" || col.status === "deleted") return "#REF!";
    return at.status === "unloaded" ? "loading" : query.getCellText(state, at.row, col.column)!;
  }

  /** The rows and columns of a range, whose ends move inward when they are deleted. */
  function boundsOf(state: DocumentState, [from, to]: Range) {
    const [top, bottom] = [query.findRow(state, from.row)!, query.findRow(state, to.row)!];
    const [left, right] = [
      query.findColumn(state, from.column)!,
      query.findColumn(state, to.column)!,
    ];
    return {
      top: top.fileRow,
      bottom: bottom.fileRow - (bottom.status === "deleted" ? 1 : 0),
      left: left.column,
      right: right.column - (right.status === "deleted" ? 1 : 0),
    };
  }

  function valuesOf(state: DocumentState, range: Range): string {
    const { top, bottom, left, right } = boundsOf(state, range);
    if (top > bottom || left > right) return "#REF!";
    const cells: string[] = [];
    for (let fileRow = top; fileRow <= bottom; fileRow++) {
      const row = query.getRowRefAtFileRow(state, fileRow)!;
      for (let col = left; col <= right; col++) {
        cells.push(valueOf(state, { row, column: query.getColumnRef(state, col)! }));
      }
    }
    return cells.join();
  }

  it("stays right when it recalculates only what the events name", () => {
    let kept = 0;
    let recalculated = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const rng = makeDeterministicRng(seed * 7);
      const pick = (max: number) => randomInt(rng, 0, max);
      const { store, data } = openChunks(["a|b|c d|e|f", "g|h|i", "j|k|l m|n|o p|q|r"]);
      const state = () => store.getSnapshot();
      for (let chunk = 0; chunk < data.length; chunk++) {
        store.dispatch(DocumentActions.loadChunk(chunk, data[chunk]!));
      }
      const cells: Cell[] = [];
      const ranges: Range[] = [];
      const cellValues: string[] = [];
      const rangeValues: string[] = [];
      const refer = () => {
        const fileRows = query.getRowCount(state()).total;
        const columns = query.getColumnCount(state());
        if (fileRows === 0) return;
        const cell = (row = pick(fileRows - 1), col = pick(columns - 1)): Cell => ({
          row: query.getRowRefAtFileRow(state(), row)!,
          column: query.getColumnRef(state(), col)!,
        });
        cellValues.push(valueOf(state(), cells[cells.push(cell()) - 1]!));
        const [top, left] = [pick(fileRows - 1), pick(columns - 1)];
        const range = [
          cell(top, left),
          cell(top + pick(fileRows - 1 - top), left + pick(columns - 1 - left)),
        ] as const;
        rangeValues.push(valuesOf(state(), ranges[ranges.push(range) - 1]!));
      };
      for (let i = 0; i < 4; i++) refer();

      const stale = { cells: new Set<number>(), ranges: new Set<number>() };
      const everyRange = () => ranges.forEach((_, i) => stale.ranges.add(i));
      const touch = (changed: Cell) => {
        cells.forEach((cell, i) => {
          if (cellKey(cell.row, cell.column) === cellKey(changed.row, changed.column)) {
            stale.cells.add(i);
          }
        });
        const { fileRow } = query.findRow(state(), changed.row)!;
        const { column } = query.findColumn(state(), changed.column)!;
        ranges.forEach((range, i) => {
          const { top, bottom, left, right } = boundsOf(state(), range);
          if (fileRow >= top && fileRow <= bottom && column >= left && column <= right) {
            stale.ranges.add(i);
          }
        });
      };
      store.addEventListener("table-change", ({ changes }) => {
        for (const change of changes) {
          if (change.type === "cell-edit" || change.type === "cell-set") {
            touch(change);
            continue;
          }
          everyRange();
          const id = change.type === "revert" ? change.target : change.id;
          const { rows, columns } = query.getOperationTargets(state(), id)!;
          cells.forEach(({ row, column }, i) => {
            const inRows = rows.some(
              ({ first, count }) =>
                first[0] === row[0] && row[1] >= first[1] && row[1] < first[1] + count,
            );
            if (inRows || columns.some((other) => String(other) === String(column))) {
              stale.cells.add(i);
            }
          });
        }
      });
      // Loads and evictions fire no event, so the layer watches the loaded chunks.
      let loaded = state().pieceTable.chunkMap;
      store.subscribe(() => {
        const next = state().pieceTable.chunkMap;
        if (next === loaded) return;
        cells.forEach(({ row }, i) => {
          const [chunk] = row;
          if (typeof chunk === "number" && loaded.has(chunk) !== next.has(chunk)) {
            stale.cells.add(i);
          }
        });
        everyRange();
        loaded = next;
      });

      for (let step = 0; step < 30; step++) {
        const rows = query.getRowCount(state()).resident;
        const columns = query.getColumnCount(state());
        const row = pick(Math.max(0, rows - 1));
        const col = pick(columns - 1);
        const chunk = pick(data.length - 1);
        const type = () => {
          const { start, end } = query.getCellRange(state(), row, col)!;
          const at = byteOffset(start + pick(end - start));
          return { at, end: byteOffset(end) };
        };
        switch (rows === 0 ? 10 + pick(1) : pick(12)) {
          case 0: {
            const { at, end } = type();
            store.dispatch(DocumentActions.replace(at, end, `${step}`));
            break;
          }
          case 1: {
            const { at } = type();
            store.dispatch(
              DocumentActions.applyRemote([
                { type: "insert", start: at, text: "R" },
                { type: "insert", start: at, text: "r" },
              ]),
            );
            break;
          }
          case 2:
            store.table.setCell(row, col, `${step}`);
            break;
          case 3:
            store.table.insertRow(row, [`${step}`], { side: pick(1) === 0 ? "before" : "after" });
            break;
          case 4:
            store.table.deleteRow(row, 1 + pick(Math.min(1, rows - 1 - row)));
            break;
          case 5:
            if (columns < 6) store.table.insertColumn(col, { value: "v" });
            break;
          case 6:
            if (columns > 1) store.table.deleteColumn(col);
            break;
          case 7:
          case 8:
            store.dispatch(DocumentActions.undo());
            break;
          case 9:
            store.dispatch(DocumentActions.redo());
            break;
          case 10:
            store.dispatch(DocumentActions.evictChunk(chunk, true));
            break;
          case 11:
            store.dispatch(DocumentActions.loadChunk(chunk, data[chunk]!));
            break;
          case 12:
            refer();
            break;
        }
        for (const i of stale.cells) cellValues[i] = valueOf(state(), cells[i]!);
        for (const i of stale.ranges) rangeValues[i] = valuesOf(state(), ranges[i]!);
        recalculated += stale.cells.size + stale.ranges.size;
        kept += cells.length + ranges.length - stale.cells.size - stale.ranges.size;
        stale.cells.clear();
        stale.ranges.clear();
        const context = `seed ${seed}, step ${step}`;
        expect(cellValues, context).toEqual(cells.map((cell) => valueOf(state(), cell)));
        expect(rangeValues, context).toEqual(ranges.map((range) => valuesOf(state(), range)));
      }
    }
    expect(recalculated).toBeGreaterThan(0);
    expect(kept).toBeGreaterThan(recalculated);
  });
});
