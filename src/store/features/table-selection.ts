/**
 * Selections in the history of a table.
 *
 * Row and column operations move text without telling history by how much, so an
 * entry names the cells its selections were in. A cell that is hidden or not in
 * memory gives the nearest place that is there. A place where a chunk is missing is
 * the first cell of that chunk, so it stays there when the chunk loads.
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
import { findLineAtPosition } from "../core/line-index-query.js";
import { getBytes } from "../core/piece-table.js";
import {
  columnNumber,
  findRowPlace,
  firstLineOfBlock,
  keyOfBlock,
  lastBlock,
  lineStart,
  rowAfter,
  rowOfLine,
} from "../core/table-state.js";
import { sameColumn } from "../core/row-rebuild.js";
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

/** The visible column nearest to `ref`, the following ones first. */
function nearestColumn(state: DocumentState, ref: ColumnRef): { cell: number; exact: boolean } {
  const { columns, visibleColumns } = state.table!;
  const cell = columnNumber(visibleColumns, ref);
  if (cell >= 0) return { cell, exact: true };
  const at = columns.findIndex((column) => sameColumn(column.ref, ref));
  for (let i = at + 1; i < columns.length; i++) {
    const next = columnNumber(visibleColumns, columns[i]!.ref);
    if (next >= 0) return { cell: next, exact: false };
  }
  return { cell: visibleColumns.length - 1, exact: false };
}

/**
 * The line of row `ref`, or of the next row that has one, and the placement key of the
 * row. Null when there is no such row.
 */
function nearestLine(state: DocumentState, ref: RowRef) {
  const place = findRowPlace(state, ref);
  if (place === null) return null;
  return {
    line: firstLineOfBlock(state, place.block) + place.linesBefore,
    exact: place.visible && place.resident,
    resident: place.resident,
    key: keyOfBlock(state.pieceTable, place.block),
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
  const ranges = selection.cells.map((cell): SelectionRange => {
    const anchor = offsetOfCell(state, cell.anchor);
    const head = cell.head === cell.anchor ? anchor : offsetOfCell(state, cell.head);
    return selectionRange(state.pieceTable, anchor.offset, head.offset, anchor.key, head.key);
  });
  return Object.freeze({
    ranges: Object.freeze(ranges) as unknown as SelectionState["ranges"],
    primaryIndex: selection.primaryIndex,
  });
}
