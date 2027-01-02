/**
 * Document action types for the Reed document editor.
 * Serializable actions describe document mutations for debugging, replay,
 * and collaboration.
 */

import type { SelectionRange, ChunkMetadata } from "./state.js";
import type {
  ByteOffset,
  ByteLength,
  ChunkIndex,
  ReadonlyUint8Array,
  AttentionID,
} from "./branded.js";
import { isValidChunkIndex } from "./branded.js";
import type { NonEmptyReadonlyArray } from "./utils.js";
import type { ColumnRef, RowRange, RowRef, TableEdit } from "./table.js";
import { strEnum } from "./str-enum.js";
import { isUint8Array } from "../store/core/runtime-readonly.js";

// =============================================================================
// Text Editing Actions
// =============================================================================

/**
 * Insert text at a position.
 */
export interface InsertAction {
  readonly type: "INSERT";
  /** Start position to insert at (0-based byte offset) */
  readonly start: ByteOffset;
  /** Text to insert */
  readonly text: string;
  /** Action creators supply wall-clock time. When omitted, history uses the current revision. */
  readonly timestamp?: number;
  /**
   * Selection before the edit. Defaults to the current selection. The edit
   * moves the selection with the text, and undo restores its original position.
   * Pass it here to set the pre-edit selection in the same dispatch.
   */
  readonly selection?: NonEmptyReadonlyArray<SelectionRange>;
}

/**
 * Delete a range of text.
 */
export interface DeleteAction {
  readonly type: "DELETE";
  /** Start position of deletion (inclusive, byte offset) */
  readonly start: ByteOffset;
  /** End position of deletion (exclusive, byte offset) */
  readonly end: ByteOffset;
  /** Action creators supply wall-clock time. When omitted, history uses the current revision. */
  readonly timestamp?: number;
  /**
   * Selection before the edit. Defaults to the current selection. The edit
   * moves the selection with the text, and undo restores its original position.
   * Pass it here to set the pre-edit selection in the same dispatch.
   */
  readonly selection?: NonEmptyReadonlyArray<SelectionRange>;
}

/**
 * Replace a range of text with new text.
 */
export interface ReplaceAction {
  readonly type: "REPLACE";
  /** Start position of replacement (inclusive, byte offset) */
  readonly start: ByteOffset;
  /** End position of replacement (exclusive, byte offset) */
  readonly end: ByteOffset;
  /** New text to insert */
  readonly text: string;
  /** Action creators supply wall-clock time. When omitted, history uses the current revision. */
  readonly timestamp?: number;
  /**
   * Selection before the edit. Defaults to the current selection. The edit
   * moves the selection with the text, and undo restores its original position.
   * Pass it here to set the pre-edit selection in the same dispatch.
   */
  readonly selection?: NonEmptyReadonlyArray<SelectionRange>;
}

/** Replace the bytes `[start, end)` with `text`. Equal offsets insert. */
export interface TextEdit {
  readonly start: ByteOffset;
  readonly end: ByteOffset;
  readonly text: string;
}

/**
 * Change the rows, columns and cells of a table as one change: one revision and one
 * history entry. Only a store with `table` takes it, and its `table` functions
 * dispatch it, so you rarely create one yourself.
 *
 * Each change applies to the table that those before it left. A change that names
 * something that is not in the text throws a RangeError, and nothing is changed.
 */
export interface ApplyTableChangesAction {
  readonly type: "APPLY_TABLE_CHANGES";
  readonly changes: readonly TableEdit[];
  /** Action creators supply wall-clock time. When omitted, history uses the current revision. */
  readonly timestamp?: number;
}

/**
 * Apply several text edits as one change: one revision, one history entry, and
 * one `content-change`.
 */
export interface ApplyEditsAction {
  readonly type: "APPLY_EDITS";
  /**
   * The edits in ascending order. Every offset refers to the document before
   * any of them. They may touch but not overlap, and edits that insert at the
   * same offset keep their order. Offsets outside the document are an error,
   * where INSERT, DELETE, and REPLACE clamp them.
   */
  readonly edits: readonly TextEdit[];
  /** Action creators supply wall-clock time. When omitted, history uses the current revision. */
  readonly timestamp?: number;
}

// =============================================================================
// Selection Actions
// =============================================================================

