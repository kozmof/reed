/** Apply table edits in order as one undoable change. */

import type { DocumentState } from "../../types/state.js";
import type { NonEmptyReadonlyArray } from "../../types/utils.js";
import type { LogicalHistoryChange, TableEdit } from "../../types/table.js";
import { withState } from "../core/state.js";
import { type CellValue, isRepeated, setCells } from "./table-cells.js";
import { historyPush, selectionReader } from "./edit.js";
import { keepSameSelection } from "./history-anchor.js";
import { recordSelection, restoreSelection } from "./table-selection.js";
import { applyOperation, discardHiddenValues, operationChange } from "./table-changes.js";
import { assertCellText } from "./table-rules.js";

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
