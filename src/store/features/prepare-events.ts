/** Derive ordered event payloads from a committed document transition. */
import type { DocumentState } from "../../types/state.js";
import { isTextEditAction, type DocumentAction } from "../../types/actions.js";
import {
  createContentChangeEvent,
  createSelectionChangeEvent,
  createTableChangeEvent,
  createHistoryChangeEvent,
  createHistoryDropEvent,
  createAttentionChangeEvent,
  createDirtyChangeEvent,
  createSaveEvent,
  diffChangedAttentionIds,
  getAffectedRanges,
  type EventOrigin,
  type DocumentEventMap,
  type StoreEventMap,
  type StoreEventEmitter,
} from "./events.js";
import { getRedoCount, getUndoCount } from "./history.js";
import type { DocumentTransition } from "./reducer.js";
import { changesTable, tableAffectedRanges, tableChanges } from "./table-events.js";

/**
 * Prepare appropriate events based on action type and state changes.
 *
 * Event payloads are derived immediately after dispatch rather than while a
 * transaction is being committed. The buffered functions only emit already
 * constructed events, so event derivation cannot turn a successful commit
 * into an apparent failure.
 */
export function prepareEventsForAction(
  emit: StoreEventEmitter["emit"],
  action: DocumentAction,
  prevState: DocumentState,
  { state: nextState, historyDropped, appliedTableEdits }: DocumentTransition,
  originId: number,
  transactionId: number | null,
): Array<() => void> {
  // Every event shares one origin. `prepare` records each event's type in
  // `types` as it builds the event, so the list cannot disagree with the
  // events. The origin is frozen shallowly here and `types` once every event
  // is prepared, before any of them is delivered.
  const types: Array<keyof DocumentEventMap> = [];
  const origin: EventOrigin = Object.freeze({ id: originId, action, types, transactionId });

  const events: Array<() => void> = [];
  function prepare<K extends keyof StoreEventMap>(type: K, event: StoreEventMap[K]): void {
    types.push(type);
    events.push(() => emit(type, event));
  }

  // Content change events for local text edits and remote content updates.
  // A table operation can change the record alone, when no row is loaded.
  if (
    isTextEditAction(action) ||
    action.type === "APPLY_REMOTE" ||
    (action.type === "APPLY_TABLE_CHANGES" &&
      prevState.pieceTable.root !== nextState.pieceTable.root)
  ) {
    prepare(
      "content-change",
      createContentChangeEvent(
        action,
        prevState,
        nextState,
        appliedTableEdits === undefined
          ? getAffectedRanges(action, prevState, nextState)
          : tableAffectedRanges(appliedTableEdits, nextState),
        origin,
      ),
    );
  }

  // Table change events: the same changes by the names of rows and columns, and
  // those of undo and redo. An undo that only dropped entries changed no table.
  if (changesTable(action, prevState, nextState)) {
    prepare(
      "table-change",
      createTableChangeEvent(
        () => appliedTableEdits ?? tableChanges(action, prevState, nextState),
        action.type === "APPLY_REMOTE",
        prevState,
        nextState,
        origin,
      ),
    );
  }

  // Selection change events: every action that moves the selection, such as
  // SET_SELECTION, an edit moving it past the edited text, undo and redo
  // restoring it, a chunk load shifting it, or an eviction collapsing it.
  // Selections are immutable and an action that leaves the selection in
  // place keeps the same object (SET_SELECTION with the current ranges
  // included), so the reference check is O(1).
  if (prevState.selection !== nextState.selection) {
    prepare("selection-change", createSelectionChangeEvent(prevState, nextState, origin));
  }

  // History events. UNDO and REDO that apply an entry change history; an
  // action that discards entries without undoing or redoing them drops it
  // (see `DocumentTransition`): an eviction, an UNDO or REDO that meets an
  // entry that no longer replays, APPLY_REMOTE, HISTORY_CLEAR, and an edit
  // past a history limit. The piece
  // table cannot tell a dropped entry apart from replaying one that changes
  // no bytes, so the reducer's transition says which it was.
  if (historyDropped !== null) {
    prepare("history-drop", createHistoryDropEvent(prevState, nextState, historyDropped, origin));
  }
  // In a table, one step can drop entries and then replay the next, which it moves to
  // the other stack.
  const isStep = action.type === "UNDO" || action.type === "REDO";
  const countOther = action.type === "UNDO" ? getRedoCount : getUndoCount;
  if (isStep && (historyDropped === null || countOther(nextState) > countOther(prevState))) {
    prepare(
      "history-change",
      createHistoryChangeEvent(
        action.type === "UNDO" ? "undo" : "redo",
        prevState,
        nextState,
        origin,
      ),
    );
  }

  // Emit attention-change when CREATE_ATTENTION, DELETE_ATTENTION, or a
  // content edit changes the attention layer. Structural sharing makes the
  // reference check O(1).
  if (prevState.attention !== nextState.attention) {
    prepare(
      "attention-change",
      createAttentionChangeEvent(
        prevState,
        nextState,
        diffChangedAttentionIds(prevState, nextState),
        origin,
      ),
    );
  }

  // Emit save only for MARK_SAVED. The event records the caller reporting a
  // successful save. Reed does not write the document itself.
  if (action.type === "MARK_SAVED") {
    prepare("save", createSaveEvent(nextState, origin));
  }

  // Dirty state change events. Ordered after 'save' so a listener reacting to
  // 'dirty-change' already sees the save that caused it.
  if (prevState.metadata.isDirty !== nextState.metadata.isDirty) {
    prepare("dirty-change", createDirtyChangeEvent(nextState.metadata.isDirty, nextState, origin));
  }

  Object.freeze(types);
  return events;
}
