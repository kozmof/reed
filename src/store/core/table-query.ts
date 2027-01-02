/** Converts between the names of rows and columns and their numbers. */

import type { DocumentState } from "../../types/state.js";
import type {
  ColumnLocation,
  ColumnRef,
  OperationTargets,
  RowLocation,
  RowRef,
} from "../../types/table.js";
import { unloadedLinesThrough } from "./file-lines.js";
import {
  blockOfRow,
  findRowPlace,
  firstLineOfBlock,
  isVisible,
  lastBlock,
  rowAfter,
  rowOfLine,
  rowsOfBlock,
} from "./table-state.js";
import { partitionPoint } from "./binary-search.js";
import { columnNumber } from "./row-rebuild.js";

/** The name of row `row`, or null when there is no such row in memory. */
export function getRowRef(state: DocumentState, row: number): RowRef | null {
  return state.table === undefined ? null : rowOfLine(state, row);
}

/** The name of column `col`, or null when there is no such column. */
export function getColumnRef(state: DocumentState, col: number): ColumnRef | null {
  return state.table?.visibleColumns[col]?.ref ?? null;
}

/** The first row of the file in `block`, counting the rows that are not deleted. */
function firstFileRow(state: DocumentState, block: number): number | null {
  if (!state.pieceTable.chunked) return 0;
  const unloaded = unloadedLinesThrough(state, block - 1);
  return unloaded === null ? null : firstLineOfBlock(state, block) + unloaded;
}

/**
 * The name of row `fileRow` of the whole file, whether it is in memory or not. Null
 * when there is no such row, or while the chunks are not declared.
 *
 * O(log K * log n) for K chunks with indexed counts, plus visibility checks
 * for the segments of one block. Building the count indexes costs O(K log K).
 */
export function getRowRefAtFileRow(state: DocumentState, fileRow: number): RowRef | null {
  const { table } = state;
  if (table === undefined || !Number.isInteger(fileRow) || fileRow < 0) return null;
  const last = lastBlock(state);
  if (last === null) return null;
  // Blocks without rows start where the next one does, so take the last that fits.
  const block =
    partitionPoint(last + 1, (candidate) => firstFileRow(state, candidate)! <= fileRow) - 1;
  let before = fileRow - firstFileRow(state, block)!;
  for (const { first, count, deletedBy } of rowsOfBlock(state, block)) {
    if (!isVisible(table, first, deletedBy)) continue;
    if (before < count) return rowAfter(first, before);
    before -= count;
  }
  return null;
}

/** Where the row named `ref` is, or null when there is no such row. */
export function findRow(state: DocumentState, ref: RowRef): RowLocation | null {
  if (state.table === undefined || blockOfRow(state, ref) === null) return null;
  const place = findRowPlace(state, ref);
  const first = place && firstFileRow(state, place.block);
  if (place === null || first === null) return null;
  const fileRow = first + place.visibleBefore;
  if (!place.visible) return Object.freeze({ status: "deleted", fileRow });
  if (!place.resident) {
    return Object.freeze({ status: "unloaded", chunkIndex: place.block, fileRow });
  }
  const row = firstLineOfBlock(state, place.block) + place.linesBefore;
  return Object.freeze({ status: "visible", row, fileRow });
}

/** Where the column named `ref` is, or null when there is no such column. */
export function findColumn({ table }: DocumentState, ref: ColumnRef): ColumnLocation | null {
  if (table === undefined) return null;
  const column = columnNumber(table.visibleColumns, ref);
  if (column >= 0) return Object.freeze({ status: "visible", column });
  const place = columnNumber(table.columns, ref);
  if (place < 0) return null;
  // Visible columns retain their order in the full layout. The insertion
  // point gives both neighbors even across a long run of hidden columns.
  const before = partitionPoint(
    table.visibleColumns.length,
    (i) => columnNumber(table.columns, table.visibleColumns[i]!.ref) < place,
  );
  return Object.freeze({ status: "deleted", column: before });
}

/** What operation `id` inserted or deleted, or null when there is no such operation. */
export function getOperationTargets(state: DocumentState, id: string): OperationTargets | null {
  const operation = state.table?.operations.get(id);
  return operation === undefined
    ? null
    : Object.freeze({ rows: operation.rows, columns: operation.columns });
}