/**
 * Set the selection state.
 */
export interface SetSelectionAction {
  readonly type: "SET_SELECTION";
  /** New selection ranges */
  readonly ranges: NonEmptyReadonlyArray<SelectionRange>;
}

// =============================================================================
// History Actions
// =============================================================================

/**
 * Undo the last change.
 */
export interface UndoAction {
  readonly type: "UNDO";
}

/**
 * Redo a previously undone change.
 */
export interface RedoAction {
  readonly type: "REDO";
}

/**
 * Clear all history (both undo and redo stacks).
 */
export interface HistoryClearAction {
  readonly type: "HISTORY_CLEAR";
}

/**
 * Record that the document has been persisted successfully.
 *
 * Reed never performs I/O. The caller writes the bytes wherever they belong and
 * dispatches this after the write succeeds to clear `isDirty` and stamp
 * `lastSaved`. The event records the caller's report of a successful save.
 * Reed does not verify durable storage.
 */
export interface MarkSavedAction {
  readonly type: "MARK_SAVED";
  /** Save time in epoch milliseconds, captured when the action is created. */
  readonly timestamp: number;
}

// =============================================================================
// Collaboration Actions
// =============================================================================

/**
 * Remote change from collaboration, such as Yjs.
 * Narrow on `type` to require `text` for inserts or `length` for deletes.
 */
export type RemoteChange =
  | { readonly type: "insert"; readonly start: ByteOffset; readonly text: string }
  | { readonly type: "delete"; readonly start: ByteOffset; readonly length: ByteLength };

/**
 * Apply remote changes from collaboration. Effective changes clear local undo
 * and redo history because stored offsets are not rebased.
 */
export interface ApplyRemoteAction {
  readonly type: "APPLY_REMOTE";
  /** Remote changes to apply */
  readonly changes: readonly RemoteChange[];
}

// =============================================================================
// Attention Actions
// =============================================================================

/**
 * Create an attention spanning [start, end) and add it to the layer.
 * Supply document byte offsets. The reducer clamps them to document bounds and
 * anchors them to pieces in the current tree. Actions use offsets so callers do
 * not need piece identities. An empty tree cannot anchor a span and is a no-op.
 *
 * The minted `AttentionID` is deterministic (`a{attention.nextID}` of the
 * pre-dispatch state). Read it from the post-dispatch snapshot's attention layer.
 */
export interface CreateAttentionAction {
  readonly type: "CREATE_ATTENTION";
  /** Start of the span (inclusive, byte offset) */
  readonly start: ByteOffset;
  /** End of the span (exclusive, byte offset) */
  readonly end: ByteOffset;
}

/**
 * Remove an attention from the layer. No-op if the ID is unknown.
 */
export interface DeleteAttentionAction {
  readonly type: "DELETE_ATTENTION";
  /** ID of the attention to remove */
  readonly id: AttentionID;
}

// =============================================================================
// Chunk Management Actions (for large files)
// =============================================================================

/**
 * Load a chunk of data for large files.
 *
 * The store refuses a chunk that is empty or whose length contradicts the
 * declared file geometry, and any chunk when it is not in chunked mode. The
 * state then stays the same, and the store's `logger` receives a warning. To
 * detect a refused load without a logger, check that
 * `pieceTable.chunkMap.has(chunkIndex)` is true after dispatch.
 */
export interface LoadChunkAction {
  readonly type: "LOAD_CHUNK";
  /** Index of the chunk */
  readonly chunkIndex: ChunkIndex;
  /** Read-only chunk data. Do not mutate the buffer after dispatch. */
  readonly data: ReadonlyUint8Array;
}

/** One entry in a batched chunk load. */
export interface ChunkLoad {
  readonly chunkIndex: ChunkIndex;
  readonly data: ReadonlyUint8Array;
}

/**
 * Load multiple chunks in one reducer transition. Only the first occurrence
 * of each missing chunk is considered. If the store refuses any of those
 * chunks (see {@link LoadChunkAction}), it refuses the whole action.
 */
export interface LoadChunksAction {
  readonly type: "LOAD_CHUNKS";
  readonly chunks: readonly ChunkLoad[];
}

