/**
 * Finds the cells of a row, for text in the canonical form (see `cell-format.ts`).
 *
 * Where a line's delimiters lie is derived from its text and kept beside its line
 * node. A line whose text changes gets a new node, so nothing has to invalidate
 * an entry, and a document whose cells are never read pays nothing.
 */

import type { DocumentState, LineIndexNode } from "../../types/state.js";
import {
  byteOffset,
  type ByteOffset,
  type TableRowIndex,
  type TableColumnIndex,
} from "../../types/branded.js";
import { lowerBound } from "./binary-search.js";
import {
  canonicalFormProblem,
  CELL_DELIMITER,
  decodeCell,
  LF,
  TableFormatError,
  US,
} from "./cell-format.js";
import { contentDecoder } from "./encoding.js";
import { isWholeFileLine } from "./file-lines.js";
import {
  findLineAtPosition,
  findLineByNumber,
  iterateLineRange,
  type LineLocation,
} from "./line-index-query.js";
import { getBytes } from "./piece-table.js";
import { viewportLines } from "./viewport.js";

/** How many cells a row has. */
export interface CellCount {
  readonly count: number;
  /** Whether the row is known to be a whole line of the file. */
  readonly complete: boolean;
}

/** How many rows a table has. The empty line after the last LF is not a row. */
export interface RowCount {
  /** Rows in memory. */
  readonly resident: number;
  /** Rows of the whole file. Leaves out unloaded chunks with no declared line count. */
  readonly total: number;
}

/** The text of a cell, without its delimiters. */
export interface CellRange {
  readonly start: ByteOffset;
  readonly end: ByteOffset;
  /** Whether the row is known to be a whole line of the file. */
  readonly complete: boolean;
}

/** The cell that holds a position. */
export interface CellLocation {
  readonly row: TableRowIndex;
  readonly col: TableColumnIndex;
  /** Bytes from the start of the cell. */
  readonly offsetInCell: number;
}

export interface CellTextOptions {
  /** Return the value instead of the text that stands for it (see `decodeCell`). */
  readonly decode?: boolean;
}

/** The rows and columns to read. Only cells that exist are returned. */
export interface CellViewportConfig extends CellTextOptions {
  readonly startLine: TableRowIndex;
  readonly visibleLineCount: number;
  readonly startCol: TableColumnIndex;
  readonly colCount: number;
}

export interface VisibleCell {
  readonly col: TableColumnIndex;
  readonly text: string;
  readonly start: ByteOffset;
  readonly end: ByteOffset;
}

export interface VisibleRow {
  readonly row: TableRowIndex;
  readonly cells: readonly VisibleCell[];
  /** Whether the row is known to be a whole line of the file. */
  readonly complete: boolean;
}

/** A row and where its text lies, without the LF. */
export interface TableRow {
  readonly row: TableRowIndex;
  readonly start: number;
  readonly end: number;
  /** Where the line ends, past the LF. */
  readonly lineEnd: number;
  /** Offsets of the delimiters from `start`, ascending. One fewer than the cells. */
  readonly delimiters: Uint32Array;
}

/** What is kept for a line: its delimiters, and the length of its text without the LF. */
interface CellBoundaries {
  readonly delimiters: Uint32Array;
  readonly contentLength: number;
  /** Absent until a table read checks the row against its column count. */
  checkedColumns?: number;
}

const boundariesByLine = new WeakMap<LineIndexNode, CellBoundaries>();

/** Where the delimiters in `bytes`, one line, are. */
function findBoundaries(bytes: Uint8Array): CellBoundaries {
  const delimiters: number[] = [];
  for (let i = bytes.indexOf(US); i >= 0; i = bytes.indexOf(US, i + 1)) delimiters.push(i);
  return {
    delimiters: Uint32Array.from(delimiters),
    contentLength: bytes.at(-1) === LF ? bytes.length - 1 : bytes.length,
  };
}

/**
 * The boundaries of line `row`, which starts at `start`. In a table, the first read
 * of a row also checks that it is in the canonical form.
 */
