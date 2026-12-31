/**
 * Core immutable state types for the Reed document editor.
 * All state structures are read-only and use structural sharing for efficiency.
 */

import type {
  ByteOffset,
  ByteLength,
  CharOffset,
  ChunkIndex,
  PieceID,
  ReadonlyUint8Array,
} from "./branded.js";
import type { AttentionLayerState } from "./attention.js";
import type { GrowableBuffer } from "../store/core/growable-buffer.js";
import type { LoadedNode } from "../store/core/chunk-anchor.js";
import type { HistoryCellRange, LogicalHistoryChange, TableConfig, TableState } from "./table.js";
import type { NonEmptyReadonlyArray } from "./utils.js";
import type {
  ReconciliationScheduler,
  ReconciliationSchedulerFactory,
} from "../store/features/reconciliation-scheduler.js";
export type { NonEmptyReadonlyArray } from "./utils.js";
export type { ReadTextFn, DeleteBoundaryContext } from "./operations.js";

// =============================================================================
// Piece Table Types
// =============================================================================

/**
 * Buffer type indicator for piece table operations.
 * - 'original': the initial immutable buffer loaded from content string
 * - 'add': the append-only buffer for user edits
 * - 'chunk': a chunk buffer loaded on demand for large-file streaming
 */
export type BufferType = "original" | "add" | "chunk";

// =============================================================================
// Chunk Metadata Types
// =============================================================================

/**
 * Pre-declared metadata about a chunk before its content is loaded.
 * Dispatch DECLARE_CHUNK_METADATA to register this information so the line
 * index can answer line-count queries for unloaded ranges.
 */
export interface ChunkMetadata {
  /** Index of the chunk this metadata describes. */
  readonly chunkIndex: ChunkIndex;
  /** Total byte length of this chunk. */
  readonly byteLength: number;
  /**
   * Number of complete newline-terminated lines in this chunk.
   * Used to pre-populate the line count for unloaded ranges. Avoid splitting a
   * CRLF pair between two chunks, because each half counts as a line break of
   * its own while the other is not loaded.
   *
   * Omit it when the content has not been scanned. Line counts then leave the
   * chunk out while it is not loaded, and lines after it have no known line
   * number in the file. Declaring the chunk again with a count adds it.
   */
  readonly lineCount?: number;
}

/**
 * Reference to a location in the original (immutable) buffer.
 * Part of the BufferReference discriminated union.
 */
export interface OriginalBufferRef {
  readonly bufferType: "original";
  readonly start: ByteOffset;
  readonly length: ByteLength;
}

/**
 * Reference to a location in the add (append-only) buffer.
 * Part of the BufferReference discriminated union.
 */
export interface AddBufferRef {
  readonly bufferType: "add";
  readonly start: ByteOffset;
  readonly length: ByteLength;
}

/**
 * Reference to a location inside a loaded chunk buffer.
 * `chunkIndex` identifies which entry in `PieceTableState.chunkMap` to use.
 * `start` is the byte offset within that chunk (not an absolute file offset).
 */
export interface ChunkBufferRef {
  readonly bufferType: "chunk";
  readonly chunkIndex: number;
  readonly start: ByteOffset;
  readonly length: ByteLength;
}

/**
 * Discriminated union for type-safe buffer references.
 * Use `bufferType` field to distinguish between buffer types.
 */
export type BufferReference = OriginalBufferRef | AddBufferRef | ChunkBufferRef;

/**
 * Red-Black tree node color.
 */
export type NodeColor = "red" | "black";

/**
 * Generic base interface for Red-Black tree nodes.
 * Provides the common structure (color, left, right) that all RB-tree nodes share.
 * Uses F-bounded polymorphism for type-safe self-referential children.
 *
 * @template T - The concrete node type extending this interface
 */
export interface RBNode<T extends RBNode<T>> {
  readonly color: NodeColor;
  readonly left: T | null;
  readonly right: T | null;
}

/** Fields shared by piece node variants. Use the exported `PieceNode` union. */
interface PieceNodeBase extends RBNode<PieceNode> {
  /** Distinguishes PieceNode from LineIndexNode in generic red-black tree operations. */
  readonly _nodeKind: "piece";
  /** Stable identity that survives tree rotations, rebalancing, and offset movement. */
  readonly id: PieceID;
  /** Start offset within the buffer. Chunk offsets are relative to the chunk. */
  readonly start: ByteOffset;
  /** Length of this piece */
  readonly length: ByteLength;
  /** Total length of this subtree (for O(log n) position lookups) */
  readonly subtreeLength: number;
  /** Total add-buffer bytes in this subtree (for O(1) buffer stats) */
  readonly subtreeAddLength: number;
}

/** Piece node backed by the immutable original buffer. */
export interface OriginalPieceNode extends PieceNodeBase {
  readonly bufferType: "original";
}

/** Piece node backed by the append-only add buffer. */
export interface AddPieceNode extends PieceNodeBase {
  readonly bufferType: "add";
  /**
   * Chunk placement key for this piece. Chunks with an index at or below this
   * key lie wholly before the piece. Chunks with a higher index lie after it. It records
   * where the text sits relative to chunks that are not resident, so loading a
   * chunk places it on the correct side of this text. `-1` means before every
   * chunk, which is also the value in documents without chunking.
   */
  readonly afterChunk: number;
}

