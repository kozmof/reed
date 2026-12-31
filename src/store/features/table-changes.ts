/**
 * Structural row and column operations.
 *
 * An operation only marks rows and columns in the table record. `toggleOperation`
 * then brings the text in line with the record, and undo and redo are the same
 * step. Values that differ from what a cell started as move between the text and
 * `TableState.hidden`, so nothing is lost while a row or column is hidden.
 *
 * None of these text edits are recorded as text. History names the operation.
 */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState, HistoryState } from "../../types/state.js";
import type {
  CellSetChange,
  ColumnDeleteChange,
  ColumnInsertChange,
  ColumnRef,
  HiddenCell,
  HiddenRow,
  HiddenValues,
  HistoryTableOperation,
  KeyDeltas,
  RowDeleteChange,
  RowInsertChange,
  RowRange,
  RowRef,
  RowSegment,
  TableColumn,
  TableEdit,
  TableOperation,
  TableState,
} from "../../types/table.js";
import { emptyAttentionLayerState } from "../core/attention-state.js";
import { rowByDelimiters, rowOfTable, type TableRow } from "../core/cell-index.js";
import {
  canonicalFormProblem,
  CELL_DELIMITER,
  LF,
  TableFormatError,
  US,
} from "../core/cell-format.js";
import { loadedSumAtOrBelow } from "../core/chunk-anchor.js";
import { PersistentMap } from "../core/persistent-map.js";
import { contentDecoder, textEncoder, utf8ByteLength } from "../core/encoding.js";
import { getBytes } from "../core/piece-table.js";
import {
  columnNumber,
  cellOfRows,
  cellsOfRow,
  joinCells,
  rebuildRows,
  sameColumn,
  sameColumns,
  type Rows,
} from "../core/row-rebuild.js";
import { asReadonlyMap } from "../core/runtime-readonly.js";
import { withState } from "../core/state.js";
import {
  baseChunkLengths,
  blockOfRow,
  carryBlockIndex,
  cellKey,
  fileRowsOfBlock,
  findRowPlace,
  firstLineOfBlock,
  isOperationId,
  isResident,
  isVisible,
  keyOfBlock,
  lastBlock,
  linesOfBlock,
  lineStart,
  NO_HIDDEN_VALUES,
  rowAfter,
  rowKey,
  rowsOfBlock,
  segmentPlace,
  segmentsOfRows,
  tableOf,
  toggleBlockIndex,
  withChunkColumns,
} from "../core/table-state.js";
import { replaceChunkBytes, uneditedRange } from "./chunk-actions.js";
import { StaleHistoryChangeError } from "./edit.js";
import { collectOperations, countOperations } from "./history-anchor.js";
import { assertCellText } from "./table-rules.js";
import {
  type CellTextEdit,
  NO_BYTES,
  RowMarks,
  editCells,
  joinTouching,
  spliceText,
  withAttentionsMoved,
} from "./table-text.js";

/** A document with its table record. */
type TableDocument = DocumentState & { readonly table: TableState };

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
const withTable = (state: DocumentState, table: Partial<TableState>): TableDocument =>
  withState(state, { table: Object.freeze({ ...tableOf(state), ...table }) }) as TableDocument;

// =============================================================================
// Hidden values
// =============================================================================

/** Changes the hidden values of a table, copying the blocks it changes. */
class HiddenEditor {
  readonly #blocks: Map<number, HiddenValues>;
  readonly #open = new Map<
    number,
    { readonly rows: Map<string, HiddenRow>; readonly cells: Map<string, HiddenCell> }
  >();
  /** Bytes of the values that were hidden, less those that came back. */
  kept = 0;
  /** How many values came back. They can be empty. */
  taken = 0;

  constructor({ hidden }: TableState) {
    this.#blocks = new Map(hidden);
  }

