/**
 * Rewrites the bytes of a chunk of whole rows for other columns.
 *
 * Columns come and go for the whole table at once, so a chunk nobody edited is
 * rewritten in one pass, on load and when the columns change later. The cells of
 * file columns that are not shown stay beside the chunk, so no cell is lost and
 * the chunk can be rewritten back.
 */

import type { ReadonlyUint8Array } from "../../types/branded.js";
import type { ChunkColumns, ColumnRef, RowRef, TableColumn } from "../../types/table.js";
import { LF, TableFormatError, US } from "./cell-format.js";
import { textEncoder } from "./encoding.js";
import { asReadonlyUint8Array, unwrapReadonlyUint8Array } from "./runtime-readonly.js";

/** Whole rows, and the columns they hold. */
export interface Rows extends ChunkColumns {
  readonly bytes: Uint8Array;
}

export function sameColumn(a: ColumnRef, b: ColumnRef): boolean {
  return (
    a === b || (typeof a === "object" && typeof b === "object" && a[0] === b[0] && a[1] === b[1])
  );
}

export function sameColumns(a: readonly TableColumn[], b: readonly TableColumn[]): boolean {
  return a === b || (a.length === b.length && a.every(({ ref }, i) => sameColumn(ref, b[i]!.ref)));
}

// Operation names hold no control characters, so these keys cannot collide.
export const refKey = (ref: ColumnRef | RowRef): string =>
  typeof ref === "number"
    ? String(ref)
    : typeof ref[0] === "number"
      ? `${ref[0]}:${ref[1]}`
      : `\n${ref[0]}\n${ref[1]}`;

const columnNumbers = new WeakMap<readonly TableColumn[], ReadonlyMap<string, number>>();

/** The place of column `ref` in `columns`, or -1. O(1) after a first call. */
export function columnNumber(columns: readonly TableColumn[], ref: ColumnRef): number {
  let numbers = columnNumbers.get(columns);
  if (numbers === undefined) {
    numbers = new Map(columns.map((column, i) => [refKey(column.ref), i]));
    columnNumbers.set(columns, numbers);
  }
  return numbers.get(refKey(ref)) ?? -1;
}

// =============================================================================
// Rewriting
// =============================================================================

/** Where each cell of `bytes` ends, row by row. */
function cellEnds(bytes: Uint8Array, columns: number): Uint32Array {
  let rows = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === LF) rows++;
  const ends = new Uint32Array(rows * columns);
  let cell = 0;
  let rowEnd = columns;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte !== US && byte !== LF) continue;
    ends[cell++] = i;
    if ((byte === LF) !== (cell === rowEnd)) {
      const row = rowEnd / columns - 1;
      throw new TableFormatError(
        `row ${row} is not valid: it does not have ${columns} cells, one for each column`,
      );
    }
    if (byte === LF) rowEnd += columns;
  }
  return ends;
}

/** Where a part of a new row comes from: cells `from` to `to` of `rows`, or `value`. */
type Part =
  | {
      readonly bytes: Uint8Array;
      readonly ends: Uint32Array;
      readonly columns: number;
      from: number;
      to: number;
    }
  | { readonly value: Uint8Array };

const FEW_BYTES = 32;

/**
 * `rows` with the cells of `columns`. An inserted column that `rows` lacks gets its
 * shared value. Every file column is in the result, in the text or beside it.
 *
 * @throws TableFormatError when a row does not have a cell for each column
 */
