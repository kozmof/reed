/** Insert, delete and restore columns across edited rows and unedited chunks. */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import type {
  ColumnDeleteChange,
  ColumnInsertChange,
  TableColumn,
  TableState,
} from "../../types/table.js";
import { rowByDelimiters, rowOfTable, type TableRow } from "../core/cell-index.js";
import { US } from "../core/cell-format.js";
import { loadedSumAtOrBelow } from "../core/chunk-anchor.js";
import { contentDecoder, textEncoder, utf8ByteLength } from "../core/encoding.js";
import { getBytes } from "../core/piece-table.js";
import {
  columnNumber,
  joinCells,
  rebuildRows,
  sameColumn,
  sameColumns,
  type Rows,
} from "../core/row-rebuild.js";
import { withState } from "../core/state.js";
import {
  baseChunkLengths,
  fileRowsOfBlock,
  isVisible,
  keyOfBlock,
  linesOfBlock,
  rowAfter,
  tableOf,
  withChunkColumns,
} from "../core/table-state.js";
import { replaceChunkBytes, uneditedRange } from "./chunk-actions.js";
import { StaleHistoryChangeError } from "./edit.js";
import { assertCellText } from "./table-rules.js";
import { HiddenEditor } from "./table-hidden.js";
import { type CellTextEdit, NO_BYTES, RowMarks, editCells } from "./table-text.js";
import {
  type Step,
  type TableDocument,
  withTable,
  sameBytes,
  startCell,
  fileRowsReader,
  addOperation,
  assertCount,
} from "./table-operation.js";

/** Columns that go away and columns that come between two that stay. */
interface ColumnGap {
  /** Cells [from, to) of the old row go away. */
  readonly from: number;
  readonly to: number;
  readonly added: readonly TableColumn[];
  /** Whether a column that stays follows. */
  readonly followed: boolean;
}

function columnGaps(
  before: readonly TableColumn[],
  after: readonly TableColumn[],
): readonly ColumnGap[] {
  const gaps: ColumnGap[] = [];
  let from = 0;
  let added: TableColumn[] = [];
  const close = (to: number, followed: boolean) => {
    if (to > from || added.length > 0) gaps.push({ from, to, added, followed });
    from = to + 1;
    added = [];
  };
  for (const column of after) {
    const cell = columnNumber(before, column.ref);
    if (cell < 0) added.push(column);
    else close(cell, true);
  }
  close(before.length, false);
  return gaps;
}

/** Each insertion supplies one default shared by all its columns. A later
 * deletion can keep it alive for undo after the insertion leaves history. */
function columnDefaultBytes(before: readonly TableColumn[], gaps: readonly ColumnGap[]): number {
  const counted = new Set<string>();
  let bytes = 0;
  const count = ({ ref, value }: TableColumn) => {
    if (typeof ref === "number" || value === "" || counted.has(ref[0])) return;
    counted.add(ref[0]);
    bytes += utf8ByteLength(value);
  };
  for (const { from, to, added } of gaps) {
    for (let i = from; i < to; i++) count(before[i]!);
    for (const column of added) count(column);
  }
  return bytes;
}