/** Piece node backed by a loaded chunk buffer. */
export interface ChunkPieceNode extends PieceNodeBase {
  readonly bufferType: "chunk";
  /** Index into `PieceTableState.chunkMap`. Always >= 0. */
  readonly chunkIndex: number;
}

/**
 * Immutable piece node in the Red-Black tree.
 * Narrow with `bufferType` to access fields specific to each variant.
 * Only `ChunkPieceNode` carries `chunkIndex`.
 *
 * Track the traversal path or use a zipper to navigate without parent pointers.
 */
export type PieceNode = OriginalPieceNode | AddPieceNode | ChunkPieceNode;

/**
 * Immutable piece table state using persistent data structures.
 * Uses structural sharing for O(log n) updates with O(1) snapshot creation.
 */
export interface PieceTableState {
  /** Root of the Red-Black tree of pieces */
  readonly root: PieceNode | null;
  /**
   * State-local allocator cursor for stable piece identities.
   * Keeping this in the immutable snapshot makes reducer replay deterministic.
   */
  readonly nextPieceID: number;
  /** Immutable original-content buffer. */
  readonly originalBuffer: ReadonlyUint8Array;
  /** Append-only growable buffer for user edits. */
  readonly addBuffer: GrowableBuffer;
  /** Total document length (cached for O(1) access) */
  readonly totalLength: number;
  /**
   * Loaded chunk buffers keyed by chunk index.
   * Empty map when not in chunked mode.
   */
  readonly chunkMap: ReadonlyMap<number, ReadonlyUint8Array>;
  /** Whether the document loads its content as chunks. */
  readonly chunked: boolean;
  /**
   * Whether every chunk holds whole lines, as in a store with `table`. Text typed
   * where chunks are missing then stays with the text after the gap, since it
   * goes into the line that starts there.
   */
  readonly rowAligned: boolean;
  /**
   * Lengths of the loaded chunks as if nobody had edited them, in a table whose
   * columns changed. History positions count from them. Null when every chunk is as
   * long as its bytes.
   */
  readonly baseLengths: LoadedNode | null;
  /**
   * The declared layout, or null when there is none. Holds the file offset at
   * which each chunk starts, followed by the file size, so chunk `i` covers
   * `chunkOffsets[i]` up to `chunkOffsets[i + 1]`.
   *
   * Set once `chunkMetadata` covers every chunk from 0 and the lengths add up to
   * a known `totalFileSize`. It does not change after that.
   */
  readonly chunkOffsets: readonly number[] | null;
  /**
   * High-water mark for sequential chunk loading.
   * Advances to `Math.max(prev, chunkIndex + 1)` on each first-time load,
   * including out-of-order loads. Use `loadedChunks` to test whether a specific chunk
   * has ever been successfully loaded.
   * Irrelevant when not in chunked mode.
   */
  readonly nextExpectedChunk: number;
  /**
   * Set of chunk indices that have been loaded at least once.
   * Persists across evictions to distinguish first loads from reloads
   * and prevent duplicate registration of unloaded line counts.
   * Empty when not in chunked mode.
   */
  readonly loadedChunks: ReadonlySet<number>;
  /**
   * Pre-declared metadata for chunks not yet in memory.
   * DECLARE_CHUNK_METADATA adds entries. LOAD_CHUNK retains them
   * as a cache for reloads after eviction.
   * Empty when not in chunked mode.
   */
  readonly chunkMetadata: ReadonlyMap<number, ChunkMetadata>;
  /**
   * Known total byte length of the file declared before loading begins.
   * 0 means the total size has not been declared.
   */
  readonly totalFileSize: number;
}

// =============================================================================
// Line Index Types
// =============================================================================

/**
 * Immutable line index node in the separate Red-Black tree.
 * Maps line numbers to absolute byte offsets.
 *
 * Parameterized by evaluation mode:
 * - `'eager'`: `documentOffset` is always `number` (offsets are computed immediately)
 * - `'lazy'`: `documentOffset` is `number | null` (`null` means pending reconciliation)
 * - Default (union): `number | null` for backward compatibility
 *
 * Each node carries `<M>` so eager-state reads can guarantee a non-null
 * `documentOffset`. Carrying the mode only on `LineIndexState` would leave
 * individual node offsets typed as `number | null`.
 */
export interface LineIndexNode<M extends EvaluationMode = EvaluationMode> extends RBNode<
  LineIndexNode<M>
> {
  /** Distinguishes LineIndexNode from PieceNode in generic red-black tree operations. */
  readonly _nodeKind: "lineIndex";
  /** Byte offset in document where this line starts. null when using lazy mode before reconciliation. */
  readonly documentOffset: M extends "eager" ? number : number | null;
  /** Length of this line including newline character(s) in bytes */
  readonly lineLength: number;
  /** Length of this line in UTF-16 code units (JavaScript string length) */
  readonly charLength: number;

  /** Number of lines in this subtree */
  readonly subtreeLineCount: number;
  /** Total byte length of all lines in this subtree */
  readonly subtreeByteLength: number;
  /** Total char length (UTF-16 code units) of all lines in this subtree */
  readonly subtreeCharLength: number;
}

