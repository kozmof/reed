/**
 * Row, column and cell operations, and their undo.
 *
 * An operation only marks rows and columns in the table record. `toggleOperation`
 * then brings the text in line with the record, and undo and redo are the same
 * step. Values that differ from what a cell started as move between the text and
 * `TableState.hidden`, so nothing is lost while a row or column is hidden.
 *
 * None of these text edits are recorded as text. History names the operation, or
 * the cell and its two values.
 */

import { byteOffset } from "../../types/branded.js";
import type {
  DocumentState,
  HistoryChange,
  HistoryEntry,
  HistoryState,
  HistoryTextChange,
} from "../../types/state.js";
import type { NonEmptyReadonlyArray } from "../../types/utils.js";
import type {
  CellSetChange,
  ColumnDeleteChange,
  ColumnInsertChange,
  ColumnRef,
  HiddenCell,
  HiddenRow,
  HiddenValues,
  HistoryCellSet,
  HistoryTableOperation,
  KeyDeltas,
  LogicalHistoryChange,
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
import {
  attentionEndsTouched,
  keyOfPointAt,
  placeAttentionEnds,
  type AttentionEnds,
  type PlacedEnds,
} from "../core/attention.js";
import { emptyAttentionLayerState } from "../core/attention-state.js";
import { partitionPoint } from "../core/binary-search.js";
import { rowByDelimiters, rowOfTable, type TableRow } from "../core/cell-index.js";
import {
  canonicalFormProblem,
  CELL_DELIMITER,
  isEncodedCell,
  LF,
  TableFormatError,
  US,
} from "../core/cell-format.js";
import { asFittedKey, byteKey, loadedSumAtOrBelow } from "../core/chunk-anchor.js";
import { decodedCharLength } from "../core/decoded-metrics.js";
import { PersistentMap } from "../core/persistent-map.js";
import { contentDecoder, textEncoder, utf8ByteLength } from "../core/encoding.js";
import { chunksLoadedBetween } from "../core/file-lines.js";
import { findLineAtPosition } from "../core/line-index-query.js";
import { changeLineLengthsLazy, type LineLengthChange } from "../core/line-index.js";
import {
  getBytes,
  getRawByte,
  pieceTableApplyEdits,
  type PieceTableEdit,
} from "../core/piece-table.js";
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
  lineOfRow,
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
import {
  applyChange,
  applyUntrackedEdit,
  historyPush,
  invertChange,
  selectionReader,
  StaleHistoryChangeError,
} from "./edit.js";
import {
  collectOperations,
  countOperations,
  keepSameSelection,
  residentOffset,
} from "./history-anchor.js";
import { isTextChange, removedLength, someHistoryChange } from "./history-entry.js";
import { assertCellEdit } from "./table-rules.js";
import { recordSelection, restoreSelection } from "./table-selection.js";

/** A document with its table record. */
type TableDocument = DocumentState & { readonly table: TableState };

const NO_BYTES = new Uint8Array(0);
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
const withTable = (state: DocumentState, table: Partial<TableState>): TableDocument =>
  withState(state, { table: Object.freeze({ ...tableOf(state), ...table }) }) as TableDocument;

// =============================================================================
// Text edits
// =============================================================================

/** Replaces [start, end) with `bytes`. Offsets refer to the text before all edits. */
interface CellTextEdit {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
  readonly key: number;
  readonly part: EditedPart;
}

/** What moving attentions needs to know of a `CellTextEdit`. */
type EditExtent = Omit<CellTextEdit, "bytes"> & { readonly bytes: { readonly length: number } };

/**
 * What an edit replaces: the text of one cell, whole rows, or cells that come or go
 * with the delimiter on the side of the column that stays. That column is after them
 * for `"cells-before"` and in front of them for `"cells-after"`.
 */
type EditedPart = "cell" | "rows" | "cells-before" | "cells-after";

/** What is only known once the text is in place. */
type GapSides = Pick<PlacedEnds, "startAtGap" | "endAtGap" | "holdsGap">;

/**
 * Where the ends of an attention go. An end can leave its row for the cell on the other
 * side of the row break next to it. Its offset is then still on this side of the break.
 */
interface MovedEnds extends Omit<PlacedEnds, keyof GapSides> {
  readonly startLeavesRow: boolean;
  readonly endLeavesRow: boolean;
}

/**
 * Where the ends of an attention go that are in [start, end] of an edit. Each stays
 * with the cell it was in, so an attention does not take in rows and columns that come
 * next to it.
 *
 * Between two cells it can be either's. The start of a range goes with the text after
 * it, and the end with the text before it, except that an end next to an empty cell is
 * in that cell. An end in cells that go away moves to the cells that stay, which can be
 * those of the row after the start or before the end.
 *
 * Where a chunk is missing, an end also stays on its side of the gap.
 *
 * `start` and `end` are null when they are not in the edit.
 */
function placeEnds(
  state: DocumentState,
  { start: from, end: to, bytes, key, part }: EditExtent,
  start: number | null,
  end: number | null,
  { startKey, endKey }: Pick<AttentionEnds, "startKey" | "endKey">,
): Omit<MovedEnds, keyof GapSides | "id" | "startKey" | "endKey"> {
  const { pieceTable } = state;
  const after = from + bytes.length;
  const isRemoval = from < to;
  const isBreak = (offset: number, ...breaks: number[]) =>
    offset < 0 || breaks.includes(getRawByte(pieceTable, byteOffset(offset)));
  const atRowStart = isBreak(from - 1, LF);
  const isRange = start !== end || !chunksLoadedBetween(state, startKey, endKey);
  const isEmptyCell = () => isBreak(from - 1, US, LF) && isBreak(from, US, LF);

  let newStart = start === null ? null : after;
  const startStays = start === from && isEmptyCell();
  if (
    (part === "cell" && start === from) ||
    (part === "cells-after" && start !== null && (!isRange || startStays)) ||
    // The edit is behind a gap that the start is in front of.
    (start === from && !chunksLoadedBetween(state, startKey, key))
  ) {
    newStart = from;
  }
  const startLeavesRow =
    part === "cells-after" && isRemoval && start !== null && end === null && !startStays;

  let newEnd = end === null ? null : from;
  if (end !== null && !isRange) {
    // An attention on an empty cell takes in the text that the cell gets.
    newEnd = part === "cell" && from === to ? after : newStart;
  } else if (end !== null && part === "cell") {
    if (isRemoval ? end === to : !atRowStart) newEnd = after;
  } else if (end !== null && part === "cells-before" && !atRowStart) {
    // The delimiter in front of the cells that go stays, and is in no cell.
    if (from < end && end < to) newEnd = from - 1;
    else if (from === to && isEmptyCell()) newEnd = after;
  }
  // The edit is in front of a gap that the end is behind.
  if (end === to && !chunksLoadedBetween(state, key, endKey)) newEnd = after;

  // The end of whole rows, with their last LF, is not in a cell.
  const endLeavesRow =
    atRowStart &&
    start === null &&
    end !== null &&
    end > from &&
    (part === "cells-before" ? end < to : part === "rows" && !isBreak(end - 1, LF));

  if (start !== null && end !== null && start <= end && newEnd! < newStart!) {
    newStart = newEnd = from;
  }
  // A missing chunk can load in front of a row. An end that is still in the row, or that
  // meets the start, stays with it as the start does.
  const isEmpty = start !== null && end !== null && newStart === newEnd;
  const staysInCell = part === "cell" && end !== null && end > from && newEnd === from;
  return {
    start: newStart,
    end: newEnd,
    startFollows: atRowStart,
    endFollows: atRowStart && (isEmpty || staysInCell),
    startLeavesRow,
    endLeavesRow,
  };
}

/**
 * Take the ends that leave their row across the row break, and tie each to the text on
 * its side of a gap. `next` has the new text.
 *
 * An end can only be tied to text that is there. When none is left on its side, or a
 * chunk is missing on both sides of a row that went, it ends up on the other side of a
 * gap.
 */
function leaveRows(next: DocumentState, ends: MovedEnds): PlacedEnds {
  const { pieceTable } = next;
  const { root, totalLength } = pieceTable;
  const { id, startKey, endKey, startLeavesRow } = ends;
  const isGap = (from: number, to: number) => !chunksLoadedBetween(next, from, to);
  const isGapAt = (offset: number | null): offset is number =>
    pieceTable.chunked &&
    offset !== null &&
    offset > 0 &&
    offset < totalLength &&
    isGap(byteKey(root, offset - 1), byteKey(root, offset));
  // Rows of a chunk that is missing in front of the end are in the attention.
  const endLeavesRow =
    ends.endLeavesRow &&
    !(ends.end! > 0 && pieceTable.chunked && isGap(byteKey(root, ends.end! - 1), endKey));
  const start = startLeavesRow ? ends.start! + 1 : ends.start;
  const end = endLeavesRow ? ends.end! - 1 : ends.end;
  const isRowStart = (offset: number) =>
    offset === 0 || getRawByte(pieceTable, byteOffset(offset - 1)) === LF;
  // An end that no edit touched can be where the other one is now. Its key is not in
  // `ends`, but that of the piece it is on.
  const { attentions } = next.attention;
  const startSide = start === null ? keyOfPointAt(root, attentions.get(id)!.start, end) : startKey;
  const endSide = end === null ? keyOfPointAt(root, attentions.get(id)!.end, start) : endKey;
  const meet = start === null || end === null || start === end;
  const holdsGap = meet && startSide !== null && endSide !== null && isGap(startSide, endSide);
  if (
    (startLeavesRow || endLeavesRow) &&
    !holdsGap &&
    start !== null &&
    end !== null &&
    start >= end
  ) {
    // Only row breaks are left between the ends.
    const at = startLeavesRow ? start - 1 : end;
    const follows = isRowStart(at);
    return {
      id,
      start: at,
      end: at,
      startKey,
      endKey,
      startFollows: follows,
      endFollows: follows,
      startAtGap: false,
      endAtGap: false,
      holdsGap,
    };
  }
  const startAtGap = isGapAt(start);
  const endAtGap = isGapAt(end);
  return {
    id,
    startKey,
    endKey,
    holdsGap,
    // Rows of a missing chunk come after the start and before the end.
    start,
    startAtGap,
    startFollows: startAtGap
      ? !isGap(startKey, byteKey(root, start))
      : startLeavesRow || ends.startFollows,
    end,
    endAtGap,
    endFollows: endAtGap
      ? isGap(byteKey(root, end - 1), endKey)
      : endLeavesRow
        ? isRowStart(end!)
        : ends.endFollows,
  };
}

/** Item `i` is how far the edits before edit `i` move what follows them. */
function shiftsOf(edits: readonly EditExtent[]): readonly number[] {
  const shifts = [0];
  for (const { start, end, bytes } of edits) {
    shifts.push(shifts.at(-1)! + bytes.length - (end - start));
  }
  return shifts;
}

/**
 * Where `ends` go when `edits`, in ascending order, change the text of `state`. The
 * result is that of making the edits one at a time from the last to the first, but
 * an end that leaves its row does so only when all of them are made.
 *
 * `edits` can leave out those that no end is in. `shiftAt` tells how far the text at an
 * offset moves by everything before it, given how many of `edits` start before it.
 */
function moveEnds(
  state: DocumentState,
  edits: readonly EditExtent[],
  ends: readonly AttentionEnds[],
  shiftAt: (offset: number, count: number) => number,
): readonly MovedEnds[] {
  const editsUpTo = (offset: number) =>
    partitionPoint(edits.length, (i) => edits[i]!.start <= offset);
  return ends.map((ends) => {
    let { start, end } = ends;
    let startFollows = false;
    let endFollows = false;
    let startLeavesRow = false;
    let endLeavesRow = false;
    // How many edits are still to move each end.
    let startEdits = start === null ? 0 : editsUpTo(start);
    let endEdits = end === null ? 0 : editsUpTo(end);
    /** The last edit still to move the end at `offset`, or -1 when it is in none of them. */
    const editAt = (offset: number | null, count: number) =>
      offset !== null && count > 0 && edits[count - 1]!.end >= offset ? count - 1 : -1;
    // An end that leaves the text of an edit can be in the one before it.
    for (;;) {
      const startEdit = editAt(start, startEdits);
      const endEdit = editAt(end, endEdits);
      const i = Math.max(startEdit, endEdit);
      if (i < 0) break;
      const movesStart = startEdit === i;
      const movesEnd = endEdit === i;
      const placed = placeEnds(
        state,
        edits[i]!,
        movesStart ? start : null,
        movesEnd ? end : null,
        ends,
      );
      // Nothing is left between ends that are in one edit, so neither leaves its row.
      const isBetween = movesStart && movesEnd;
      if (movesStart) {
        ({ start, startFollows } = placed);
        startLeavesRow = placed.startLeavesRow || (startLeavesRow && !isBetween);
        startEdits = i;
      }
      if (movesEnd) {
        ({ end, endFollows } = placed);
        endLeavesRow = placed.endLeavesRow || (endLeavesRow && !isBetween);
        endEdits = i;
      }
    }
    return {
      ...ends,
      start: start === null ? null : start + shiftAt(ends.start!, startEdits),
      end: end === null ? null : end + shiftAt(ends.end!, endEdits),
      startFollows,
      endFollows,
      startLeavesRow,
      endLeavesRow,
    };
  });
}

/** `next`, which `edits` made of `state`, with the attentions of `state` on their cells. */
function withAttentionsMoved(
  state: DocumentState,
  next: DocumentState,
  edits: readonly EditExtent[],
): DocumentState {
  const ends = attentionEndsTouched(state.attention, state.pieceTable.root, edits);
  if (ends.length === 0) return next;
  const shifts = shiftsOf(edits);
  return withEndsPlaced(
    next,
    moveEnds(state, edits, ends, (_, count) => shifts[count]!),
  );
}

function withEndsPlaced<S extends DocumentState>(state: S, moved: readonly MovedEnds[]): S {
  const placed = moved.map((ends) => leaveRows(state, ends));
  const attention = placeAttentionEnds(state.attention, state.pieceTable.root, placed);
  return attention === state.attention ? state : (withState(state, { attention }) as S);
}

/**
 * `edits` of whole rows, in ascending order, with those that touch as one. Rows next to
 * each other go or come together, however many edits they take. Edits on both sides of a
 * missing chunk stay apart, as an end between them stays on its side.
 */
function joinTouching(state: DocumentState, edits: readonly CellTextEdit[]): readonly EditExtent[] {
  const joined: EditExtent[] = [];
  for (const edit of edits) {
    const last = joined.at(-1);
    if (last?.end === edit.start && chunksLoadedBetween(state, last.key, edit.key)) {
      const length = last.bytes.length + edit.bytes.length;
      joined[joined.length - 1] = { ...last, end: edit.end, bytes: { length } };
    } else joined.push(edit);
  }
  return joined;
}

/**
 * Replace [start, end) with `bytes`, which can hold whole rows. The caller moves the
 * attentions.
 */
function spliceText(state: DocumentState, { start, end, bytes, key }: CellTextEdit): DocumentState {
  const position = byteOffset(start);
  // The lines are read again from the bytes, so no text is needed.
  const deleted = { deleteEnd: byteOffset(end), deletedText: "", deletedTextInexact: true };
  const inserted = {
    insertText: "",
    insertBytes: bytes,
    placement: { kind: "fitted" as const, key: asFittedKey(key) },
  };
  return applyUntrackedEdit(
    state,
    start === end
      ? { kind: "insert", position, ...inserted }
      : bytes.length === 0
        ? { kind: "delete", position, ...deleted }
        : { kind: "replace", position, ...deleted, ...inserted },
    state.revision + 1,
  );
}

/**
 * Apply `edits`, in ascending order, none of which adds or removes a line break. The
 * caller moves the attentions.
 */
function editCells(state: DocumentState, edits: readonly CellTextEdit[]): DocumentState {
  const { pieceTable, lineIndex } = state;
  if (edits.length === 0) return state;
  const inserted = new Uint8Array(edits.reduce((sum, { bytes }) => sum + bytes.length, 0));
  const tableEdits: PieceTableEdit[] = [];
  const lineChanges: LineLengthChange[] = [];
  let at = 0;
  for (const { start, end, bytes, key } of edits) {
    inserted.set(bytes, at);
    at += bytes.length;
    const removed =
      end > start ? getBytes(pieceTable, byteOffset(start), byteOffset(end)) : NO_BYTES;
    tableEdits.push({ start, end, length: bytes.length, key: asFittedKey(key) });
    lineChanges.push({
      position: start,
      byteDelta: bytes.length - removed.length,
      charDelta: decodedCharLength(bytes) - decodedCharLength(removed),
    });
  }
  return withState(state, {
    pieceTable: pieceTableApplyEdits(pieceTable, tableEdits, inserted),
    lineIndex: changeLineLengthsLazy(lineIndex, lineChanges),
  });
}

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
function toggleOperation(state: DocumentState, id: string): Step {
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

/**
 * The attentions of a document whose columns change, and the edits of the rows that
 * their ends are in. No line breaks come or go, so an end moves by as much as the start
 * of its row does, and by the edits before it in the row.
 */
class RowMarks {
  readonly #state: DocumentState;
  readonly #ends: readonly AttentionEnds[];
  /** The lines that ends are in, in ascending order. */
  readonly #lines: readonly number[];
  readonly #edits: CellTextEdit[] = [];
  /** How many of the edits are in earlier lines, for each of the lines with edits. */
  readonly #firstEdit = new Map<number, number>();
  readonly #isMarked: ReadonlySet<number>;

  constructor(state: DocumentState) {
    const { attention, pieceTable } = state;
    this.#state = state;
    this.#ends = attentionEndsTouched(attention, pieceTable.root, [
      { start: 0, end: pieceTable.totalLength },
    ]);
    const lines = new Set<number>();
    for (const { start, end } of this.#ends) {
      if (start !== null) lines.add(this.#lineAt(start));
      if (end !== null) lines.add(this.#lineAt(end));
    }
    this.#lines = [...lines].sort((a, b) => a - b);
    this.#isMarked = lines;
  }

  #lineAt(offset: number): number {
    const { lineIndex } = this.#state;
    return (
      findLineAtPosition(lineIndex.root, byteOffset(offset))?.lineNumber ?? lineIndex.lineCount - 1
    );
  }

  /** The lines of [from, to) that ends are in. */
  linesIn(from: number, to: number): readonly number[] {
    const before = (line: number) =>
      partitionPoint(this.#lines.length, (i) => this.#lines[i]! < line);
    return this.#lines.slice(before(from), before(to));
  }

  /** Add an edit of `line`. Edits come in the order of the text. */
  add(line: number, edit: CellTextEdit): void {
    if (!this.#isMarked.has(line)) return;
    if (!this.#firstEdit.has(line)) this.#firstEdit.set(line, this.#edits.length);
    this.#edits.push(edit);
  }

  /** `next`, which has the new columns, with the ends on their cells. */
  place<S extends DocumentState>(next: S): S {
    if (this.#ends.length === 0) return next;
    const shifts = shiftsOf(this.#edits);
    const placed = moveEnds(this.#state, this.#edits, this.#ends, (offset, count) => {
      const line = this.#lineAt(offset);
      const inRow = shifts[count]! - shifts[this.#firstEdit.get(line) ?? count]!;
      return lineStart(next, line) - lineStart(this.#state, line) + inRow;
    });
    return withEndsPlaced(next, placed);
  }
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

function assertCellText(text: string): void {
  if (!isEncodedCell(text)) {
    throw new RangeError(`not the text of a cell: ${JSON.stringify(text)}. Encode the value first`);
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

// =============================================================================
// Cells
// =============================================================================

interface CellValue {
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly value: string;
  /** Leave the cell alone unless it holds this. */
  readonly expected?: string;
}

/**
 * Give cells new text. Returns the change of each cell for history, or null for a
 * cell that is not there, holds something else than expected, or has the text
 * already. `cells` must name each cell once.
 */
function setCells(
  state: DocumentState,
  cells: readonly CellValue[],
): { readonly state: DocumentState; readonly changes: readonly (HistoryCellSet | null)[] } {
  const { visibleColumns } = tableOf(state);
  const edits: CellTextEdit[] = [];
  let last: { readonly key: string; readonly line: number | null } | null = null;
  const changes = cells.map(({ row: ref, column, value, expected }) => {
    const name = rowKey(ref);
    if (last?.key !== name) last = { key: name, line: lineOfRow(state, ref) };
    const col = columnNumber(visibleColumns, column);
    if (last.line === null || col < 0) return null;
    const row = rowOfTable(state, last.line)!;
    const { delimiters } = row;
    const start = col === 0 ? row.start : row.start + delimiters[col - 1]! + 1;
    const end = col === delimiters.length ? row.end : row.start + delimiters[col]!;
    const old = getBytes(state.pieceTable, byteOffset(start), byteOffset(end));
    const before = contentDecoder.decode(old);
    if (before === value || (expected !== undefined && before !== expected)) return null;
    const bytes = textEncoder.encode(value);
    const key = keyOfBlock(state.pieceTable, blockOfRow(state, ref)!);
    edits.push({ start, end, bytes, key, part: "cell" });
    return Object.freeze({
      type: "cell-set" as const,
      // The caller can change its own references later.
      row: rowAfter(ref, 0),
      column: visibleColumns[col]!.ref,
      before,
      after: value,
      keyDeltas: Object.freeze([Object.freeze([key, bytes.length - old.length] as const)]),
    });
  });
  edits.sort((a, b) => a.start - b.start);
  return { state: withAttentionsMoved(state, editCells(state, edits), edits), changes };
}

/** Whether `cells` names a cell again that `seen` holds. Adds it otherwise. */
function isRepeated(seen: Set<string>, { row, column }: CellSetChange | HistoryCellSet): boolean {
  const key = cellKey(row, column);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

// =============================================================================
// Applying
// =============================================================================

/** `state` after `text` changed it, with its selection on the same cells. */
function carrySelection(state: DocumentState, text: DocumentState): DocumentState {
  const selection = keepSameSelection(
    state.selection,
    restoreSelection(text, recordSelection(state, state.selection)),
  );
  return selection === text.selection ? text : withState(text, { selection });
}

/**
 * Apply `edits` in order as one step: one revision, and one history entry that no
 * other edit joins.
 *
 * @throws RangeError when an edit names something that is not there, or its text
 * is not that of a cell. Nothing is changed then.
 */
export function applyTableEdits(
  state: DocumentState,
  edits: readonly TableEdit[],
  timestamp: number | undefined,
): DocumentState {
  if (state.table === undefined) {
    throw new RangeError("APPLY_TABLE_CHANGES requires a store created with the table option");
  }
  let text = state;
  const changes: LogicalHistoryChange[] = [];
  for (let i = 0; i < edits.length; ) {
    const edit = edits[i]!;
    if (edit.type === "cell-set") {
      // Cells in a row go in together, as a paste can set many.
      const batch: CellSetChange[] = [];
      const seen = new Set<string>();
      for (let next: TableEdit | undefined = edit; next?.type === "cell-set"; next = edits[i]) {
        if (isRepeated(seen, next)) break;
        assertCellText(next.value);
        if (lineOfRow(text, next.row) === null) {
          throw new RangeError(`row ${String(next.row)} is not in the text`);
        }
        if (columnNumber(tableOf(text).visibleColumns, next.column) < 0) {
          throw new RangeError(`column ${String(next.column)} is not in the table`);
        }
        batch.push(next);
        i++;
      }
      const set = setCells(text, batch);
      text = set.state;
      for (const change of set.changes) if (change !== null) changes.push(change);
      continue;
    }
    i++;
    const recorded =
      edit.type === "row-insert"
        ? insertRows(text, edit)
        : edit.type === "row-delete"
          ? deleteRows(text, edit)
          : edit.type === "column-insert"
            ? insertColumns(text, edit)
            : deleteColumns(text, edit);
    const step = toggleOperation(recorded, edit.id);
    text = step.state;
    changes.push(operationChange(edit.id, step, 1));
  }
  if (changes.length === 0) return state;

  text = carrySelection(state, text);
  const recorded = historyPush(
    text,
    changes as unknown as NonEmptyReadonlyArray<HistoryChange>,
    timestamp ?? state.revision,
    () => state.history.group?.selectionBefore ?? recordSelection(state, state.selection),
    selectionReader(text),
    true,
  );
  return withState(recorded, {
    revision: state.revision + 1,
    metadata: Object.freeze({ ...state.metadata, isDirty: true }),
  });
}

/**
 * The history change for an operation that `step` applied (1) or reverted (-1). It counts
 * the values that it moves whichever stack it is on, and at least `counted` bytes, so
 * that undo and redo do not change the size of history.
 */
function operationChange(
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
// Undo and redo
// =============================================================================

/** An entry that holds changes of a table, after undo (-1) or redo (1). */
export interface ReplayedEntry {
  readonly state: DocumentState;
  /** The entry for the other stack, or null when there was nothing to revert. */
  readonly entry: HistoryEntry | null;
}

/**
 * Undo or redo a text change of a table, which only changes text inside a cell.
 *
 * @throws StaleHistoryChangeError when it does not, as for history from before the
 * document was opened as a table. Text could be typed between two chunks then, where
 * it is part of no row.
 */
export function replayCellText(
  state: DocumentState,
  change: HistoryTextChange,
  direction: 1 | -1,
): DocumentState {
  const applied = direction > 0 ? change : invertChange(change);
  const start = residentOffset(state.pieceTable, applied);
  const end = start + removedLength(applied, 1);
  if (start >= 0 && end <= state.pieceTable.totalLength) {
    try {
      assertCellEdit(state, start, end, applied.type === "delete" ? "" : applied.text, true);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new StaleHistoryChangeError(error.message);
    }
    // All text of a row has the same key. A cell ends before the LF of its row.
    const { chunked, root } = state.pieceTable;
    if (
      chunked &&
      end < state.pieceTable.totalLength &&
      byteKey(root, end) !== applied.afterChunk
    ) {
      throw new StaleHistoryChangeError("the text is not next to the row it would go into");
    }
  }
  return applyChange(state, applied);
}

export const isTableEntry = (entry: HistoryEntry): boolean =>
  someHistoryChange(entry, (change) => !isTextChange(change));

/**
 * Undo or redo an entry that holds changes of a table.
 *
 * A cell whose text is no longer what the entry left there is not touched, since
 * someone else changed it, and its change goes from the entry.
 *
 * @throws StaleHistoryChangeError when a text change no longer applies
 */
export function replayTableEntry(
  state: DocumentState,
  entry: HistoryEntry,
  direction: 1 | -1,
): ReplayedEntry {
  const pending = direction > 0 ? entry.changes : [...entry.changes].reverse();
  const replayed: HistoryChange[] = [];
  let next = state;
  for (let i = 0; i < pending.length; ) {
    const change = pending[i]!;
    if (change.type === "cell-set") {
      const batch: HistoryCellSet[] = [];
      const seen = new Set<string>();
      for (
        let cell: HistoryChange | undefined = change;
        cell?.type === "cell-set" && !isRepeated(seen, cell);
        cell = pending[i]
      ) {
        batch.push(cell);
        i++;
      }
      const set = setCells(
        next,
        batch.map(({ row, column, before, after }) =>
          direction > 0
            ? { row, column, value: after, expected: before }
            : { row, column, value: before, expected: after },
        ),
      );
      next = set.state;
      set.changes.forEach((done, cell) => {
        if (done !== null) replayed.push(batch[cell]!);
      });
      continue;
    }
    i++;
    if (change.type === "operation") {
      const operation = tableOf(next).operations.get(change.id);
      if (operation === undefined || operation.reverted !== direction > 0) {
        throw new StaleHistoryChangeError(`operation ${change.id} cannot be replayed`);
      }
      const step = toggleOperation(next, change.id);
      next = step.state;
      replayed.push(operationChange(change.id, step, direction, change.keptBytes));
    } else {
      next = replayCellText(next, change, direction);
      replayed.push(change);
    }
  }
  if (replayed.length === 0) return { state, entry: null };
  if (direction < 0) replayed.reverse();
  return { state: next, entry: Object.freeze({ ...entry, changes: Object.freeze(replayed) }) };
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