function cellBoundaries(
  state: DocumentState,
  node: LineIndexNode,
  row: number,
  start: number,
  validate = true,
): CellBoundaries {
  const cached = boundariesByLine.get(node);
  const columns = validate ? state.table?.visibleColumns.length : undefined;
  if (cached !== undefined && (columns === undefined || cached.checkedColumns === columns))
    return cached;
  const bytes = getBytes(state.pieceTable, byteOffset(start), byteOffset(start + node.lineLength));
  if (columns !== undefined) {
    const found = canonicalFormProblem(bytes, columns);
    if (found !== null) throw new TableFormatError(`row ${row} is not valid: ${found.problem}`);
  }
  const boundaries = cached ?? findBoundaries(bytes);
  if (columns !== undefined) boundaries.checkedColumns = columns;
  if (cached === undefined) boundariesByLine.set(node, boundaries);
  return boundaries;
}

/** Locate an endpoint even on a malformed row, clamping extra cells to the last column. */
export function endpointInRow(
  state: DocumentState,
  { node, lineNumber, offsetInLine }: LineLocation,
  position: number,
): CellLocation {
  const last = state.table!.visibleColumns.length - 1;
  if (offsetInLine === 0 || last === 0)
    return { row: lineNumber, col: 0, offsetInCell: offsetInLine };
  const { delimiters } = cellBoundaries(state, node, lineNumber, position - offsetInLine, false);
  const col = Math.min(last, lowerBound(delimiters, offsetInLine));
  return {
    row: lineNumber,
    col,
    offsetInCell: offsetInLine - (col === 0 ? 0 : delimiters[col - 1]! + 1),
  };
}

/** Restore a selection without forcing validation of a lazily loaded row. */
export function endpointCellBounds(state: DocumentState, line: number, start: number, col: number) {
  const node = findLineByNumber(state.lineIndex.root, line)!;
  const { delimiters, contentLength } = cellBoundaries(state, node, line, start, false);
  // A malformed row may be shorter than its declared width.
  const cell = Math.min(col, delimiters.length);
  return {
    from: cell === 0 ? start : start + delimiters[cell - 1]! + 1,
    to: start + (delimiters[cell] ?? contentLength),
  };
}

function* rowsBetween(state: DocumentState, first: number, last: number): Generator<TableRow> {
  const lines = iterateLineRange(state.lineIndex.root, first, last);
  for (const { node, lineNumber, startOffset } of lines) {
    // Only the line after the last LF is empty. It is not a row.
    if (node.lineLength === 0) return;
    const { delimiters, contentLength } = cellBoundaries(state, node, lineNumber, startOffset);
    yield {
      row: lineNumber,
      start: startOffset,
      end: startOffset + contentLength,
      lineEnd: startOffset + node.lineLength,
      delimiters,
    };
  }
}

/** Row `row`, or null when there is none. */
export function rowOfTable(state: DocumentState, row: number): TableRow | null {
  if (!Number.isInteger(row) || row < 0) return null;
  for (const found of rowsBetween(state, row, row)) return found;
  return null;
}

/**
 * Row `row` of a table, or null when there is none. Checks only that it has a cell for
 * each column, as a chunk that is rewritten for other columns is (see `rebuildRows`).
 *
 * @throws TableFormatError when it does not
 */
export function rowByDelimiters(state: DocumentState, row: number): TableRow | null {
  const [line] = iterateLineRange(state.lineIndex.root, row, row);
  if (line === undefined || line.node.lineLength === 0) return null;
  const start = line.startOffset;
  const lineEnd = start + line.node.lineLength;
  const { delimiters, contentLength } = findBoundaries(
    getBytes(state.pieceTable, byteOffset(start), byteOffset(lineEnd)),
  );
  const columns = state.table!.visibleColumns.length;
  if (delimiters.length + 1 !== columns) {
    throw new TableFormatError(
      `row ${row} is not valid: it has ${delimiters.length + 1} cells in a table of ${columns} columns`,
    );
  }
  return { row, start, end: start + contentLength, lineEnd, delimiters };
}

const cellCount = ({ delimiters }: TableRow): number => delimiters.length + 1;
const cellStart = ({ start, delimiters }: TableRow, col: number): number =>
  col === 0 ? start : start + delimiters[col - 1]! + 1;
const cellEnd = (row: TableRow, col: number): number =>
  col === row.delimiters.length ? row.end : row.start + row.delimiters[col]!;

/** Whether the row is a whole line of the file, as far as the loaded chunks tell. */
const isComplete = (state: DocumentState, row: TableRow): boolean =>
  isWholeFileLine(state, row.start, row.lineEnd);