/**
 * A concrete range of lines with stale offset data.
 * Used for lazy line index maintenance to defer expensive O(n) offset recalculations.
 */
export interface DirtyLineRangeEntry {
  /** First line affected (inclusive, 0-indexed) */
  readonly startLine: number;
  /** Last line affected (inclusive). Use Number.MAX_SAFE_INTEGER for "to end of document" */
  readonly endLine: number;
  /** Byte delta to apply to lines in this range */
  readonly offsetDelta: number;
}

/**
 * A concrete dirty line range entry.
 * Only the enclosing `DirtyLineRangeList` can hold the `"full-rebuild-needed"` sentinel.
 */
export type DirtyLineRange = DirtyLineRangeEntry;

/**
 * The set of dirty line ranges for a lazy line index, or the string literal
 * `'full-rebuild-needed'` when delta information has been lost (too many ranges
 * were accumulated) and a full O(n) tree walk is required.
 *
 * Prefer this type over `readonly DirtyLineRange[]` to distinguish a required
 * full rebuild from a list of ranges.
 *
 * @example
 * ```ts
 * if (dirtyRanges === 'full-rebuild-needed') { triggerFullRebuild(); }
 * else { for (const r of dirtyRanges) { applyDelta(r); } }
 * ```
 */
export type DirtyLineRangeList = readonly DirtyLineRangeEntry[] | "full-rebuild-needed";

/**
 * Sentinel value for DirtyLineRange.endLine meaning "to end of document".
 * Use this constant instead of Number.MAX_SAFE_INTEGER directly so the intent
 * is explicit and all sites share a single reference point.
 */
export const END_OF_DOCUMENT = Number.MAX_SAFE_INTEGER;
export type EndOfDocument = typeof END_OF_DOCUMENT;

/** Line-index mode. Eager indices have no dirty ranges. Lazy indices may have them. */
export type EvaluationMode = "eager" | "lazy";

/**
 * Immutable line index state, parameterized by evaluation mode.
 * When `M` is `'eager'`, dirty ranges are guaranteed empty and rebuild is not pending.
 * When `M` is `'lazy'`, dirty ranges may exist and rebuild may be pending.
 * The default (union) accepts either mode for backward compatibility.
 */
export interface LineIndexState<M extends EvaluationMode = EvaluationMode> {
  /** Root of the line index tree (parameterized by mode for node-level type safety) */
  readonly root: LineIndexNode<M> | null;
  /** Total line count (cached for O(1) access) */
  readonly lineCount: number;
  /** Dirty ranges awaiting background reconciliation */
  readonly dirtyRanges: M extends "eager" ? readonly [] : DirtyLineRangeList;
  /** Revision number of last full reconciliation */
  readonly lastReconciledRevision: number;
  /** Whether a background rebuild is pending */
  readonly rebuildPending: M extends "eager" ? false : boolean;
  /**
   * Maximum number of dirty ranges before `mergeDirtyRanges` collapses them
   * into a full-rebuild sentinel. Defaults to 32. Set
   * `DocumentStoreConfig.maxDirtyRanges` to control how often accumulated ranges
   * require a full rebuild.
   */
  readonly maxDirtyRanges: number;
  /**
   * Line counts for chunks declared via DECLARE_CHUNK_METADATA but not yet loaded
   * (or currently evicted).  Keyed by chunk index.
   * DECLARE_CHUNK_METADATA and EVICT_CHUNK add entries when metadata is known.
   * LOAD_CHUNK removes entries.
   */
  readonly unloadedLineCountsByChunk: ReadonlyMap<number, number>;
  /**
   * Cached sum of `unloadedLineCountsByChunk`, maintained by `withLineIndexState`.
   * Keeps total line-count queries O(1) regardless of the number of chunks.
   */
  readonly unloadedLineCount: number;
}

/**
 * Line index state with resolved offsets, no dirty ranges, and no pending rebuild.
 * Use this instead of `LineIndexState<'eager'>` to make mode changes visible at call sites.
 */
export type EagerLineIndexState = LineIndexState<"eager">;

/**
 * Line index state that may have dirty ranges and a pending rebuild.
 * Use this instead of `LineIndexState<'lazy'>` to make mode changes visible at call sites.
 */
export type LazyLineIndexState = LineIndexState<"lazy">;

// =============================================================================
// Selection Types
// =============================================================================

/**
 * A single selection range with anchor and head positions.
 * anchor: where the selection started
 * head: where the selection ends (cursor position)
 */
export interface SelectionRange {
  /** Starting position of the selection (byte offset) */
  readonly anchor: ByteOffset;
  /** Ending position (cursor) of the selection (byte offset) */
  readonly head: ByteOffset;
  /**
   * Chunk placement key of `anchor` (see {@link HistoryAnchor}), present only
   * when the document cannot supply it.
   *
   * Next to a chunk that is not loaded, a byte offset does not say which side
   * of the chunk a position is on. Reed sets this key when a chunk load or
   * eviction, UNDO, REDO, or a checkpoint restore places the endpoint there,
   * so the chunk loads on the correct side of it and text typed there stays
   * where the cursor was. Pass ranges from the state back unchanged to keep
   * it. SET_SELECTION and edit selections also keep it for a range without
   * keys whose offsets match a current range, wherever that range sits in the
   * list, or match it with anchor and head swapped, in which case the keys
   * swap too. A key that does not fit the offset, or that the document gives
   * the endpoint anyway, is dropped.
   */
  readonly anchorAfterChunk?: number;
  /** Chunk placement key of `head`. See `anchorAfterChunk`. */
  readonly headAfterChunk?: number;
}

