/**
 * Selections in the history of a table.
 *
 * Row and column operations move text without telling history by how much, so an
 * entry names the cells its selections were in. A cell that is hidden or not in
 * memory gives the nearest place that is there.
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
import { keySpan } from "../core/chunk-anchor.js";
import { isContinuationByte } from "../core/encoding.js";
import { findLineAtPosition } from "../core/line-index-query.js";
import { getBytes } from "../core/piece-table.js";
import {
  columnNumber,
  findRowPlace,
  firstLineOfBlock,
  keyOfBlock,
  lineStart,
  rowOfLine,
} from "../core/table-state.js";
import { sameColumn } from "../core/row-rebuild.js";
import { anchorSelection, resolveSelection, selectionRange } from "./history-anchor.js";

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

/** The line of row `ref`, or of the next row that has one. */
function nearestLine(state: DocumentState, ref: RowRef) {
  const place = findRowPlace(state, ref);
  if (place === null) return { line: state.lineIndex.lineCount - 1, exact: false, key: undefined };
  return {
    line: firstLineOfBlock(state, place.block) + place.linesBefore,
    exact: place.visible && place.resident,
    key: place.resident ? undefined : keyOfBlock(state.pieceTable, place.block),
  };
}

interface Endpoint {
  readonly offset: ByteOffset;
  readonly key: number | undefined;
}

function offsetOfCell(state: DocumentState, position: CellPosition | null): Endpoint {
  const { pieceTable } = state;
  if (position === null) return { offset: byteOffset(pieceTable.totalLength), key: undefined };
  const { line, exact, key } = nearestLine(state, position.row);
  if (key !== undefined) {
    // Where the chunk of the row goes when it loads.
    return { offset: byteOffset(keySpan(pieceTable.root, key).end), key };
  }
  const start = lineStart(state, line);
  if (start >= pieceTable.totalLength) return { offset: byteOffset(start), key: undefined };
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
  return { offset: byteOffset(start + to), key: undefined };
}

/** `selection` as history keeps it. A table names cells, other documents positions. */
export function recordSelection(
  state: DocumentState,
  selection: SelectionState,
): RecordedSelection {
  if (state.table === undefined) return anchorSelection(state.pieceTable, selection);
  const cells = selection.ranges.map(({ anchor, head }) => {
    const at = cellPositionAt(state, anchor);
    return Object.freeze({ anchor: at, head: head === anchor ? at : cellPositionAt(state, head) });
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