/** Bring every resident row in line with the columns of `next`. */
export function toggleColumns(state: DocumentState, record: TableState): Step {
  const table = tableOf(state);
  const before = table.visibleColumns;
  const after = Object.freeze(
    record.columns.filter(({ ref, deletedBy }) => isVisible(record, ref, deletedBy)),
  );
  // Undo in order never leaves rows without cells. Only an edited checkpoint asks for it.
  if (after.length === 0 && state.pieceTable.totalLength > 0) {
    throw new StaleHistoryChangeError("a table with rows keeps at least one column");
  }
  const next: TableState = { ...record, visibleColumns: after };
  if (sameColumns(before, after)) {
    return { state: withTable(state, next), keyDeltas: Object.freeze([]), keptBytes: 0 };
  }

  const { pieceTable } = state;
  const chunks = [...pieceTable.chunkMap.keys()].sort((a, b) => a - b);
  // Look at every chunk before changing any text, as an edit can hold the next one.
  // History can point inside such a chunk. Undo gets there only after it has brought
  // these columns back, and the bytes with them.
  const rebuilt = new Set(chunks.filter((chunk) => uneditedRange(state, chunk) !== null));

  const gaps = columnGaps(before, after);
  const hidden = new HiddenEditor(table);
  const edits: CellTextEdit[] = [];
  const marks = new RowMarks(state);
  const deltas = new Map<number, number>();
  const blocks = pieceTable.chunked
    ? [...new Set([...chunks, ...table.blocks.keys()])].sort((a, b) => a - b)
    : [0];
  for (const block of blocks) {
    const key = keyOfBlock(pieceTable, block);
    const fileRows = fileRowsReader(state, block);
    for (const { line, first, count } of linesOfBlock(state, block)) {
      if (typeof first[0] === "number" && rebuilt.has(block)) {
        // The chunk changes as a whole. Its cells are those of the file, and only
        // attentions need to know what happens in their rows. They must not make the
        // operation fail for a row that the chunk can be rewritten with.
        for (const marked of marks.linesIn(line, line + count)) {
          const ref = rowAfter(first, marked - line);
          const row = rowByDelimiters(state, marked)!;
          for (const edit of rowEdits(state, row, gaps, before, (columns) =>
            columns.map((column) => startCell(fileRows(ref), ref, column)),
          )) {
            marks.add(marked, { ...edit, key });
          }
        }
        continue;
      }
      for (let i = 0; i < count; i++) {
        const ref = rowAfter(first, i);
        const row = rowOfTable(state, line + i)!;
        let delta = 0;
        for (const edit of rowEdits(state, row, gaps, before, (columns, removed) => {
          const rows = fileRows(ref);
          for (const [column, bytes] of removed) {
            if (sameBytes(bytes, startCell(rows, ref, column))) continue;
            const text = contentDecoder.decode(bytes);
            hidden.hideCell(block, { row: ref, column: column.ref, text });
          }
          return columns.map((column) => {
            const value = hidden.takeCell(block, ref, column.ref);
            return value === undefined ? startCell(rows, ref, column) : textEncoder.encode(value);
          });
        })) {
          const keyed = { ...edit, key };
          edits.push(keyed);
          marks.add(line + i, keyed);
          delta += edit.bytes.length - (edit.end - edit.start);
        }
        deltas.set(key, (deltas.get(key) ?? 0) + delta);
      }
    }
  }

  let text = withTable(editCells(state, edits), { ...next, hidden: hidden.finish() });
  if (chunks.length > 0) text = rebuildChunks(text, rebuilt, after);
  text = marks.place(text);
  if (chunks.length > 0) {
    const baseLengths = baseChunkLengths(text.table, text.pieceTable.chunkMap);
    text = withState(text, {
      pieceTable: Object.freeze({ ...text.pieceTable, baseLengths }),
    }) as TableDocument;
    // What an unedited chunk gains or loses is not part of the deltas.
    for (const chunk of chunks) {
      if (rebuilt.has(chunk)) continue;
      const change = baseLength(text, chunk) - baseLength(state, chunk);
      deltas.set(chunk - 1, (deltas.get(chunk - 1) ?? 0) - change);
    }
  }
  return {
    state: text,
    keyDeltas: Object.freeze(
      [...deltas]
        .filter(([, bytes]) => bytes !== 0)
        .sort(([a], [b]) => a - b)
        .map((pair) => Object.freeze(pair)),
    ),
    keptBytes: Math.abs(hidden.kept) + columnDefaultBytes(before, gaps),
  };
}

function baseLength({ pieceTable }: DocumentState, chunk: number): number {
  const { baseLengths, chunkMap } = pieceTable;
  if (baseLengths === null) return chunkMap.get(chunk)!.length;
  return loadedSumAtOrBelow(baseLengths, chunk) - loadedSumAtOrBelow(baseLengths, chunk - 1);
}

/**
 * The edits that take a row across `gaps`. `exchange` gets the columns that come
 * and the cells that go, and returns the text of the columns that come.
 */