/**
 * Evict a chunk from the in-memory document, freeing its pieces and backing bytes.
 *
 * ### Eviction contract
 *
 * After a successful `EVICT_CHUNK`, the chunk's pieces and bytes are removed from
 * the current in-memory document. Offsets after the removed range shift left by the
 * chunk's byte length. Loading the chunk again reinserts it in chunk-index order.
 *
 * Safe operations after eviction:
 * - Reading and editing the remaining resident document.
 * - Structural queries that include pre-declared metadata for unloaded chunks.
 * - Loading the chunk again via `LOAD_CHUNK` to restore text access.
 *
 * EVICT_CHUNK leaves the state unchanged when the chunk is not loaded, has
 * edits inside or touching it, has attention anchored inside it, or has undo
 * or redo history pointing inside it and the history eviction policy keeps it
 * (see `HistoryEvictionPolicy`). Under the default `"pin-bounded"` policy, a
 * plain EVICT_CHUNK is refused while history points inside the chunk, even
 * after the edit there was undone, since redo history still points there. Set
 * `overLimit` to evict it anyway and discard that history. Check the outcome
 * with `store.didEvict`.
 *
 * What callers must do before evicting:
 * - Ensure no in-progress edit (open transaction) spans the chunk's byte range.
 * - Persist unsaved chunk changes before eviction. Eviction does not write
 *   to a backing store.
 * - Use `ChunkManager.setActiveChunks()` (from `createChunkManager`) to pin chunks
 *   that must remain resident rather than evicting them manually.
 */
export interface EvictChunkAction {
  readonly type: "EVICT_CHUNK";
  /** Index of the chunk to evict */
  readonly chunkIndex: ChunkIndex;
  /**
   * True when the caller is over its limit of loaded chunks and has nothing
   * else to evict. Under the `"pin-bounded"` history eviction policy, history
   * pointing inside the chunk is then discarded instead of refusing the
   * eviction (see `HistoryEvictionPolicy`). Other policies ignore it.
   */
  readonly overLimit?: boolean;
}

/**
 * Evict chunks until at most `maxLoaded` stay loaded, and at most
 * `maxLoadedBytes` of them when that is given, choosing among
 * `chunkIndices` in one reducer transition. ChunkManager sends this to stay
 * within `maxLoadedChunks` and `maxLoadedBytes`, with its unpinned chunks least
 * recently used first.
 *
 * Each eviction follows the EVICT_CHUNK contract (see {@link EvictChunkAction}).
 * Candidates that edits or attention keep are skipped. Among the rest, every
 * candidate whose eviction discards no undo or redo history goes first, in the
 * order given. Only if more must go does the history eviction policy decide
 * (see `HistoryEvictionPolicy`): `"pin"` evicts no more, `"drop"` evicts in
 * the order given, and `"pin-bounded"` evicts the candidate that discards the
 * fewest history entries each time, ties going to the earlier candidate.
 * Eviction stops as soon as every limit is met, so it may leave candidates
 * loaded.
 */
export interface EvictChunksAction {
  readonly type: "EVICT_CHUNKS";
  /** Chunks that may be evicted, in the order to try them */
  readonly chunkIndices: readonly ChunkIndex[];
  /** Most chunks to leave loaded */
  readonly maxLoaded: number;
  /**
   * Most bytes of loaded chunks to leave. Counts each chunk at the length it was
   * loaded with, and not text typed or pasted since, which eviction cannot free.
   * Omit it to limit only the number of chunks.
   */
  readonly maxLoadedBytes?: number;
}

/**
 * Pre-declare metadata for one or more chunks before their content is loaded.
 * This lets the line index answer line-count queries for unloaded ranges.
 * Leaves `state.revision` unchanged and emits no content-change event.
 *
 * Lengths can vary. Once every chunk from 0 is declared and the lengths add up to
 * `totalFileSize`, the document has a declared layout and knows its chunk count.
 * Use `planFixedChunks` for a file cut into chunks of one size.
 *
 * A declaration that does not fit leaves the state unchanged, and the store warns
 * through its `logger`.
 */