  #edit(block: number) {
    let open = this.#open.get(block);
    if (open === undefined) {
      const { rows, cells } = this.#blocks.get(block) ?? NO_HIDDEN_VALUES;
      open = { rows: new Map(rows), cells: new Map(cells) };
      this.#open.set(block, open);
    }
    return open;
  }

  hideRow(block: number, row: HiddenRow): void {
    this.#edit(block).rows.set(rowKey(row.row), Object.freeze(row));
    this.kept += utf8ByteLength(row.text);
  }

  hideCell(block: number, cell: HiddenCell): void {
    this.#edit(block).cells.set(cellKey(cell.row, cell.column), Object.freeze(cell));
    this.kept += utf8ByteLength(cell.text);
  }

  has(block: number): boolean {
    return this.#open.has(block) || this.#blocks.has(block);
  }

  takeRow(block: number, row: RowRef): HiddenRow | undefined {
    if (!this.has(block)) return undefined;
    const key = rowKey(row);
    const { rows } = this.#edit(block);
    const found = rows.get(key);
    if (found !== undefined) {
      rows.delete(key);
      this.taken++;
      this.kept -= utf8ByteLength(found.text);
    }
    return found;
  }

  takeCell(block: number, row: RowRef, column: ColumnRef): string | undefined {
    if (!this.has(block)) return undefined;
    const key = cellKey(row, column);
    const { cells } = this.#edit(block);
    const found = cells.get(key);
    if (found !== undefined) {
      cells.delete(key);
      this.taken++;
      this.kept -= utf8ByteLength(found.text);
    }
    return found?.text;
  }

  finish(): TableState["hidden"] {
    for (const [block, { rows, cells }] of this.#open) {
      if (rows.size === 0 && cells.size === 0) this.#blocks.delete(block);
      else {
        const values = { rows: asReadonlyMap(rows), cells: asReadonlyMap(cells) };
        this.#blocks.set(block, Object.freeze(values));
      }
    }
    return asReadonlyMap(this.#blocks);
  }
}

/** What the cells of a row started as. `rows` holds the block's rows of the file. */
function startCells(rows: Rows | null, row: RowRef, columns: readonly TableColumn[]): Uint8Array {
  if (typeof row[0] === "number") return cellsOfRow(rows!, row[1], columns);
  return joinCells(columns.map(({ value }) => textEncoder.encode(value)));
}

const startCell = (rows: Rows | null, row: RowRef, column: TableColumn): Uint8Array =>
  typeof row[0] === "number" ? cellOfRows(rows!, row[1], column) : textEncoder.encode(column.value);

/** The rows of the file in `block`, read on first use. */
function fileRowsReader(state: DocumentState, block: number): (row: RowRef) => Rows | null {
  let rows: Rows | null = null;
  return (row) => (typeof row[0] === "number" ? (rows ??= fileRowsOfBlock(state, block)) : null);
}

// =============================================================================
// Showing and hiding
// =============================================================================

/** The text after an operation was applied or reverted. */
interface Step {
  readonly state: TableDocument;
  readonly keyDeltas: KeyDeltas;
  /** Bytes of the values that went from the text to `TableState.hidden`, or back. */
  readonly keptBytes: number;
}

/** The operations of a table with `operation` added or replaced. O(log n). */
const withOperation = ({ operations }: TableState, operation: TableOperation) =>
  asReadonlyMap(PersistentMap.from(operations).with(operation.id, Object.freeze(operation)));

/** Revert operation `id`, or bring it back, and change the text accordingly. */
export function toggleOperation(state: DocumentState, id: string): Step {
  const table = tableOf(state);
  const operation = table.operations.get(id)!;
  const next = {
    ...table,
    operations: withOperation(table, { ...operation, reverted: !operation.reverted }),
  };
  return operation.columns.length > 0
    ? toggleColumns(state, next)
    : toggleRows(state, next, operation);
}

/**
 * Bring rows that `operation` inserted or deleted in line with `next`.
 *
 * @throws TableFormatError when a row to hide is not in the canonical form, since its
 * text could not be told apart by column
 */
