/**
 * Selections in the history of a table.
 *
 * Row and column operations move text without telling history by how much, so an
 * entry names the cells its selections were in. A cell that is hidden or not in
 * memory gives the nearest place that is there. A place where a chunk is missing is
 * the first cell of that chunk, so it stays there when the chunk loads.
 *
 * The ends of a range stay inside it. When the cell at an end goes, the end moves to
 * the nearest cell of the range that stays, so a delete never adds cells to a range.
 */

import { byteOffset, type ByteOffset } from "../../types/branded.js";
import type {
  DocumentState,
  HistoryCellSelectionState,
  HistorySelectionState,
  SelectionRange,
  SelectionState,
} from "../../types/state.js";
import type { CellPosition, ColumnRef, RowRef } from "../../types/table.js";
import { DLE, LF, US } from "../core/cell-format.js";
import { byteKey, keySpan, placementKey, type GapSide } from "../core/chunk-anchor.js";
import { isContinuationByte } from "../core/encoding.js";
import { chunksLoadedBetween } from "../core/file-lines.js";
import { findLineAtPosition } from "../core/line-index-query.js";
import { getBytes } from "../core/piece-table.js";
import {
  findRowPlace,
  firstLineOfBlock,
  keyOfBlock,
  lastBlock,
  lineStart,
  rowAfter,
  rowOfLine,
  visibleRowsOfBlock,
} from "../core/table-state.js";
import { columnNumber, sameColumn } from "../core/row-rebuild.js";
import {
  anchorSelection,
  endpointSides,
  resolveSelection,
  selectionRange,
} from "./history-anchor.js";

type RecordedSelection = HistorySelectionState | HistoryCellSelectionState;

/** The cell that `offset` is in, or null at the end of the text. */
export function cellPositionAt(state: DocumentState, offset: number): CellPosition | null {
  const line = findLineAtPosition(state.lineIndex.root, byteOffset(offset))?.lineNumber;
  const row = line === undefined ? null : rowOfLine(state, line);
  if (row === null) return null;
  const { visibleColumns } = state.table!;
  const before = getBytes(
    state.pieceTable,
    byteOffset(lineStart(state, line!)),
    byteOffset(offset),
  );
  let cell = 0;
  let start = 0;
  // A row that is not valid can hold more delimiters than there are columns.
  for (let i = 0; i < before.length && cell + 1 < visibleColumns.length; i++) {
    if (before[i] !== US) continue;
    cell++;
    start = i + 1;
  }
  return Object.freeze({
    row,
    column: visibleColumns[cell]!.ref,
    offset: before.length - start,
  });
}

/**
 * The cell of a selection endpoint with the placement key `stored`, on `side` of a gap.
 * Null stands for the end of the file, or of the text while the chunks are not declared.
 */
function endpointCell(
  state: DocumentState,
  offset: number,
  stored: number | undefined,
  side: GapSide,
): CellPosition | null {
  const { pieceTable, table } = state;
  const at = cellPositionAt(state, offset);
  const first = table!.visibleColumns[0];
  if (!pieceTable.chunked || first === undefined) return at;
  // A chunk can only be missing in front of a row.
  if (at !== null && (at.offset > 0 || !sameColumn(at.column, first.ref))) return at;
  const key = placementKey(pieceTable, offset, stored, side);
  if (at !== null && key >= byteKey(pieceTable.root, offset)) return at;
  // Chunk key + 1 is the first that goes after the endpoint, and it is not loaded.
  return pieceTable.chunkMetadata.get(key + 1)?.lineCount === undefined
    ? at
    : Object.freeze({ row: rowAfter([key + 1, 0], 0), column: first.ref, offset: 0 });
}

/** Where column `ref` is among all columns of the table, deleted ones too. */
const columnPlace = (state: DocumentState, ref: ColumnRef): number =>
  state.table!.columns.findIndex((column) => sameColumn(column.ref, ref));

