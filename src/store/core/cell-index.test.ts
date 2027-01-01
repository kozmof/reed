/**
 * Test reading cells of a table, against splitting the text at its delimiters.
 */

import { describe, expect, it } from "vitest";
import { query } from "../../api/query.js";
import { rendering } from "../../api/rendering.js";
import { byteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import { DocumentActions } from "../features/actions.js";
import { createDocumentStore } from "../features/store.js";
import { decodeCell, encodeCell, TableFormatError } from "./cell-format.js";
import { getBytes } from "./piece-table.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";

const encode = (text: string) => new TextEncoder().encode(text);
const open = (content: string) => createDocumentStore({ content, reconcileMode: "none" });
/** Write a table with "|" for US. */
const table = (text: string) => text.replaceAll("|", "\u001f");

/** Compare every read with the rows and cells that splitting the text gives. */
function expectCells(state: DocumentState): void {
  const { totalLength } = state.pieceTable;
  const text = query.getContentText(state.pieceTable, byteOffset(0), byteOffset(totalLength));
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const rows = lines.map((line) => line.split("\u001f"));
  expect(query.getRowCount(state)).toEqual({ resident: rows.length, total: rows.length });
  expect(query.getColumnCount(state)).toBe(rows[0]?.length ?? 0);

  let offset = 0;
  const visible = rows.map((cells, row) => {
    expect(query.getCellCount(state, row)).toEqual({ count: cells.length, complete: true });
    const read = cells.map((text, col) => {
      const start = offset;
      const end = start + encode(text).length;
      offset = end + 1;
      expect(query.getCellRange(state, row, col)).toEqual({ start, end, complete: true });
      expect(query.getCellText(state, row, col)).toBe(text);
      expect(query.getCellText(state, row, col, { decode: true })).toBe(decodeCell(text));
      for (let position = start; position <= Math.min(end, totalLength); position++) {
        expect(query.findCellAtPosition(state, byteOffset(position))).toEqual({
          row,
          col,
          offsetInCell: position - start,
        });
      }
      return { col, text, start, end };
    });
    return { row, cells: read, complete: true };
  });
  const startLine = Math.floor(rows.length / 3);
  const cells = rendering.getVisibleCells(state, {
    startLine,
    visibleLineCount: 3,
    startCol: 1,
    colCount: 2,
  });
  expect(cells).toEqual(
    visible
      .slice(startLine, startLine + 3)
      .map((row) => ({ ...row, cells: row.cells.slice(1, 3) })),
  );
}

describe("reading cells", () => {
  it.each([
    ["a table", "a|bb|\n|漢字|c\n"],
    ["one column with empty rows", "a\n\nb\n"],
    ["escapes", "\u0010s|\u0010\u0010\n"],
    ["a U+FEFF at the start", "\uFEFFa|\uFEFF\n"],
    ["no text", ""],
    ["a last line without LF", "a|b\nc|d"],
  ])("matches splitting the text for %s", (_, text) => {
    expectCells(open(table(text)).getSnapshot());
  });

  it("matches after random edits, without reconciling", () => {
    const rng = makeDeterministicRng(3);
    const parts = ["a", "é", "😀", "\u001f", "\u001f", "\n", encodeCell("\n")];
    for (let round = 0; round < 60; round++) {
      const store = open(table("a|b|c\nd|e|f\ng|h|i\n"));
      for (let step = 0; step < 12; step++) {
        const state = store.getSnapshot();
        const { totalLength } = state.pieceTable;
        let start = randomInt(rng, 0, totalLength);
        let end = Math.min(totalLength, start + randomInt(rng, 0, 3));
        // Keep characters and escapes whole.
        const bytes = getBytes(state.pieceTable, byteOffset(0), byteOffset(totalLength));
        const cuts = (at: number) => (bytes[at]! & 0xc0) === 0x80 || bytes[at - 1] === 0x10;
        while (cuts(start)) start--;
        while (cuts(end)) end++;
        const text = Array.from(
          { length: randomInt(rng, 0, 3) },
          () => parts[randomInt(rng, 0, parts.length - 1)],
        ).join("");
        store.dispatch(DocumentActions.replace(byteOffset(start), byteOffset(end), text));
        expectCells(store.getSnapshot());
      }
    }
  });

  it("returns nothing outside the table", () => {
    const state = open(table("a|b\n")).getSnapshot();
    for (const row of [-1, 0.5, 1, NaN]) {
      expect(query.getCellCount(state, row)).toBeNull();
      expect(query.getCellRange(state, row, 0)).toBeNull();
      expect(query.getCellText(state, row, 0)).toBeNull();
    }
    for (const col of [-1, 0.5, 2, NaN]) {
      expect(query.getCellRange(state, 0, col)).toBeNull();
      expect(query.getCellText(state, 0, col)).toBe("");
    }
    // 4 is the empty line after the last LF.
    for (const position of [-1, 4, 5, NaN]) {
      expect(query.findCellAtPosition(state, position as never)).toBeNull();
    }
    // Nor does a last row without LF reach past the end.
    expect(query.findCellAtPosition(open("a").getSnapshot(), byteOffset(2))).toBeNull();
    const view = { startLine: -2, visibleLineCount: 9, startCol: -1, colCount: 2 };
    expect(rendering.getVisibleCells(state, view)).toEqual([
      { row: 0, cells: [{ col: 0, text: "a", start: 0, end: 1 }], complete: true },
    ]);
    expect(rendering.getVisibleCells(state, { ...view, startCol: 5 })[0]!.cells).toEqual([]);
  });

  it("bounds the viewport before reading or validating any cells", () => {
    const state = createDocumentStore({ table: {}, content: table("a|b\nc\n") }).getSnapshot();
    const view = { startLine: 0, visibleLineCount: 1, startCol: 0, colCount: 1 };
    for (const key of Object.keys(view)) {
      for (const value of [NaN, Infinity, -Infinity, 0.5]) {
        expect(rendering.getVisibleCells(state, { ...view, [key]: value })).toEqual([]);
      }
    }
    expect(rendering.getVisibleCells(state, { ...view, colCount: 0 })[0]?.cells).toEqual([]);
  });

  it("throws only when a value cannot be decoded", () => {
    const state = open("\u0010x\n").getSnapshot();
    expect(query.getCellText(state, 0, 0)).toBe("\u0010x");
    expect(() => query.getCellText(state, 0, 0, { decode: true })).toThrow(TableFormatError);
  });
});

describe("cells of a partly loaded file", () => {
  // Chunks of 6 bytes cut rows anywhere. The file is "aa|b\nc|dd\ne|f\n".
  const file = encode(table("aa|b\nc|dd\ne|f\n"));
  const CHUNK = 6;
  const load = (...indexes: number[]) => {
    const store = createDocumentStore({
      chunked: true,
      totalFileSize: file.length,
      reconcileMode: "none",
    });
    for (const i of indexes) {
      store.dispatch(DocumentActions.loadChunk(i, file.slice(i * CHUNK, (i + 1) * CHUNK)));
    }
    return store.getSnapshot();
  };

  it("says which rows are known to be whole, without declared line counts", () => {
    // Chunk 1 is "|dd\ne|". Its first row lacks "c", and its second lacks "f".
    const state = load(1);
    expect(query.getRowCount(state).resident).toBe(2);
    expect(query.getCellCount(state, 0)).toEqual({ count: 2, complete: false });
    expect(query.getCellRange(state, 1, 0)).toEqual({ start: 4, end: 5, complete: false });
    expect(query.getCellCount(load(0), 0)!.complete).toBe(true);
    expect(query.getCellCount(load(0), 1)!.complete).toBe(false);
    expect(query.getCellCount(load(0, 2), 1)!.complete).toBe(false);
  });

  it("reads rows that chunks join as the whole file has them", () => {
    expectCells(load(2, 0, 1));
  });

  it("counts the rows of chunks that are not loaded", () => {
    const store = createDocumentStore({ chunked: true, totalFileSize: file.length });
    store.dispatch(
      DocumentActions.declareChunkMetadata([
        { chunkIndex: 0, byteLength: 5, lineCount: 1 },
        { chunkIndex: 1, byteLength: file.length - 5, lineCount: 2 },
      ]),
    );
    expect(query.getRowCount(store.getSnapshot())).toEqual({ resident: 0, total: 3 });
    store.dispatch(DocumentActions.loadChunk(0, file.slice(0, 5)));
    expect(query.getRowCount(store.getSnapshot())).toEqual({ resident: 1, total: 3 });
    // The row ends with LF, so the missing chunk after it cannot add to it.
    expect(query.getCellCount(store.getSnapshot(), 0)).toEqual({ count: 2, complete: true });
  });
});