export interface DeclareChunkMetadataAction {
  readonly type: "DECLARE_CHUNK_METADATA";
  /**
   * Metadata entries, one per chunk. Declaring a chunk again with the same
   * values does nothing, and with a line count it lacked adds the count.
   */
  readonly metadata: readonly ChunkMetadata[];
  /**
   * How many columns the file has. A store with `table` requires it, together with
   * every chunk and its line count. An empty file has no chunks and 0 columns. Other
   * stores ignore it.
   */
  readonly columns?: number;
}

// =============================================================================
// Union Type
// =============================================================================

/**
 * All possible document actions.
 * This union type ensures type safety when dispatching actions.
 */
export type DocumentAction =
  | InsertAction
  | DeleteAction
  | ReplaceAction
  | ApplyEditsAction
  | ApplyTableChangesAction
  | SetSelectionAction
  | UndoAction
  | RedoAction
  | HistoryClearAction
  | MarkSavedAction
  | ApplyRemoteAction
  | CreateAttentionAction
  | DeleteAttentionAction
  | LoadChunkAction
  | LoadChunksAction
  | EvictChunkAction
  | EvictChunksAction
  | DeclareChunkMetadataAction;

/**
 * Single source of truth for all valid action type strings.
 * `DocumentActionType` is derived from this object's keys.
 * Adding a key expands `DocumentActionType`. Add matching cases to
 * `isDocumentAction` and `validateAction` to satisfy their never-typed
 * exhaustiveness checks.
 */
export const DocumentActionTypes = strEnum([
  "INSERT",
  "DELETE",
  "REPLACE",
  "APPLY_EDITS",
  "APPLY_TABLE_CHANGES",
  "SET_SELECTION",
  "UNDO",
  "REDO",
  "HISTORY_CLEAR",
  "MARK_SAVED",
  "APPLY_REMOTE",
  "CREATE_ATTENTION",
  "DELETE_ATTENTION",
  "LOAD_CHUNK",
  "LOAD_CHUNKS",
  "EVICT_CHUNK",
  "EVICT_CHUNKS",
  "DECLARE_CHUNK_METADATA",
]);

/** Union of all valid action type strings, derived from DocumentActionTypes. */
export type DocumentActionType = keyof typeof DocumentActionTypes;

/**
 * The subset of actions that can produce a content-change event.
 * ContentChangeEvent.action is narrowed to this type so listeners
 * never receive a non-content action in that payload.
 */
export type ContentChangeAction =
  | InsertAction
  | DeleteAction
  | ReplaceAction
  | ApplyEditsAction
  | ApplyTableChangesAction
  | ApplyRemoteAction;

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isRowRef(value: unknown): value is RowRef {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (typeof value[0] === "string" || isNonNegativeInteger(value[0])) &&
    isNonNegativeInteger(value[1])
  );
}

function isColumnRef(value: unknown): value is ColumnRef {
  return isNonNegativeInteger(value) || (isRowRef(value) && typeof value[0] === "string");
}

function isListOf(value: unknown, is: (item: unknown) => boolean): value is readonly unknown[] {
  if (!Array.isArray(value)) return false;
  // Array.every skips holes, but the reducer reads each index.
  for (let i = 0; i < value.length; i++) if (!is(value[i])) return false;
  return true;
}
const isString = (value: unknown): boolean => typeof value === "string";
const isPositiveInteger = (value: unknown): boolean => isNonNegativeInteger(value) && value > 0;