/**
 * Selection range using character (UTF-16 code unit) offsets.
 * Use this for user-facing APIs where positions correspond to JavaScript string indices.
 * Convert to/from SelectionRange using selectionToCharOffsets/charOffsetsToSelection.
 */
export interface CharSelectionRange {
  readonly anchor: CharOffset;
  readonly head: CharOffset;
}

/**
 * Immutable selection state supporting multiple cursors.
 */
export interface SelectionState {
  /** Array of selection ranges (supports multiple cursors). Always non-empty. */
  readonly ranges: NonEmptyReadonlyArray<SelectionRange>;
  /** Index of the primary selection in ranges array */
  readonly primaryIndex: number;
}

// =============================================================================
// History Types
// =============================================================================

/**
 * A position recorded in history, stored so that chunk loading and eviction do
 * not invalidate it.
 *
 * Loading or evicting a chunk shifts the resident offset of everything after
 * it, so history does not store resident offsets. It stores a pair instead:
 *
 * - `afterChunk` (K): every chunk with index <= K lies wholly before the
 *   position, and every higher chunk lies after it.
 * - `position` (n): the resident offset minus the original byte lengths of the
 *   currently loaded chunks with index <= K.
 *
 * Loading or evicting a chunk `c <= K` changes the resident offset and the
 * subtracted sum by the same amount. A chunk `c > K` changes neither. The pair
 * therefore stays valid, and undo/redo convert it back to a resident offset.
 * Without chunking, `afterChunk` is `-1` and `position` is the plain offset.
 */
export interface HistoryAnchor {
  /**
   * Anchored position. Equal to the byte offset only in documents without
   * chunking. Can be negative when a loaded chunk before it was shortened by edits.
   */
  readonly position: number;
  /** Chunk placement key for `position` (`-1` without chunking). */
  readonly afterChunk: number;
}

/**
 * A single insert change record for undo/redo.
 */
export interface HistoryInsertChange extends HistoryAnchor {
  readonly type: "insert";
  /**
   * Exact bytes to insert, present only when `text` does not encode back to
   * them: text decoded from malformed UTF-8 or a byte order mark. `byteLength`
   * is then their length. Undo and redo insert these bytes, so the document
   * comes back byte for byte.
   */
  readonly bytes?: ReadonlyUint8Array;
  /** Text that was inserted */
  readonly text: string;
  /** Byte length of the inserted text: of `bytes` when present, else of `text` in UTF-8 */
  readonly byteLength: ByteLength;
}

/**
 * A single delete change record for undo/redo.
 */
export interface HistoryDeleteChange extends HistoryAnchor {
  readonly type: "delete";
  /**
   * Exact bytes deleted, present only when `text` does not encode back to
   * them (see `HistoryInsertChange.bytes`). Undo reinserts these bytes.
   */
  readonly bytes?: ReadonlyUint8Array;
  /** Text that was deleted, as decoded */
  readonly text: string;
  /** Byte length of the deleted range: of `bytes` when present, else of `text` in UTF-8 */
  readonly byteLength: ByteLength;
}

/**
 * A single replace change record for undo/redo.
 */
export interface HistoryReplaceChange extends HistoryAnchor {
  readonly type: "replace";
  /** Exact bytes of `text`, when it does not encode back to them */
  readonly bytes?: ReadonlyUint8Array;
  /** Text that was inserted */
  readonly text: string;
  /** Byte length of the inserted text: of `bytes` when present, else of `text` in UTF-8 */
  readonly byteLength: ByteLength;
  /**
   * Exact bytes replaced, present only when `oldText` does not encode back to
   * them (see `HistoryInsertChange.bytes`). Undo reinserts these bytes.
   */
  readonly oldBytes?: ReadonlyUint8Array;
  /** The original text that was replaced, as decoded */
  readonly oldText: string;
  /** Byte length of the replaced range: of `oldBytes` when present, else of `oldText` in UTF-8 */
  readonly oldByteLength: ByteLength;
}

/** An undo/redo change of the text. Narrow on `type` to access `oldText` on 'replace' changes. */
export type HistoryTextChange = HistoryInsertChange | HistoryDeleteChange | HistoryReplaceChange;

/** An undo/redo change. Only a store with `table` records changes other than text. */
export type HistoryChange = HistoryTextChange | LogicalHistoryChange;

/**
 * A selection range stored in history. `anchor` and `head` are anchored
 * positions (see {@link HistoryAnchor}), each with its own placement key.
 */
export interface HistorySelectionRange {
  /** Anchored position where the selection started */
  readonly anchor: number;
  /** Anchored position of the cursor */
  readonly head: number;
  readonly anchorAfterChunk: number;
  readonly headAfterChunk: number;
}

/** A selection stored in history, using anchored positions. */
export interface HistorySelectionState {
  readonly ranges: NonEmptyReadonlyArray<HistorySelectionRange>;
  readonly primaryIndex: number;
}

