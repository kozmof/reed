import { byteOffset } from "../../types/branded.js";
import type { ReconcilableDocumentStore } from "../../types/store.js";
import { knownChunkCount } from "../core/chunk-layout.js";
import { getBytes } from "../core/piece-table.js";
import { DocumentActions } from "./actions.js";

// Two writes to the same destination could finish in reverse order.
const saving = new WeakSet<ReconcilableDocumentStore>();

/**
 * Write a complete plain-text snapshot, preserving a leading byte order mark.
 * The writer must finish persisting the text before it resolves.
 *
 * Returns whether the store is clean after reporting success. If the piece
 * table changed or a transaction is open when the write finishes, returns
 * false without updating save metadata.
 * Selection changes and line reconciliation alone do not invalidate the save.
 *
 * Rejects before calling the writer for tables, incomplete or unknown layouts,
 * invalid UTF-8, open transactions and overlapping saves on the same store.
 * Writer failures propagate without dispatching MARK_SAVED.
 *
 * @complexity O(n) time and space for the snapshot, plus the writer
 */
export async function saveText(
  store: ReconcilableDocumentStore,
  write: (text: string) => void | Promise<void>,
): Promise<boolean> {
  if (store.isInTransaction()) throw new Error("saveText: close the open transaction first");
  if (saving.has(store)) throw new Error("saveText: a save is already in progress");
  const { pieceTable, table } = store.getSnapshot();
  if (table !== undefined) throw new TypeError("saveText: use exportTable for a table");
  if (pieceTable.chunked && knownChunkCount(pieceTable) !== pieceTable.chunkMap.size) {
    throw new RangeError("saveText: declare a complete layout and load every chunk before saving");
  }

  saving.add(store);
  try {
    const bytes = getBytes(pieceTable, byteOffset(0), byteOffset(pieceTable.totalLength));
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    await write(text);
    if (store.isInTransaction() || store.getSnapshot().pieceTable !== pieceTable) return false;
    return !store.dispatch(DocumentActions.markSaved()).metadata.isDirty;
  } finally {
    saving.delete(store);
  }
}