function toggleRows(state: DocumentState, next: TableState, operation: TableOperation): Step {
  const table = tableOf(state);
  const columns = table.visibleColumns;
  const hidden = new HiddenEditor(table);
  const deltas: (readonly [number, number])[] = [];
  const blocks = new Map<number, Set<number>>();
  for (const range of operation.rows) {
    const block = blockOfRow(state, range.first)!;
    const segments = blocks.get(block) ?? new Set();
    blocks.set(block, segments);
    for (const segment of segmentsOfRows(state, block, range)) segments.add(segment);
  }
  // The attentions move once for all edits, as each edit would look at every one that is
  // on the piece it is in. An unedited file is one piece.
  let text = withState(state, { attention: emptyAttentionLayerState });
  const edits: CellTextEdit[] = [];
  const apply = (edit: CellTextEdit) => {
    text = spliceText(text, edit);
    edits.push(edit);
  };
  // From the last block to the first, so each edit leaves earlier rows in place.
  const toggled = new Map<number, readonly number[]>();
  for (const [block, segments] of [...blocks].sort(([a], [b]) => b - a)) {
    const key = keyOfBlock(state.pieceTable, block);
    const fileRows = fileRowsReader(state, block);
    const changed: { segment: RowSegment; line: number; show: boolean }[] = [];
    const firstLine = firstLineOfBlock(state, block);
    const switched: number[] = [];
    for (const at of [...segments].sort((a, b) => a - b)) {
      const { rows, visible, resident, linesBefore } = segmentPlace(state, block, at);
      const show = isVisible(next, rows.first, rows.deletedBy);
      if (visible === show) continue;
      switched.push(at);
      if (resident) changed.push({ segment: rows, line: firstLine + linesBefore, show });
    }
    toggled.set(block, switched);
    let delta = 0;
    for (const { segment, line, show } of changed.reverse()) {
      const { first, count } = segment;
      const start = lineStart(text, line);
      if (show) {
        const rows: Uint8Array[] = [];
        for (let i = 0; i < count; i++) {
          const row = rowAfter(first, i);
          rows.push(shownRow(hidden, block, row, columns, fileRows(row)));
        }
        const bytes = joinRows(rows);
        apply({ start, end: start, bytes, key, part: "rows" });
        delta += bytes.length;
      } else {
        const end = lineStart(text, line + count);
        const bytes = getBytes(text.pieceTable, byteOffset(start), byteOffset(end));
        const found = canonicalFormProblem(bytes, columns.length);
        if (found !== null) {
          throw new TableFormatError(`row ${line + found.row} is not valid: ${found.problem}`);
        }
        let from = 0;
        for (let i = 0; i < count; i++) {
          const row = rowAfter(first, i);
          const to = bytes.indexOf(LF, from);
          const cells = bytes.subarray(from, to);
          if (!sameBytes(cells, startCells(fileRows(row), row, columns))) {
            hidden.hideRow(block, { row, columns, text: contentDecoder.decode(cells) });
          }
          from = to + 1;
        }
        apply({ start, end, bytes: NO_BYTES, key, part: "rows" });
        delta -= end - start;
      }
    }
    if (delta !== 0) deltas.unshift([key, delta]);
  }
  text = withAttentionsMoved(
    state,
    withState(text, { attention: state.attention }),
    joinTouching(state, edits.reverse()),
  );
  const result = withTable(text, { ...next, hidden: hidden.finish() });
  for (const [block, segments] of toggled) toggleBlockIndex(state, result, block, segments);
  return {
    state: result,
    keyDeltas: Object.freeze(deltas),
    keptBytes: Math.abs(hidden.kept),
  };
}

function joinRows(rows: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(rows.reduce((sum, { length }) => sum + length + 1, 0));
  let at = 0;
  for (const row of rows) {
    bytes.set(row, at);
    at += row.length;
    bytes[at++] = LF;
  }
  return bytes;
}

/** The text of a row that comes back, taking its edited values out of `hidden`. */
function shownRow(
  hidden: HiddenEditor,
  block: number,
  row: RowRef,
  columns: readonly TableColumn[],
  fileRows: Rows | null,
): Uint8Array {
  if (!hidden.has(block)) return startCells(fileRows, row, columns);
  const kept = hidden.takeRow(block, row);
  if (kept !== undefined && sameColumns(kept.columns, columns)) {
    return textEncoder.encode(kept.text);
  }
  const cells =
    kept === undefined || kept.columns.length === 0 ? [] : kept.text.split(CELL_DELIMITER);
  // The columns can have changed while the row was hidden.
  kept?.columns.forEach((column, cell) => {
    if (columnNumber(columns, column.ref) >= 0) return;
    if (sameBytes(textEncoder.encode(cells[cell]!), startCell(fileRows, row, column))) return;
    hidden.hideCell(block, { row, column: column.ref, text: cells[cell]! });
  });
  return joinCells(
    columns.map((column) => {
      const cell = kept === undefined ? -1 : columnNumber(kept.columns, column.ref);
      const value = cell >= 0 ? cells[cell] : hidden.takeCell(block, row, column.ref);
      return value === undefined ? startCell(fileRows, row, column) : textEncoder.encode(value);
    }),
  );
}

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

