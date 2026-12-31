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

import type { DocumentState, HistoryState } from "../../types/state.js";
import type {
  CellSetChange,
  ColumnRef,
  HistoryTableOperation,
  RowRef,
  TableEdit,
} from "../../types/table.js";
import { findRowPlace, rowsOfBlock, tableOf } from "../core/table-state.js";
import { collectOperations, countOperations } from "./history-anchor.js";
import { HiddenEditor } from "./table-hidden.js";
import { type Step, withTable, withOperation } from "./table-operation.js";
import { toggleRows, insertRows, deleteRows } from "./table-rows.js";
import { toggleColumns, insertColumns, deleteColumns } from "./table-columns.js";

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
      : Object.freeze(step.keyDeltas.map(([key, bytes]) => Object.freeze([key, -bytes] as const)));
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
