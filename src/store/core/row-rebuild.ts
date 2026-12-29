/**
 * Rewrites the bytes of a chunk of whole rows for other columns.
 *
 * Columns come and go for the whole table at once, so a chunk nobody edited is
 * rewritten in one pass, on load and when the columns change later. The cells of
 * file columns that are not shown stay beside the chunk, so no cell is lost and
 * the chunk can be rewritten back.
 */

import type { ReadonlyUint8Array } from "../../types/branded.js";
import type { ChunkColumns, ColumnRef, TableColumn } from "../../types/table.js";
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

const columnIndex = (columns: readonly TableColumn[], ref: ColumnRef): number =>
  columns.findIndex((column) => sameColumn(column.ref, ref));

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
    const cell = columnIndex(rows.columns, ref);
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
    if (columnIndex(columns, ref) < 0) hidden.set(ref, bytes);
  }
  rows.columns.forEach(({ ref }, cell) => {
    if (typeof ref !== "number" || columnIndex(columns, ref) >= 0) return;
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

/** Cell `cell` of the row `bytes`. */
export function cellOfRow(bytes: Uint8Array, cell: number): Uint8Array {
  let start = 0;
  for (let i = 0; i < cell; i++) {
    const delimiter = bytes.indexOf(US, start);
    if (delimiter < 0) throw new TableFormatError(`a row has fewer than ${cell + 1} cells`);
    start = delimiter + 1;
  }
  const end = bytes.indexOf(US, start);
  return bytes.subarray(start, end < 0 ? bytes.length : end);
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
  const cell = columnIndex(rows.columns, column.ref);
  if (cell >= 0) return cellOfRow(rowBytes(rows.bytes, row), cell);
  return rowBytes(unwrapReadonlyUint8Array(rows.hidden.get(column.ref)!), row);
}

/** The cells of `columns` in row `row` of `rows`, joined with US. */
export function cellsOfRow(rows: Rows, row: number, columns: readonly TableColumn[]): Uint8Array {
  if (sameColumns(rows.columns, columns)) return rowBytes(rows.bytes, row);
  return joinCells(columns.map((column) => cellOfRows(rows, row, column)));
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
