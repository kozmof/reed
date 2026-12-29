import { carryLineOffsetIndexes } from "../core/line-offsets.js";
import { pieceTableReader } from "../core/piece-table-reader.js";
/**
 * Pure edit-pipeline functions for the Reed document editor.
 *
 * Extracted from reducer.ts so that applyEdit, applyChange, and their helpers
 * can be tested and imported in isolation without pulling in the full reducer.
 *
 * History-push logic (historyPush) lives here because applyEdit calls it
 * directly. historyUndo / historyRedo live in history.ts and import the
 * applyChange / applyInverseChange functions exported below.
 */

import type {
  DocumentState,
  LineIndexState,
  HistoryEntry,
  HistoryGroup,
  HistoryChange,
  HistoryTextChange,
  HistoryCellSelectionState,
  HistoryInsertChange,
  HistoryDeleteChange,
  HistoryReplaceChange,
  HistorySelectionState,
  PieceTableState,
  SelectionRange,
  SelectionState,
  NonEmptyReadonlyArray,
} from "../../types/state.js";
import { pstackPush, pstackPeek, pstackPop, pstackToArray } from "../../types/state.js";
import type { ByteOffset, ReadonlyUint8Array } from "../../types/branded.js";
import type { DeleteBoundaryContext, ReadTextFn } from "../../types/operations.js";
import { byteOffset, byteLength } from "../../types/branded.js";
import { withState, withLineIndexState } from "../core/state.js";
import {
  pieceTableInsert as ptInsert,
  pieceTableInsertFitted as ptInsertFitted,
  pieceTableDelete as ptDelete,
  getText,
  pieceTableApplyEdits,
  getRawByte,
  getBytes,
  isUtf8Boundary,
} from "../core/piece-table.js";
import type { PieceTableEdit, SplitRecord } from "../core/piece-table.js";
import { migrateSplits, migrateDelete } from "../core/attention.js";
import {
  changeLineLengthsLazy,
  lineIndexInsert as liInsert,
  lineIndexDelete as liDelete,
  lineIndexInsertLazy as liInsertLazy,
  lineIndexDeleteLazy as liDeleteLazy,
  rebuildLineIndex,
  repairLineIndexWindow,
} from "../core/line-index.js";
import { asReadonlyUint8Array, unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";
import {
  contentDecoder,
  decodeRun,
  isContinuationByte,
  textEncoder,
  utf8ByteLength,
} from "../core/encoding.js";
import { NO_CHUNK, placementRuns } from "../core/chunk-anchor.js";
import type { LineLengthChange } from "../core/line-index.js";
import { codePointWindow, isSafeSplice, isSafeSplit } from "../core/utf8-seam.js";
import type { FittedKey, KeyRun } from "../core/chunk-anchor.js";
import {
  anchorAt,
  changeReplayFailure,
  deferAnchorSelection,
  extendEntrySummary,
  insertionKey,
  keepSameSelection,
  moveSelectionPastEdit,
  moveSelectionPastEdits,
  residentOffset,
  selectionFromRanges,
  selectionRangesWithKeys,
} from "./history-anchor.js";
import {
  coalescedTails,
  insertedLength,
  isTextChange,
  lastHistoryChange,
  removedLength,
} from "./history-entry.js";
import { extendEntrySize, withUndoStack } from "./history-group.js";
import { recordSelection } from "./table-selection.js";

type RecordedSelection = HistorySelectionState | HistoryCellSelectionState;

// =============================================================================
// Position Validation
// =============================================================================

/**
 * Validate and clamp position to valid document range.
 * Returns clamped position within [0, totalLength].
 */
export function validatePosition(position: number, totalLength: number): ByteOffset {
  if (!Number.isFinite(position)) {
    return byteOffset(0);
  }
  return byteOffset(Math.max(0, Math.min(position, totalLength)));
}

/**
 * Validate and clamp a range to valid document bounds.
 * Returns { start, end, valid } with both within [0, totalLength].
 * If start > end, marks as invalid (caller should treat as no-op).
 */
export function validateRange(
  start: number,
  end: number,
  totalLength: number,
): { start: ByteOffset; end: ByteOffset; valid: boolean } {
  // Inverted range is invalid (should be no-op). Clamp anyway so callers that
  // accidentally use start/end without checking valid still get in-bounds values.
  if (start > end) {
    return {
      start: validatePosition(start, totalLength),
      end: validatePosition(end, totalLength),
      valid: false,
    };
  }

  const validStart = validatePosition(start, totalLength);
  const validEnd = validatePosition(end, totalLength);

  return { start: validStart, end: validEnd, valid: true };
}

// =============================================================================
// Piece Table Operations
// =============================================================================

/**
 * Placement key for inserted text, tagged with where it came from.
 *
 * - `"fitted"`: derived from the document being edited by `insertionKey` or
 *   `placementRuns`, which only return keys that fit at the insertion point.
 *   It is not checked again (see `pieceTableInsertFitted`), which saves two
 *   tree walks per keystroke.
 * - `"checked"`: from outside the document, such as a recorded history change.
 *   A key that does not fit at the insertion point (see `keyFitsAt`) throws a
 *   RangeError.
 */
export type InsertKey =
  | { readonly kind: "fitted"; readonly key: FittedKey }
  | { readonly kind: "checked"; readonly key: number };

/**
 * Insert text into piece table at position, migrating the attention layer.
 * Returns new document state, the inserted byte length, and the piece splits.
 *
 * Centralizing attention migration here means every content-edit path that
 * inserts (applyEdit, applyChange/undo-redo, APPLY_REMOTE) re-anchors points
 * automatically via the split records.
 *
 * The text takes the key `placement` gives (see `InsertKey`), else the gap's
 * key.
 */
export function pieceTableInsert(
  state: DocumentState,
  position: ByteOffset,
  text: string | Uint8Array,
  placement?: InsertKey,
): { state: DocumentState; insertedByteLength: number; splits: readonly SplitRecord[] } {
  const result =
    placement?.kind === "fitted"
      ? ptInsertFitted(state.pieceTable, position, text, placement.key)
      : ptInsert(state.pieceTable, position, text, placement?.key);
  const attention = migrateSplits(state.attention, result.splits);
  const nextState = withState(state, { pieceTable: result.state, attention });
  carryLineOffsetIndexes(
    state.pieceTable,
    nextState.pieceTable,
    position,
    position,
    result.insertedByteLength,
  );
  return {
    state: nextState,
    insertedByteLength: result.insertedByteLength,
    splits: result.splits,
  };
}

/**
 * Delete text from piece table in range [start, end), migrating the attention layer.
 * Returns new document state with updated piece table.
 *
 * Points are re-anchored against the post-delete tree (trailing points shift
 * left, points inside the span collapse to its start). `start`/`end` arrive
 * already clamped from the reducer's `validateRange` / `validatePosition`.
 */
export function pieceTableDelete(
  state: DocumentState,
  start: ByteOffset,
  end: ByteOffset,
): DocumentState {
  const oldRoot = state.pieceTable.root;
  const newPieceTable = ptDelete(state.pieceTable, start, end);
  const attention = migrateDelete(state.attention, oldRoot, newPieceTable.root, start, end);
  const nextState = withState(state, { pieceTable: newPieceTable, attention });
  carryLineOffsetIndexes(state.pieceTable, nextState.pieceTable, start, end, 0);
  return nextState;
}

// =============================================================================
// Eager and lazy line-index update strategies
// =============================================================================

/**
 * Normalizes eager and lazy line-index update functions behind a common interface.
 * Callers select the appropriate strategy at their boundary
 * rather than scattering ad-hoc `if (eager) liInsert(...) else liInsertLazy(...)` branches.
 *
 * CRLF deletion boundary repair is handled by the structural edit pipeline.
 */
interface LineIndexStrategy {
  insert(
    lineIndex: LineIndexState,
    position: ByteOffset,
    text: string,
    readText?: ReadTextFn,
  ): LineIndexState;
  delete(
    lineIndex: LineIndexState,
    position: ByteOffset,
    end: ByteOffset,
    text: string,
    context?: DeleteBoundaryContext,
  ): LineIndexState;
}

/**
 * Eager strategy applies structural changes and downstream absolute-offset
 * updates immediately, with no dirty ranges.
 */
export const eagerStrategy: LineIndexStrategy = {
  insert: (li, pos, text, readText) => liInsert(li, pos, text, readText),
  delete: (li, pos, end, text, ctx) => liDelete(li, pos, end, text, ctx),
};

/** Record dirty ranges for background reconciliation during edits and history replay. */
export function lazyStrategy(revision: number): LineIndexStrategy {
  return {
    insert: (li, pos, text, readText) => liInsertLazy(li, pos, text, revision, readText),
    delete: (li, pos, end, text, ctx) => liDeleteLazy(li, pos, end, text, revision, ctx),
  };
}

export function getDeleteBoundaryContext(
  state: DocumentState,
  start: ByteOffset,
  end: ByteOffset,
): DeleteBoundaryContext {
  const totalLength = state.pieceTable.totalLength;

  // Read raw bytes immediately before and after the delete range.
  // Detect CRLF boundaries using only CR (0x0d) and LF (0x0a).
  // All other byte values (including multi-byte UTF-8 continuation bytes that
  // could appear at the boundary) are irrelevant and map to undefined.
  const prevByte = start > 0 ? getRawByte(state.pieceTable, byteOffset(start - 1)) : -1;
  const nextByte = end < totalLength ? getRawByte(state.pieceTable, end) : -1;

  return {
    prevChar: prevByte === 0x0d ? "\r" : prevByte === 0x0a ? "\n" : undefined,
    nextChar: nextByte === 0x0d ? "\r" : nextByte === 0x0a ? "\n" : undefined,
  };
}

export function shouldRebuildLineIndexForDelete(
  deletedText: string,
  deleteContext?: DeleteBoundaryContext,
): boolean {
  if (deletedText.includes("\r")) return true;
  // Deleting LF immediately after a CR can rewrite CRLF boundaries across
  // line edges while keeping logical line-break count unchanged.
  if (deletedText.includes("\n") && deleteContext?.prevChar === "\r") return true;
  // Deleting any content between '\r' and '\n' can collapse two logical
  // breaks into one CRLF break without deleting newline bytes directly.
  if (deleteContext?.prevChar === "\r" && deleteContext?.nextChar === "\n") return true;
  return false;
}

export function rebuildLineIndexFromPieceTableState(state: DocumentState): DocumentState {
  const content = getText(
    state.pieceTable,
    byteOffset(0),
    byteOffset(state.pieceTable.totalLength),
  );
  const rebuilt = rebuildLineIndex(content);
  // Restore maxDirtyRanges because rebuildLineIndex uses the default of 32.
  const rebuiltWithConfig = withLineIndexState(rebuilt, {
    maxDirtyRanges: state.lineIndex.maxDirtyRanges,
  });
  return withState(state, { lineIndex: rebuiltWithConfig });
}

// =============================================================================
// History Operations
// =============================================================================

/**
 * Check if a new change can be coalesced with the last history entry.
 * Coalescing merges consecutive same-type changes within a timeout window
 * into a single undo entry (e.g., typing a word becomes one undo step).
 *
 * Coalescing targets the last change in the entry regardless of how many
 * changes it contains (e.g., the tail of a batched transaction). The earlier
 * changes are preserved in the merged entry by historyPush.
 *
 * Only changes with the same placement key merge, and two anchored positions
 * with the same key differ by exactly what their resident offsets differ by,
 * even when chunks loaded between the edits. So anchored positions compare
 * directly.
 */
function canCoalesce(
  lastEntry: HistoryEntry,
  newChange: HistoryChange,
  timeout: number,
  now: number,
): boolean {
  if (timeout <= 0) return false;
  // Typing after a group must not join it and be undone with it.
  if (lastEntry.grouped === true) return false;
  if (now - lastEntry.timestamp > timeout) return false;
  const last = lastHistoryChange(lastEntry);
  if (!last) return false;
  if (last.type !== newChange.type || !isTextChange(last) || !isTextChange(newChange)) return false;
  // A change with raw bytes restores exactly the bytes one edit removed. Keep
  // it separate rather than merge decoded text with a neighbour.
  if (last.bytes !== undefined || newChange.bytes !== undefined) return false;
  // A merged change reinserts all its text with one placement key, so only
  // changes with the same key merge (see `placementRuns`).
  if (last.afterChunk !== newChange.afterChunk) return false;
  const lastPosition = last.position;
  const newPosition = newChange.position;

  switch (newChange.type) {
    case "insert":
      // Coalesce typing when the new insert starts where the last insert ended.
      return newPosition === lastPosition + last.byteLength;
    case "delete": {
      // Coalesce backspaces when the new delete ends where the last delete starts.
      if (newPosition + newChange.byteLength === lastPosition) return true;
      // Coalesce forward deletes at the same position.
      if (newPosition === lastPosition) return true;
      return false;
    }
    default:
      return false;
  }
}

/**
 * Merge two changes into a single coalesced change.
 * Assumes canCoalesce() returned true for these changes.
 */
function coalesceChanges(existing: HistoryTextChange, incoming: HistoryTextChange): HistoryChange {
  switch (incoming.type) {
    case "insert": {
      // Append the text and keep the earlier position.
      return Object.freeze({
        type: "insert" as const,
        position: existing.position,
        afterChunk: existing.afterChunk,
        text: existing.text + incoming.text,
        byteLength: byteLength(existing.byteLength + incoming.byteLength),
      });
    }
    case "delete": {
      // canCoalesce() checked that both changes share a placement key, so
      // their anchored positions compare directly.
      if (incoming.position + incoming.byteLength === existing.position) {
        // Prepend backspaced text and use the earlier position.
        return Object.freeze({
          type: "delete" as const,
          position: incoming.position,
          afterChunk: incoming.afterChunk,
          text: incoming.text + existing.text,
          byteLength: byteLength(existing.byteLength + incoming.byteLength),
        });
      }
      // Append forward-deleted text and keep the position.
      return Object.freeze({
        type: "delete" as const,
        position: existing.position,
        afterChunk: existing.afterChunk,
        text: existing.text + incoming.text,
        byteLength: byteLength(existing.byteLength + incoming.byteLength),
      });
    }
    default:
      // canCoalesce() only returns true for 'insert' and 'delete' changes, so
      // 'replace' (the only remaining variant) should never reach here.
      throw new Error(
        `coalesceChanges called with uncoalesceable change type: ${(incoming as HistoryTextChange).type}`,
      );
  }
}

/** Deleted text of one placement run, with its bytes when the text is inexact. */
interface DeletedRun {
  readonly text: string;
  readonly length: number;
  readonly bytes?: ReadonlyUint8Array;
}

/**
 * Read the deleted bytes once and decode each run. Keep a leading U+FEFF
 * so the line index counts it and undo can restore it. Return the decoded
 * text for the whole range and keep raw bytes for runs that cannot round-trip
 * through UTF-8.
 *
 * Usually every run decodes exactly, so each holds whole characters and the
 * range decodes to the runs' texts joined, which saves decoding it again.
 *
 * Otherwise a run edge may cut a character. Decoding resumes the same way
 * after any byte that is not a UTF-8 continuation byte (10xxxxxx), so bytes
 * split before such a byte decode, joined, as the whole does. Only runs a
 * continuation byte joins are decoded again, together.
 */
function deletedRuns(
  pieceTable: PieceTableState,
  runs: readonly KeyRun[],
): { readonly runs: DeletedRun[]; readonly text: string } {
  if (runs.length === 0) return { runs: [], text: "" };
  const base = runs[0]!.start;
  const all = getBytes(pieceTable, byteOffset(base), byteOffset(runs[runs.length - 1]!.end));
  let exactRuns = true;
  const deleted = runs.map((run): DeletedRun => {
    const raw = runs.length === 1 ? all : all.subarray(run.start - base, run.end - base);
    const { text, exact } = decodeRun(raw);
    const length = run.end - run.start;
    if (exact) return { text, length };
    exactRuns = false;
    // A single run owns the byte copy. Subarrays share that copy.
    return { text, length, bytes: asReadonlyUint8Array(runs.length === 1 ? raw : raw.slice()) };
  });
  if (deleted.length === 1) return { runs: deleted, text: deleted[0]!.text };
  if (exactRuns) return { runs: deleted, text: deleted.map((run) => run.text).join("") };
  const parts: string[] = [];
  let first = 0;
  for (let i = 1; i <= runs.length; i++) {
    if (i < runs.length && isContinuationByte(all[runs[i]!.start - base] ?? 0)) continue;
    parts.push(
      i - first === 1
        ? deleted[first]!.text
        : contentDecoder.decode(all.subarray(runs[first]!.start - base, runs[i - 1]!.end - base)),
    );
    first = i;
  }
  return { runs: deleted, text: parts.join("") };
}

// =============================================================================
// HistoryChange Factories
// =============================================================================
// Using factories rather than inline object literals enforces the invariant:
//   byteLength === textEncoder.encode(text).byteLength
// Standalone factories derive lengths from text without allocating UTF-8 arrays.
// applyEdit can instead reuse lengths measured by its structural edit.
// `position` is an anchored position (see HistoryAnchor). It equals the byte
// offset when `afterChunk` is -1 and no chunk is loaded.

export function makeInsertChange(
  position: number,
  text: string,
  afterChunk: number = NO_CHUNK,
): HistoryInsertChange {
  return Object.freeze({
    type: "insert" as const,
    position,
    afterChunk,
    text,
    byteLength: byteLength(utf8ByteLength(text)),
  });
}

export function makeDeleteChange(
  position: number,
  text: string,
  afterChunk: number = NO_CHUNK,
): HistoryDeleteChange {
  return Object.freeze({
    type: "delete" as const,
    position,
    afterChunk,
    text,
    byteLength: byteLength(utf8ByteLength(text)),
  });
}

export function makeReplaceChange(
  position: number,
  text: string,
  oldText: string,
  afterChunk: number = NO_CHUNK,
): HistoryReplaceChange {
  return Object.freeze({
    type: "replace" as const,
    position,
    afterChunk,
    text,
    byteLength: byteLength(utf8ByteLength(text)),
    oldText,
    oldByteLength: byteLength(utf8ByteLength(oldText)),
  });
}

/**
 * Push changes to the history stack as one entry.
 * A single change may coalesce with the previous entry if within the coalesce
 * timeout. `state` is the document after the changes. `selectionBefore` is
 * only called when a new entry is created: a coalesced entry keeps the
 * selection of the entry it extends. It must anchor the selection against the
 * document before the changes, which `state` no longer holds.
 * `selectionAfter` returns the selection the edit left, anchored against
 * `state`, which redo restores. When edits can coalesce, the entry calls it
 * on first read (see `deferAnchorSelection`), so it must not depend on
 * anything that changes. Without a coalesce timeout no later edit replaces
 * the entry, so it is called at once.
 *
 * That function can hold the piece tree of the edited document. The entry
 * drops it once read, and a new entry reads the one below it, which the next
 * keystroke can no longer replace, so only the newest entry holds one.
 *
 * With `grouped`, the changes always get an entry of their own, which no other
 * edit coalesces with. Inside an open history group they join its entry.
 */
export function historyPush(
  state: DocumentState,
  changes: NonEmptyReadonlyArray<HistoryChange>,
  now: number,
  selectionBefore: () => RecordedSelection,
  selectionAfter: () => RecordedSelection,
  grouped = false,
): DocumentState {
  const history = state.history;
  if (history.limit === 0) return state;
  if (history.group !== undefined) {
    return pushToGroup(state, history.group, changes, now, selectionBefore, selectionAfter);
  }
  if (history.coalesceTimeout <= 0) {
    // Nothing coalesces, so the selection is needed and derived now.
    const entry: HistoryEntry = Object.freeze({
      changes: Object.freeze([...changes]),
      selectionBefore: selectionBefore(),
      selectionAfter: selectionAfter(),
      timestamp: now,
      ...(grouped && { grouped }),
    });
    return pushEntry(state, entry);
  }
  // An entry the next keystroke replaces never needs it.
  const readSelectionAfter = onFirstRead(selectionAfter);

  // Try to coalesce with the last entry
  const change = changes[0];
  const lastEntry = pstackPeek(history.undoStack);
  if (
    !grouped &&
    changes.length === 1 &&
    lastEntry &&
    canCoalesce(lastEntry, change, history.coalesceTimeout, now)
  ) {
    // canCoalesce returning true guarantees a non-empty changes list.
    const lastChange = lastHistoryChange(lastEntry)!;
    const merged = coalesceChanges(lastChange as HistoryTextChange, change as HistoryTextChange);
    const base = coalescedTails.get(lastEntry)?.base ?? lastEntry.changes;
    let materialized: readonly HistoryChange[] | undefined;
    // Preserve the array API while keeping repeated tail updates constant-space.
    const mergedEntry: HistoryEntry = Object.freeze({
      get changes() {
        if (materialized === undefined) {
          // Copy by spread: slice() is slow on the frozen `base`.
          const changes = [...base];
          changes[changes.length - 1] = merged;
          materialized = Object.freeze(changes);
        }
        return materialized;
      },
      selectionBefore: lastEntry.selectionBefore,
      get selectionAfter() {
        return readSelectionAfter();
      },
      timestamp: now,
    });
    coalescedTails.set(mergedEntry, { base, tail: merged });
    const [, restUndo] = pstackPop(history.undoStack!);
    return withState(state, {
      history: withUndoStack(history, pstackPush(restUndo, mergedEntry)),
    });
  }

  const entry: HistoryEntry = Object.freeze({
    changes: Object.freeze([...changes]),
    selectionBefore: selectionBefore(),
    get selectionAfter() {
      return readSelectionAfter();
    },
    timestamp: now,
    ...(grouped && { grouped }),
  });
  // Nothing coalesces into the entry below any more, so derive its selection
  // now and let it drop the document it was derived from.
  if (lastEntry !== undefined) void lastEntry.selectionAfter;
  return pushEntry(state, entry);
}

/**
 * The selection of `edited` as history keeps it, for `historyPush`. A table reads it
 * at once, since reading it later would keep the bytes of evicted chunks alive.
 */
export function selectionReader(edited: DocumentState): () => RecordedSelection {
  if (edited.table === undefined) return deferAnchorSelection(edited.pieceTable, edited.selection);
  const selection = recordSelection(edited, edited.selection);
  return () => selection;
}

/** Push `entry` as a new undo entry, trimming the stack and clearing redo. */
function pushEntry(state: DocumentState, entry: HistoryEntry): DocumentState {
  const { history } = state;
  return withState(state, {
    history: withUndoStack(history, pstackPush(history.undoStack, entry)),
  });
}

/** `derive`, called once on the first read and dropped then. */
function onFirstRead<T>(derive: () => T): () => T {
  let pending: (() => T) | undefined = derive;
  let value: T | undefined;
  return () => {
    if (pending !== undefined) {
      value = pending();
      pending = undefined;
    }
    return value!;
  };
}

/**
 * Add `changes` to the entry of the open group, or start that entry.
 *
 * The group collects its changes in a persistent stack, so an append costs
 * O(log n) and leaves the entries of earlier states as they were. The entry
 * builds its array only when read, which `endGroupEntry` does once at the end.
 */
function pushToGroup(
  state: DocumentState,
  group: HistoryGroup,
  changes: NonEmptyReadonlyArray<HistoryChange>,
  now: number,
  selectionBefore: () => RecordedSelection,
  selectionAfter: () => RecordedSelection,
): DocumentState {
  if (group.discarded) return state;
  const { history } = state;
  let collected = group.changes;
  for (const change of changes) collected = pstackPush(collected, change);
  const readChanges = onFirstRead(() => Object.freeze(pstackToArray(collected)));
  const readSelectionAfter = onFirstRead(selectionAfter);
  const makeEntry = (before: RecordedSelection): HistoryEntry =>
    Object.freeze({
      get changes() {
        return readChanges();
      },
      selectionBefore: before,
      get selectionAfter() {
        return readSelectionAfter();
      },
      timestamp: now,
      grouped: true,
    });

  let entry: HistoryEntry;
  let older = history.undoStack;
  if (group.changes === null) {
    // Nothing coalesces into the entry below any more (see `historyPush`).
    void pstackPeek(older)?.selectionAfter;
    entry = makeEntry(selectionBefore());
  } else {
    const [open, rest] = pstackPop(older!);
    older = rest;
    entry = makeEntry(open.selectionBefore);
    if (history.maxBytes !== undefined) extendEntrySize(entry, open, changes);
    extendEntrySummary(entry, open, changes);
  }
  const extended = { ...history, group: Object.freeze({ ...group, changes: collected }) };
  return withState(state, { history: withUndoStack(extended, pstackPush(older, entry)) });
}

// =============================================================================
// Change Application (used by historyUndo / historyRedo in history.ts)
// =============================================================================

/**
 * Reverse a history change at the same anchor. Turn inserts into deletes and
 * deletes into inserts. For replacements, swap the old and new content.
 */
export function invertChange(change: HistoryTextChange): HistoryTextChange {
  // Built field by field rather than with conditional spreads, which are slow
  // on this per-step path. Optional byte fields are set only when present.
  const { position, afterChunk } = change;
  switch (change.type) {
    case "insert":
    case "delete": {
      const inverted: {
        -readonly [K in keyof HistoryDeleteChange]: K extends "type"
          ? "insert" | "delete"
          : HistoryDeleteChange[K];
      } = {
        type: change.type === "insert" ? "delete" : "insert",
        position,
        afterChunk,
        text: change.text,
        byteLength: change.byteLength,
      };
      if (change.bytes !== undefined) inverted.bytes = change.bytes;
      return Object.freeze(inverted as HistoryTextChange);
    }
    case "replace": {
      const inverted: { -readonly [K in keyof HistoryReplaceChange]: HistoryReplaceChange[K] } = {
        type: "replace",
        position,
        afterChunk,
        text: change.oldText,
        byteLength: change.oldByteLength,
        oldText: change.text,
        oldByteLength: change.byteLength,
      };
      if (change.oldBytes !== undefined) inverted.bytes = change.oldBytes;
      if (change.bytes !== undefined) inverted.oldBytes = change.bytes;
      return Object.freeze(inverted);
    }
  }
}

/**
 * Thrown by applyChange when a history change resolves outside the document it
 * is replayed against. historyUndo and historyRedo catch it and drop the entry.
 */
export class StaleHistoryChangeError extends RangeError {
  override name = "StaleHistoryChangeError";
}

/**
 * Replay history through the same lazy structural pipeline as local edits.
 * The anchored position is resolved against the current chunk layout, and
 * inserted text gets the recorded placement key. Recorded raw bytes are
 * inserted as they are, so undo restores bytes that decoding altered.
 */
export function applyChange(state: DocumentState, change: HistoryTextChange): DocumentState {
  const position = residentOffset(state.pieceTable, change);
  // A position is recorded in the document the change applies to, so a valid
  // history always resolves inside it. Insert would append an out-of-range
  // position at the end and delete would remove other bytes, so refuse instead.
  // The recorded key must also fit, the rule checkpoint restore applies (see
  // `changeReplayFailure`). Inserted text is checked again when it goes in,
  // which throws a plain RangeError, so checking here drops the entry like an
  // out-of-range position does.
  const removed = removedLength(change, 1);
  const failure = changeReplayFailure(
    state.pieceTable,
    position,
    removed,
    insertedLength(change, 1),
    change.afterChunk,
  );
  if (failure !== null) {
    throw new StaleHistoryChangeError(
      `history ${change.type} at anchored position ${change.position} with placement key ` +
        `${change.afterChunk} resolves to [${position}, ${position + removed}), ` +
        (failure === "range"
          ? `outside the ${state.pieceTable.totalLength}-byte document`
          : failure === "key"
            ? "where the key no longer fits"
            : "which holds bytes under another key"),
    );
  }
  // Fields are listed outright, with undefined or false for absent bytes,
  // rather than spread in: this runs for every change undo and redo replay.
  const insertBytes =
    change.bytes !== undefined ? unwrapReadonlyUint8Array(change.bytes) : undefined;
  switch (change.type) {
    case "insert":
      return applyUntrackedEdit(
        state,
        {
          kind: "insert",
          position,
          insertText: change.text,
          insertBytes,
          placement: { kind: "checked", key: change.afterChunk },
        },
        state.revision + 1,
        true,
      );
    case "delete":
      return applyUntrackedEdit(
        state,
        {
          kind: "delete",
          position,
          deleteEnd: byteOffset(position + change.byteLength),
          deletedText: change.text,
          deletedTextInexact: change.bytes !== undefined,
        },
        state.revision + 1,
        true,
      );
    case "replace":
      return applyUntrackedEdit(
        state,
        {
          kind: "replace",
          position,
          deleteEnd: byteOffset(position + change.oldByteLength),
          deletedText: change.oldText,
          deletedTextInexact: change.oldBytes !== undefined,
          insertText: change.text,
          insertBytes,
          placement: { kind: "checked", key: change.afterChunk },
        },
        state.revision + 1,
        true,
      );
  }
}

export function applyInverseChange(state: DocumentState, change: HistoryTextChange): DocumentState {
  return applyChange(state, invertChange(change));
}

// =============================================================================
// Unified Edit Pipeline
// =============================================================================

/** The insert phase of an insert or replace. */
interface InsertFields {
  readonly insertText: string;
  /** Raw bytes to insert in place of `insertText` encoded as UTF-8. */
  readonly insertBytes?: Uint8Array | undefined;
  /** Placement key for the inserted text (see `InsertKey`). Defaults to the gap's key. */
  readonly placement?: InsertKey | undefined;
}

/** The delete phase of a delete or replace. */
interface DeleteFields {
  readonly deleteEnd: ByteOffset;
  readonly deletedText: string;
  /** The deleted bytes do not encode `deletedText`, so lines are re-read. */
  readonly deletedTextInexact?: boolean | undefined;
}

/**
 * An edit operation distinguished by `kind`. Each variant carries only the
 * fields needed for its delete and insert phases.
 */
export type StructuralEditOperation =
  | ({ readonly kind: "insert"; readonly position: ByteOffset } & InsertFields)
  | ({ readonly kind: "delete"; readonly position: ByteOffset } & DeleteFields)
  | ({
      readonly kind: "replace";
      readonly position: ByteOffset;
    } & DeleteFields &
      InsertFields);

/**
 * An edit `applyEdit` records in history. It reads the deleted text itself,
 * along with the bytes history may need (see `deletedRuns`). It inserts text
 * only, never raw bytes, so the history change records exactly what was
 * inserted, and it chooses the placement key itself.
 */
export type EditOperation = (
  | { readonly kind: "insert"; readonly position: ByteOffset; readonly insertText: string }
  | {
      readonly kind: "delete";
      readonly position: ByteOffset;
      readonly deleteEnd: ByteOffset;
    }
  | {
      readonly kind: "replace";
      readonly position: ByteOffset;
      readonly deleteEnd: ByteOffset;
      readonly insertText: string;
    }
) & {
  readonly timestamp?: number | undefined;
  readonly selection?: NonEmptyReadonlyArray<SelectionRange> | undefined;
};

/**
 * Apply the structural portion of an edit without history, metadata, selection,
 * or revision bookkeeping.
 *
 * Local edits and APPLY_REMOTE both use this path so piece-table mutation,
 * attention migration, CRLF boundary handling, and lazy line-index maintenance
 * cannot drift into separate implementations. `revision` is the revision that
 * owns the resulting dirty ranges. The caller commits it after composing any
 * additional structural edits.
 *
 * `replay` is true when undo or redo applies a recorded change. Only then can
 * an edge of the edit cut a character: the reducer checks that every live
 * edge, local or remote, is a code-point boundary, but a change recorded
 * before chunks loaded beside it can replay next to bytes that complete or
 * continue a character cut at its edge. The edit then joins or splits
 * characters across its edges, before or after it applies, and the fast line
 * update, which counts the edit's text apart from the text around it, would
 * miscount them. Without chunks, history replays into the document it was
 * recorded in, so only a chunked replay checks its edges. When an edge is not
 * a safe split (see `isSafeSplit`), before the edit or after it, the lines
 * around the edit are re-read instead (see `codePointWindow`). The edges after
 * the edit are read ahead of it (see `isSafeSplice`), so the fast update runs
 * only when it is kept. The check costs a few byte reads and a scan of the
 * inserted text's length, where re-reading costs the length of those lines,
 * which in a minified file can be the whole chunk.
 */
export function applyUntrackedEdit(
  state: DocumentState,
  op: StructuralEditOperation,
  revision: number,
  replay = false,
): DocumentState {
  const strategy = lazyStrategy(revision);
  let newState = state;

  const deleteContext =
    op.kind !== "insert"
      ? getDeleteBoundaryContext(newState, op.position, op.deleteEnd)
      : undefined;
  // Line updates read the edit's text. When that text is not the bytes being
  // deleted or inserted, re-read the affected lines from the piece table.
  const insertBytes = op.kind !== "delete" ? op.insertBytes : undefined;
  const deleteEnd = op.kind === "insert" ? op.position : op.deleteEnd;
  const chunkedReplay = replay && state.pieceTable.nextExpectedChunk > 0;
  const needsRebuild =
    insertBytes !== undefined ||
    (op.kind !== "insert" &&
      (op.deletedTextInexact === true ||
        shouldRebuildLineIndexForDelete(op.deletedText, deleteContext))) ||
    (chunkedReplay &&
      !(
        isSafeSplit(state.pieceTable, op.position) &&
        isSafeSplit(state.pieceTable, deleteEnd) &&
        isSafeSplice(
          state.pieceTable,
          op.position,
          deleteEnd,
          op.kind === "delete" ? "" : op.insertText,
        )
      ));

  if (op.kind !== "insert") {
    if (needsRebuild) {
      newState = pieceTableDelete(newState, op.position, op.deleteEnd);
    } else {
      const delLineIndex = strategy.delete(
        newState.lineIndex,
        op.position,
        op.deleteEnd,
        op.deletedText,
        deleteContext,
      );
      newState = pieceTableDelete(newState, op.position, op.deleteEnd);
      newState = withState(newState, { lineIndex: delLineIndex });
    }
  }

  const insertContent = insertBytes ?? (op.kind !== "delete" ? op.insertText : "");
  if (op.kind !== "delete" && insertContent.length > 0) {
    // Without a key from the caller, the text takes the gap's key.
    const result = pieceTableInsert(newState, op.position, insertContent, op.placement);
    newState = result.state;
    if (!needsRebuild) {
      const readText = pieceTableReader(newState.pieceTable);
      const insLineIndex = strategy.insert(
        newState.lineIndex,
        op.position,
        op.insertText,
        readText,
      );
      newState = withState(newState, { lineIndex: insLineIndex });
    }
  }

  if (needsRebuild) {
    const insertedLength =
      newState.pieceTable.totalLength - state.pieceTable.totalLength + (deleteEnd - op.position);
    const window = codePointWindow(newState.pieceTable, op.position, deleteEnd, insertedLength);
    return withState(newState, {
      lineIndex: repairLineIndexWindow(
        state.lineIndex,
        window.start,
        window.end,
        window.insertedLength,
        pieceTableReader(newState.pieceTable),
        revision,
      ),
    });
  }
  return newState;
}

/**
 * Apply a text edit through the unified pipeline:
 * 1. Delete phase (if deleteEnd specified)
 * 2. Insert phase (if insertText non-empty)
 * 3. Build history changes
 * 4. Push to history
 * 5. Mark dirty + increment revision
 *
 * `applyUnrecordedEdit` does the first three.
 */
export function applyEdit(state: DocumentState, op: EditOperation): DocumentState {
  // Keep the state invariant intact for JavaScript callers or forged actions that
  // bypass the typed action creators and dispatchValidated boundary.
  if (op.selection?.length === 0) {
    throw new TypeError("Edit selection ranges must be non-empty");
  }
  const nextRevision = state.revision + 1;
  const pieceTable = state.pieceTable;
  // The selection the edit comes from: the inline selection when given, else
  // the current one. Inline edit selections describe the pre-edit document,
  // so clamp to the original length, and each endpoint must be a UTF-8
  // code-point boundary there. A range that repeats the current one keeps its
  // placement keys (see `selectionRangesWithKeys`).
  const selectionBefore: SelectionState = op.selection
    ? selectionFromRanges(
        state.selection,
        selectionRangesWithKeys(
          pieceTable,
          state.selection,
          op.selection,
          (offset, endpoint, index) => {
            const position = validatePosition(offset, pieceTable.totalLength);
            if (!isUtf8Boundary(pieceTable, position)) {
              throw new RangeError(
                `edit selection[${index}].${endpoint} (${position}) must be a UTF-8 code-point boundary`,
              );
            }
            return position;
          },
        ),
      )
    : state.selection;
  const { state: edited, changes } = applyUnrecordedEdit(state, op, selectionBefore, nextRevision);
  // Timestamp-less hand-written actions remain deterministic. Normal callers use
  // DocumentActions, which captures wall-clock time before reduction.
  const newState = historyPush(
    edited,
    changes,
    op.timestamp ?? state.revision,
    // The first entry of a group restores the selection from when the group
    // opened, unless the edit says which selection it comes from.
    () =>
      (op.selection === undefined ? state.history.group?.selectionBefore : null) ??
      recordSelection(state, selectionBefore),
    // Redo restores the selection the edit left in the state, anchored in the
    // edited document like any other history selection.
    selectionReader(edited),
  );

  // Mark as dirty and increment revision
  return withState(newState, {
    revision: nextRevision,
    metadata: Object.freeze({
      ...state.metadata,
      isDirty: true,
    }),
  });
}

/** What an edit changed, before history records it. */
interface UnrecordedEdit {
  /** The edited document, with its selection moved past the edit. */
  readonly state: DocumentState;
  /** The changes in the order they apply, for one history entry. */
  readonly changes: NonEmptyReadonlyArray<HistoryChange>;
}

/**
 * Apply `op` and move `selectionBefore`, a selection of `state`, past it.
 * History, metadata, and the state's revision are left to the caller, which
 * commits the result as `revision`.
 */
function applyUnrecordedEdit(
  state: DocumentState,
  op: EditOperation,
  selectionBefore: SelectionState,
  revision: number,
): UnrecordedEdit {
  const pieceTable = state.pieceTable;
  // Split deleted text into runs that share a placement key, so undo gives
  // every byte back its key. Usually there is a single run.
  const runs = op.kind === "insert" ? [] : placementRuns(pieceTable, op.position, op.deleteEnd);
  // Inserted text takes the key of the text it replaces, or the key a cursor
  // at the insertion point holds, or the gap's key.
  const insertKey =
    runs.length > 0 ? runs[0]!.key : insertionKey(pieceTable, selectionBefore, op.position);
  // Deleted text as undo reinserts it. Decoding replaces malformed bytes with
  // U+FFFD, so the text can encode to different bytes than were deleted. Bytes
  // at the edge of an unloaded chunk are often an incomplete character. When
  // the text does not encode back to the deleted bytes, history keeps the
  // exact bytes, so undo restores the document byte for byte and every
  // recorded position stays valid. Runs are empty for an insert. A single run
  // is the whole deleted range.
  const deleted = deletedRuns(pieceTable, runs);
  const placement: InsertKey = { kind: "fitted", key: insertKey };
  // Name each field the structural edit takes rather than spreading `op`, so
  // a forged operation cannot pass raw bytes that history would not record.
  const { position } = op;
  let newState = applyUntrackedEdit(
    state,
    op.kind === "insert"
      ? { kind: "insert", position, insertText: op.insertText, placement }
      : op.kind === "delete"
        ? { kind: "delete", position, deleteEnd: op.deleteEnd, deletedText: deleted.text }
        : {
            kind: "replace",
            position,
            deleteEnd: op.deleteEnd,
            deletedText: deleted.text,
            insertText: op.insertText,
            placement,
          },
    revision,
  );

  // Reuse the insert length measured by the structural edit.
  const deletedLength = op.kind === "insert" ? 0 : op.deleteEnd - op.position;
  const insertedLength =
    newState.pieceTable.totalLength - state.pieceTable.totalLength + deletedLength;
  // Move the selection the edit comes from past the edit, so the state holds a
  // selection of the edited document. History records it as it was before.
  // An inline selection is always a new object, so keep the current one when
  // the result matches it: an edit that leaves the selection in place must
  // not fire 'selection-change'.
  const selectionAfter = keepSameSelection(
    newState.selection,
    moveSelectionPastEdit(
      newState.pieceTable,
      selectionBefore,
      op.position,
      op.position + deletedLength,
      insertedLength,
    ),
  );
  if (selectionAfter !== newState.selection) {
    newState = withState(newState, { selection: selectionAfter });
  }
  return {
    state: newState,
    changes: historyChanges(pieceTable, op, insertKey, runs, deleted.runs, insertedLength),
  };
}

/**
 * The history changes of `op`, in the order they apply. `runs` and `deletedRuns`
 * are the runs of bytes it removed from `pieceTable`, and `insertedLength` bytes
 * went in under `insertKey`.
 */
function historyChanges(
  pieceTable: PieceTableState,
  op: EditOperation,
  insertKey: FittedKey,
  runs: readonly KeyRun[],
  deletedRuns: readonly DeletedRun[],
  insertedLength: number,
): NonEmptyReadonlyArray<HistoryChange> {
  // History positions are anchored against the pre-edit document. Edits never
  // load or evict chunks, so the post-edit chunk layout resolves them the same way.
  const anchor = anchorAt(pieceTable, insertKey, op.position);
  // Each run except the first becomes its own delete, ordered right to left so
  // every position is valid when its change is applied. Undo applies them in
  // reverse, reinserting each run with its own key.
  const changes: HistoryChange[] = [];
  for (let i = runs.length - 1; i >= 1; i--) {
    const run = runs[i]!;
    const { text, length, bytes } = deletedRuns[i]!;
    changes.push(
      Object.freeze({
        type: "delete" as const,
        ...anchorAt(pieceTable, run.key, run.start),
        ...(bytes !== undefined && { bytes }),
        text,
        byteLength: byteLength(length),
      }),
    );
  }
  const first = deletedRuns[0] ?? { text: "", length: 0 };
  const firstBytes = first.bytes;
  // Built without object spread, as this runs on every edit. The exact bytes
  // are set only when the text does not encode them.
  const { position: anchoredPosition, afterChunk } = anchor;
  let change: HistoryChange;
  if (op.kind === "replace") {
    const replace: { -readonly [K in keyof HistoryReplaceChange]: HistoryReplaceChange[K] } = {
      type: "replace",
      position: anchoredPosition,
      afterChunk,
      text: op.insertText,
      byteLength: byteLength(insertedLength),
      oldText: first.text,
      oldByteLength: byteLength(first.length),
    };
    if (firstBytes !== undefined) replace.oldBytes = firstBytes;
    change = replace;
  } else if (op.kind === "insert") {
    change = {
      type: "insert",
      position: anchoredPosition,
      afterChunk,
      text: op.insertText,
      byteLength: byteLength(insertedLength),
    };
  } else {
    const deletion: { -readonly [K in keyof HistoryDeleteChange]: HistoryDeleteChange[K] } = {
      type: "delete",
      position: anchoredPosition,
      afterChunk,
      text: first.text,
      byteLength: byteLength(first.length),
    };
    if (firstBytes !== undefined) deletion.bytes = firstBytes;
    change = deletion;
  }
  changes.push(Object.freeze(change));
  return changes as unknown as NonEmptyReadonlyArray<HistoryChange>;
}

/** One edit of a batch, with its text as it goes into the document. */
export interface BatchEdit {
  readonly start: ByteOffset;
  readonly end: ByteOffset;
  readonly text: string;
}

/**
 * Apply `edits` as one step: one revision, and one history entry that no other
 * edit joins. Every offset refers to `state`. The edits must be in ascending
 * order, must not overlap, and must each change something.
 *
 * Large batches go through `applyEditsInOnePass` when it can take them. Others
 * are applied from the last to the first, so an edit leaves the offsets of those
 * still to come where they were. Both give the same document and history.
 */
export function applyEditBatch(
  state: DocumentState,
  edits: readonly BatchEdit[],
  timestamp: number | undefined,
): DocumentState {
  if (edits.length === 0) return state;
  const nextRevision = state.revision + 1;
  const { state: edited, changes } =
    (edits.length >= MIN_ONE_PASS_EDITS ? applyEditsInOnePass(state, edits) : null) ??
    applyEditsOneByOne(state, edits, nextRevision);
  const recorded = historyPush(
    edited,
    changes,
    timestamp ?? state.revision,
    () => state.history.group?.selectionBefore ?? recordSelection(state, state.selection),
    selectionReader(edited),
    true,
  );
  return withState(recorded, {
    revision: nextRevision,
    metadata: Object.freeze({ ...state.metadata, isDirty: true }),
  });
}

/** The edit operation of a batch edit. */
function editOperation({ start, end, text }: BatchEdit): EditOperation {
  if (start === end) return { kind: "insert", position: start, insertText: text };
  if (text.length === 0) return { kind: "delete", position: start, deleteEnd: end };
  return { kind: "replace", position: start, deleteEnd: end, insertText: text };
}

function applyEditsOneByOne(
  state: DocumentState,
  edits: readonly BatchEdit[],
  revision: number,
): UnrecordedEdit {
  let edited = state;
  const changes: HistoryChange[] = [];
  for (let i = edits.length - 1; i >= 0; i--) {
    const step = applyUnrecordedEdit(edited, editOperation(edits[i]!), edited.selection, revision);
    edited = step.state;
    for (const change of step.changes) changes.push(change);
  }
  return { state: edited, changes: changes as unknown as NonEmptyReadonlyArray<HistoryChange> };
}

/** Smaller batches gain nothing from `applyEditsInOnePass`. */
const MIN_ONE_PASS_EDITS = 8;

const LINE_BREAK = /[\r\n]/;

/**
 * Apply `edits` with one pass over the piece tree and one over the line index.
 * Returns null, for the caller to apply them one by one, unless all of these
 * hold:
 *
 * - There is no attention, whose points each edit would have to move.
 * - No edit starts where the one before it ends. The bytes on either side of an
 *   edit are then those of `state`, so its placement keys are too.
 * - No edit adds, removes, or splits a line break. A CR before an edit counts,
 *   as the edit can part it from an LF or bring one next to it.
 */
function applyEditsInOnePass(
  state: DocumentState,
  edits: readonly BatchEdit[],
): UnrecordedEdit | null {
  const { pieceTable, lineIndex, selection } = state;
  if (state.attention.attentions.size > 0) return null;
  if (pieceTable.root === null || lineIndex.root === null) return null;
  for (let i = 0; i < edits.length; i++) {
    const { start, text } = edits[i]!;
    if (i > 0 && start === edits[i - 1]!.end) return null;
    if (LINE_BREAK.test(text)) return null;
    if (start > 0 && getRawByte(pieceTable, byteOffset(start - 1)) === 0x0d) return null;
  }

  const tableEdits: PieceTableEdit[] = [];
  const lineChanges: LineLengthChange[] = [];
  const changes: NonEmptyReadonlyArray<HistoryChange>[] = [];
  let insertedTotal = 0;
  for (const edit of edits) {
    const { start, end, text } = edit;
    const runs = placementRuns(pieceTable, start, end);
    const deleted = deletedRuns(pieceTable, runs);
    if (LINE_BREAK.test(deleted.text)) return null;
    const key = runs.length > 0 ? runs[0]!.key : insertionKey(pieceTable, selection, start);
    const length = utf8ByteLength(text);
    insertedTotal += length;
    tableEdits.push({ start, end, length, key });
    lineChanges.push({
      position: start,
      byteDelta: length - (end - start),
      charDelta: text.length - deleted.text.length,
    });
    changes.push(historyChanges(pieceTable, editOperation(edit), key, runs, deleted.runs, length));
  }
  const inserted = new Uint8Array(insertedTotal);
  let written = 0;
  for (const { text } of edits)
    written += textEncoder.encodeInto(text, inserted.subarray(written)).written;

  const nextTable = pieceTableApplyEdits(pieceTable, tableEdits, inserted);
  return {
    state: withState(state, {
      pieceTable: nextTable,
      lineIndex: changeLineLengthsLazy(lineIndex, lineChanges),
      selection: keepSameSelection(
        selection,
        moveSelectionPastEdits(nextTable, selection, tableEdits),
      ),
    }),
    changes: changes.reverse().flat() as unknown as NonEmptyReadonlyArray<HistoryChange>,
  };
}
