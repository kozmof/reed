/**
 * Action creator functions for the Reed document editor.
 * Provides type-safe factory functions for creating document actions.
 */

import type { SelectionRange } from "../../types/state.js";
import type { ByteOffset, ChunkIndex, ReadonlyUint8Array } from "../../types/branded.js";
import type { NonEmptyReadonlyArray } from "../../types/utils.js";
import type {
  DocumentAction,
  ContentChangeAction,
  InsertAction,
  DeleteAction,
  ReplaceAction,
  TextEdit,
  ApplyEditsAction,
  ApplyTableChangesAction,
  SetSelectionAction,
  UndoAction,
  RedoAction,
  HistoryClearAction,
  MarkSavedAction,
  ApplyRemoteAction,
  RemoteChange,
  CreateAttentionAction,
  DeleteAttentionAction,
  LoadChunkAction,
  LoadChunksAction,
  ChunkLoad,
  EvictChunkAction,
  EvictChunksAction,
  DeclareChunkMetadataAction,
} from "../../types/actions.js";
import type { AttentionID } from "../../types/branded.js";
import type { ColumnRef, RowRef, TableEdit } from "../../types/table.js";
import type { ChunkMetadata } from "../../types/state.js";
import { isDocumentAction } from "../../types/actions.js";
import { asReadonlyUint8Array, unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";
import { copyChunkMetadata } from "../core/chunk-layout.js";
import { encodeBase64, decodeBase64 } from "../core/base64.js";

function freezeSelection(
  selection: NonEmptyReadonlyArray<SelectionRange> | undefined,
): NonEmptyReadonlyArray<SelectionRange> | undefined {
  if (selection === undefined) return undefined;
  if (selection.length === 0) {
    throw new TypeError("Selection ranges must be non-empty");
  }
  return Object.freeze(
    selection.map(({ anchor, head, anchorAfterChunk, headAfterChunk }) =>
      Object.freeze({
        anchor,
        head,
        ...(anchorAfterChunk !== undefined && { anchorAfterChunk }),
        ...(headAfterChunk !== undefined && { headAfterChunk }),
      }),
    ),
  ) as unknown as NonEmptyReadonlyArray<SelectionRange>;
}

function freezeRemoteChanges(changes: readonly RemoteChange[]): readonly RemoteChange[] {
  return Object.freeze(
    changes.map((change) => {
      const { type, start } = change;
      return type === "insert"
        ? Object.freeze({ type, start, text: change.text })
        : Object.freeze({ type, start, length: change.length });
    }),
  );
}

function freezeTextEdits(edits: readonly TextEdit[]): readonly TextEdit[] {
  return Object.freeze(edits.map(({ start, end, text }) => Object.freeze({ start, end, text })));
}

function freezeChunkMetadata(metadata: readonly ChunkMetadata[]): readonly ChunkMetadata[] {
  return Object.freeze(metadata.map(copyChunkMetadata));
}

const freezeRow = (row: RowRef): RowRef => Object.freeze([...row] as const);
const freezeColumn = (column: ColumnRef): ColumnRef =>
  typeof column === "number" ? column : Object.freeze([...column] as const);

/** Copy only the fields of the edit. Extra caller metadata may contain cycles. */
function freezeTableEdit(edit: TableEdit): TableEdit {
  const { type } = edit;
  switch (type) {
    case "cell-set":
      return Object.freeze({
        type,
        row: freezeRow(edit.row),
        column: freezeColumn(edit.column),
        value: edit.value,
      });
    case "row-insert":
      return Object.freeze({
        type,
        id: edit.id,
        anchor: edit.anchor === null ? null : freezeRow(edit.anchor),
        side: edit.side,
        afterChunk: edit.afterChunk,
        columns: Object.freeze(edit.columns.map(freezeColumn)),
        rows: Object.freeze([...edit.rows]),
      });
    case "row-delete":
      return Object.freeze({
        type,
        id: edit.id,
        rows: Object.freeze(
          edit.rows.map(({ first, count }) => Object.freeze({ first: freezeRow(first), count })),
        ),
      });
    case "column-insert":
      return Object.freeze({
        type,
        id: edit.id,
        before: edit.before === null ? null : freezeColumn(edit.before),
        count: edit.count,
        ...(edit.value !== undefined && { value: edit.value }),
      });
    case "column-delete":
      return Object.freeze({
        type,
        id: edit.id,
        columns: Object.freeze(edit.columns.map(freezeColumn)),
      });
  }
}

// Only new edits get wall-clock time. An absent timestamp on an existing
// action tells the reducer to use the revision, including during replay.
function editOptions(timestamp?: number, selection?: NonEmptyReadonlyArray<SelectionRange>) {
  const ranges = freezeSelection(selection);
  return {
    ...(timestamp !== undefined && { timestamp }),
    ...(ranges && { selection: ranges }),
  };
}

// A caller can freeze just the outer object. Only skip copying nested edits
// when Reed itself built the action and owns all its fields.
const ownedEdits = new WeakSet<ContentChangeAction>();

function freezeEdit<T extends ContentChangeAction>(action: T): T {
  ownedEdits.add(action);
  return Object.freeze(action);
}

export function snapshotEdit(action: ContentChangeAction): DocumentAction {
  return ownedEdits.has(action) ? action : normalizeAction(action);
}

/** Own the payload of a validated external action, including for deferred events. */
export function normalizeAction(action: DocumentAction): DocumentAction {
  switch (action.type) {
    case "INSERT": {
      const { type, start, text, timestamp, selection } = action;
      return freezeEdit({ type, start, text, ...editOptions(timestamp, selection) });
    }
    case "DELETE": {
      const { type, start, end, timestamp, selection } = action;
      return freezeEdit({ type, start, end, ...editOptions(timestamp, selection) });
    }
    case "REPLACE": {
      const { type, start, end, text, timestamp, selection } = action;
      return freezeEdit({ type, start, end, text, ...editOptions(timestamp, selection) });
    }
    case "APPLY_EDITS":
      return freezeEdit({
        type: action.type,
        edits: freezeTextEdits(action.edits),
        ...editOptions(action.timestamp),
      });
    case "APPLY_TABLE_CHANGES":
      return freezeEdit({
        type: action.type,
        changes: Object.freeze(action.changes.map(freezeTableEdit)),
        ...editOptions(action.timestamp),
      });
    case "SET_SELECTION":
      return DocumentActions.setSelection(action.ranges);
    case "UNDO":
      return DocumentActions.undo();
    case "REDO":
      return DocumentActions.redo();
    case "HISTORY_CLEAR":
      return DocumentActions.historyClear();
    case "MARK_SAVED":
      return DocumentActions.markSaved(action.timestamp);
    case "APPLY_REMOTE":
      return DocumentActions.applyRemote(action.changes);
    case "CREATE_ATTENTION":
      return DocumentActions.createAttention(action.start, action.end);
    case "DELETE_ATTENTION":
      return DocumentActions.deleteAttention(action.id);
    case "LOAD_CHUNK":
      return DocumentActions.loadChunk(action.chunkIndex, action.data);
    case "LOAD_CHUNKS":
      return DocumentActions.loadChunks(action.chunks);
    case "EVICT_CHUNK":
      return DocumentActions.evictChunk(action.chunkIndex, action.overLimit);
    case "EVICT_CHUNKS":
      return DocumentActions.evictChunks(
        action.chunkIndices,
        action.maxLoaded,
        action.maxLoadedBytes,
      );
    case "DECLARE_CHUNK_METADATA":
      return DocumentActions.declareChunkMetadata(action.metadata, action.columns);
  }
}

/**
 * Action creators for document mutations.
 * All functions return serializable action objects.
 */
export const DocumentActions = {
  /**
   * Create an insert action.
   * @param start - Start position to insert at (0-based byte offset)
   * @param text - Text to insert
   */
  insert(
    start: ByteOffset,
    text: string,
    selection?: NonEmptyReadonlyArray<SelectionRange>,
    timestamp: number = Date.now(),
  ): InsertAction {
    const frozenSelection = freezeSelection(selection);
    return freezeEdit({
      type: "INSERT",
      start,
      text,
      timestamp,
      ...(frozenSelection && { selection: frozenSelection }),
    });
  },

  /**
   * Create a delete action.
   * @param start - Start position of deletion (inclusive, byte offset)
   * @param end - End position of deletion (exclusive, byte offset)
   */
  delete(
    start: ByteOffset,
    end: ByteOffset,
    selection?: NonEmptyReadonlyArray<SelectionRange>,
    timestamp: number = Date.now(),
  ): DeleteAction {
    const frozenSelection = freezeSelection(selection);
    return freezeEdit({
      type: "DELETE",
      start,
      end,
      timestamp,
      ...(frozenSelection && { selection: frozenSelection }),
    });
  },

  /**
   * Create a replace action.
   * @param start - Start position of replacement (inclusive, byte offset)
   * @param end - End position of replacement (exclusive, byte offset)
   * @param text - New text to insert
   */
  replace(
    start: ByteOffset,
    end: ByteOffset,
    text: string,
    selection?: NonEmptyReadonlyArray<SelectionRange>,
    timestamp: number = Date.now(),
  ): ReplaceAction {
    const frozenSelection = freezeSelection(selection);
    return freezeEdit({
      type: "REPLACE",
      start,
      end,
      text,
      timestamp,
      ...(frozenSelection && { selection: frozenSelection }),
    });
  },

  /**
   * Create an action that applies several edits as one change.
   * @param edits - Edits in ascending order, with offsets into the current document
   */
  applyEdits(edits: readonly TextEdit[], timestamp: number = Date.now()): ApplyEditsAction {
    return freezeEdit({ type: "APPLY_EDITS", edits: freezeTextEdits(edits), timestamp });
  },

  /**
   * Create an action that changes the rows, columns and cells of a table.
   * @param changes - Changes, each to the table that those before it left
   */
  applyTableChanges(
    changes: readonly TableEdit[],
    timestamp: number = Date.now(),
  ): ApplyTableChangesAction {
    return freezeEdit({
      type: "APPLY_TABLE_CHANGES",
      changes: Object.freeze(changes.map(freezeTableEdit)),
      timestamp,
    });
  },

  /**
   * Create a set selection action.
   * @param ranges - New selection ranges
   */
  setSelection(ranges: NonEmptyReadonlyArray<SelectionRange>): SetSelectionAction {
    return Object.freeze({
      type: "SET_SELECTION",
      ranges: freezeSelection(ranges) as NonEmptyReadonlyArray<SelectionRange>,
    });
  },

  /**
   * Create an undo action.
   */
  undo(): UndoAction {
    return Object.freeze({ type: "UNDO" });
  },

  /**
   * Create a redo action.
   */
  redo(): RedoAction {
    return Object.freeze({ type: "REDO" });
  },

  /**
   * Clear all history (both undo and redo stacks).
   */
  historyClear(): HistoryClearAction {
    return Object.freeze({ type: "HISTORY_CLEAR" });
  },

  /**
   * Record a successful save.
   *
   * Reports success for the current state. Use `store.saveText` for async text writes.
   * Dispatch after persisting the document. Reed performs no I/O. Clears `metadata.isDirty` and stamps
   * `metadata.lastSaved`, which makes an event store emit `save` and, when the
   * document was dirty, `dirty-change`.
   *
   * @param timestamp Save time in epoch milliseconds. Defaults to action creation time.
   */
  markSaved(timestamp: number = Date.now()): MarkSavedAction {
    return Object.freeze({ type: "MARK_SAVED" as const, timestamp });
  },

  /**
   * Create a replace action for an IME composition session.
   *
   * Use this in `compositionend` when a keydown character was already inserted
   * speculatively and must be rolled back before the composed text is committed.
   * Dispatching this single action creates one history entry (type `replace`),
   * so one undo action reverses the entire composition session.
   *
   * Typical flow:
   * ```
   * keydown('n')         → insert 'n'; record { rollbackStart, rollbackEnd }
   * compositionstart     → set isComposing = true; save rollback info; do NOT dispatch delete
   * compositionend       → dispatch insertComposed(rollbackStart, rollbackEnd, '日本語', selection)
   * ```
   *
   * If the user cancels composition (composedText is empty), this is equivalent
   * to deleting the speculative character with one history entry.
   *
   * @param rollbackStart - Start of the speculatively inserted character(s)
   * @param rollbackEnd   - End of the speculatively inserted character(s) (exclusive)
   * @param composedText  - Full composed text from compositionend
   * @param selection     - Optional cursor position to record as selectionBefore in history
   */
  insertComposed(
    rollbackStart: ByteOffset,
    rollbackEnd: ByteOffset,
    composedText: string,
    selection?: NonEmptyReadonlyArray<SelectionRange>,
  ): ReplaceAction {
    return DocumentActions.replace(rollbackStart, rollbackEnd, composedText, selection);
  },

  /**
   * Create an apply remote changes action.
   * @param changes - Remote changes from collaboration
   */
  applyRemote(changes: readonly RemoteChange[]): ApplyRemoteAction {
    return freezeEdit({ type: "APPLY_REMOTE", changes: freezeRemoteChanges(changes) });
  },

  /**
   * Create an attention spanning [start, end).
   *
   * Supply document byte offsets for both bounds. The reducer anchors them to
   * pieces in the current tree. Read the new `AttentionID` from the
   * post-dispatch snapshot's `attention` layer. Its value is deterministic,
   * using `a{attention.nextID}` from the pre-dispatch state.
   *
   * @param start - Start of the span (inclusive, byte offset)
   * @param end - End of the span (exclusive, byte offset)
   */
  createAttention(start: ByteOffset, end: ByteOffset): CreateAttentionAction {
    return Object.freeze({ type: "CREATE_ATTENTION", start, end });
  },

  /**
   * Remove an attention from the layer. No-op if the ID is unknown.
   * @param id - ID of the attention to remove
   */
  deleteAttention(id: AttentionID): DeleteAttentionAction {
    return Object.freeze({ type: "DELETE_ATTENTION", id });
  },

  /**
   * Create a load chunk action.
   * @param chunkIndex - Index of the chunk
   * @param data - Chunk data
   */
  loadChunk(chunkIndex: ChunkIndex, data: ReadonlyUint8Array): LoadChunkAction {
    return Object.freeze({
      type: "LOAD_CHUNK",
      chunkIndex,
      data: asReadonlyUint8Array(new Uint8Array(unwrapReadonlyUint8Array(data))),
    });
  },

  /** Create one atomic action for a group of fetched chunks. */
  loadChunks(chunks: readonly ChunkLoad[]): LoadChunksAction {
    return Object.freeze({
      type: "LOAD_CHUNKS",
      chunks: Object.freeze(
        chunks.map(({ chunkIndex, data }) =>
          Object.freeze({
            chunkIndex,
            data: asReadonlyUint8Array(new Uint8Array(unwrapReadonlyUint8Array(data))),
          }),
        ),
      ),
    });
  },

  /**
   * Create an evict-chunk action.
   *
   * Dispatching this action removes the chunk's pieces and backing bytes from the
   * current in-memory document. Loading it again restores the chunk in index order.
   * See {@link EvictChunkAction} for the full eviction contract, including when
   * eviction is refused.
   *
   * @param chunkIndex - Zero-based index of the chunk to evict
   * @param overLimit - Under the default `"pin-bounded"` history eviction
   *   policy, evict even when undo or redo history points inside the chunk,
   *   discarding that history. Without it such an eviction is refused.
   */
  evictChunk(chunkIndex: ChunkIndex, overLimit?: boolean): EvictChunkAction {
    return Object.freeze(
      overLimit === undefined
        ? { type: "EVICT_CHUNK", chunkIndex }
        : { type: "EVICT_CHUNK", chunkIndex, overLimit },
    );
  },

  /**
   * Create an action that evicts chunks until at most `maxLoaded` stay loaded,
   * choosing among `chunkIndices` in one transition.
   * See {@link EvictChunksAction} for how candidates are chosen.
   *
   * @param chunkIndices - Chunks that may be evicted, in the order to try them
   * @param maxLoaded - Most chunks to leave loaded
   * @param maxLoadedBytes - Most bytes of loaded chunks to leave. Omit for no limit.
   */
  evictChunks(
    chunkIndices: readonly ChunkIndex[],
    maxLoaded: number,
    maxLoadedBytes?: number,
  ): EvictChunksAction {
    return Object.freeze({
      type: "EVICT_CHUNKS",
      chunkIndices: Object.freeze([...chunkIndices]),
      maxLoaded,
      ...(maxLoadedBytes !== undefined && { maxLoadedBytes }),
    });
  },

  /**
   * Pre-declare metadata for one or more chunks before their content is loaded.
   * Allows getLineCountFromIndex to include unloaded chunk line counts.
   * Does not increment state.revision and does not emit a content-change event.
   * @param metadata - Array of chunk metadata entries
   * @param columns - How many columns the file has, for a store with `table`
   */
  declareChunkMetadata(
    metadata: readonly ChunkMetadata[],
    columns?: number,
  ): DeclareChunkMetadataAction {
    return Object.freeze({
      type: "DECLARE_CHUNK_METADATA",
      metadata: freezeChunkMetadata(metadata),
      ...(columns !== undefined && { columns }),
    });
  },
};

/**
 * Serialize an action to JSON string.
 * Useful for debugging and time-travel.
 * Convert the `Uint8Array` in `LoadChunkAction` to base64.
 */
export function serializeAction(action: DocumentAction): string {
  if (action.type === "LOAD_CHUNK") {
    const base64 = encodeBase64(unwrapReadonlyUint8Array(action.data));
    return JSON.stringify({ ...action, data: base64 });
  }
  if (action.type === "LOAD_CHUNKS") {
    return JSON.stringify({
      ...action,
      chunks: action.chunks.map((chunk) => ({
        chunkIndex: chunk.chunkIndex,
        data: encodeBase64(unwrapReadonlyUint8Array(chunk.data)),
      })),
    });
  }
  return JSON.stringify(action);
}

/**
 * Deserialize an action from JSON string.
 * Useful for replaying actions from logs.
 * Convert base64 data in `LOAD_CHUNK` back to `Uint8Array`.
 */
export function deserializeAction(json: string): DocumentAction {
  const parsed = JSON.parse(json);
  let decoded =
    parsed &&
    typeof parsed === "object" &&
    parsed.type === "LOAD_CHUNK" &&
    typeof parsed.data === "string"
      ? { ...parsed, data: decodeBase64(parsed.data) }
      : parsed;
  if (decoded && typeof decoded === "object" && decoded.type === "LOAD_CHUNKS") {
    decoded = {
      ...decoded,
      chunks: Array.isArray(decoded.chunks)
        ? decoded.chunks.map((chunk: unknown) =>
            chunk &&
            typeof chunk === "object" &&
            typeof (chunk as { data?: unknown }).data === "string"
              ? { ...chunk, data: decodeBase64((chunk as { data: string }).data) }
              : chunk,
          )
        : decoded.chunks,
    };
  }
  if (!isDocumentAction(decoded)) {
    throw new Error(`Invalid deserialized action: ${JSON.stringify(decoded)}`);
  }
  return normalizeAction(decoded);
}