/** Whether `value` has the shape of a table change. The reducer checks what it names. */
function isTableEdit(value: unknown): value is TableEdit {
  if (typeof value !== "object" || value === null) return false;
  const change = value as { readonly [K in string]: unknown };
  switch (change.type) {
    case "row-insert":
      return (
        isString(change.id) &&
        (change.anchor === null || isRowRef(change.anchor)) &&
        (change.side === "before" || change.side === "after") &&
        isInteger(change.afterChunk) &&
        isListOf(change.columns, isColumnRef) &&
        isListOf(change.rows, change.columns.length === 0 ? (text) => text === "" : isString)
      );
    case "row-delete":
      return (
        isString(change.id) &&
        isListOf(change.rows, (range) => {
          const { first, count } = (range ?? {}) as Partial<RowRange>;
          return isRowRef(first) && isPositiveInteger(count);
        })
      );
    case "column-insert":
      return (
        isString(change.id) &&
        (change.before === null || isColumnRef(change.before)) &&
        isPositiveInteger(change.count) &&
        (change.value === undefined || isString(change.value))
      );
    case "column-delete":
      return isString(change.id) && isListOf(change.columns, isColumnRef);
    case "cell-set":
      return isRowRef(change.row) && isColumnRef(change.column) && isString(change.value);
    default:
      return false;
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return isInteger(value) && value >= 0;
}

function isValidEditPosition(value: unknown): value is number {
  // Allow out-of-bounds local edit positions because the reducer clamps them.
  // They still must be integral and finite so branded offset construction is safe.
  return isInteger(value);
}

function isValidTimestamp(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

/**
 * An optional chunk placement key: absent, or a safe integer no lower than -1
 * (the key before every chunk), as checkpoints require. A well-formed key that
 * does not fit its offset is the reducer's to drop.
 */
function isOptionalPlacementKey(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= -1);
}

function isSelectionRange(value: unknown): value is SelectionRange {
  if (typeof value !== "object" || value === null) return false;
  const range = value as Partial<SelectionRange>;
  return (
    isNonNegativeInteger(range.anchor) &&
    isNonNegativeInteger(range.head) &&
    isOptionalPlacementKey(range.anchorAfterChunk) &&
    isOptionalPlacementKey(range.headAfterChunk)
  );
}

function isSelectionRangeArray(value: unknown): value is readonly SelectionRange[] {
  return Array.isArray(value) && value.length > 0 && isListOf(value, isSelectionRange);
}

function isOptionalSelection(value: unknown): value is readonly SelectionRange[] | undefined {
  return value === undefined || isSelectionRangeArray(value);
}

/**
 * The first reason `edits` cannot be applied together, as the error to throw,
 * or null. Offsets are checked against `documentLength` when it is given.
 */
export function textEditsError(
  edits: unknown,
  documentLength: number = Number.MAX_SAFE_INTEGER,
): TypeError | RangeError | null {
  if (!Array.isArray(edits)) return new TypeError("edits must be an array");
  let previousEnd = 0;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i] as Partial<TextEdit> | null | undefined;
    if (typeof edit !== "object" || edit === null) {
      return new TypeError(`edits[${i}] must be an object`);
    }
    const { start, end, text } = edit;
    if (typeof text !== "string") return new TypeError(`edits[${i}].text must be a string`);
    if (!isNonNegativeInteger(start) || !isNonNegativeInteger(end) || end > documentLength) {
      return new RangeError(
        `edits[${i}] [${start}, ${end}) must be integer offsets inside the document` +
          (documentLength === Number.MAX_SAFE_INTEGER ? "" : ` of ${documentLength} bytes`),
      );
    }
    if (start > end) {
      return new RangeError(`edits[${i}] ends at ${end}, before its start ${start}`);
    }
    if (start < previousEnd) {
      return new RangeError(
        `edits[${i}] starts at ${start}, before edits[${i - 1}] ends at ${previousEnd}: ` +
          `edits must be in ascending order and must not overlap`,
      );
    }
    previousEnd = end;
  }
  return null;
}

export function isValidChunkMetadata(value: unknown): value is ChunkMetadata {
  if (typeof value !== "object" || value === null) return false;
  const metadata = value as Partial<ChunkMetadata>;
  return (
    isValidChunkIndex(metadata.chunkIndex) &&
    isNonNegativeInteger(metadata.byteLength) &&
    (metadata.lineCount === undefined || isNonNegativeInteger(metadata.lineCount))
  );
}

// =============================================================================
// Action Type Guards
// =============================================================================

/**
 * Check if an action is a text editing action.
 */
export function isTextEditAction(
  action: DocumentAction,
): action is InsertAction | DeleteAction | ReplaceAction | ApplyEditsAction {
  return (
    action.type === "INSERT" ||
    action.type === "DELETE" ||
    action.type === "REPLACE" ||
    action.type === "APPLY_EDITS"
  );
}

/**
 * Check if an action is a history action.
 */
export function isHistoryAction(
  action: DocumentAction,
): action is UndoAction | RedoAction | HistoryClearAction {
  return action.type === "UNDO" || action.type === "REDO" || action.type === "HISTORY_CLEAR";
}

/**
 * Check if an unknown value is a valid DocumentAction.
 * Useful for validating actions from external sources.
 */