export function rebuildRows(rows: Rows, columns: readonly TableColumn[]): Rows {
  const width = rows.columns.length;
  const ends = cellEnds(rows.bytes, width);
  const count = ends.length / width;

  /** Join `parts` in each row, with `US` between them and LF at the end. */
  const write = (parts: readonly Part[]): Uint8Array => {
    let length = count * parts.length;
    for (const part of parts) {
      if ("value" in part) length += count * part.value.length;
      else {
        for (let row = 0; row < count; row++) {
          const first = row * part.columns + part.from;
          length +=
            part.ends[row * part.columns + part.to]! -
            (first === 0 ? 0 : part.ends[first - 1]! + 1);
        }
      }
    }
    const out = new Uint8Array(length);
    let at = 0;
    for (let row = 0; row < count; row++) {
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p]!;
        let source: Uint8Array;
        let start = 0;
        let end: number;
        if ("value" in part) {
          source = part.value;
          end = source.length;
        } else {
          source = part.bytes;
          const first = row * part.columns + part.from;
          if (first > 0) start = part.ends[first - 1]! + 1;
          end = part.ends[row * part.columns + part.to]!;
        }
        if (end - start > FEW_BYTES) {
          out.set(source.subarray(start, end), at);
          at += end - start;
        } else {
          for (let i = start; i < end; i++) out[at++] = source[i]!;
        }
        out[at++] = p === parts.length - 1 ? LF : US;
      }
    }
    return out;
  };

  const parts: Part[] = [];
  for (const { ref, value } of columns) {
    const cell = columnNumber(rows.columns, ref);
    const last = parts.at(-1);
    if (cell >= 0) {
      // Copy neighbors together, with the delimiters between them.
      if (last !== undefined && "ends" in last && last.ends === ends && last.to === cell - 1) {
        last.to = cell;
      } else parts.push({ bytes: rows.bytes, ends, columns: width, from: cell, to: cell });
      continue;
    }
    const hidden = typeof ref === "number" ? rows.hidden.get(ref) : undefined;
    if (hidden === undefined) parts.push({ value: textEncoder.encode(value) });
    else {
      const bytes = unwrapReadonlyUint8Array(hidden);
      parts.push({ bytes, ends: cellEnds(bytes, 1), columns: 1, from: 0, to: 0 });
    }
  }

  const hidden = new Map<number, ReadonlyUint8Array>();
  for (const [ref, bytes] of rows.hidden) {
    if (columnNumber(columns, ref) < 0) hidden.set(ref, bytes);
  }
  rows.columns.forEach(({ ref }, cell) => {
    if (typeof ref !== "number" || columnNumber(columns, ref) >= 0) return;
    const cells = write([{ bytes: rows.bytes, ends, columns: width, from: cell, to: cell }]);
    hidden.set(ref, asReadonlyUint8Array(cells));
  });
  return { bytes: write(parts), columns, hidden };
}

// =============================================================================
// Reading cells
// =============================================================================

// Bytes of a chunk are replaced, never changed.
const rowEndsByBytes = new WeakMap<Uint8Array, Uint32Array>();

/** Where each row of `bytes` ends. */
function rowEnds(bytes: Uint8Array): Uint32Array {
  let ends = rowEndsByBytes.get(bytes);
  if (ends === undefined) {
    const found: number[] = [];
    for (let i = bytes.indexOf(LF); i >= 0; i = bytes.indexOf(LF, i + 1)) found.push(i);
    ends = Uint32Array.from(found);
    rowEndsByBytes.set(bytes, ends);
  }
  return ends;
}

/** Row `row` of `bytes`, without its LF. */
function rowBytes(bytes: Uint8Array, row: number): Uint8Array {
  const ends = rowEnds(bytes);
  return bytes.subarray(row === 0 ? 0 : ends[row - 1]! + 1, ends[row]);
}

// The row read last of some bytes, and where its cells start, as far as they were
// looked up. Callers read a row cell by cell, so each row is scanned once.
const lastRowByBytes = new WeakMap<
  Uint8Array,
  { readonly row: number; readonly starts: number[] }
>();

/** Cells `first` to `last` of row `row` of `bytes`, with the `US` between them. */
function cellsBetween(bytes: Uint8Array, row: number, first: number, last: number): Uint8Array {
  const text = rowBytes(bytes, row);
  let known = lastRowByBytes.get(bytes);
  if (known?.row !== row) {
    known = { row, starts: [0] };
    lastRowByBytes.set(bytes, known);
  }
  const { starts } = known;
  // The start of the cell after the last one is one past the end of the row.
  while (starts.length <= last + 1) {
    const start = starts.at(-1)!;
    if (start > text.length) throw new TableFormatError(`a row has fewer than ${last + 1} cells`);
    const delimiter = text.indexOf(US, start);
    starts.push((delimiter < 0 ? text.length : delimiter) + 1);
  }
  return text.subarray(starts[first], starts[last + 1]! - 1);
}