/** Bring every resident row in line with the columns of `next`. */
function toggleColumns(state: DocumentState, record: TableState): Step {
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
    return { state: withTable(state, next), keyDeltas: [], keptBytes: 0 };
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
      [...deltas].filter(([, bytes]) => bytes !== 0).sort(([a], [b]) => a - b),
    ),
    keptBytes: Math.abs(hidden.kept),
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

// =============================================================================
// Recording operations
// =============================================================================

/**
 * Add an operation that is not applied yet, for `toggleOperation` to apply. It changed
 * the rows of `blocks`.
 */
function addOperation(
  state: DocumentState,
  operation: Omit<TableOperation, "reverted" | "id"> & { readonly id: string },
  table: Partial<TableState>,
  blocks: Iterable<number> = [],
): TableDocument {
  const { operations } = tableOf(state);
  const { id } = operation;
  if (!isOperationId(id)) {
    throw new RangeError(`an operation needs an id without control characters: ${String(id)}`);
  }
  if (operations.has(id)) throw new RangeError(`operation ${id} exists already`);
  const next = withTable(state, {
    ...table,
    operations: withOperation(tableOf(state), { ...operation, reverted: true }),
  });
  for (const block of blocks) carryBlockIndex(state, next, block);
  return next;
}

/** `state` with the rows of `block` in `segments`, which are frozen. */
function withBlock({ blocks }: TableState, block: number, segments: readonly RowSegment[]) {
  const next = new Map(blocks);
  next.set(block, Object.freeze(segments));
  return { blocks: asReadonlyMap(next) };
}

function assertCount(count: number, what: string): void {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(`${what} must be a positive integer: ${count}`);
  }
}

function insertRows(state: DocumentState, change: RowInsertChange): TableDocument {
  const table = tableOf(state);
  const { id, anchor, side, columns, rows } = change;
  if (table.visibleColumns.length === 0) {
    throw new RangeError("a table needs a column before it can have rows");
  }
  assertCount(rows.length, "the number of rows to insert");
  if (new Set(columns.map((ref) => String(ref))).size !== columns.length) {
    throw new RangeError("a column has two values in an inserted row");
  }
  const given = columns.map((ref) => {
    const column = columnNumber(table.visibleColumns, ref);
    if (column < 0) throw new RangeError(`column ${String(ref)} is not in the table`);
    return column;
  });

  let block: number;
  let at: number;
  let offset = 0;
  if (anchor === null) {
    const last = lastBlock(state);
    if (last === null || state.pieceTable.chunkMap.size < last) {
      throw new RangeError("name a row to insert next to while rows are not loaded");
    }
    block = last;
    at = rowsOfBlock(state, block).length;
  } else {
    const place = findRowPlace(state, anchor);
    if (place === null || !place.visible || !place.resident) {
      throw new RangeError(`row ${String(anchor)} is not in the text`);
    }
    ({ block, segment: at, offset } = place);
    if (side === "after") offset++;
    const segments = rowsOfBlock(state, block);
    if (offset === segments[at]!.count) {
      at++;
      offset = 0;
    }
    // Rows after the last row of a chunk belong to the block after the chunk.
    if (state.pieceTable.chunked && typeof anchor[0] === "number" && at === segments.length) {
      block++;
      at = 0;
    }
  }
  const key = keyOfBlock(state.pieceTable, block);
  if (change.afterChunk !== key) {
    throw new RangeError(`the new rows have placement key ${key}, not ${change.afterChunk}`);
  }

  const segments = [...rowsOfBlock(state, block)];
  const frozen = (first: RowRef, count: number, deletedBy: readonly string[]): RowSegment =>
    Object.freeze({ first: rowAfter(first, 0), count, deletedBy });
  const inserted = frozen([id, 0], rows.length, Object.freeze([]));
  const split = segments[at];
  if (offset > 0 && split !== undefined) {
    const { first, count, deletedBy } = split;
    segments.splice(
      at,
      1,
      frozen(first, offset, deletedBy),
      inserted,
      frozen(rowAfter(first, offset), count - offset, deletedBy),
    );
  } else segments.splice(at, 0, inserted);

  // The values go in as values of hidden rows, which showing the rows takes out.
  const hidden = new HiddenEditor(table);
  const all =
    given.length === table.visibleColumns.length && given.every((column, i) => column === i);
  rows.forEach((text, i) => {
    const cells = given.length === 0 ? [] : text.split(CELL_DELIMITER);
    if (cells.length !== given.length) {
      throw new RangeError(`row ${i} has ${cells.length} cells for ${given.length} columns`);
    }
    cells.forEach(assertCellText);
    if (given.length === 0) return;
    const values = all
      ? text
      : table.visibleColumns
          .map(({ value }, column) => cells[given.indexOf(column)] ?? value)
          .join(CELL_DELIMITER);
    hidden.hideRow(block, { row: [id, i], columns: table.visibleColumns, text: values });
  });
  return addOperation(
    state,
    {
      id,
      block,
      rows: Object.freeze([{ first: [id, 0] as const, count: rows.length }]),
      columns: [],
    },
    { ...withBlock(table, block, segments), hidden: hidden.finish() },
    [block],
  );
}