export function isDocumentAction(value: unknown): value is DocumentAction {
  return validateAction(value).valid;
}

// =============================================================================
// Action Validation
// =============================================================================

/**
 * Result of validating an action.
 */
export interface ActionValidationResult {
  /** Whether the action is valid */
  readonly valid: boolean;
  /** Error messages if validation failed */
  readonly errors: readonly string[];
}

/**
 * Validate an action with detailed error messages.
 * Validates action shape and invariants that the reducer does not normalize away.
 *
 * APPLY_EDITS must fit the supplied document length. For individual edits,
 * the reducer clamps numeric positions to document bounds. The validator
 * accepts out-of-bounds positions but rejects non-integral, NaN, and infinite
 * values because those cannot be safely converted to branded offsets.
 *
 * @example
 * ```typescript
 * const result = validateAction(action, 100); // documentLength = 100
 * if (!result.valid) {
 *   console.error('Invalid action:', result.errors);
 * }
 * ```
 *
 * @param value - Value to validate as an action
 * @param documentLength - Optional current document length, validated when provided
 * @returns Validation result with errors array
 */
export function validateAction(value: unknown, documentLength?: number): ActionValidationResult {
  const errors: string[] = [];

  if (documentLength !== undefined && !isNonNegativeInteger(documentLength)) {
    errors.push("documentLength must be a non-negative integer when provided");
  }

  // Basic type check
  if (typeof value !== "object" || value === null) {
    errors.push("Action must be a non-null object");
    return { valid: false, errors };
  }

  const action = value as { type?: unknown };

  if (typeof action.type !== "string") {
    errors.push('Action must have a string "type" property');
    return { valid: false, errors };
  }

  if (!(action.type in DocumentActionTypes)) {
    errors.push(`Unknown action type: "${action.type}"`);
    return { valid: false, errors };
  }

  const type = action.type as DocumentActionType;

  // Validate action structure
  switch (type) {
    case "INSERT": {
      const insertAction = action as Partial<InsertAction>;
      if (!isValidEditPosition(insertAction.start)) {
        errors.push('INSERT action requires an integer "start" property');
      }
      if (typeof insertAction.text !== "string") {
        errors.push('INSERT action requires a string "text" property');
      }
      if (!isValidTimestamp(insertAction.timestamp)) {
        errors.push('INSERT action "timestamp" must be a finite number when provided');
      }
      if (!isOptionalSelection(insertAction.selection)) {
        errors.push('INSERT action "selection" must be a non-empty array of selection ranges');
      }
      break;
    }

    case "DELETE": {
      const deleteAction = action as Partial<DeleteAction>;
      if (!isValidEditPosition(deleteAction.start)) {
        errors.push('DELETE action requires an integer "start" property');
      }
      if (!isValidEditPosition(deleteAction.end)) {
        errors.push('DELETE action requires an integer "end" property');
      }
      if (isValidEditPosition(deleteAction.start) && isValidEditPosition(deleteAction.end)) {
        if (deleteAction.start > deleteAction.end) {
          errors.push(
            `DELETE start (${deleteAction.start}) cannot be greater than end (${deleteAction.end})`,
          );
        }
      }
      if (!isValidTimestamp(deleteAction.timestamp)) {
        errors.push('DELETE action "timestamp" must be a finite number when provided');
      }
      if (!isOptionalSelection(deleteAction.selection)) {
        errors.push('DELETE action "selection" must be a non-empty array of selection ranges');
      }
      break;
    }

    case "REPLACE": {
      const replaceAction = action as Partial<ReplaceAction>;
      if (!isValidEditPosition(replaceAction.start)) {
        errors.push('REPLACE action requires an integer "start" property');
      }
      if (!isValidEditPosition(replaceAction.end)) {
        errors.push('REPLACE action requires an integer "end" property');
      }
      if (typeof replaceAction.text !== "string") {
        errors.push('REPLACE action requires a string "text" property');
      }
      if (isValidEditPosition(replaceAction.start) && isValidEditPosition(replaceAction.end)) {
        if (replaceAction.start > replaceAction.end) {
          errors.push(
            `REPLACE start (${replaceAction.start}) cannot be greater than end (${replaceAction.end})`,
          );
        }
      }
      if (!isValidTimestamp(replaceAction.timestamp)) {
        errors.push('REPLACE action "timestamp" must be a finite number when provided');
      }
      if (!isOptionalSelection(replaceAction.selection)) {
        errors.push('REPLACE action "selection" must be a non-empty array of selection ranges');
      }
      break;
    }

    case "APPLY_EDITS": {
      const editsAction = action as Partial<ApplyEditsAction>;
      const error = textEditsError(editsAction.edits, documentLength);
      if (error !== null) errors.push(`APPLY_EDITS ${error.message}`);
      if (!isValidTimestamp(editsAction.timestamp)) {
        errors.push('APPLY_EDITS action "timestamp" must be a finite number when provided');
      }
      break;
    }

    case "APPLY_TABLE_CHANGES": {
      const tableAction = action as Partial<ApplyTableChangesAction>;
      if (!Array.isArray(tableAction.changes)) {
        errors.push('APPLY_TABLE_CHANGES action requires an array "changes" property');
      } else {
        for (let i = 0; i < tableAction.changes.length; i++) {
          if (!isTableEdit(tableAction.changes[i])) {
            errors.push(`APPLY_TABLE_CHANGES changes[${i}] is not a change to a table`);
          }
        }
      }
      if (!isValidTimestamp(tableAction.timestamp)) {
        errors.push('APPLY_TABLE_CHANGES action "timestamp" must be a finite number when provided');
      }
      break;
    }

    case "SET_SELECTION": {
      const selectionAction = action as Partial<SetSelectionAction>;
      if (!isSelectionRangeArray(selectionAction.ranges)) {
        errors.push(
          'SET_SELECTION action requires a non-empty array "ranges" property with valid selection ranges',
        );
      }
      break;
    }

    case "UNDO":
    case "REDO":
    case "HISTORY_CLEAR":
      break;

    case "MARK_SAVED": {
      const savedAction = action as Partial<MarkSavedAction>;
      if (typeof savedAction.timestamp !== "number" || !Number.isFinite(savedAction.timestamp)) {
        errors.push('MARK_SAVED action requires a finite number "timestamp" property');
      } else if (savedAction.timestamp < 0) {
        errors.push('MARK_SAVED action "timestamp" must not be negative');
      }
      break;
    }

    case "APPLY_REMOTE": {
      const remoteAction = action as Partial<ApplyRemoteAction>;
      if (!Array.isArray(remoteAction.changes)) {
        errors.push('APPLY_REMOTE action requires an array "changes" property');
      } else {
        for (let i = 0; i < remoteAction.changes.length; i++) {
          const c = remoteAction.changes[i] as unknown;
          if (typeof c !== "object" || c === null) {
            errors.push(`APPLY_REMOTE changes[${i}] must be an object`);
            continue;
          }
          const change = c as Partial<RemoteChange>;
          if (change.type !== "insert" && change.type !== "delete") {
            errors.push(`APPLY_REMOTE changes[${i}].type must be 'insert' or 'delete'`);
          }
          if (!isNonNegativeInteger(change.start)) {
            errors.push(`APPLY_REMOTE changes[${i}].start must be a non-negative integer`);
          }
          if (change.type === "insert" && typeof change.text !== "string") {
            errors.push(`APPLY_REMOTE changes[${i}].text must be a string for insert changes`);
          }
          if (change.type === "delete" && !isNonNegativeInteger(change.length)) {
            errors.push(
              `APPLY_REMOTE changes[${i}].length must be a non-negative integer for delete changes`,
            );
          }
        }
      }
      break;
    }

    case "CREATE_ATTENTION": {
      const createAction = action as Partial<CreateAttentionAction>;
      if (!isValidEditPosition(createAction.start)) {
        errors.push('CREATE_ATTENTION action requires an integer "start" property');
      }
      if (!isValidEditPosition(createAction.end)) {
        errors.push('CREATE_ATTENTION action requires an integer "end" property');
      }
      break;
    }

    case "DELETE_ATTENTION": {
      const deleteAction = action as Partial<DeleteAttentionAction>;
      if (typeof deleteAction.id !== "string") {
        errors.push('DELETE_ATTENTION action requires a string "id" property');
      }
      break;
    }

    case "LOAD_CHUNK": {
      const loadAction = action as Partial<LoadChunkAction>;
      if (!isValidChunkIndex(loadAction.chunkIndex)) {
        errors.push(
          'LOAD_CHUNK requires an integer "chunkIndex" from 0 through Number.MAX_SAFE_INTEGER - 1',
        );
      }
      if (!isUint8Array(loadAction.data)) {
        errors.push('LOAD_CHUNK action requires a Uint8Array "data" property');
      }
      break;
    }

    case "LOAD_CHUNKS": {
      const loadAction = action as Partial<LoadChunksAction>;
      if (!Array.isArray(loadAction.chunks)) {
        errors.push('LOAD_CHUNKS action requires an array "chunks" property');
      } else {
        for (let i = 0; i < loadAction.chunks.length; i++) {
          const chunk = loadAction.chunks[i] as Partial<ChunkLoad> | null;
          if (typeof chunk !== "object" || chunk === null) {
            errors.push("LOAD_CHUNKS chunks[" + i + "] must be an object");
            continue;
          }
          if (!isValidChunkIndex(chunk.chunkIndex)) {
            errors.push(
              `LOAD_CHUNKS chunks[${i}].chunkIndex must be an integer from 0 through Number.MAX_SAFE_INTEGER - 1`,
            );
          }
          if (!isUint8Array(chunk.data)) {
            errors.push("LOAD_CHUNKS chunks[" + i + "].data must be a Uint8Array");
          }
        }
      }
      break;
    }

    case "EVICT_CHUNK": {
      const evictAction = action as Partial<EvictChunkAction>;
      if (!isValidChunkIndex(evictAction.chunkIndex)) {
        errors.push(
          'EVICT_CHUNK requires an integer "chunkIndex" from 0 through Number.MAX_SAFE_INTEGER - 1',
        );
      }
      if (evictAction.overLimit !== undefined && typeof evictAction.overLimit !== "boolean") {
        errors.push('EVICT_CHUNK "overLimit" must be a boolean when present');
      }
      break;
    }

    case "EVICT_CHUNKS": {
      const evictAction = action as Partial<EvictChunksAction>;
      if (!Array.isArray(evictAction.chunkIndices)) {
        errors.push('EVICT_CHUNKS action requires an array "chunkIndices" property');
      } else {
        for (let i = 0; i < evictAction.chunkIndices.length; i++) {
          if (!isValidChunkIndex(evictAction.chunkIndices[i])) {
            errors.push(
              `EVICT_CHUNKS chunkIndices[${i}] must be an integer from 0 through Number.MAX_SAFE_INTEGER - 1`,
            );
          }
        }
      }
      if (!isNonNegativeInteger(evictAction.maxLoaded)) {
        errors.push('EVICT_CHUNKS action requires a non-negative integer "maxLoaded" property');
      }
      if (
        evictAction.maxLoadedBytes !== undefined &&
        !isNonNegativeInteger(evictAction.maxLoadedBytes)
      ) {
        errors.push('EVICT_CHUNKS "maxLoadedBytes" must be a non-negative integer when present');
      }
      break;
    }

    case "DECLARE_CHUNK_METADATA": {
      const declAction = action as Partial<DeclareChunkMetadataAction>;
      if (!Array.isArray(declAction.metadata)) {
        errors.push('DECLARE_CHUNK_METADATA action requires an array "metadata" property');
      } else {
        for (let i = 0; i < declAction.metadata.length; i++) {
          const m = declAction.metadata[i] as unknown;
          if (!isValidChunkMetadata(m)) {
            errors.push(
              `DECLARE_CHUNK_METADATA metadata[${i}] requires non-negative safe integers for chunkIndex, byteLength and optional lineCount, with chunkIndex below Number.MAX_SAFE_INTEGER`,
            );
          }
        }
      }
      if (
        declAction.columns !== undefined &&
        (!isNonNegativeInteger(declAction.columns) ||
          (declAction.columns === 0 && declAction.metadata?.length !== 0))
      ) {
        errors.push(
          'DECLARE_CHUNK_METADATA "columns" must be a positive integer when present, or 0 without chunks',
        );
      }
      break;
    }

    default:
      ((_: never) => {})(type);
  }

  return { valid: errors.length === 0, errors };
}
