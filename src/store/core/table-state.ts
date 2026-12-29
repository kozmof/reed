/**
 * The record of a table (see `TableState`), and looking things up in it.
 */

import type { TableColumn, TableState } from "../../types/table.js";
import { LF, US } from "./cell-format.js";

const EMPTY_MAP: ReadonlyMap<never, never> = Object.freeze(new Map<never, never>());

function fileColumnList(count: number): readonly TableColumn[] {
  return Object.freeze(
    Array.from({ length: count }, (_, ref) =>
      Object.freeze({ ref, value: "", deletedBy: Object.freeze([]) }),
    ),
  );
}

/** The record of a table that no operation has changed. */
export function createTableState(fileColumns: number | null, fileRows: number): TableState {
  const columns = fileColumnList(fileColumns ?? 0);
  return Object.freeze({
    fileColumns,
    fileRows,
    columns,
    visibleColumns: columns,
    operations: EMPTY_MAP,
    blocks: EMPTY_MAP,
    hiddenRows: EMPTY_MAP,
    hiddenCells: EMPTY_MAP,
    chunkColumns: EMPTY_MAP,
  });
}

/** How many cells the first row of `bytes` has, or 0 without rows. */
export function countFirstRowCells(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  const end = bytes.indexOf(LF);
  let count = 1;
  for (let i = 0; i < (end < 0 ? bytes.length : end); i++) if (bytes[i] === US) count++;
  return count;
}
