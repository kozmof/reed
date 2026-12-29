import type { TextEdit } from "../../types/actions.js";
import type { DocumentState } from "../../types/state.js";
import type { ReconcilableDocumentStore } from "../../types/store.js";
import { DocumentActions } from "./actions.js";

/**
 * Apply several text edits as one undo entry.
 *
 * Every offset refers to the document before any of the edits. Pass the edits
 * in ascending order. They may touch but not overlap, and edits that insert at
 * the same offset keep their order.
 *
 * The edits are one `APPLY_EDITS` action, so listeners are notified once, a
 * failing edit applies none of them, and a store with events emits one
 * `content-change` with a range for each edit. Inside a transaction with
 * `groupHistory` they join its undo entry.
 *
 * @throws RangeError when the edits overlap, are out of order, or reach outside
 *   the document, or when an offset is not a UTF-8 code-point boundary
 *
 * @example
 * ```ts
 * store.applyEdits(doc, [
 *   { start: byteOffset(0), end: byteOffset(0), text: "// " },
 *   { start: byteOffset(12), end: byteOffset(15), text: "let" },
 * ]);
 * ```
 */
export function applyEdits(
  store: ReconcilableDocumentStore,
  edits: readonly TextEdit[],
): DocumentState {
  store.dispatch(DocumentActions.applyEdits(edits));
  return store.getSnapshot();
}
