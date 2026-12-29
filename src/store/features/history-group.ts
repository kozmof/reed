/**
 * History groups and history limits.
 *
 * A transaction begun with `groupHistory` records its edits as one undo entry.
 * While it is open, `HistoryState.group` holds what the next edit needs to
 * extend that entry, and the entry itself is the newest one on the undo stack.
 * Keeping both in the document state means the reducer needs only the state
 * and the action, and a rollback restores the group with everything else.
 *
 * The limits here are `historyLimit`, which counts entries, and
 * `historyMaxBytes`, which counts their estimated size.
 */

import type {
  DocumentState,
  HistoryChange,
  HistoryEntry,
  HistoryGroup,
  HistoryState,
} from "../../types/state.js";
import { pstackPop, pstackPush, pstackSize, pstackTrimToSize } from "../../types/state.js";
import { withState } from "../core/state.js";
import { utf8ByteLength } from "../core/encoding.js";
import {
  discardedGroup,
  forEachHistoryChange,
  insertedLength,
  isTextChange,
  removedLength,
} from "./history-entry.js";

import { extendEntrySummary } from "./history-anchor.js";
import { recordSelection } from "./table-selection.js";

type UndoStack = HistoryState["undoStack"];

// =============================================================================
// Size
// =============================================================================

/**
 * Bytes counted for each change besides its text, and for each entry besides
 * its changes: its two selections, its array, and its stack node. Measured on
 * Node 26 with 100,000 one-byte inserts, which add about 73 bytes each to the
 * heap in one group and about 645 as entries of their own.
 */
export const HISTORY_CHANGE_OVERHEAD = 72;
export const HISTORY_ENTRY_OVERHEAD = 570;
/** Bytes counted for a replaced cell besides its values: the names of its row and column. */
export const HISTORY_CELL_OVERHEAD = 256;

const entrySizes = new WeakMap<HistoryEntry, number>();
// Stack nodes are shared between successive stacks, so a push measures only
// the O(log n) nodes it creates.
const stackSizes = new WeakMap<NonNullable<UndoStack>, number>();

function changeSize(change: HistoryChange): number {
  if (change.type === "operation") return HISTORY_CHANGE_OVERHEAD + change.keptBytes;
  if (change.type === "cell-set") {
    return HISTORY_CELL_OVERHEAD + utf8ByteLength(change.before) + utf8ByteLength(change.after);
  }
  return HISTORY_CHANGE_OVERHEAD + insertedLength(change, 1) + removedLength(change, 1);
}

/** Estimated memory of `entry`, as `historyMaxBytes` counts it. */
export function historyEntrySize(entry: HistoryEntry): number {
  let size = entrySizes.get(entry);
  if (size !== undefined) return size;
  size = HISTORY_ENTRY_OVERHEAD;
  forEachHistoryChange(entry, (change) => {
    size! += changeSize(change);
  });
  entrySizes.set(entry, size);
  return size;
}

/**
 * Record the size of `entry`, which holds the changes of `base` and then
 * `added`, so that growing a group entry does not measure it from the start.
 */
export function extendEntrySize(
  entry: HistoryEntry,
  base: HistoryEntry,
  added: readonly HistoryChange[],
): void {
  let size = historyEntrySize(base);
  for (const change of added) size += changeSize(change);
  entrySizes.set(entry, size);
}

function stackSize(stack: UndoStack): number {
  if (stack === null) return 0;
  let size = stackSizes.get(stack);
  if (size !== undefined) return size;
  size = stackSize(stack.left) + historyEntrySize(stack.value) + stackSize(stack.right);
  stackSizes.set(stack, size);
  return size;
}

/** How many of the newest entries of `stack` fit in `maxBytes` together. */
function newestWithin(stack: UndoStack, maxBytes: number): number {
  if (stack === null) return 0;
  if (stackSize(stack) <= maxBytes) return stack.size;
  const newer = stackSize(stack.right);
  if (newer > maxBytes) return newestWithin(stack.right, maxBytes);
  const rest = maxBytes - newer - historyEntrySize(stack.value);
  if (rest < 0) return pstackSize(stack.right);
  return pstackSize(stack.right) + 1 + newestWithin(stack.left, rest);
}

// =============================================================================
// Discarded history
// =============================================================================

/**
 * Why history entries were discarded:
 * - `"eviction"`: they pointed into a chunk that was evicted.
 * - `"stale"`: UNDO or REDO met an entry that no longer replays, or that has nothing
 *   left to revert in a table.
 * - `"remote"`: APPLY_REMOTE cleared history.
 * - `"clear"`: HISTORY_CLEAR cleared it.
 * - `"byte-limit"`: history exceeded `historyMaxBytes`.
 * - `"entry-limit"`: history exceeded `historyLimit`. Reported only when a
 *   discarded entry was recorded with `groupHistory`.
 */
