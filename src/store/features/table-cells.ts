/** Cell assignments shared by table edits and history replay. */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import type { CellSetChange, ColumnRef, HistoryCellSet, RowRef } from "../../types/table.js";
import { rowOfTable } from "../core/cell-index.js";
import { contentDecoder, textEncoder } from "../core/encoding.js";
import { getBytes } from "../core/piece-table.js";
import { columnNumber } from "../core/row-rebuild.js";
import {
  blockOfRow,
  cellKey,
  keyOfBlock,
  lineOfRow,
  rowAfter,
  rowKey,
  tableOf,
} from "../core/table-state.js";
import { type CellTextEdit, editCells, withAttentionsMoved } from "./table-text.js";

export interface CellValue {
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly value: string;
  /** Only replay supplies a value. Ordinary assignments always pass undefined. */
  readonly expected: string | undefined;
}

/**
 * Give cells new text. Returns the change of each cell for history, or null for a
 * cell that already has the text or no longer matches a replayed change.
 * Each cell must occur once. Missing targets throw for fresh assignments.
 */
export function setCells(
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
    if (last.line === null || col < 0) {
      // Replay skips a superseded cell. A fresh assignment must have a live target.
      if (expected !== undefined) return null;
      if (last.line === null) throw new RangeError(`row ${String(ref)} is not in the text`);
      throw new RangeError(`column ${String(column)} is not in the table`);
    }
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
export function isRepeated(
  seen: Set<string>,
  { row, column }: CellSetChange | HistoryCellSet,
): boolean {
  const key = cellKey(row, column);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}