/** Join `cells` with US. */
export function joinCells(cells: readonly Uint8Array[]): Uint8Array {
  if (cells.length === 1) return cells[0]!;
  const joined = new Uint8Array(cells.reduce((sum, { length }) => sum + length + 1, 0) - 1);
  let at = 0;
  for (const cell of cells) {
    if (at > 0) joined[at - 1] = US;
    joined.set(cell, at);
    at += cell.length + 1;
  }
  return joined;
}

/** What the cell of `column` in row `row` of `rows` holds, hidden or not. */
export function cellOfRows(rows: Rows, row: number, column: TableColumn): Uint8Array {
  if (typeof column.ref !== "number") return textEncoder.encode(column.value);
  const cell = columnNumber(rows.columns, column.ref);
  if (cell >= 0) return cellsBetween(rows.bytes, row, cell, cell);
  return rowBytes(unwrapReadonlyUint8Array(rows.hidden.get(column.ref)!), row);
}

// By the new columns. Rows are read one after another, mostly from the same columns.
const cellNumbersByColumns = new WeakMap<
  readonly TableColumn[],
  { readonly from: readonly TableColumn[]; readonly cells: Int32Array }
>();

/** The place in `from` of each of `columns`, or -1. */
function cellNumbers(from: readonly TableColumn[], columns: readonly TableColumn[]): Int32Array {
  let known = cellNumbersByColumns.get(columns);
  if (known?.from !== from) {
    known = { from, cells: Int32Array.from(columns, ({ ref }) => columnNumber(from, ref)) };
    cellNumbersByColumns.set(columns, known);
  }
  return known.cells;
}

/** The cells of `columns` in row `row` of `rows`, joined with US. */
export function cellsOfRow(rows: Rows, row: number, columns: readonly TableColumn[]): Uint8Array {
  if (sameColumns(rows.columns, columns)) return rowBytes(rows.bytes, row);
  const cells = cellNumbers(rows.columns, columns);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < columns.length; i++) {
    const first = cells[i]!;
    if (first < 0) {
      parts.push(cellOfRows(rows, row, columns[i]!));
      continue;
    }
    // Copy neighbors together.
    while (cells[i + 1] === cells[i]! + 1) i++;
    parts.push(cellsBetween(rows.bytes, row, first, cells[i]!));
  }
  return joinCells(parts);
}

// =============================================================================
// Lengths
// =============================================================================

interface ColumnTotals {
  readonly rows: number;
  /** Bytes of each file column, by its number. */
  readonly bytes: ReadonlyMap<number, number>;
}

const totalsByBytes = new WeakMap<Uint8Array, ColumnTotals>();

function columnTotals({ bytes, columns, hidden }: Rows): ColumnTotals {
  const cached = totalsByBytes.get(bytes);
  if (cached !== undefined) return cached;
  const width = columns.length;
  const ends = cellEnds(bytes, width);
  const rows = ends.length / width;
  const totals = new Map<number, number>();
  columns.forEach(({ ref }, cell) => {
    if (typeof ref !== "number") return;
    let sum = 0;
    for (let i = cell; i < ends.length; i += width) {
      sum += ends[i]! - (i === 0 ? 0 : ends[i - 1]! + 1);
    }
    totals.set(ref, sum);
  });
  for (const [ref, cells] of hidden) totals.set(ref, cells.length - rows);
  const found = { rows, bytes: totals };
  totalsByBytes.set(bytes, found);
  return found;
}

/** How long `rebuildRows` would make `rows`. */
export function rebuiltLength(rows: Rows, columns: readonly TableColumn[]): number {
  if (sameColumns(rows.columns, columns)) return rows.bytes.length;
  const totals = columnTotals(rows);
  let length = totals.rows * columns.length;
  for (const { ref, value } of columns) {
    length +=
      typeof ref === "number"
        ? totals.bytes.get(ref)!
        : totals.rows * textEncoder.encode(value).length;
  }
  return length;
}