/** A selection in the history of a table. It names cells, which row and column operations move. */
export interface HistoryCellSelectionState {
  readonly cells: NonEmptyReadonlyArray<HistoryCellRange>;
  readonly primaryIndex: number;
}

/** Every `HistoryEvictionPolicy`, for validating values that arrive at runtime. */
export const HISTORY_EVICTION_POLICIES = ["pin", "drop", "pin-bounded"] as const;

/**
 * What EVICT_CHUNK does when undo or redo history still points inside the chunk.
 * Undo cannot replay a change inside a chunk that is not loaded, so the choice
 * is between keeping the chunk and keeping the history.
 *
 * - `"pin"`: refuse the eviction. The chunk stays loaded until those entries
 *   leave history (HISTORY_CLEAR, a new edit clearing redo, or the history limit).
 *   Every entry can pin a chunk, so only the history limit bounds how many
 *   chunks stay loaded, whatever a ChunkManager's `maxLoadedChunks` is.
 * - `"drop"`: evict anyway and discard the entries that point inside the chunk,
 *   together with every entry that can only be undone or redone after them.
 *   EVICT_CHUNKS, which a ChunkManager sends, still evicts every candidate it
 *   can without discarding history first, then the others in the order given.
 * - `"pin-bounded"` (the default): as `"pin"`, except for an EVICT_CHUNK with
 *   `overLimit`, which evicts as `"drop"` does, and for EVICT_CHUNKS once
 *   evicting every candidate it can without discarding history is not enough:
 *   it then evicts the one that discards the fewest entries each time. History
 *   then keeps the chunks it points into while a ChunkManager's limit allows.
 */
export type HistoryEvictionPolicy = (typeof HISTORY_EVICTION_POLICIES)[number];

/**
 * A group of changes that form a single undo unit.
 */
export interface HistoryEntry {
  /** Changes in this entry (applied as a batch) */
  readonly changes: readonly HistoryChange[];
  /** Selection before this entry was applied, as anchored positions or cells of a table */
  readonly selectionBefore: HistorySelectionState | HistoryCellSelectionState;
  /** Selection after this entry was applied, as anchored positions or cells of a table */
  readonly selectionAfter: HistorySelectionState | HistoryCellSelectionState;
  /** Timestamp when this entry was created */
  readonly timestamp: number;
  /**
   * True for an entry recorded with `groupHistory`. Typing never coalesces
   * into it. Checkpoints do not store it.
   */
  readonly grouped?: boolean;
}

/**
 * The history group of an open transaction with `groupHistory`. Its entry, once
 * it has one, is the newest on the undo stack.
 */
export interface HistoryGroup {
  /** Depth of the transaction that opened the group and closes it */
  readonly depth: number;
  /**
   * Changes of the group's entry, oldest first. Null while it has no entry:
   * before its first edit, and after UNDO, REDO, APPLY_REMOTE, or HISTORY_CLEAR.
   */
  readonly changes: PStack<HistoryChange>;
  /** Selection when the group opened, for its first entry only */
  readonly selectionBefore: HistorySelectionState | HistoryCellSelectionState | null;
  /** True once a limit or an eviction discarded the entry. Nothing more is recorded. */
  readonly discarded: boolean;
}

// =============================================================================
// Persistent Stack
// =============================================================================

/**
 * Internal AVL node for the persistent stack.
 * Constructed only within this module.
 * The `private declare _brand` field (zero runtime overhead) prevents plain
 * object literals from being structurally assignable to `PStack<T>`.
 */
class PStackNode<T> {
  declare private readonly _brand: never;
  readonly value: T;
  readonly left: PStack<T>;
  readonly right: PStack<T>;
  readonly size: number;
  readonly height: number;
  readonly last: T;
  /** Newest stack value, retained for compatibility with earlier snapshots. */
  readonly top: T;

  constructor(value: T, left: PStack<T>, right: PStack<T>) {
    this.value = value;
    this.left = left;
    this.right = right;
    this.size = 1 + (left?.size ?? 0) + (right?.size ?? 0);
    this.height = 1 + Math.max(left?.height ?? 0, right?.height ?? 0);
    this.last = right?.last ?? value;
    this.top = this.last;
  }

  /** Stack without its newest value, retained for compatibility. */
  get rest(): PStack<T> {
    return pstackPopNewest(this as unknown as NonNullable<PStack<T>>)[1];
  }
}

declare const _pstackBrand: unique symbol;

/**
 * Persistent balanced stack with logarithmic push/pop/trimming and automatic
 * structural sharing across snapshots. Empty stack is `null`.
 *
 * The unexported `[_pstackBrand]` symbol prevents external code from constructing
 * a compatible node without a type assertion. Use exported helpers such as
 * `pstackPush` and `pstackPeek` to work with the stack.
 */
export type PStack<T> = null | (PStackNode<T> & { readonly [_pstackBrand]: never });

function pstackNode<T>(value: T, left: PStack<T>, right: PStack<T>): NonNullable<PStack<T>> {
  return Object.freeze(new PStackNode(value, left, right)) as unknown as NonNullable<PStack<T>>;
}