export type HistoryDropReason =
  | "eviction"
  | "stale"
  | "remote"
  | "clear"
  | "byte-limit"
  | "entry-limit";

/** Undo and redo entries an action discarded without undoing or redoing them. */
export interface HistoryLoss {
  readonly undo: number;
  readonly redo: number;
  readonly reason: HistoryDropReason;
  /** Whether any of them was recorded with `groupHistory`. */
  readonly grouped: boolean;
  /** Their estimated size, as `historyMaxBytes` counts it. */
  readonly bytes: number;
}

/** Visit the `count` oldest entries of `stack`. */
function visitOldest(stack: UndoStack, count: number, visit: (entry: HistoryEntry) => void): void {
  if (stack === null || count <= 0) return;
  const older = pstackSize(stack.left);
  visitOldest(stack.left, count, visit);
  if (count <= older) return;
  visit(stack.value);
  visitOldest(stack.right, count - older - 1, visit);
}

/**
 * Whether the oldest entry of `stack` was grouped. An edit adds one entry, so
 * the entry limit discards one at most. A loop, as this runs on every edit
 * once history is full.
 */
function oldestIsGrouped(stack: UndoStack): boolean {
  if (stack === null) return false;
  let node = stack;
  while (node.left !== null) node = node.left;
  return node.value.grouped === true;
}

/**
 * Describe discarding the `undo` and `redo` oldest entries of the stacks of
 * `from`, or return null when that is none. History is only ever discarded
 * from the oldest end of a stack.
 */
export function describeHistoryLoss(
  from: Pick<HistoryState, "undoStack" | "redoStack">,
  undo: number,
  redo: number,
  reason: HistoryDropReason,
): HistoryLoss | null {
  if (undo <= 0 && redo <= 0) return null;
  const entries: HistoryEntry[] = [];
  visitOldest(from.undoStack, undo, (entry) => entries.push(entry));
  visitOldest(from.redoStack, redo, (entry) => entries.push(entry));
  return lossOf(entries, Math.max(0, undo), Math.max(0, redo), reason);
}

const lossOf = (
  entries: readonly HistoryEntry[],
  undo: number,
  redo: number,
  reason: HistoryDropReason,
): HistoryLoss => ({
  undo,
  redo,
  reason,
  grouped: entries.some((entry) => entry.grouped === true),
  bytes: entries.reduce((sum, entry) => sum + historyEntrySize(entry), 0),
});

/** Describe the entries UNDO or REDO passed over on its way to one it applied. */
export function describePassedOver(
  entries: readonly HistoryEntry[],
  type: "UNDO" | "REDO",
): HistoryLoss | null {
  if (entries.length === 0) return null;
  const [undo, redo] = type === "UNDO" ? [entries.length, 0] : [0, entries.length];
  return lossOf(entries, undo, redo, "stale");
}

// What the history limits discarded to produce a history state, when that is
// reported. The reducer returns only states, so `reduceDocument` looks the
// loss up by the state it got.
const limitLosses = new WeakMap<HistoryState, HistoryLoss>();

/** What the history limits discarded when an edit produced `history`, or null. */
export function limitLossOf(history: HistoryState): HistoryLoss | null {
  return limitLosses.get(history) ?? null;
}

/**
 * `history` with `undoStack`, trimmed to its limits, and an empty redo stack.
 *
 * Whole entries are discarded, oldest first. When the entry of the open group
 * is among them, the group records nothing more: a new entry would hold only
 * its later edits, and undoing it would revert part of the group.
 */
export function withUndoStack(history: HistoryState, undoStack: UndoStack): HistoryState {
  const { limit, maxBytes, group } = history;
  // The persistent AVL split keeps this O(log limit) after the stack saturates.
  const byCount = pstackTrimToSize(undoStack, limit);
  const kept =
    maxBytes === undefined ? byCount : pstackTrimToSize(byCount, newestWithin(byCount, maxBytes));
  const next: HistoryState = Object.freeze(
    group !== undefined && kept === null
      ? { ...history, undoStack: kept, redoStack: null, group: discardedGroup(group) }
      : { ...history, undoStack: kept, redoStack: null },
  );
  if (kept !== undoStack) {
    const dropped = pstackSize(undoStack) - pstackSize(kept);
    // Trimming at the entry limit is how editing has always worked, so it is
    // reported only when it discards a group.
    const reported = kept !== byCount || oldestIsGrouped(undoStack);
    const loss = reported
      ? describeHistoryLoss(
          { undoStack, redoStack: null },
          dropped,
          0,
          kept !== byCount ? "byte-limit" : "entry-limit",
        )
      : null;
    if (loss !== null) limitLosses.set(next, loss);
  }
  return next;
}