function* rowEdits(
  state: DocumentState,
  row: TableRow,
  gaps: readonly ColumnGap[],
  columns: readonly TableColumn[],
  exchange: (
    added: readonly TableColumn[],
    removed: readonly (readonly [TableColumn, Uint8Array])[],
  ) => readonly Uint8Array[],
): Generator<Omit<CellTextEdit, "key">> {
  const { delimiters } = row;
  const cellStart = (cell: number) =>
    cell === 0 ? row.start : row.start + delimiters[cell - 1]! + 1;
  const cellEnd = (cell: number) =>
    cell === delimiters.length ? row.end : row.start + delimiters[cell]!;
  for (const { from, to, added, followed } of gaps) {
    const removed: (readonly [TableColumn, Uint8Array])[] = [];
    if (to > from) {
      const start = cellStart(from);
      const bytes = getBytes(state.pieceTable, byteOffset(start), byteOffset(cellEnd(to - 1)));
      for (let cell = from; cell < to; cell++) {
        removed.push([
          columns[cell]!,
          bytes.subarray(cellStart(cell) - start, cellEnd(cell) - start),
        ]);
      }
    }
    const cells = exchange(added, removed);
    const joined = cells.length === 0 ? NO_BYTES : joinCells(cells);
    // Each cell takes the delimiter on the side of the column that stays with it.
    const whole = from === 0 && !followed;
    const bytes = new Uint8Array(cells.length === 0 || whole ? joined.length : joined.length + 1);
    if (bytes.length > joined.length) bytes[followed ? joined.length : 0] = US;
    bytes.set(joined, bytes.length > joined.length && !followed ? 1 : 0);
    if (followed) {
      yield { start: cellStart(from), end: cellStart(to), bytes, part: "cells-before" };
    } else {
      const start = whole ? row.start : cellEnd(from - 1);
      yield { start, end: row.end, bytes, part: whole ? "cell" : "cells-after" };
    }
  }
}

/** Rewrite the bytes of `chunks`, which nobody edited, for `columns`. */
function rebuildChunks(
  state: TableDocument,
  chunks: ReadonlySet<number>,
  columns: readonly TableColumn[],
): TableDocument {
  let text: DocumentState = state;
  const built = new Map<number, Rows>();
  for (const chunk of chunks) {
    const rows = rebuildRows(fileRowsOfBlock(state, chunk), columns);
    text = replaceChunkBytes(text, chunk, rows.bytes);
    built.set(chunk, rows);
  }
  return withTable(text, withChunkColumns(state.table, built, []));
}

export function insertColumns(state: DocumentState, change: ColumnInsertChange): TableDocument {
  const table = tableOf(state);
  const { id, before, count, value = "" } = change;
  assertCount(count, "the number of columns to insert");
  assertCellText(value);
  if (table.fileColumns === null) {
    throw new RangeError("a table needs its chunks declared before its columns change");
  }
  const at =
    before === null
      ? table.columns.length
      : columnNumber(table.visibleColumns, before) < 0
        ? -1
        : table.columns.findIndex(({ ref }) => sameColumn(ref, before));
  if (at < 0) throw new RangeError(`column ${String(before)} is not in the table`);
  const added = Array.from({ length: count }, (_, i) =>
    Object.freeze({ ref: Object.freeze([id, i] as const), value, deletedBy: Object.freeze([]) }),
  );
  return addOperation(
    state,
    { id, block: 0, rows: [], columns: added.map(({ ref }) => ref) },
    {
      columns: Object.freeze([...table.columns.slice(0, at), ...added, ...table.columns.slice(at)]),
    },
  );
}

export function deleteColumns(
  state: DocumentState,
  { id, columns }: ColumnDeleteChange,
): TableDocument {
  const table = tableOf(state);
  const deleted = new Set(columns.map((ref) => columnNumber(table.visibleColumns, ref)));
  if (columns.length === 0) throw new RangeError("no columns to delete");
  if (deleted.has(-1) || deleted.size !== columns.length) {
    throw new RangeError("a column to delete is not in the table, or is listed twice");
  }
  if (deleted.size === table.visibleColumns.length) {
    throw new RangeError("a table keeps at least one column");
  }
  return addOperation(
    state,
    {
      id,
      block: 0,
      rows: [],
      // The caller can change its own references later.
      columns: Array.from(deleted, (column) => table.visibleColumns[column]!.ref),
    },
    {
      columns: Object.freeze(
        table.columns.map((column) =>
          deleted.has(columnNumber(table.visibleColumns, column.ref)) &&
          columnNumber(table.visibleColumns, column.ref) >= 0
            ? Object.freeze({ ...column, deletedBy: Object.freeze([...column.deletedBy, id]) })
            : column,
        ),
      ),
    },
  );
}