function pstackRotateLeft<T>(node: NonNullable<PStack<T>>): NonNullable<PStack<T>> {
  const pivot = node.right;
  if (pivot === null) return node;
  const moved = pstackNode(node.value, node.left, pivot.left);
  return pstackNode(pivot.value, moved, pivot.right);
}

function pstackRotateRight<T>(node: NonNullable<PStack<T>>): NonNullable<PStack<T>> {
  const pivot = node.left;
  if (pivot === null) return node;
  const moved = pstackNode(node.value, pivot.right, node.right);
  return pstackNode(pivot.value, pivot.left, moved);
}

function pstackBalance<T>(value: T, left: PStack<T>, right: PStack<T>): NonNullable<PStack<T>> {
  const leftHeight = left?.height ?? 0;
  const rightHeight = right?.height ?? 0;

  if (leftHeight > rightHeight + 1) {
    const balancedLeft =
      (left!.left?.height ?? 0) < (left!.right?.height ?? 0) ? pstackRotateLeft(left!) : left!;
    return pstackRotateRight(pstackNode(value, balancedLeft, right));
  }

  if (rightHeight > leftHeight + 1) {
    const balancedRight =
      (right!.right?.height ?? 0) < (right!.left?.height ?? 0) ? pstackRotateRight(right!) : right!;
    return pstackRotateLeft(pstackNode(value, left, balancedRight));
  }

  return pstackNode(value, left, right);
}

/**
 * Join two balanced sequences around `value`, preserving in-order sequence.
 */
export function pstackJoin<T>(left: PStack<T>, value: T, right: PStack<T>): NonNullable<PStack<T>> {
  const leftHeight = left?.height ?? 0;
  const rightHeight = right?.height ?? 0;

  if (leftHeight > rightHeight + 1) {
    return pstackBalance(left!.value, left!.left, pstackJoin(left!.right, value, right));
  }
  if (rightHeight > leftHeight + 1) {
    return pstackBalance(right!.value, pstackJoin(left, value, right!.left), right!.right);
  }
  return pstackNode(value, left, right);
}

/**
 * Split before `index`, returning the oldest prefix and newest suffix.
 */
function pstackSplit<T>(stack: PStack<T>, index: number): [PStack<T>, PStack<T>] {
  if (stack === null) return [null, null];
  if (index <= 0) return [null, stack];
  if (index >= stack.size) return [stack, null];

  const leftSize = stack.left?.size ?? 0;
  if (index <= leftSize) {
    const [prefix, suffixLeft] = pstackSplit(stack.left, index);
    return [prefix, pstackJoin(suffixLeft, stack.value, stack.right)];
  }

  const [prefixRight, suffix] = pstackSplit(stack.right, index - leftSize - 1);
  return [pstackJoin(stack.left, stack.value, prefixRight), suffix];
}

function pstackPopNewest<T>(stack: NonNullable<PStack<T>>): [T, PStack<T>] {
  if (stack.right === null) return [stack.value, stack.left];
  const [value, nextRight] = pstackPopNewest(stack.right);
  return [value, pstackBalance(stack.value, stack.left, nextRight)];
}

export const pstackEmpty = <T>(): PStack<T> => null;
export const pstackPush = <T>(s: PStack<T>, v: T): PStack<T> => pstackJoin(s, v, null);
export const pstackPeek = <T>(s: PStack<T>): T | undefined => s?.last;
export const pstackPop = <T>(s: NonNullable<PStack<T>>): [T, PStack<T>] => pstackPopNewest(s);
export const pstackSize = <T>(s: PStack<T>): number => s?.size ?? 0;
export const pstackToArray = <T>(s: PStack<T>): T[] => {
  const arr = Array.from<T>({ length: s?.size ?? 0 });
  const stack: NonNullable<PStack<T>>[] = [];
  let current = s;
  let index = 0;
  while (current !== null || stack.length > 0) {
    while (current !== null) {
      stack.push(current);
      current = current.left;
    }
    const node = stack.pop()!;
    arr[index++] = node.value;
    current = node.right;
  }
  return arr;
};

export const pstackFromArray = <T>(arr: readonly T[]): PStack<T> => {
  function build(start: number, end: number): PStack<T> {
    if (start >= end) return null;
    const middle = Math.floor((start + end) / 2);
    return pstackNode(arr[middle]!, build(start, middle), build(middle + 1, end));
  }
  return build(0, arr.length);
};

/**
 * Keep at most `maxSize` entries, retaining the newest ones.
 *
 * Cost: O(log n) via a persistent AVL split. The retained suffix shares
 * untouched subtrees with the input stack, so saturated history does not rebuild
 * or allocate `maxSize` nodes after every edit.
 *
 * Returns the original stack unchanged (O(1)) when stack.size ≤ maxSize.
 */
export const pstackTrimToSize = <T>(stack: PStack<T>, maxSize: number): PStack<T> => {
  if (stack === null || stack.size <= maxSize) return stack;
  if (maxSize <= 0) return null;
  return pstackSplit(stack, stack.size - maxSize)[1];
};

// =============================================================================
// History Types
// =============================================================================

/**
 * Immutable history state for undo/redo.
 * `undoStack` and `redoStack` use persistent stacks for O(1) structural
 * sharing across transaction snapshots.
 */
