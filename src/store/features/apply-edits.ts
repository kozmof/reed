import type { DocumentAction } from "../../types/actions.js";
import type { ByteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import type { ReconcilableDocumentStore } from "../../types/store.js";
import { DocumentActions } from "./actions.js";
import { withTransaction } from "./store.js";

/** Replace the bytes `[start, end)` with `text`. Equal offsets insert. */
export interface TextEdit {
  readonly start: ByteOffset;
  readonly end: ByteOffset;
  readonly text: string;
}

function toAction({ start, end, text }: TextEdit): DocumentAction | null {
  if (start === end) return text.length === 0 ? null : DocumentActions.insert(start, text);
  if (text.length === 0) return DocumentActions.delete(start, end);
  return DocumentActions.replace(start, end, text);
}

/**
 * Apply several text edits as one undo entry.
 *
 * Every offset refers to the document before any of the edits. Pass the edits
 * in ascending order. They may touch but not overlap, and edits that insert at
 * the same offset keep their order.
 *
 * The edits run in a transaction with `groupHistory`: listeners are notified
 * once, and a failing edit rolls all of them back. Inside an open group they
 * join it. A store with events emits one `content-change` for each edit, from
 * the last edit to the first.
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
  const length = store.getSnapshot().pieceTable.totalLength;
  const actions: DocumentAction[] = [];
  let previousEnd = 0;
  edits.forEach((edit, i) => {
    const { start, end, text } = edit;
    if (typeof text !== "string") throw new TypeError(`edits[${i}].text must be a string`);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > length) {
      throw new RangeError(
        `edits[${i}] [${start}, ${end}) must lie inside the ${length}-byte document`,
      );
    }
    if (start > end) throw new RangeError(`edits[${i}] ends at ${end}, before its start ${start}`);
    if (start < previousEnd) {
      throw new RangeError(
        `edits[${i}] starts at ${start}, before edits[${i - 1}] ends at ${previousEnd}: ` +
          `edits must be in ascending order and must not overlap`,
      );
    }
    previousEnd = end;
    const action = toAction(edit);
    if (action !== null) actions.push(action);
  });
  if (actions.length === 0) return store.getSnapshot();
  withTransaction(
    store,
    () => {
      // Last edit first, so each edit leaves the offsets of the ones still to
      // come where they were.
      for (let i = actions.length - 1; i >= 0; i--) store.dispatch(actions[i]!);
    },
    { groupHistory: true },
  );
  return store.getSnapshot();
}