/** The first visible column after `ref`, or with `step` -1 the last one before it, or -1. */
function visibleColumnBeside(state: DocumentState, ref: ColumnRef, step: 1 | -1): number {
  const { columns, visibleColumns } = state.table!;
  for (let i = columnPlace(state, ref) + step; i >= 0 && i < columns.length; i += step) {
    const cell = columnNumber(visibleColumns, columns[i]!.ref);
    if (cell >= 0) return cell;
  }
  return -1;
}

/** The visible column nearest to `ref`, the following ones first. */
function nearestColumn(state: DocumentState, ref: ColumnRef): { cell: number; exact: boolean } {
  const { visibleColumns } = state.table!;
  const cell = columnNumber(visibleColumns, ref);
  if (cell >= 0) return { cell, exact: true };
  const next = visibleColumnBeside(state, ref, 1);
  return { cell: next >= 0 ? next : visibleColumns.length - 1, exact: false };
}

/**
 * The line of row `ref`, or of the next row that has one, and the placement key of the
 * row. Null when there is no such row.
 */
function nearestLine(state: DocumentState, ref: RowRef) {
  const place = findRowPlace(state, ref);
  if (place === null) return null;
  const { block, visible, resident } = place;
  const key = keyOfBlock(state.pieceTable, block);
  /** The key of a place in the block with `before` visible rows in front of it. */
  const keyAfter = (before: number): number =>
    // The chunk is in front of a place that none of its rows follow.
    state.pieceTable.chunked && before >= visibleRowsOfBlock(state, block) ? key + 1 : key;
  return {
    line: firstLineOfBlock(state, block) + place.linesBefore,
    exact: visible && resident,
    resident,
    rowKey: key,
    /** The key of the place that `line` starts at. */
    key: visible || !resident ? key : keyAfter(place.visibleBefore),
    /** The key of the place after row `ref`, when it has a line. */
    nextKey: keyAfter(place.visibleBefore + 1),
  };
}

interface Endpoint {
  readonly offset: ByteOffset;
  readonly key: number | undefined;
}

function offsetOfCell(state: DocumentState, position: CellPosition | null): Endpoint {
  const { pieceTable } = state;
  const near = position === null ? null : nearestLine(state, position.row);
  if (position === null || near === null) {
    const last = lastBlock(state);
    const key = last === null ? undefined : keyOfBlock(pieceTable, last);
    return { offset: byteOffset(pieceTable.totalLength), key };
  }
  const { line, exact, resident, key } = near;
  // Where the chunk of the row goes when it loads.
  if (!resident) return { offset: byteOffset(keySpan(pieceTable.root, key).end), key };
  const start = lineStart(state, line);
  if (start >= pieceTable.totalLength) return { offset: byteOffset(start), key };
  const row = getBytes(pieceTable, byteOffset(start), byteOffset(lineStart(state, line + 1)));
  const { cell, exact: sameCell } = nearestColumn(state, position.column);
  let from = 0;
  for (let i = 0; i < cell; i++) from = row.indexOf(US, from) + 1;
  let to = from;
  if (exact && sameCell) {
    // Stop at the end of the cell, and before a character or escape that `to` splits.
    const limit = from + position.offset;
    while (to < limit && row[to] !== US && row[to] !== LF) {
      let next = to + (row[to] === DLE ? 2 : 1);
      while (next < row.length && isContinuationByte(row[next]!)) next++;
      if (next > limit) break;
      to = next;
    }
  }
  return { offset: byteOffset(start + to), key };
}

/** Where a range starts whose first cell was at `position`, or is there still. */
function startOfRange(state: DocumentState, position: CellPosition | null): Endpoint {
  const near = position === null ? null : nearestLine(state, position.row);
  if (position === null || near === null || !near.resident) return offsetOfCell(state, position);
  const { line, exact, key, nextKey } = near;
  if (!exact) return { offset: byteOffset(lineStart(state, line)), key };
  if (
    columnNumber(state.table!.visibleColumns, position.column) >= 0 ||
    visibleColumnBeside(state, position.column, 1) >= 0
  ) {
    return offsetOfCell(state, position);
  }
  return { offset: byteOffset(lineStart(state, line + 1)), key: nextKey };
}

