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
import type { CellPosition, RowRef } from "../../types/table.js";
import { endpointCellBounds, endpointInRow } from "../core/cell-index.js";
import { byteKey, keySpan, placementKey, type GapSide } from "../core/chunk-anchor.js";
import { chunksLoadedBetween } from "../core/file-lines.js";
import { findLineAtPosition } from "../core/line-index-query.js";
import { isUtf8Boundary } from "../core/piece-table.js";
import { findColumn } from "../core/table-query.js";
import { splitsEscape } from "./table-rules.js";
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
  const line = findLineAtPosition(state.lineIndex.root, byteOffset(offset));
  if (line === null) return null;
  const row = rowOfLine(state, line.lineNumber);
  if (row === null) return null;
  const { visibleColumns } = state.table!;
  const { col, offsetInCell } = endpointInRow(state, line, offset);
  return Object.freeze({
    row,
    column: visibleColumns[col]!.ref,
    offset: offsetInCell,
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
  const location = findColumn(state, position.column);
  // Prefer the next visible column, falling back to the last one.
  const cell = Math.min(location?.column ?? 0, state.table!.visibleColumns.length - 1);
  const within = exact && location?.status === "visible" ? position.offset : 0;
  if (cell === 0 && within === 0) return { offset: byteOffset(start), key };
  const { from, to } = endpointCellBounds(state, line, start, cell);
  let offset = Math.min(from + within, to);
  // A replacement can leave the old offset inside a character or escape.
  while (offset > from && !isUtf8Boundary(pieceTable, byteOffset(offset))) offset--;
  if (offset > from && splitsEscape(state, offset)) offset--;
  return { offset: byteOffset(offset), key };
}

/** Where a range starts whose first cell was at `position`, or is there still. */
function startOfRange(state: DocumentState, position: CellPosition | null): Endpoint {
  const near = position === null ? null : nearestLine(state, position.row);
  if (position === null || near === null || !near.resident) return offsetOfCell(state, position);
  const { line, exact, key, nextKey } = near;
  if (!exact) return { offset: byteOffset(lineStart(state, line)), key };
  if ((findColumn(state, position.column)?.column ?? 0) < state.table!.visibleColumns.length) {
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
  const location = findColumn(state, position.column);
  const before = (location?.column ?? 0) - 1;
  if (exact) {
    if (location?.status === "visible") {
      return offsetOfCell(state, position);
    }
    if (before >= 0) {
      const { to } = endpointCellBounds(state, line, start, before);
      return { offset: byteOffset(to), key };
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
    columnNumber(state.table!.columns, a!.column) - columnNumber(state.table!.columns, b!.column) ||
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
