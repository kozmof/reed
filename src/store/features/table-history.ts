/** Replay table entries, skipping cell values superseded by other edits. */

import type {
  DocumentState,
  HistoryChange,
  HistoryEntry,
  HistoryTextChange,
} from "../../types/state.js";
import type { HistoryCellSet } from "../../types/table.js";
import { byteKey } from "../core/chunk-anchor.js";
import { tableOf } from "../core/table-state.js";
import { applyChange, invertChange, StaleHistoryChangeError } from "./edit.js";
import { residentOffset } from "./history-anchor.js";
import { isTextChange, removedLength, someHistoryChange } from "./history-entry.js";
import { assertCellEdit } from "./table-rules.js";
import { operationChange, toggleOperation } from "./table-changes.js";
import { isRepeated, setCells } from "./table-edits.js";

/** An entry that holds changes of a table, after undo (-1) or redo (1). */
export interface ReplayedEntry {
  readonly state: DocumentState;
  /** The entry for the other stack, or null when there was nothing to revert. */
  readonly entry: HistoryEntry | null;
}

/**
 * Undo or redo a text change of a table, which only changes text inside a cell.
 *
 * @throws StaleHistoryChangeError when it does not, as for history from before the
 * document was opened as a table. Text could be typed between two chunks then, where
 * it is part of no row.
 */
export function replayCellText(
  state: DocumentState,
  change: HistoryTextChange,
  direction: 1 | -1,
): DocumentState {
  const applied = direction > 0 ? change : invertChange(change);
  const start = residentOffset(state.pieceTable, applied);
  const end = start + removedLength(applied, 1);
  if (start >= 0 && end <= state.pieceTable.totalLength) {
    try {
      assertCellEdit(state, start, end, applied.type === "delete" ? "" : applied.text, true);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new StaleHistoryChangeError(error.message);
    }
    // All text of a row has the same key. A cell ends before the LF of its row.
    const { chunked, root } = state.pieceTable;
    if (
      chunked &&
      end < state.pieceTable.totalLength &&
      byteKey(root, end) !== applied.afterChunk
    ) {
      throw new StaleHistoryChangeError("the text is not next to the row it would go into");
    }
  }
  return applyChange(state, applied);
}

export const isTableEntry = (entry: HistoryEntry): boolean =>
  someHistoryChange(entry, (change) => !isTextChange(change));

/**
 * Undo or redo an entry that holds changes of a table.
 *
 * A cell whose text is no longer what the entry left there is not touched, since
 * someone else changed it, and its change goes from the entry.
 *
 * @throws StaleHistoryChangeError when a text change no longer applies
 */
export function replayTableEntry(
  state: DocumentState,
  entry: HistoryEntry,
  direction: 1 | -1,
): ReplayedEntry {
  const pending = direction > 0 ? entry.changes : [...entry.changes].reverse();
  const replayed: HistoryChange[] = [];
  const next = replayTableChanges(state, pending, direction, replayed);
  if (replayed.length === 0) return { state, entry: null };
  if (direction < 0) replayed.reverse();
  return { state: next, entry: Object.freeze({ ...entry, changes: Object.freeze(replayed) }) };
}

/** Apply changes in execution order, optionally collecting entries for the other stack. */
export function replayTableChanges(
  state: DocumentState,
  pending: readonly HistoryChange[],
  direction: 1 | -1,
  replayed?: HistoryChange[],
): DocumentState {
  let next = state;
  for (let i = 0; i < pending.length; ) {
    const change = pending[i]!;
    if (change.type === "cell-set") {
      const batch: HistoryCellSet[] = [];
      const seen = new Set<string>();
      for (
        let cell: HistoryChange | undefined = change;
        cell?.type === "cell-set" && !isRepeated(seen, cell);
        cell = pending[i]
      ) {
        batch.push(cell);
        i++;
      }
      const set = setCells(
        next,
        batch.map(({ row, column, before, after }) =>
          direction > 0
            ? { row, column, value: after, expected: before }
            : { row, column, value: before, expected: after },
        ),
      );
      next = set.state;
      if (replayed) {
        set.changes.forEach((done, cell) => {
          if (done !== null) replayed.push(batch[cell]!);
        });
      }
      continue;
    }
    i++;
    if (change.type === "operation") {
      const operation = tableOf(next).operations.get(change.id);
      if (operation === undefined || operation.reverted !== direction > 0) {
        throw new StaleHistoryChangeError(`operation ${change.id} cannot be replayed`);
      }
      const step = toggleOperation(next, change.id);
      next = step.state;
      replayed?.push(operationChange(change.id, step, direction, change.keptBytes));
    } else {
      next = replayCellText(next, change, direction);
      replayed?.push(change);
    }
  }
  return next;
}
