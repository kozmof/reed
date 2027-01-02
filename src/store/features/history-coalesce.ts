/** Combine consecutive typing or deletion without materializing the entire history entry. */
import { byteLength } from "../../types/branded.js";
import type { HistoryChange, HistoryEntry, HistoryTextChange } from "../../types/state.js";
import { coalescedTails, isTextChange, lastHistoryChange } from "./history-entry.js";

/**
 * Each insertion was encoded separately. Joining two lone surrogates must preserve
 * the two U+FFFD characters already stored in the document. Check the incoming
 * text first so ordinary typing never needs to scan the accumulated string.
 */
function joinInserts(left: string, right: string): string {
  if (/^[\uDC00-\uDFFF]/.test(right) && /[\uD800-\uDBFF]$/.test(left)) {
    return left.slice(0, -1) + "\uFFFD\uFFFD" + right.slice(1);
  }
  return left + right;
}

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
  // An edit can switch from wall-clock time to a revision or arrive out of order.
  const elapsed = now - entry.timestamp;
  if (entry.grouped || elapsed < 0 || elapsed > timeout) return null;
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
    text:
      incoming.type === "insert"
        ? joinInserts(last.text, incoming.text)
        : backspace
          ? incoming.text + last.text
          : last.text + incoming.text,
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
