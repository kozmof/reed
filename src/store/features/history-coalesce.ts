/** Combine consecutive typing or deletion without materializing the entire history entry. */
import { byteLength } from "../../types/branded.js";
import type { HistoryChange, HistoryEntry, HistoryTextChange } from "../../types/state.js";
import { coalescedTails, isTextChange, lastHistoryChange } from "./history-entry.js";

/**
 * Only contiguous edits with the same placement key merge. Their anchored
 * positions have the same distance as their resident offsets, even if a
 * chunk loaded between edits. Raw bytes must stay separate for exact undo.
 */
export function coalesceEntry(
  entry: HistoryEntry,
  incoming: HistoryChange,
  timeout: number,
  now: number,
  readSelectionAfter: () => HistoryEntry["selectionAfter"],
): HistoryEntry | null {
  if (entry.grouped || now - entry.timestamp > timeout) return null;
  const last = lastHistoryChange(entry);
  if (!last || !isTextChange(last) || !isTextChange(incoming)) return null;
  if (last.type !== incoming.type || incoming.type === "replace") return null;
  if (
    last.bytes !== undefined ||
    incoming.bytes !== undefined ||
    last.afterChunk !== incoming.afterChunk
  ) {
    return null;
  }

  // Backspace prepends the deleted text. Forward delete and typing append it.
  const backspace =
    incoming.type === "delete" && incoming.position + incoming.byteLength === last.position;
  if (incoming.type === "insert") {
    if (incoming.position !== last.position + last.byteLength) return null;
  } else if (!backspace && incoming.position !== last.position) return null;

  const merged: HistoryTextChange = Object.freeze({
    type: incoming.type,
    position: backspace ? incoming.position : last.position,
    afterChunk: last.afterChunk,
    text: backspace ? incoming.text + last.text : last.text + incoming.text,
    byteLength: byteLength(last.byteLength + incoming.byteLength),
  });
  const base = coalescedTails.get(entry)?.base ?? entry.changes;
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
    selectionBefore: entry.selectionBefore,
    get selectionAfter() {
      return readSelectionAfter();
    },
    timestamp: now,
  });
  coalescedTails.set(mergedEntry, { base, tail: merged });
  return mergedEntry;
}