/** Where a range ends whose last cell was at `position`, or is there still. */
function endOfRange(state: DocumentState, position: CellPosition | null): Endpoint {
  const near = position === null ? null : nearestLine(state, position.row);
  if (position === null || near === null || !near.resident) return offsetOfCell(state, position);
  const { pieceTable } = state;
  const { line, exact, rowKey: key } = near;
  const start = lineStart(state, line);
  const before = visibleColumnBeside(state, position.column, -1);
  if (exact) {
    if (columnNumber(state.table!.visibleColumns, position.column) >= 0) {
      return offsetOfCell(state, position);
    }
    if (before >= 0) {
      const row = getBytes(pieceTable, byteOffset(start), byteOffset(lineStart(state, line + 1)));
      let end = -1;
      for (let i = 0; i <= before; i++) {
        const next = row.indexOf(US, end + 1);
        end = next < 0 ? row.indexOf(LF) : next;
      }
      return { offset: byteOffset(start + end), key };
    }
  }
  // An end at the start of a row takes in the line break before it, and no cell of the row.
  const isRowStart = position.offset === 0 && before < 0;
  if (isRowStart || start === 0) return { offset: byteOffset(start), key };
  const previousKey = byteKey(pieceTable.root, start - 1);
  // Rows of a missing chunk are in the range.
  return chunksLoadedBetween(state, previousKey, key)
    ? { offset: byteOffset(start - 1), key: previousKey }
    : { offset: byteOffset(start), key };
}

/** Below 0 when `a` is before `b` in the table, whether or not their cells are there. */
function compareCells(
  state: DocumentState,
  a: CellPosition | null,
  b: CellPosition | null,
): number {
  const placeA = a === null ? null : findRowPlace(state, a.row);
  const placeB = b === null ? null : findRowPlace(state, b.row);
  // Null stands for the end of the text.
  if (placeA === null || placeB === null) return Number(placeA === null) - Number(placeB === null);
  return (
    placeA.block - placeB.block ||
    placeA.segment - placeB.segment ||
    placeA.offset - placeB.offset ||
    columnPlace(state, a!.column) - columnPlace(state, b!.column) ||
    a!.offset - b!.offset
  );
}

/** `selection` as history keeps it. A table names cells, other documents positions. */
export function recordSelection(
  state: DocumentState,
  selection: SelectionState,
): RecordedSelection {
  if (state.table === undefined) return anchorSelection(state.pieceTable, selection);
  const cells = selection.ranges.map(({ anchor, head, anchorAfterChunk, headAfterChunk }) => {
    const [anchorSide, headSide] = endpointSides(anchor, head, true);
    const at = endpointCell(state, anchor, anchorAfterChunk, anchorSide);
    const isCaret = head === anchor && headAfterChunk === anchorAfterChunk;
    return Object.freeze({
      anchor: at,
      head: isCaret ? at : endpointCell(state, head, headAfterChunk, headSide),
    });
  });
  return Object.freeze({
    cells: Object.freeze(cells) as unknown as HistoryCellSelectionState["cells"],
    primaryIndex: selection.primaryIndex,
  });
}

/** The live selection that `selection`, from history, stands for in `state`. */
export function restoreSelection(
  state: DocumentState,
  selection: RecordedSelection,
): SelectionState {
  if ("ranges" in selection) return resolveSelection(state.pieceTable, selection);
  const ranges = selection.cells.map(({ anchor, head }): SelectionRange => {
    const order = anchor === head ? 0 : compareCells(state, anchor, head);
    let start = order === 0 ? offsetOfCell(state, anchor) : null;
    let end = start;
    if (start === null || end === null) {
      const first = order < 0 ? anchor : head;
      start = startOfRange(state, first);
      end = endOfRange(state, order < 0 ? head : anchor);
      // No cell of the range is left. A caret stays where it started.
      if (start.offset > end.offset) start = end = offsetOfCell(state, first);
    }
    const [from, to] = order > 0 ? [end, start] : [start, end];
    return selectionRange(state.pieceTable, from.offset, to.offset, from.key, to.key);
  });
  return Object.freeze({
    ranges: Object.freeze(ranges) as unknown as SelectionState["ranges"],
    primaryIndex: selection.primaryIndex,
  });
}