export interface HistoryState {
  /** Stack of undo entries (most recent on top) */
  readonly undoStack: PStack<HistoryEntry>;
  /** Stack of redo entries (most recent on top) */
  readonly redoStack: PStack<HistoryEntry>;
  /** Maximum number of entries to keep. 0 records no history. */
  readonly limit: number;
  /** Maximum estimated size of the entries kept (see `historyMaxBytes`). Absent means none. */
  readonly maxBytes?: number;
  /** Present while a transaction with `groupHistory` is open */
  readonly group?: HistoryGroup;
  /** Timeout in ms for coalescing consecutive same-type changes (0 = disabled) */
  readonly coalesceTimeout: number;
  /** What EVICT_CHUNK does when history points inside the chunk */
  readonly evictionPolicy: HistoryEvictionPolicy;
}

// =============================================================================
// Document Metadata Types
// =============================================================================

/**
 * Document metadata that doesn't affect content.
 */
export interface DocumentMetadata {
  /** File path if loaded from file */
  readonly filePath?: string | undefined;
  /** Internal and streamed-file encoding. Reed currently supports UTF-8 only. */
  readonly encoding: "utf-8";
  /** Line ending style */
  readonly lineEnding: "lf" | "crlf" | "cr";
  /** When true, inserted text is normalized to match `lineEnding` */
  readonly normalizeInsertedLineEndings: boolean;
  /** Whether document has unsaved changes */
  readonly isDirty: boolean;
  /** Last save timestamp */
  readonly lastSaved?: number | undefined;
}

// =============================================================================
// Main Document State
// =============================================================================

/**
 * Immutable document state snapshot.
 * All properties are read-only and structurally shared between revisions.
 */
export interface DocumentState<M extends EvaluationMode = EvaluationMode> {
  /**
   * State revision. Increments by 1 for content edits
   * (INSERT/DELETE/REPLACE/APPLY_REMOTE), SET_SELECTION, MARK_SAVED,
   * HISTORY_CLEAR, UNDO/REDO, and LOAD_CHUNK/EVICT_CHUNK when they change state.
   * LOAD_CHUNKS and EVICT_CHUNKS increment it by 1 per chunk loaded or evicted.
   * UNDO/REDO also increments it when it drops a stale entry instead.
   * Reconciliation, CREATE_ATTENTION/DELETE_ATTENTION, and DECLARE_CHUNK_METADATA
   * can return a new state reference without incrementing the revision. See the "Revision
   * semantics" section in docs/invariants.md for the full contract.
   */
  readonly revision: number;
  /**
   * Counter incremented by each SET_SELECTION action that changes the
   * selection, and by nothing else. A SET_SELECTION with the current ranges
   * returns the same state and moves neither counter.
   *
   * `revision` also changes for content edits, so use `selectionRevision` to
   * detect SET_SELECTION actions. To skip content recomputation, compare
   * `state.pieceTable === prev.pieceTable`. Structural sharing makes this an
   * O(1) identity check, including across selection-only changes.
   *
   * Other actions move the selection without changing this counter: local
   * edits (INSERT, DELETE, REPLACE) and remote ones (APPLY_REMOTE), which move
   * it past the edited text; UNDO and REDO; and LOAD_CHUNK, LOAD_CHUNKS,
   * EVICT_CHUNK, or EVICT_CHUNKS, which shift offsets after the loaded or
   * evicted chunks. An eviction also collapses an endpoint inside an evicted
   * chunk to where that chunk was. To redraw the caret on every selection
   * change, compare `state.selection !== prev.selection` (or listen for
   * 'selection-change'). An action that leaves the selection in place keeps
   * the same selection object.
   */
  readonly selectionRevision: number;
  /** Piece table containing the document content */
  readonly pieceTable: PieceTableState;
  /** Line index for O(log n) line lookups */
  readonly lineIndex: LineIndexState<M>;
  /** Current selection state */
  readonly selection: SelectionState;
  /** Undo/redo history */
  readonly history: HistoryState;
  /** Document metadata */
  readonly metadata: DocumentMetadata;
  /**
   * Piece-anchored references that survive edits.
   * This layer is independent of the piece table and line index.
   * Content edits (INSERT/DELETE/REPLACE/APPLY_REMOTE/UNDO/REDO) migrate points
   * automatically. CREATE_ATTENTION and DELETE_ATTENTION change the set.
   */
  readonly attention: AttentionLayerState;
  /** Rows and columns of the table, in a store created with `table` only. */
  readonly table?: TableState;
}

// =============================================================================
// Configuration Types
// =============================================================================

/**
 * Choose either a preset `reconcileMode` or a custom `scheduler` factory or instance.
 * The two options are mutually exclusive.
 */
type ReconcileModeConfig = { reconcileMode?: "idle" | "sync" | "none"; scheduler?: never };
type CustomSchedulerConfig = {
  scheduler: ReconciliationScheduler | ReconciliationSchedulerFactory;
  reconcileMode?: never;
};
export type ReconcileOptions = ReconcileModeConfig | CustomSchedulerConfig;

/**
 * Runtime settings for diagnostics and reconciliation scheduling.
 *
 * `createDocumentStoreFromCheckpoint` accepts these settings (see
 * `DocumentStoreRestoreConfig`) and restores state settings, such as content,
 * history limit, line ending, and chunk layout, from the checkpoint.
 */