export function getRowCount(state: DocumentState): RowCount {
  const { lineCount, unloadedLineCount, root } = state.lineIndex;
  const last = findLineByNumber(root, lineCount - 1);
  const resident = last === null || last.lineLength === 0 ? lineCount - 1 : lineCount;
  return Object.freeze({ resident, total: resident + unloadedLineCount });
}

/** The columns of a table. Without a table record, the cells of the first row, or 0. */
export function getColumnCount(state: DocumentState): number {
  if (state.table !== undefined) return state.table.visibleColumns.length;
  const first = rowOfTable(state, 0);
  return first === null ? 0 : cellCount(first);
}

export function getCellCount(state: DocumentState, row: number): CellCount | null {
  const found = rowOfTable(state, row);
  return found && Object.freeze({ count: cellCount(found), complete: isComplete(state, found) });
}

export function getCellRange(state: DocumentState, row: number, col: number): CellRange | null {
  const found = rowOfTable(state, row);
  if (found === null || !(Number.isInteger(col) && col >= 0 && col < cellCount(found))) return null;
  return Object.freeze({
    start: byteOffset(cellStart(found, col)),
    end: byteOffset(cellEnd(found, col)),
    complete: isComplete(state, found),
  });
}

/**
 * The cell that holds `position`, which may be right after its last byte. Null on
 * the empty line after the last LF, and outside the document.
 */
export function findCellAtPosition(
  state: DocumentState,
  position: ByteOffset,
): CellLocation | null {
  if (!(position >= 0 && position <= state.pieceTable.totalLength)) return null;
  const line = findLineAtPosition(state.lineIndex.root, position);
  const row = line && rowOfTable(state, line.lineNumber);
  if (row === null) return null;
  const col = lowerBound(row.delimiters, position - row.start);
  return Object.freeze({ row: row.row, col, offsetInCell: position - cellStart(row, col) });
}

const textBetween = (state: DocumentState, start: number, end: number): string =>
  contentDecoder.decode(getBytes(state.pieceTable, byteOffset(start), byteOffset(end)));

/**
 * The text of a cell. Null when there is no such row, and an empty string when the
 * row has no such column.
 *
 * @throws TableFormatError with `decode` when the cell holds an unknown escape
 */
export function getCellText(
  state: DocumentState,
  row: number,
  col: number,
  { decode = false }: CellTextOptions = {},
): string | null {
  const found = rowOfTable(state, row);
  if (found === null) return null;
  if (!(Number.isInteger(col) && col >= 0 && col < cellCount(found))) return "";
  const text = textBetween(state, cellStart(found, col), cellEnd(found, col));
  return decode ? decodeCell(text) : text;
}

/** The cells of a viewport, row by row. */
export function getVisibleCells(
  state: DocumentState,
  { startLine, visibleLineCount, startCol, colCount, decode = false }: CellViewportConfig,
): readonly VisibleRow[] {
  const rows: VisibleRow[] = [];
  if (!Number.isSafeInteger(startCol) || !Number.isSafeInteger(colCount) || colCount < 0) {
    return Object.freeze(rows);
  }
  const { firstLine, lastLine } = viewportLines(
    startLine,
    visibleLineCount,
    state.lineIndex.lineCount,
  );
  const firstCol = Math.max(0, startCol);
  for (const row of rowsBetween(state, firstLine, lastLine)) {
    const endCol = Math.min(startCol + colCount, cellCount(row));
    const cells: VisibleCell[] = [];
    if (firstCol < endCol) {
      // Read the whole span once. A delimiter never occurs inside a cell.
      const span = textBetween(state, cellStart(row, firstCol), cellEnd(row, endCol - 1));
      for (const [i, text] of span.split(CELL_DELIMITER).entries()) {
        const col = firstCol + i;
        cells.push(
          Object.freeze({
            col,
            text: decode ? decodeCell(text) : text,
            start: byteOffset(cellStart(row, col)),
            end: byteOffset(cellEnd(row, col)),
          }),
        );
      }
    }
    rows.push(
      Object.freeze({
        row: row.row,
        cells: Object.freeze(cells),
        complete: isComplete(state, row),
      }),
    );
  }
  return Object.freeze(rows);
}