// =============================================================================
// Groups
// =============================================================================

/** The group with no entry, so its next edit starts one. */
function freshGroup(group: HistoryGroup): HistoryGroup {
  return Object.freeze({
    depth: group.depth,
    changes: null,
    selectionBefore: null,
    discarded: false,
  });
}

// The state each group was opened on, by the state opening it produced. A
// group that closes on that same state changed nothing, so closing it gives
// the original back and the snapshot reference stays the same.
const stateBeforeGroup = new WeakMap<DocumentState, DocumentState>();

/**
 * Open a history group for the transaction at `depth`. A group that is
 * already open stays as it is, and the transaction joins it.
 */
export function openHistoryGroup(state: DocumentState, depth: number): DocumentState {
  if (state.history.group !== undefined) return state;
  const group: HistoryGroup = Object.freeze({
    depth,
    changes: null,
    selectionBefore: recordSelection(state, state.selection),
    discarded: false,
  });
  const opened = withState(state, { history: Object.freeze({ ...state.history, group }) });
  stateBeforeGroup.set(opened, state);
  return opened;
}

/** Close the open history group, if any. */
export function closeHistoryGroup(state: DocumentState): DocumentState {
  if (state.history.group === undefined) return state;
  const before = stateBeforeGroup.get(state);
  if (before !== undefined) return before;
  const { group: _closed, ...history } = endGroupEntry(state.history);
  return withState(state, { history: Object.freeze(history) });
}

/**
 * End the entry of the open group, so the group's next edit starts a new one.
 * The finished entry holds its changes in an array instead of the persistent
 * stack that collected them. Returns `history` itself without an open group.
 */
export function endGroupEntry(history: HistoryState): HistoryState {
  const { group } = history;
  if (group === undefined) return history;
  if (group.changes === null) return Object.freeze({ ...history, group: freshGroup(group) });
  const [open, older] = pstackPop(history.undoStack!);
  const entry: HistoryEntry = Object.freeze({
    changes: open.changes,
    selectionBefore: open.selectionBefore,
    selectionAfter: open.selectionAfter,
    timestamp: open.timestamp,
    grouped: true,
  });
  if (history.maxBytes !== undefined) extendEntrySize(entry, open, []);
  extendEntrySummary(entry, open, []);
  return Object.freeze({
    ...history,
    undoStack: pstackPush(older, entry),
    group: freshGroup(group),
  });
}

/** `history` with both stacks empty. An open group starts a new entry. */
export function clearHistory(history: HistoryState): HistoryState {
  const { group } = history;
  return Object.freeze(
    group === undefined
      ? { ...history, undoStack: null, redoStack: null }
      : { ...history, undoStack: null, redoStack: null, group: freshGroup(group) },
  );
}

/**
 * `history` without its text changes, whose positions no longer hold. The changes of
 * a table stay, and so do the entries that hold any. An open group starts a new
 * entry. `limitLossOf` tells what was discarded.
 */
export function clearTextHistory(history: HistoryState): HistoryState {
  const ended = endGroupEntry(history);
  let grouped = false;
  let bytes = 0;
  const keep = (stack: UndoStack): UndoStack => {
    let kept: UndoStack = null;
    visitOldest(stack, pstackSize(stack), (entry) => {
      const changes = entry.changes.filter((change) => !isTextChange(change));
      if (changes.length === entry.changes.length) kept = pstackPush(kept, entry);
      else if (changes.length > 0) {
        kept = pstackPush(kept, Object.freeze({ ...entry, changes: Object.freeze(changes) }));
      } else {
        grouped ||= entry.grouped === true;
        bytes += historyEntrySize(entry);
      }
    });
    return kept;
  };
  const undoStack = keep(ended.undoStack);
  const redoStack = keep(ended.redoStack);
  const next = Object.freeze({ ...ended, undoStack, redoStack });
  const undo = pstackSize(ended.undoStack) - pstackSize(undoStack);
  const redo = pstackSize(ended.redoStack) - pstackSize(redoStack);
  if (undo + redo > 0) limitLosses.set(next, { undo, redo, reason: "remote", grouped, bytes });
  return next;
}
