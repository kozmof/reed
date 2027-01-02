/**
 * History helper functions for the Reed document editor.
 * Provides utilities for checking undo/redo availability, and the
 * historyUndo / historyRedo operations that apply stored changes.
 */

import type {
  DocumentState,
  HistoryEntry,
  HistoryState,
  HistoryTextChange,
} from "../../types/state.js";
import { pstackSize, pstackPush, pstackPop } from "../../types/state.js";
import { TableFormatError } from "../core/cell-format.js";
import { withState } from "../core/state.js";
import { applyChange, applyInverseChange, StaleHistoryChangeError } from "./edit.js";
import { keepSameSelection } from "./history-anchor.js";
import {
  isTableEntry,
  replayCellText,
  replayTableEntry,
  type ReplayedEntry,
} from "./table-history.js";
import { restoreSelection } from "./table-selection.js";

/**
 * Check if undo is available.
 * @param state - Document state or history state
 * @returns true if there are entries in the undo stack
 */
export function canUndo(state: DocumentState | HistoryState): boolean {
  const history = "history" in state ? state.history : state;
  return history.undoStack !== null;
}

/**
 * Check if redo is available.
 * @param state - Document state or history state
 * @returns true if there are entries in the redo stack
 */
export function canRedo(state: DocumentState | HistoryState): boolean {
  const history = "history" in state ? state.history : state;
  return history.redoStack !== null;
}

/**
 * Get the number of available undo steps.
 * @param state - Document state or history state
 * @returns number of entries in the undo stack
 */
export function getUndoCount(state: DocumentState | HistoryState): number {
  const history = "history" in state ? state.history : state;
  return pstackSize(history.undoStack);
}

/**
 * Get the number of available redo steps.
 * @param state - Document state or history state
 * @returns number of entries in the redo stack
 */
export function getRedoCount(state: DocumentState | HistoryState): number {
  const history = "history" in state ? state.history : state;
  return pstackSize(history.redoStack);
}

/**
 * Check if history is empty (no undo or redo available).
 * @param state - Document state or history state
 * @returns true if both stacks are empty
 */
export function isHistoryEmpty(state: DocumentState | HistoryState): boolean {
  const history = "history" in state ? state.history : state;
  return history.undoStack === null && history.redoStack === null;
}

// =============================================================================
// Undo / Redo Operations
// =============================================================================

const replayTextChange = (state: DocumentState, change: HistoryTextChange, direction: 1 | -1) =>
  (direction < 0 ? applyInverseChange : applyChange)(state, change);

/**
 * Undo (`direction` -1) or redo (1) an entry's changes, or return null when one of
 * them no longer resolves inside the document. Valid history always replays. A
 * stale entry can only come from a gap in the eviction guards or a hand-built state.
 *
 * In a table that checks rows lazily, a chunk can also load with a row that is not
 * valid after the entry was recorded. An entry that has to read or change that row is
 * stale too. Otherwise each undo would throw, and the entry would never go.
 */
function replayEntry(
  state: DocumentState,
  entry: HistoryEntry,
  direction: 1 | -1,
): ReplayedEntry | null {
  try {
    if (state.table !== undefined && isTableEntry(entry)) {
      return replayTableEntry(state, entry, direction);
    }
    const changes = entry.changes as readonly HistoryTextChange[];
    const replay = state.table === undefined ? replayTextChange : replayCellText;
    let next = state;
    if (direction < 0) {
      for (let i = changes.length - 1; i >= 0; i--) next = replay(next, changes[i]!, direction);
    } else {
      for (const change of changes) next = replay(next, change, direction);
    }
    return { state: next, entry };
  } catch (error) {
    if (error instanceof StaleHistoryChangeError || error instanceof TableFormatError) return null;
    throw error;
  }
}

/**
 * What an undo or redo step did. `"empty"` means there was nothing to undo or
 * redo and `state` is the input. `"applied"` means the top entry replayed.
 * `"dropped"` means it no longer replayed and was discarded together with the
 * entries that depend on it, so only history changed.
 *
 * `passedOver` holds the entries of a table that had nothing left to revert. They were
 * discarded on the way to the one that was applied.
 */
export interface HistoryStepResult {
  readonly outcome: "empty" | "applied" | "dropped";
  readonly state: DocumentState;
  readonly passedOver?: readonly HistoryEntry[];
}

/**
 * Perform undo operation.
 * Keeps aggregate-based queries accurate and defers cached offset repair.
 *
 * When the top entry no longer replays, it is dropped together with every
 * older undo entry, since each of those applies to the document the dropped
 * one would have left. The document is unchanged and the redo stack is kept.
 *
 * In a table, an entry whose cells someone else has changed since has nothing left
 * to undo. It is dropped, and the entry below it is undone instead.
 *
 * @param state - Current document state
 * @param revision - Next revision number (caller is responsible for incrementing)
 * @returns The step's outcome and resulting state
 */
export function historyUndo(state: DocumentState, _revision: number): HistoryStepResult {
  return stepBack(state, -1);
}

/**
 * Perform redo operation.
 * Keeps aggregate-based queries accurate and defers cached offset repair.
 *
 * When the top entry no longer replays, it is dropped together with the rest
 * of the redo stack, which applies on top of it. The document is unchanged and
 * the undo stack is kept.
 *
 * @param state - Current document state
 * @param revision - Next revision number (caller is responsible for incrementing)
 * @returns The step's outcome and resulting state
 */
export function historyRedo(state: DocumentState, _revision: number): HistoryStepResult {
  return stepBack(state, 1);
}

/** Undo (`direction` -1) or redo (1) one entry. */
function stepBack(state: DocumentState, direction: 1 | -1): HistoryStepResult {
  const { history } = state;
  const from = direction < 0 ? "undoStack" : "redoStack";
  const to = direction < 0 ? "redoStack" : "undoStack";
  let rest = history[from];
  if (rest === null) return { outcome: "empty", state };
  const passedOver: HistoryEntry[] = [];

  while (rest !== null) {
    const [top, older]: [HistoryEntry, HistoryState["undoStack"]] = pstackPop(rest);
    rest = older;
    const replayed = replayEntry(state, top, direction);
    if (replayed === null) {
      rest = null;
      break;
    }
    const { entry } = replayed;
    if (entry === null) {
      passedOver.push(top);
      continue;
    }
    const newState = withState(replayed.state, {
      history: Object.freeze({ ...history, [from]: older, [to]: pstackPush(history[to], entry) }),
    });
    const selection = direction < 0 ? entry.selectionBefore : entry.selectionAfter;
    return {
      outcome: "applied",
      passedOver,
      state: withState(newState, {
        selection: keepSameSelection(state.selection, restoreSelection(newState, selection)),
        metadata: Object.freeze({ ...newState.metadata, isDirty: true }),
      }),
    };
  }
  return {
    outcome: "dropped",
    state: withState(state, { history: Object.freeze({ ...history, [from]: rest }) }),
  };
}