function deleteRows(state: DocumentState, { id, rows }: RowDeleteChange): TableDocument {
  const table = tableOf(state);
  if (rows.length === 0) throw new RangeError("no rows to delete");
  const byBlock = new Map<number, Map<string | number, RowRange[]>>();
  const reject = (row: RowRef): never => {
    throw new RangeError(`rows from ${String(row)} are not in the text, or are listed twice`);
  };
  for (const range of rows) {
    assertCount(range.count, "the number of rows to delete");
    const [source] = range.first;
    const block = blockOfRow(state, range.first) ?? reject(range.first);
    const bySource = byBlock.get(block) ?? new Map<string | number, RowRange[]>();
    byBlock.set(block, bySource);
    const ranges = bySource.get(source);
    if (ranges === undefined) bySource.set(source, [range]);
    else ranges.push(range);
  }
  const blocks = new Map(table.blocks);
  for (const [block, bySource] of byBlock) {
    for (const ranges of bySource.values()) {
      ranges.sort((a, b) => a.first[1] - b.first[1]);
      ranges.forEach(({ first }, i) => {
        const before = ranges[i - 1];
        if (before !== undefined && before.first[1] + before.count > first[1]) reject(first);
      });
    }
    // Segments of one source are in the order of their rows, as the ranges are now.
    const next = new Map<string | number, number>();
    const segments: RowSegment[] = [];
    for (const segment of rowsOfBlock(state, block)) {
      const { first, count, deletedBy } = segment;
      const [source, start] = first;
      const ranges = bySource.get(source) ?? [];
      const end = start + count;
      const part = (from: number, to: number, by: readonly string[]) => {
        if (from >= to) return;
        const row = rowAfter(first, from - start);
        segments.push({ first: row, count: to - from, deletedBy: by });
      };
      let i = next.get(source) ?? 0;
      let from = start;
      for (; i < ranges.length && ranges[i]!.first[1] < end; i++) {
        const range = ranges[i]!;
        if (!isResident(state, segment) || !isVisible(table, first, deletedBy)) reject(range.first);
        const last = range.first[1] + range.count;
        const at = Math.max(from, range.first[1]);
        part(from, at, deletedBy);
        part(at, Math.min(last, end), Object.freeze([...deletedBy, id]));
        from = Math.min(last, end);
        // The rest of the range is in the next segment.
        if (last > end) break;
      }
      next.set(source, i);
      if (from === start) segments.push(segment);
      else part(from, end, deletedBy);
    }
    for (const [source, ranges] of bySource) {
      const left = ranges[next.get(source) ?? 0];
      if (left !== undefined) reject(left.first);
    }
    blocks.set(block, Object.freeze(segments.map((segment) => Object.freeze(segment))));
  }
  return addOperation(
    state,
    { id, block: 0, rows: Object.freeze(rows.map(copyRange)), columns: [] },
    { blocks: asReadonlyMap(blocks) },
    byBlock.keys(),
  );
}

