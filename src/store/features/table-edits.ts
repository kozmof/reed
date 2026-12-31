/** Apply table edits in order as one undoable change. */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import type { NonEmptyReadonlyArray } from "../../types/utils.js";
import type {
  CellSetChange,
  ColumnRef,
  HistoryCellSet,
  LogicalHistoryChange,
  RowRef,
  TableEdit,
} from "../../types/table.js";
import { rowOfTable } from "../core/cell-index.js";
import { contentDecoder, textEncoder } from "../core/encoding.js";
import { getBytes } from "../core/piece-table.js";
import { columnNumber } from "../core/row-rebuild.js";
import { withState } from "../core/state.js";
import {
  blockOfRow,
  cellKey,
  keyOfBlock,
  lineOfRow,
  rowAfter,
  rowKey,
  tableOf,
} from "../core/table-state.js";
import { historyPush, selectionReader } from "./edit.js";
import { keepSameSelection } from "./history-anchor.js";
import { recordSelection, restoreSelection } from "./table-selection.js";
import { applyOperation, discardHiddenValues, operationChange } from "./table-changes.js";
import { assertCellText } from "./table-rules.js";
import { type CellTextEdit, editCells, withAttentionsMoved } from "./table-text.js";

interface CellValue {
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly value: string;
  /** Only replay supplies a value. Ordinary assignments always pass undefined. */
  readonly expected: string | undefined;
}

/**
 * Give cells new text. Returns the change of each cell for history, or null for a
 * cell that is not there, holds something else than expected, or has the text
 * already. `cells` must name each cell once.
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
export function isRepeated(
  seen: Set<string>,
  { row, column }: CellSetChange | HistoryCellSet,
): boolean {
  const key = cellKey(row, column);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

// =============================================================================
// Applying
// =============================================================================

function hasChanges(
  changes: readonly LogicalHistoryChange[],
): changes is NonEmptyReadonlyArray<LogicalHistoryChange> {
  return changes.length > 0;
}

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
): { state: DocumentState; applied: readonly TableEdit[] } {
  if (state.table === undefined) {
    throw new RangeError("APPLY_TABLE_CHANGES requires a store created with the table option");
  }
  let text = state;
  // Reuse the submitted list unless a cell assignment did nothing. Decide here,
  // in execution order, even if another edit in the action sets that cell again.
  let applied: TableEdit[] | undefined;
  let added = 0;
  const changes: LogicalHistoryChange[] = [];
  for (let i = 0; i < edits.length; ) {
    const edit = edits[i]!;
    if (edit.type === "cell-set") {
      // Cells in a row go in together, as a paste can set many.
      const batchStart = i;
      const batch: CellValue[] = [];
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
        // Only history replay can condition a write on the old value. External
        // actions can carry extra fields, including one named "expected".
        batch.push({ row: next.row, column: next.column, value: next.value, expected: undefined });
        i++;
      }
      const set = setCells(text, batch);
      text = set.state;
      for (const [index, change] of set.changes.entries()) {
        if (change === null) {
          applied ??= edits.slice(0, batchStart + index);
        } else {
          changes.push(change);
          applied?.push(edits[batchStart + index]!);
        }
      }
      continue;
    }
    i++;
    const step = applyOperation(text, edit);
    text = step.state;
    changes.push(operationChange(edit.id, step, 1));
    applied?.push(edit);
    added++;
  }
  if (!hasChanges(changes)) return { state, applied: [] };

  text = carrySelection(state, text);
  const recorded = historyPush(
    text,
    changes,
    timestamp ?? state.revision,
    () => state.history.group?.selectionBefore ?? recordSelection(state, state.selection),
    selectionReader(text),
    true,
  );
  const next = withState(recorded, {
    revision: state.revision + 1,
    metadata: Object.freeze({ ...state.metadata, isDirty: true }),
  });
  return {
    state: discardHiddenValues(state.history, next, added),
    applied: applied ? Object.freeze(applied) : edits,
  };
}