export type DocumentStoreRuntimeConfig = { logger?: ReedLogger } & ReconcileOptions;

/**
 * Settings `createDocumentStoreFromCheckpoint` accepts: the runtime settings,
 * plus `historyEvictionPolicy`, `historyMaxBytes` and `table`.
 *
 * `historyEvictionPolicy` replaces the policy stored in the checkpoint. The
 * policy only decides what a later EVICT_CHUNK does, so it can change on
 * restore. A version 1 checkpoint stores none and restores with
 * `"pin-bounded"` unless this is set.
 *
 * `historyMaxBytes` replaces the limit stored in the checkpoint. Restored history
 * past it stays until the next edit, which reports what it discards as
 * `history-drop`. Checkpoints of version 1 and 2 store no limit.
 *
 * `table` makes the store edit a table, whether or not the store that was saved did.
 * A checkpoint that holds changes of a table needs it.
 */
export type DocumentStoreRestoreConfig = DocumentStoreRuntimeConfig &
  Pick<DocumentStoreConfigBase, "historyEvictionPolicy" | "historyMaxBytes" | "table">;

export interface ReedLogger {
  warn?(message: string, ...args: readonly unknown[]): void;
  error?(message: string, ...args: readonly unknown[]): void;
}

export interface DocumentStoreConfigBase {
  /** Initial document content */
  content?: string;
  /**
   * Optional diagnostics sink for caught callback failures, and for warnings
   * such as undo history an EVICT_CHUNKS discarded or a chunk load the store
   * rejected.
   *
   * Without a logger, Reed uses `globalThis.reportError` when available and
   * falls back to `console.error` for failures. It then warns of history an
   * eviction discarded only through the `logger` of a ChunkManager managing
   * the store, and gives no other warnings.
   */
  logger?: ReedLogger;
  /** Maximum history entries (default: 1000). Set 0 to record no history. */
  historyLimit?: number;
  /**
   * Maximum estimated size of the undo history in bytes (default: no limit).
   * Counts the UTF-8 text of each change plus a fixed amount per change and per
   * entry.
   *
   * An edit that takes history past the limit discards the oldest entries
   * whole, including its own entry when that alone is too large. A store with
   * events reports it as `history-drop`. A transaction with `groupHistory` whose
   * entry was discarded records nothing more.
   */
  historyMaxBytes?: number;
  /**
   * Load the content as chunks (default: false). Requires empty `content`.
   *
   * Chunk lengths can vary. To have them checked, and to know how many chunks
   * there are, pass `totalFileSize` and declare every chunk in one
   * DECLARE_CHUNK_METADATA before the first load, as
   * `createStreamingDocumentLoader` does. `planFixedChunks` makes the metadata
   * for chunks of one size.
   */
  chunked?: boolean;
  /**
   * Edit the document as a table (default: off). The text must be in the canonical
   * form, which `planRowAlignedChunks` makes from CSV and TSV. The store then has
   * `table` functions that change rows, columns and cells, and other edits have to
   * stay inside one cell.
   *
   * With `chunked`, pass `totalFileSize` and declare every chunk, its line count,
   * and the number of columns before the first load.
   */
  table?: TableConfig;
  /** File encoding. Reed currently supports UTF-8 only. */
  encoding?: "utf-8";
  /** Line ending style (default: 'lf') */
  lineEnding?: "lf" | "crlf" | "cr";
  /**
   * When `true`, text inserted via INSERT or REPLACE actions is normalized to
   * match `lineEnding` before being applied. Defaults to `false` (no coercion).
   *
   * Enable this to prevent silent line-ending drift when the document has a
   * declared `lineEnding` style. When disabled, inserts are stored verbatim.
   */
  normalizeInsertedLineEndings?: boolean;
  /** Timeout in ms for grouping consecutive undo entries (default: 0, disabled) */
  undoGroupTimeout?: number;
  /**
   * What EVICT_CHUNK does when undo or redo history still points inside the
   * chunk (default: `"pin-bounded"`, refuse the eviction unless a ChunkManager
   * cannot otherwise stay within `maxLoadedChunks`). See `HistoryEvictionPolicy`.
   */
  historyEvictionPolicy?: HistoryEvictionPolicy;
  /**
   * Total file size in bytes, declared before chunk loading begins.
   * Must be a non-negative safe integer. The lengths of a declared layout must
   * add up to it. Zero or omitted means the total size is unknown, except that zero
   * with `table` is an empty file.
   */
  totalFileSize?: number;
  /**
   * Maximum number of disjoint dirty line ranges before `mergeDirtyRanges`
   * marks the index for a full rebuild (default: 32).
   *
   * Increase the threshold to defer O(n) rebuilds while retaining more ranges.
   * Decrease it to trigger rebuilds sooner.
   */
  maxDirtyRanges?: number;
}

/**
 * Configuration options for creating a document store.
 *
 * Choose either `reconcileMode` or `scheduler`. Providing both is a compile error.
 * Use `reconcileMode` for the built-in presets or `scheduler` for a custom factory.
 * Pre-built scheduler instances remain supported for backward compatibility.
 */
export type DocumentStoreConfig = DocumentStoreConfigBase & ReconcileOptions;