const copyRange = ({ first, count }: RowRange): RowRange =>
  Object.freeze({ first: rowAfter(first, 0), count });

function insertColumns(state: DocumentState, change: ColumnInsertChange): TableDocument {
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
    { id, block: 0, rows: [], columns: Object.freeze(added.map(({ ref }) => ref)) },
    {
      columns: Object.freeze([...table.columns.slice(0, at), ...added, ...table.columns.slice(at)]),
    },
  );
}

function deleteColumns(state: DocumentState, { id, columns }: ColumnDeleteChange): TableDocument {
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
      columns: Object.freeze(Array.from(deleted, (column) => table.visibleColumns[column]!.ref)),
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

/** Record and apply one structural edit. History can later toggle it by id. */
export function applyOperation(
  state: DocumentState,
  edit: Exclude<TableEdit, CellSetChange>,
): Step {
  const recorded =
    edit.type === "row-insert"
      ? insertRows(state, edit)
      : edit.type === "row-delete"
        ? deleteRows(state, edit)
        : edit.type === "column-insert"
          ? insertColumns(state, edit)
          : deleteColumns(state, edit);
  return toggleOperation(recorded, edit.id);
}

/**
 * The history change for an operation that `step` applied (1) or reverted (-1). It counts
 * the values that it moves whichever stack it is on, and at least `counted` bytes, so
 * that undo and redo do not change the size of history.
 */
export function operationChange(
  id: string,
  step: Step,
  direction: 1 | -1,
  counted = 0,
): HistoryTableOperation {
  const keyDeltas =
    direction > 0
      ? step.keyDeltas
      : Object.freeze(step.keyDeltas.map(([key, bytes]) => [key, -bytes] as const));
  const keptBytes = Math.max(counted, step.keptBytes);
  return Object.freeze({ type: "operation", id, keyDeltas, keptBytes });
}

// =============================================================================
// Discarding values
// =============================================================================

/**
 * `next` without the hidden values that no undo or redo can show again. The marks
 * in the record stay, so references keep resolving.
 *
 * `added` operations were recorded since `before`. When the stacks hold fewer than
 * that many more, history lost some.
 */
export function discardHiddenValues(
  before: HistoryState,
  next: DocumentState,
  added: number,
): DocumentState {
  const { table, history } = next;
  if (table === undefined || table.hidden.size === 0) return next;
  if (before === history && added === 0) return next;
  if (countOperations(history) >= countOperations(before) + added) return next;
  const known = new Set<string>();
  collectOperations(history.undoStack, known);
  collectOperations(history.redoStack, known);
  /** Whether an operation that history no longer holds hides `ref`. */
  const isGone = (ref: RowRef | ColumnRef, deletedBy: readonly string[]): boolean => {
    const source = typeof ref === "number" ? ref : ref[0];
    if (
      typeof source === "string" &&
      !known.has(source) &&
      table.operations.get(source)!.reverted
    ) {
      return true;
    }
    return deletedBy.some((id) => !known.has(id) && !table.operations.get(id)!.reverted);
  };
  const goneColumns = new Set(
    table.columns
      .filter(({ ref, deletedBy }) => isGone(ref, deletedBy))
      .map(({ ref }) => String(ref)),
  );
  const hidden = new HiddenEditor(table);
  for (const [block, { rows, cells }] of table.hidden) {
    const segments = rowsOfBlock(next, block);
    const rowIsGone = (row: RowRef): boolean => {
      const place = findRowPlace(next, row);
      if (place === null) return false;
      const { first, deletedBy } = segments[place.segment]!;
      return isGone(first, deletedBy);
    };
    for (const { row } of rows.values()) if (rowIsGone(row)) hidden.takeRow(block, row);
    for (const { row, column } of cells.values()) {
      if (goneColumns.has(String(column)) || rowIsGone(row)) hidden.takeCell(block, row, column);
    }
  }
  return hidden.taken === 0 ? next : withTable(next, { hidden: hidden.finish() });
}
