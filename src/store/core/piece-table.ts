/**
 * Store document pieces in an immutable red-black tree.
 * Tree updates share unchanged subtrees with earlier versions.
 *
 * Cost typing policy: use explicit boundaries (`$unsafeDeclare`, `$prove`, `$proveCtx`)
 * for compute regions (see `src/types/cost-doc.ts`).
 */

import { carryPieceIdentityIndex } from "./piece-identity-index.js";

import type { PieceNode, PieceTableState, BufferReference } from "../../types/state.js";
import {
  byteOffset,
  byteLength,
  pieceID,
  type ByteOffset,
  type ByteLength,
  type PieceID,
} from "../../types/branded.js";
import {
  $beginCost,
  $prove,
  $proveCtx,
  $checked,
  $from,
  $lift,
  $pipe,
  $andThen,
  $map,
  type ConstCost,
  type LogCost,
  type LinearCost,
  type NLogNCost,
} from "../../types/cost-doc.js";
import {
  createPieceNode,
  createChunkPieceNode,
  generatePieceID,
  withPieceNode,
  freezePieceTableState,
} from "./state.js";
import { unwrapReadonlyUint8Array } from "./runtime-readonly.js";
import {
  buildBalanced,
  ensureBlackRoot,
  fixInsertWithPath,
  joinBalanced,
  joinTrees,
  type WithNodeFn,
  type InsertionPathEntry,
  type RootToLeafInsertPath,
} from "./rb-tree.js";
import { textEncoder, textDecoder, contentDecoder, isContinuationByte } from "./encoding.js";
import { GrowableBuffer } from "./growable-buffer.js";
import {
  NO_CHUNK,
  asFittedKey,
  keyFitsAt,
  pieceKey,
  placementKey,
  residentStartIsFileStart,
} from "./chunk-anchor.js";
import type { FittedKey } from "./chunk-anchor.js";
import { lastPiece, pieceAt } from "./piece-search.js";
import type { PathEntry } from "./piece-search.js";
import { inOrderPieces } from "./piece-table-stream.js";

export { getValueStream, inOrderPieces } from "./piece-table-stream.js";
export { residentStartIsFileStart } from "./chunk-anchor.js";
export type { DocumentChunk, StreamOptions } from "./piece-table-stream.js";

// =============================================================================
// Chunk Integrity
// =============================================================================

/**
 * Validate that a chunk's byte length is consistent with the declared file
 * geometry. Reject a chunk whose length contradicts
 * `ChunkMetadata.byteLength`, exceeds `chunkSize`, or extends past a known
 * `totalFileSize`. These lengths are inconsistent with backing-file offsets.
 * Returns true when the length is acceptable, including when the relevant
 * geometry is unknown (no declared metadata, `totalFileSize === 0`).
 *
 * With a declared layout, only the declared length is accepted, and only for a
 * chunk in the layout. The rest applies without one.
 *
 * Chunk `i` is taken to start at byte `i * chunkSize` of the file, so with a
 * known `totalFileSize` it must end at or before that size. Chunks of varying
 * length packed one after another therefore fail near the end of the file.
 *
 * This check does not require every chunk but the last to be full. A shorter
 * chunk with no declared metadata passes, and checkpoint restore accepts it by
 * this same check. DECLARE_CHUNK_METADATA is stricter when `totalFileSize` is
 * known, and requires the exact length,
 * `min(chunkSize, totalFileSize - i * chunkSize)`.
 */
export function isChunkByteLengthValid(
  pieceTable: Pick<
    PieceTableState,
    "chunkSize" | "chunkOffsets" | "totalFileSize" | "chunkMetadata"
  >,
  chunkIndex: number,
  byteLength: number,
): boolean {
  const { chunkSize, chunkOffsets, totalFileSize, chunkMetadata } = pieceTable;
  const declared = chunkMetadata.get(chunkIndex);
  if (chunkOffsets !== null) return declared !== undefined && byteLength === declared.byteLength;
  if (declared !== undefined && byteLength !== declared.byteLength) return false;
  if (chunkSize > 0 && byteLength > chunkSize) return false;
  if (totalFileSize > 0 && chunkIndex * chunkSize + byteLength > totalFileSize) return false;
  return true;
}

/** The declared geometry `isChunkByteLengthValid` checks a chunk against, for messages. */
export function describeChunkGeometry(
  pieceTable: Parameters<typeof isChunkByteLengthValid>[0],
  chunkIndex: number,
): string {
  const { chunkSize, chunkOffsets, totalFileSize, chunkMetadata } = pieceTable;
  const declared = chunkMetadata.get(chunkIndex);
  return (
    (chunkOffsets === null
      ? `chunkSize=${chunkSize}`
      : `declared chunks=${chunkOffsets.length - 1}`) +
    (declared !== undefined ? `, declared byteLength=${declared.byteLength}` : "") +
    (totalFileSize > 0 ? `, totalFileSize=${totalFileSize}` : "")
  );
}

// =============================================================================
// In-Order Traversal Helpers
// =============================================================================

/**
 * Iterative in-order traversal of the piece tree.
 * Calls `visitor(node, pieceStart)` for each node in document order, where
 * `pieceStart` is the byte offset of that node's first byte in the document.
 * Returns early (stops iteration) if `visitor` returns `true`.
 */
export function pieceTableInOrder(
  root: PieceNode | null,
  visitor: (node: PieceNode, pieceStart: number) => boolean | void,
): void {
  for (const { piece, docOffset } of inOrderPieces(root)) {
    if (visitor(piece, docOffset) === true) return;
  }
}

// Type-safe wrapper for withPieceNode to use with generic R-B tree functions
const withPiece: WithNodeFn<PieceNode> = withPieceNode;

// =============================================================================
// Buffer Access Helpers
// =============================================================================

/**
 * Create a BufferReference from a piece node.
 * Provides a type-safe way to reference buffer locations.
 */
export function getPieceBufferRef(piece: PieceNode): BufferReference {
  if (piece.bufferType === "chunk") {
    return {
      bufferType: "chunk",
      chunkIndex: piece.chunkIndex,
      start: piece.start,
      length: piece.length,
    };
  }
  return {
    bufferType: piece.bufferType,
    start: piece.start,
    length: piece.length,
  };
}

/**
 * Get the raw buffer (Uint8Array) for a buffer reference.
 * Use this when you need direct buffer access.
 * For 'chunk' references the buffer contains the full chunk. Use `ref.start`
 * as the offset into it.
 * Prefer getBufferSlice when you only need the bytes covered by the reference.
 */
export function getBuffer(state: PieceTableState, ref: BufferReference): Uint8Array {
  switch (ref.bufferType) {
    case "original":
      return new Uint8Array(unwrapReadonlyUint8Array(state.originalBuffer));
    case "add":
      return new Uint8Array(
        unwrapReadonlyUint8Array(state.addBuffer.subarray(0, state.addBuffer.length)),
      );
    case "chunk": {
      const chunk = state.chunkMap.get(ref.chunkIndex);
      if (chunk === undefined) throw new Error(`Chunk ${ref.chunkIndex} is not loaded`);
      return new Uint8Array(unwrapReadonlyUint8Array(chunk));
    }
    default: {
      const _never: never = ref;
      throw new Error(`Unknown buffer type: ${JSON.stringify(_never)}`);
    }
  }
}

/**
 * Read the bytes covered by a buffer reference.
 */
export function getBufferSlice(state: PieceTableState, ref: BufferReference): Uint8Array {
  switch (ref.bufferType) {
    case "original":
      return unwrapReadonlyUint8Array(state.originalBuffer).slice(
        ref.start,
        ref.start + ref.length,
      );
    case "add":
      return state.addBuffer.rawSubarray(ref.start, ref.start + ref.length).slice();
    case "chunk": {
      const chunk = state.chunkMap.get(ref.chunkIndex);
      if (chunk === undefined) throw new Error(`Chunk ${ref.chunkIndex} is not loaded`);
      return unwrapReadonlyUint8Array(chunk).slice(ref.start, ref.start + ref.length);
    }
    default: {
      const _never: never = ref;
      throw new Error(`Unknown buffer type: ${JSON.stringify(_never)}`);
    }
  }
}

/**
 * Get the buffer for a piece node directly.
 * Convenience function that combines getPieceBufferRef and getBuffer.
 * Use `piece.start` as the offset into the full buffer returned for 'chunk' pieces.
 * Prefer getBufferSlice when you need only the bytes covered by the piece.
 */
export function getPieceBuffer(state: PieceTableState, piece: PieceNode): Uint8Array {
  switch (piece.bufferType) {
    case "original":
      return new Uint8Array(unwrapReadonlyUint8Array(state.originalBuffer));
    case "add":
      return new Uint8Array(
        unwrapReadonlyUint8Array(state.addBuffer.subarray(0, state.addBuffer.length)),
      );
    case "chunk": {
      const chunk = state.chunkMap.get(piece.chunkIndex);
      if (chunk === undefined) throw new Error(`Chunk ${piece.chunkIndex} is not loaded`);
      return new Uint8Array(unwrapReadonlyUint8Array(chunk));
    }
    default: {
      const _never: never = piece;
      throw new Error(`Unknown buffer type: ${String(_never)}`);
    }
  }
}

function getPieceBufferRaw(
  state: PieceTableState,
  piece: PieceNode,
  start = 0,
  end: number = piece.length,
): Uint8Array {
  switch (piece.bufferType) {
    case "original":
      return unwrapReadonlyUint8Array(state.originalBuffer).subarray(
        piece.start + start,
        piece.start + end,
      );
    case "add":
      return state.addBuffer.rawSubarray(piece.start + start, piece.start + end);
    case "chunk": {
      const chunk = state.chunkMap.get(piece.chunkIndex);
      if (chunk === undefined) throw new Error(`Chunk ${piece.chunkIndex} is not loaded`);
      return unwrapReadonlyUint8Array(chunk).subarray(piece.start + start, piece.start + end);
    }
    default: {
      const _never: never = piece;
      throw new Error(`Unknown buffer type: ${String(_never)}`);
    }
  }
}

/**
 * Read the raw byte value at a single document offset.
 * Returns -1 if the offset is out of range.
 * Find the piece in O(log n) with `findPieceAtPosition`.
 */
export function getRawByte(state: PieceTableState, docOffset: ByteOffset): number {
  const location = findPieceAtPosition(state.root, docOffset);
  if (location === null) return -1;
  const { node, offsetInPiece } = location;
  return getPieceBufferRaw(state, node, offsetInPiece, offsetInPiece + 1)[0] ?? -1;
}

/**
 * Return whether `position` is a valid UTF-8 code-point boundary.
 *
 * Document start/end are always boundaries. Inside the document, a position is
 * valid when the byte at that position is not a UTF-8 continuation byte
 * (`10xxxxxx`). This is O(log n) and does not decode the surrounding text.
 */
export function isUtf8Boundary(state: PieceTableState, position: ByteOffset): boolean {
  if (position < 0 || position > state.totalLength) return false;
  if (position === 0 || position === state.totalLength) return true;
  const byte = getRawByte(state, position);
  return byte >= 0 && !isContinuationByte(byte);
}

// =============================================================================
// Types
// =============================================================================

/**
 * Result of finding a piece at a document position.
 */
export interface PieceLocation {
  /** The piece node containing the position */
  node: PieceNode;
  /** Offset within the piece where the position falls */
  offsetInPiece: number;
  /** Document offset where this piece starts */
  pieceStartOffset: number;
  /** Path from root to this node (for tree modifications) */
  path: readonly PathEntry[];
}

export type { PathEntry } from "./piece-search.js";

// =============================================================================
// Tree Traversal
// =============================================================================

/**
 * Find the piece containing a document position.
 * Returns null if tree is empty or position is out of bounds.
 */
export function findPieceAtPosition(
  root: PieceNode | null,
  position: ByteOffset,
): LogCost<PieceLocation> | null {
  const path: PathEntry[] = [];
  const hit = pieceAt(root, position, path);
  if (hit === null) return null;
  return $proveCtx($beginCost("O(log n)"), {
    node: hit.node,
    offsetInPiece: position - hit.pieceStart,
    pieceStartOffset: hit.pieceStart,
    path,
  });
}

/**
 * Find the piece at the end of the document (rightmost node).
 */
export function findLastPiece(root: PieceNode | null): LogCost<PieceLocation> | null {
  const path: PathEntry[] = [];
  const hit = lastPiece(root, path);
  if (hit === null) return null;
  return $proveCtx($beginCost("O(log n)"), {
    node: hit.node,
    offsetInPiece: hit.node.length,
    pieceStartOffset: hit.pieceStart,
    path,
  });
}

/**
 * Collect all pieces in document order (in-order traversal).
 */
export function collectPieces(root: PieceNode | null): LinearCost<readonly PieceNode[]> {
  const result: PieceNode[] = [];
  const stack: PieceNode[] = [];
  let current: PieceNode | null = root;
  while (current !== null || stack.length > 0) {
    while (current !== null) {
      stack.push(current);
      current = current.left;
    }
    current = stack.pop()!;
    result.push(current);
    current = current.right;
  }
  return $proveCtx($beginCost("O(n)"), result);
}

// =============================================================================
// Red-Black Tree Insert (Immutable)
// =============================================================================

/**
 * Insert a new piece into the tree at the given document position.
 * Returns the new root of the tree.
 */
export function rbInsertPiece(
  root: PieceNode | null,
  position: number,
  bufferType: "original" | "add",
  start: ByteOffset,
  length: ByteLength,
  id: PieceID = generatePieceID(),
  afterChunk: number = NO_CHUNK,
): LogCost<PieceNode> {
  // Create the new node (always red initially)
  const newPiece = createPieceNode(bufferType, start, length, "red", null, null, id, afterChunk);

  if (root === null) {
    // Empty tree - new node becomes black root
    return $proveCtx($beginCost("O(log n)"), withPieceNode(newPiece, { color: "black" }));
  }

  // Insert using standard BST insertion, collecting new nodes along insertion path
  const insertPath = bstInsert(root, position, newPiece);

  // Fix Red-Black violations using path-based O(log n) approach
  return $proveCtx($beginCost("O(log n)"), fixInsertWithPath(insertPath, withPiece));
}

/**
 * BST insertion that returns the insertion path of newly-created nodes.
 * The path is ordered root-to-leaf-parent, with each entry containing
 * the new node and the direction taken to descend.
 */
function bstInsert(
  root: PieceNode,
  position: number,
  newNode: PieceNode,
): RootToLeafInsertPath<PieceNode> {
  // Phase 1: descend root-to-leaf, collecting (node, direction) in document order.
  const descent: InsertionPathEntry<PieceNode>[] = [];
  let current: PieceNode = root;
  let offset = 0;

  while (true) {
    const leftLength = current.left?.subtreeLength ?? 0;
    const pieceStart = offset + leftLength;

    if (position <= pieceStart) {
      descent.push({ node: current, direction: "left" });
      if (current.left === null) break;
      current = current.left;
    } else {
      const newOffset = pieceStart + current.length;
      descent.push({ node: current, direction: "right" });
      if (current.right === null) break;
      current = current.right;
      offset = newOffset;
    }
  }

  // Phase 2 rebuilds nodes from the bottom up, reusing descent to avoid another allocation.
  // We process i from high to low, reading descent[i] before overwriting it, so there
  // is no aliasing between the read of the original node and the write of the rebuilt one.
  let child: PieceNode = newNode;
  for (let i = descent.length - 1; i >= 0; i--) {
    const { node, direction } = descent[i]!;
    const rebuilt =
      direction === "left"
        ? withPieceNode(node, { left: child })
        : withPieceNode(node, { right: child });
    descent[i] = { node: rebuilt, direction };
    child = rebuilt;
  }

  return descent as unknown as RootToLeafInsertPath<PieceNode>;
}

// =============================================================================
// Piece Splitting
// =============================================================================

/**
 * Split a piece into two pieces at the given offset within the piece.
 * Returns [leftPiece, rightPiece, splitRecord] or [piece, null, null] if at boundary.
 *
 * A split preserves the original piece's ID on the left and creates a fresh ID on the right.
 * `splitRecord` is non-null whenever an actual split took place and is used by
 * the Attention Layer to migrate AttentionPoints on the right half.
 *
 * The caller (`insertWithSplit`) is responsible for re-inserting both halves
 * into the tree: it uses `replacePieceInTree` to place the left half (which
 * restores the original children) and `rbReInsertPiece` for the right half
 * (which strips children before BST re-insertion).
 */
export function splitPiece(
  piece: PieceNode,
  offsetInPiece: number,
  rightID: PieceID = generatePieceID(),
): [PieceNode, PieceNode | null, SplitRecord | null] {
  if (offsetInPiece <= 0) {
    return [piece, null, null];
  }
  if (offsetInPiece >= piece.length) {
    return [piece, null, null];
  }

  let leftPiece: PieceNode;
  let rightPiece: PieceNode;

  if (piece.bufferType === "chunk") {
    leftPiece = createChunkPieceNode(
      piece.chunkIndex,
      piece.start,
      byteLength(offsetInPiece),
      piece.color,
      piece.left,
      null,
      piece.id, // left half inherits the original ID
    );
    rightPiece = createChunkPieceNode(
      piece.chunkIndex,
      byteOffset(piece.start + offsetInPiece),
      byteLength(piece.length - offsetInPiece),
      "red",
      null,
      piece.right,
      rightID,
    );
  } else {
    leftPiece = createPieceNode(
      piece.bufferType,
      piece.start,
      byteLength(offsetInPiece),
      piece.color,
      piece.left,
      null,
      piece.id, // left half inherits the original ID
      pieceKey(piece),
    );
    rightPiece = createPieceNode(
      piece.bufferType,
      byteOffset(piece.start + offsetInPiece),
      byteLength(piece.length - offsetInPiece),
      "red",
      null,
      piece.right,
      rightID,
      pieceKey(piece),
    );
  }

  const splitRecord: SplitRecord = {
    originalID: piece.id,
    rightID: rightPiece.id,
    splitOffset: offsetInPiece,
  };

  return [leftPiece, rightPiece, splitRecord];
}

// =============================================================================
// Piece Table Operations
// =============================================================================

/**
 * Describes a piece split that occurred during an insert operation.
 * Used by the Attention Layer to migrate AttentionPoints whose piece was split.
 *
 * When a piece is split in two:
 * - The left half keeps `originalID` (bytes 0..splitOffset of the original)
 * - The right half gets `rightID`   (bytes splitOffset..end of the original)
 *
 * Any AttentionPoint (originalID, boundary > splitOffset) must be rewritten to
 * (rightID, boundary - splitOffset).
 */
export interface SplitRecord {
  /** Original piece ID retained by the left half of the split. */
  readonly originalID: PieceID;
  /** ID of the new right half (fresh ID). */
  readonly rightID: PieceID;
  /** Byte offset within the original piece where the split occurred. */
  readonly splitOffset: number;
}

/**
 * Result of a piece table insert operation.
 * Includes the new state and the byte length of the inserted text,
 * avoiding the need for callers to re-encode text or diff totalLength.
 *
 * `splits` is non-empty only when the insert landed inside an existing piece
 * and caused it to be split. The Attention Layer uses this to migrate
 * AttentionPoints that referenced the split piece.
 */
export interface PieceTableInsertResult {
  state: PieceTableState;
  insertedByteLength: number;
  splits: readonly SplitRecord[];
}

/**
 * Insert text into the piece table at the given position.
 * Returns the new state and the UTF-8 byte length of the inserted text.
 *
 * `text` may also be raw bytes, inserted as they are. History replay uses this
 * to restore deleted bytes that do not survive decoding (see
 * `HistoryDeleteChange.bytes`).
 *
 * `afterChunk` defaults to the gap key at `position` that inserted text takes
 * (see `placementKey`). An empty tree has no gap to read, so the default there
 * is `-1`. Pass the key when the caller knows where the text belongs in the
 * file: the document reducer passes the key a cursor at `position` holds.
 *
 * Keys never decrease in document order, and loading, reload placement and
 * anchored positions all rely on it. A given key that would break that order at
 * `position` (see `keyFitsAt`) means the caller computed it wrongly, so the
 * insert throws a RangeError instead of placing the text under another key.
 */
export function pieceTableInsert(
  state: PieceTableState,
  position: ByteOffset,
  text: string | Uint8Array,
  afterChunk?: number,
): LinearCost<PieceTableInsertResult> {
  if (text.length > 0 && afterChunk !== undefined) assertKeyFits(state, position, afterChunk);
  return pieceTableInsertFitted(
    state,
    position,
    text,
    afterChunk === undefined ? undefined : asFittedKey(afterChunk),
  );
}

/** Throw a RangeError when `key` does not fit at `position` (see `keyFitsAt`). */
function assertKeyFits(state: PieceTableState, position: number, key: number): void {
  if (!keyFitsAt(state, position, key)) {
    throw new RangeError(
      `placement key ${key} does not fit at offset ${position}: ` +
        `inserting there would put placement keys out of document order`,
    );
  }
}

/**
 * `pieceTableInsert` without the check that `afterChunk` fits at `position`.
 *
 * For callers that derived the key from the document they insert into, such
 * as `insertionKey` or `placementRuns`, which only return keys that fit there.
 * Checking again would cost two more tree walks on every keystroke. The key is
 * a `FittedKey`, which only those derivations produce. A key that does not fit
 * breaks the key order, so a key that comes from outside the document, such as
 * a recorded history key, goes through `pieceTableInsert`.
 */
export function pieceTableInsertFitted(
  state: PieceTableState,
  position: ByteOffset,
  text: string | Uint8Array,
  afterChunk?: FittedKey,
): LinearCost<PieceTableInsertResult> {
  if (text.length === 0)
    return $proveCtx($beginCost("O(n)"), {
      state,
      insertedByteLength: 0,
      splits: [],
    });

  const key = afterChunk ?? placementKey(state, position, undefined, "before");

  const textBytes = typeof text === "string" ? textEncoder.encode(text) : text;
  return insertAddPiece(
    state,
    position,
    state.addBuffer.length,
    textBytes.length,
    key,
    state.addBuffer.append(textBytes),
  );
}

/**
 * `state` with a placeholder for `length` bytes at `position` under placement
 * key `afterChunk`: an add piece that reads no bytes, and no bytes move. Only
 * the lengths and keys of the result may be read. Checks that replay history
 * over a copy of a document, which need nothing else, use it. A key that does
 * not fit at `position` throws a RangeError, as in `pieceTableInsert`. O(log n).
 */
export function pieceTableInsertPlaceholder(
  state: PieceTableState,
  position: ByteOffset,
  length: number,
  afterChunk: number,
): PieceTableState {
  if (length <= 0) return state;
  assertKeyFits(state, position, afterChunk);
  return insertAddPiece(state, position, 0, length, afterChunk, state.addBuffer).state;
}

/**
 * `state` with an add piece reading [start, start + length) of `addBuffer`
 * inserted at `position` under key `key`, and `addBuffer` as its add buffer.
 */
function insertAddPiece(
  state: PieceTableState,
  position: ByteOffset,
  newAddStart: number,
  length: number,
  key: number,
  addBuffer: PieceTableState["addBuffer"],
): LinearCost<PieceTableInsertResult> {
  let nextPieceID = state.nextPieceID;
  const allocatePieceID = (): PieceID => pieceID(`p${nextPieceID++}`);

  // Handle empty tree
  if (state.root === null) {
    const newRoot = createPieceNode(
      "add",
      byteOffset(newAddStart),
      byteLength(length),
      "black",
      null,
      null,
      allocatePieceID(),
      key,
    );
    return $proveCtx($beginCost("O(n)"), {
      state: freezePieceTableState({
        ...state,
        root: carryPieceIdentityIndex(state.root, newRoot),
        addBuffer,
        totalLength: length,
        nextPieceID,
      }),
      insertedByteLength: length,
      splits: [],
    });
  }

  const found = findPieceAtPosition(state.root, position);
  // Only an insert between two pieces, or at the end, can continue a piece.
  if (found === null || found.offsetInPiece === 0) {
    const extended = extendPieceBefore(state, position, newAddStart, length, key, addBuffer);
    if (extended !== null) {
      return $proveCtx($beginCost("O(n)"), {
        state: freezePieceTableState({
          ...state,
          root: carryPieceIdentityIndex(state.root, extended),
          addBuffer,
          totalLength: state.totalLength + length,
        }),
        insertedByteLength: length,
        splits: [],
      });
    }
  }
  const location: LogCost<PieceLocation | null> = found ?? $proveCtx($beginCost("O(log n)"), null);
  // Capture the split reported by the $andThen callback.
  let capturedSplit: SplitRecord | null = null;

  return $prove(
    "O(n)",
    $checked(() =>
      $pipe(
        $from(location),
        $andThen((resolvedLocation) => {
          if (resolvedLocation === null) {
            return $from(
              rbInsertPiece(
                state.root,
                state.totalLength,
                "add",
                byteOffset(newAddStart),
                byteLength(length),
                allocatePieceID(),
                key,
              ),
            );
          }
          if (resolvedLocation.offsetInPiece === 0) {
            return $from(
              rbInsertPiece(
                state.root,
                resolvedLocation.pieceStartOffset,
                "add",
                byteOffset(newAddStart),
                byteLength(length),
                allocatePieceID(),
                key,
              ),
            );
          }
          if (resolvedLocation.offsetInPiece === resolvedLocation.node.length) {
            return $from(
              rbInsertPiece(
                state.root,
                resolvedLocation.pieceStartOffset + resolvedLocation.node.length,
                "add",
                byteOffset(newAddStart),
                byteLength(length),
                allocatePieceID(),
                key,
              ),
            );
          }
          // Split path performs O(log n) insertions as well.
          const [splitRoot, splitRecord] = insertWithSplit(
            resolvedLocation,
            "add",
            byteOffset(newAddStart),
            byteLength(length),
            allocatePieceID(),
            allocatePieceID(),
            key,
          );
          capturedSplit = splitRecord;
          return $lift("O(log n)", splitRoot);
        }),
        $map((newRoot) => ({
          state: freezePieceTableState({
            ...state,
            root: carryPieceIdentityIndex(state.root, newRoot),
            addBuffer,
            totalLength: state.totalLength + length,
            nextPieceID,
          }),
          insertedByteLength: length,
          splits: capturedSplit !== null ? [capturedSplit] : ([] as readonly SplitRecord[]),
        })),
      ),
    ),
  );
}

/**
 * The tree with the piece that ends at `position` made `length` bytes longer,
 * or null when the new bytes do not continue it. Typing at one place then
 * grows one piece instead of adding one for each keystroke.
 *
 * The bytes continue the piece when it is an add piece under the same key that
 * ends where the new bytes start in the add buffer. They must also lie in the
 * same buffer segment, so that reading the piece never copies. A run of typing
 * therefore starts a new piece when it starts a new segment.
 * A placeholder starts at 0, where no piece ends, so it never continues one.
 *
 * Only a node's length changes, so the tree keeps its shape and colors. O(log n).
 */
function extendPieceBefore(
  state: PieceTableState,
  position: ByteOffset,
  newAddStart: number,
  length: number,
  key: number,
  addBuffer: PieceTableState["addBuffer"],
): PieceNode | null {
  if (position === 0) return null;
  const before = findPieceAtPosition(state.root, byteOffset(position - 1));
  if (before === null) return null;
  const { node, path } = before;
  if (
    node.bufferType !== "add" ||
    node.start + node.length !== newAddStart ||
    node.start < addBuffer.lastSegmentStart ||
    node.afterChunk !== key
  ) {
    return null;
  }
  let result: PieceNode = withPieceNode(node, { length: byteLength(node.length + length) });
  for (let i = path.length - 1; i >= 0; i--) {
    const { node: parent, direction } = path[i]!;
    result = withPieceNode(parent, direction === "left" ? { left: result } : { right: result });
  }
  return result;
}

/**
 * Insert a chunk piece at the given document byte position, which must be a
 * piece boundary. Used for re-loading an evicted chunk at its original
 * document position, where the piece covers the whole chunk. `offsetInChunk`
 * starts the piece later in the chunk, for a piece that covers only part of it.
 * Performs BST insertion + RB fixup, O(log n).
 */
export function insertChunkPieceAt(
  root: PieceNode | null,
  position: number,
  chunkIndex: number,
  chunkByteLength: number,
  id: PieceID = generatePieceID(),
  offsetInChunk: number = 0,
): PieceNode {
  const newLeaf = createChunkPieceNode(
    chunkIndex,
    byteOffset(offsetInChunk),
    byteLength(chunkByteLength),
    "red",
    null,
    null,
    id,
  );
  if (root === null) {
    return withPieceNode(newLeaf, { color: "black" });
  }
  return rbReInsertPiece(root, position, newLeaf);
}

/**
 * Insert a pre-existing piece node into the tree at the given document position.
 * Unlike rbInsertPiece, this preserves all piece properties (including chunkIndex).
 */
function rbReInsertPiece(root: PieceNode, position: number, piece: PieceNode): LogCost<PieceNode> {
  // Start as red, will be fixed by fixup
  const insertNode = withPieceNode(piece, {
    color: "red",
    left: null,
    right: null,
  });
  const insertPath = bstInsert(root, position, insertNode);
  return $proveCtx($beginCost("O(log n)"), fixInsertWithPath(insertPath, withPiece));
}

/**
 * Insert a new piece by splitting an existing piece.
 * Returns the new root and the SplitRecord describing what was split.
 */
function insertWithSplit(
  location: PieceLocation,
  bufferType: "original" | "add",
  start: ByteOffset,
  length: ByteLength,
  insertedID: PieceID,
  rightID: PieceID,
  afterChunk: number,
): [PieceNode, SplitRecord] {
  // Replace the found piece with its left part, then insert the new piece
  // and the right part of the split.

  const [leftPart, rightPart, splitRecord] = splitPiece(
    location.node,
    location.offsetInPiece,
    rightID,
  );

  // Rebuild the tree with the split
  const replaceResult = replacePieceInTree(location.path, location.node, leftPart);

  // Insert the new piece after the left part
  const insertPos = location.pieceStartOffset + leftPart.length;
  let newRoot = rbInsertPiece(
    replaceResult,
    insertPos,
    bufferType,
    start,
    length,
    insertedID,
    afterChunk,
  );

  // Insert the right part after the new piece, preserving its full identity
  // (including chunkIndex for 'chunk' pieces, which rbInsertPiece does not support here).
  if (rightPart !== null) {
    const rightPos = insertPos + length;
    newRoot = rbReInsertPiece(newRoot, rightPos, rightPart);
  }

  // splitRecord is always non-null here because offsetInPiece is strictly in (0, length)
  return [newRoot, splitRecord!];
}

/**
 * Replace a piece in the tree using the path for O(log n) performance.
 *
 * Reuse the path from `findPieceAtPosition` to copy O(log n) ancestors.
 */
function replacePieceInTree(
  path: readonly PathEntry[],
  oldNode: PieceNode,
  newNode: PieceNode,
): PieceNode {
  // Start with the new node, preserving the old node's children
  let current = withPieceNode(newNode, {
    left: oldNode.left,
    right: oldNode.right,
  });

  // Walk back up the path in reverse, creating new parent nodes
  // This only touches O(log n) nodes - the ones on the path from root to target
  for (let i = path.length - 1; i >= 0; i--) {
    const { node: parent, direction } = path[i]!;

    if (direction === "left") {
      current = withPieceNode(parent, { left: current });
    } else {
      current = withPieceNode(parent, { right: current });
    }
  }

  return current;
}

// =============================================================================
// Split / Delete Operations
// =============================================================================

/**
 * Create a childless copy of `node` with new `start` and `length`.
 * joinBalanced overrides the placeholder color ("black").
 *
 * `id` defaults to a fresh ID. Pass `node.id` when the fragment represents a
 * surviving portion of the original piece (so AttentionPoints keep tracking it).
 */
function makePiece(
  node: PieceNode,
  start: ByteOffset,
  length: ByteLength,
  id: PieceID = generatePieceID(),
): PieceNode {
  return node.bufferType === "chunk"
    ? createChunkPieceNode(node.chunkIndex, start, length, "black", null, null, id)
    : createPieceNode(node.bufferType, start, length, "black", null, null, id, pieceKey(node));
}

/**
 * Split the subtree rooted at `node` at byte `offset` within that subtree.
 * Returns `[left, right]` where `left` covers `[0, offset)` and `right` covers
 * `[offset, subtreeLength)` in document order.
 *
 * When `offset` falls in the middle of a piece that piece is cut into two
 * childless pieces. Reassemble each half with `joinBalanced`, which
 * grafts at a node of matching black height and repairs on the way back up.
 *
 * Preserve IDs for pieces reconstructed unchanged so AttentionPoints still resolve.
 * Cutting a piece creates a new ID only for its right fragment.
 *
 * Complexity: O(log n) per call (each level of the recursion makes one
 * joinBalanced call whose cost is proportional to the height difference,
 * and those differences telescope to O(log n) total across the root-to-leaf path).
 */
function splitAt(
  node: PieceNode | null,
  offset: number,
  allocatePieceID: () => PieceID,
): [PieceNode | null, PieceNode | null] {
  if (node === null) return [null, null];
  if (offset <= 0) return [null, node];
  if (offset >= node.subtreeLength) return [node, null];

  const leftLen = node.left?.subtreeLength ?? 0;
  const pieceStart = leftLen; // piece start relative to this subtree's origin
  const pieceEnd = pieceStart + node.length;

  if (offset <= pieceStart) {
    // Rebuild the right part as join(lr, this-piece, right) after splitting the left subtree.
    // Preserve the unchanged piece ID so AttentionPoints survive.
    const [ll, lr] = splitAt(node.left, offset, allocatePieceID);
    const key = makePiece(node, node.start, byteLength(node.length), node.id);
    return [ll, joinBalanced(lr, key, node.right, withPiece)];
  }

  if (offset >= pieceEnd) {
    // Rebuild the left part as join(left, this-piece, rl) after splitting the right subtree.
    // Preserve the unchanged piece ID so AttentionPoints survive.
    const [rl, rr] = splitAt(node.right, offset - pieceEnd, allocatePieceID);
    const key = makePiece(node, node.start, byteLength(node.length), node.id);
    return [joinBalanced(node.left, key, rl, withPiece), rr];
  }

  // Cut this piece into two childless halves at the split offset.
  // Left half inherits the original ID (same convention as insertWithSplit).
  // Track the fresh ID assigned to the right half when following piece references.
  const off = offset - pieceStart;
  const lKey = makePiece(node, node.start, byteLength(off), node.id);
  const rKey = makePiece(
    node,
    byteOffset(node.start + off),
    byteLength(node.length - off),
    allocatePieceID(),
  );
  return [
    joinBalanced(node.left, lKey, null, withPiece),
    joinBalanced(null, rKey, node.right, withPiece),
  ];
}

/**
 * Delete text from the piece table in the range [start, end).
 * Returns a new PieceTableState.
 *
 * Uses a split-join strategy:
 *   1. splitAt(root, clampedStart)              → [left, rest]
 *   2. splitAt(rest, clampedEnd - clampedStart) → [_, right]
 *   3. joinTrees(left, right)                   → new root
 *
 * Tree deletion is O(log P) via joinBalanced. If point resolution has created
 * an identity index, updating its changed paths and removing D deleted entries
 * costs expected O(log P + D) for bounded-length, well-distributed IDs.
 * Unindexed trees pay no index-maintenance cost.
 *
 * Every structural step preserves the red-black invariants. `joinTrees` uses
 * the minimum of the right tree as its join key and repairs the black deficit
 * caused by removing it before reading either rank. `joinBalanced` joins
 * subtrees by black height. See piece-table-rb.test.ts for shape assertions.
 */
export function pieceTableDelete(
  state: PieceTableState,
  start: ByteOffset,
  end: ByteOffset,
): NLogNCost<PieceTableState> {
  if (start >= end) return $proveCtx($beginCost("O(n log n)"), state);
  if (state.root === null) return $proveCtx($beginCost("O(n log n)"), state);

  const deleteLength = Math.min(end, state.totalLength) - Math.max(start, 0);
  if (deleteLength <= 0) return $proveCtx($beginCost("O(n log n)"), state);

  const clampedStart = Math.max(start, 0);
  const clampedEnd = Math.min(end, state.totalLength);
  let nextPieceID = state.nextPieceID;
  const allocatePieceID = (): PieceID => pieceID(`p${nextPieceID++}`);

  const [left, rest] = splitAt(state.root, clampedStart, allocatePieceID);
  const [, right] = splitAt(rest, clampedEnd - clampedStart, allocatePieceID);

  // joinTrees discharges the black deficit that removing the join key creates,
  // so the only normalisation left is the root colour.
  const merged = joinTrees(left, right, withPiece);
  const newRoot = merged === null ? null : ensureBlackRoot(merged, withPiece);

  return $proveCtx(
    $beginCost("O(n log n)"),
    freezePieceTableState({
      ...state,
      root: carryPieceIdentityIndex(state.root, newRoot),
      totalLength: state.totalLength - deleteLength,
      nextPieceID,
    }),
  );
}

/** One edit of `pieceTableApplyEdits`: replace [start, end) with `length` bytes. */
export interface PieceTableEdit {
  readonly start: number;
  readonly end: number;
  readonly length: number;
  /** Placement key of the inserted bytes. */
  readonly key: FittedKey;
}

/**
 * Apply `edits` to the document in one pass. Their offsets refer to `state`,
 * in ascending order, and they must not overlap. `inserted` holds the bytes they
 * insert, one edit after the other.
 *
 * Attention points are not migrated, so only use this when there are none.
 *
 * Each subtree takes the edits that fall in it and is returned as it is without
 * any, so k edits in m pieces cost O(k log(m/k + 1)) instead of copying a whole
 * path for each edit.
 */
export function pieceTableApplyEdits(
  state: PieceTableState,
  edits: readonly PieceTableEdit[],
  inserted: Uint8Array,
): PieceTableState {
  let nextPieceID = state.nextPieceID;
  const allocatePieceID = (): PieceID => pieceID(`p${nextPieceID++}`);
  const { totalLength } = state;

  const insertedPieces: (PieceNode | null)[] = [];
  let addStart = state.addBuffer.length;
  let nextLength = totalLength;
  for (const { start, end, length, key } of edits) {
    insertedPieces.push(
      length === 0
        ? null
        : createPieceNode(
            "add",
            byteOffset(addStart),
            byteLength(length),
            "black",
            null,
            null,
            allocatePieceID(),
            key,
          ),
    );
    addStart += length;
    nextLength += length - (end - start);
  }

  /** First edit of [from, to) that starts at or after `offset`. */
  const firstStartingAt = (offset: number, from: number, to: number): number => {
    let low = from;
    let high = to;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (edits[middle]!.start < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  // Rebuild the subtree at document offset `base` with edits [from, to), which
  // are those that start inside it or remove bytes from it. Text goes in where
  // its edit starts, before the byte there.
  const rebuild = (
    node: PieceNode | null,
    base: number,
    from: number,
    to: number,
  ): PieceNode | null => {
    if (node === null || from >= to) return node;
    const nodeStart = base + (node.left?.subtreeLength ?? 0);
    const nodeEnd = nodeStart + node.length;
    const ownFrom = firstStartingAt(nodeStart, from, to);
    const ownTo = firstStartingAt(nodeEnd, ownFrom, to);
    // The edit before each bound can also remove bytes past it.
    const reaches = (edit: number, offset: number): boolean =>
      edit >= from && edits[edit]!.end > offset;
    const left = rebuild(node.left, base, from, ownFrom);
    const right = rebuild(node.right, nodeEnd, reaches(ownTo - 1, nodeEnd) ? ownTo - 1 : ownTo, to);

    const pieces: PieceNode[] = [];
    let kept = nodeStart;
    let id: PieceID | null = node.id;
    const keepUntil = (offset: number): void => {
      if (offset > kept) {
        pieces.push(
          offset - kept === node.length
            ? node
            : makePiece(
                node,
                byteOffset(node.start + kept - nodeStart),
                byteLength(offset - kept),
                id ?? allocatePieceID(),
              ),
        );
        id = null;
      }
    };
    for (let i = reaches(ownFrom - 1, nodeStart) ? ownFrom - 1 : ownFrom; i < ownTo; i++) {
      const { start, end } = edits[i]!;
      if (start >= nodeStart) {
        keepUntil(start);
        const piece = insertedPieces[i];
        if (piece) pieces.push(piece);
      }
      kept = Math.max(kept, Math.min(end, nodeEnd), start);
    }
    keepUntil(nodeEnd);

    if (pieces.length === 0) return joinTrees(left, right, withPiece);
    if (pieces.length === 1) return joinBalanced(left, pieces[0]!, right, withPiece);
    const middle = buildBalanced(pieces.slice(1, -1), withPiece);
    return joinBalanced(
      joinBalanced(left, pieces[0]!, middle, withPiece),
      pieces[pieces.length - 1]!,
      right,
      withPiece,
    );
  };

  // Text at the end of the document starts inside no piece.
  const atEnd = firstStartingAt(totalLength, 0, edits.length);
  let root = rebuild(state.root, 0, 0, atEnd);
  for (let i = atEnd; i < edits.length; i++) {
    const piece = insertedPieces[i];
    if (piece) root = joinBalanced(root, piece, null, withPiece);
  }
  return freezePieceTableState({
    ...state,
    root: carryPieceIdentityIndex(state.root, root && ensureBlackRoot(root, withPiece)),
    addBuffer: state.addBuffer.append(inserted),
    totalLength: nextLength,
    nextPieceID,
  });
}

// =============================================================================
// Read Operations
// =============================================================================

/**
 * Decoder for resident bytes read from offset 0. It strips a byte order mark
 * only when that offset is the start of the file (see `residentStartIsFileStart`).
 */
function decoderFromStart(state: PieceTableState): TextDecoder {
  return residentStartIsFileStart(state) ? textDecoder : contentDecoder;
}

/**
 * Get the entire document content as a string.
 *
 * A byte order mark at the start of the file is stripped. In chunk mode, while
 * a chunk before the first resident byte is not loaded, a U+FEFF that starts
 * the resident text belongs to a later chunk and is kept.
 */
export function getValue(state: PieceTableState): LinearCost<string> {
  if (state.root === null) return $proveCtx($beginCost("O(n)"), "");

  return $prove(
    "O(n)",
    $checked(() =>
      $pipe(
        $from(collectPieces(state.root)),
        $map((pieces) => {
          // Pre-calculate total length for efficient concatenation
          let totalBytes = 0;
          for (const piece of pieces) {
            totalBytes += piece.length;
          }

          // Build result buffer
          const result = new Uint8Array(totalBytes);
          let offset = 0;

          for (const piece of pieces) {
            const buffer = getPieceBufferRaw(state, piece);
            result.set(buffer, offset);
            offset += piece.length;
          }

          return decoderFromStart(state).decode(result);
        }),
      ),
    ),
  );
}

/**
 * Get text in the range [start, end) as the line index counts it: every
 * U+FEFF is kept, a byte order mark at document offset 0 included (see
 * `contentDecoder`). Column math, history capture and line-index updates rely
 * on this, so their character counts match the line index.
 *
 * Stripping the byte order mark is a presentation concern, done by
 * `getValue` and `getPresentedText`.
 */
export function getText(
  state: PieceTableState,
  start: ByteOffset,
  end: ByteOffset,
): LinearCost<string> {
  // A negative start reads nothing, where getBytes clamps it to 0.
  if (start < 0) return $proveCtx($beginCost("O(n)"), "");
  return $proveCtx($beginCost("O(n)"), contentDecoder.decode(getBytes(state, start, end)));
}

/**
 * Get text in the range [start, end) as `getValue` reads it: a range from
 * offset 0 strips a byte order mark that starts the file (see
 * `decoderFromStart`). A U+FEFF anywhere else is content and is kept. The
 * public `query.getText` reads through this.
 */
export function getPresentedText(
  state: PieceTableState,
  start: ByteOffset,
  end: ByteOffset,
): LinearCost<string> {
  if (start !== 0) return getText(state, start, end);
  return $proveCtx($beginCost("O(n)"), decoderFromStart(state).decode(getBytes(state, start, end)));
}

/**
 * Copy the raw bytes in the range [start, end), clamped to the document.
 */
export function getBytes(state: PieceTableState, start: ByteOffset, end: ByteOffset): Uint8Array {
  const from = Math.max(0, start);
  const to = Math.min(end, state.totalLength);
  if (state.root === null || from >= to) return new Uint8Array(0);
  const result = new Uint8Array(to - from);
  collectBytesInRange(state, state.root, 0, from, to, result, { offset: 0 });
  return result;
}

/**
 * Collect bytes in a range from the tree into a pre-allocated Uint8Array.
 */
function collectBytesInRange(
  state: PieceTableState,
  node: PieceNode | null,
  offset: number,
  start: number,
  end: number,
  result: Uint8Array,
  writeState: { offset: number },
): void {
  if (node === null) return;

  const leftLength = node.left?.subtreeLength ?? 0;
  const pieceStart = offset + leftLength;
  const pieceEnd = pieceStart + node.length;

  // Recurse into left subtree if needed
  if (start < pieceStart) {
    collectBytesInRange(state, node.left, offset, start, end, result, writeState);
  }

  // Collect from this piece if it overlaps
  if (pieceStart < end && pieceEnd > start) {
    const copyStart = Math.max(0, start - pieceStart);
    const copyEnd = Math.min(node.length, end - pieceStart);

    result.set(getPieceBufferRaw(state, node, copyStart, copyEnd), writeState.offset);
    writeState.offset += copyEnd - copyStart;
  }

  // Recurse into right subtree if needed
  if (end > pieceEnd) {
    collectBytesInRange(state, node.right, pieceEnd, start, end, result, writeState);
  }
}

/**
 * Get the total length of the document.
 */
export function getLength(state: PieceTableState): ConstCost<number> {
  return $proveCtx($beginCost("O(1)"), state.totalLength);
}

/**
 * Get a specific line by line number (0-indexed).
 * Returns the line content including the trailing newline if present.
 *
 * Finding line boundaries requires an O(n) document scan.
 * For line-index based line access with DocumentState, use `getLineContent()` from rendering.ts.
 */
export function getLineLinearScan(state: PieceTableState, lineNumber: number): LinearCost<string> {
  if (state.root === null) return $proveCtx($beginCost("O(n)"), "");
  if (lineNumber < 0) return $proveCtx($beginCost("O(n)"), "");

  // Find line start and end offsets by scanning for newlines
  return $prove(
    "O(n)",
    $checked(() =>
      $pipe(
        $from(findLineOffsets(state, lineNumber)),
        $andThen((lineOffsets) => {
          if (lineOffsets === null) return $lift("O(n)", "");
          return $from(getText(state, lineOffsets.start, lineOffsets.end));
        }),
      ),
    ),
  );
}

/**
 * Find the byte offsets for a specific line.
 * Returns `{ start, end }`, or `null` if the line does not exist.
 * Stops `pieceTableInOrder` at the line end without collecting all pieces.
 *
 * Handles all three newline conventions:
 *   LF   (0x0a)       — Unix
 *   CR   (0x0d)       — classic Mac
 *   CRLF (0x0d 0x0a)  — Windows (one line break per pair).
 *
 * A pending CR is deferred until the next byte is seen so that CRLF pairs
 * spanning piece boundaries are handled correctly.
 */
function findLineOffsets(
  state: PieceTableState,
  lineNumber: number,
): LinearCost<{ start: ByteOffset; end: ByteOffset } | null> {
  if (state.root === null) return $proveCtx($beginCost("O(n)"), null);

  return $prove(
    "O(n)",
    $checked(() => {
      let currentLine = 0;
      let lineStartOffset = 0;
      let result: { start: ByteOffset; end: ByteOffset } | null = null;
      // Document position just after the last unresolved \r (-1 = none pending).
      let pendingCREnd = -1;

      pieceTableInOrder(state.root, (piece, pieceDocOffset) => {
        const buffer = getPieceBufferRaw(state, piece);
        for (let i = 0; i < piece.length; i++) {
          const b = buffer[i];
          const docPos = pieceDocOffset + i;

          if (pendingCREnd >= 0) {
            if (b === 0x0a) {
              // End the line after the completed CRLF pair.
              const lineEnd = docPos + 1;
              pendingCREnd = -1;
              if (currentLine === lineNumber) {
                result = {
                  start: byteOffset(lineStartOffset),
                  end: byteOffset(lineEnd),
                };
                return true;
              }
              currentLine++;
              lineStartOffset = lineEnd;
              continue;
            } else {
              // Commit the standalone CR at the saved end position.
              const lineEnd = pendingCREnd;
              pendingCREnd = -1;
              if (currentLine === lineNumber) {
                result = {
                  start: byteOffset(lineStartOffset),
                  end: byteOffset(lineEnd),
                };
                return true;
              }
              currentLine++;
              lineStartOffset = lineEnd;
              // Fall through to process the current byte b.
            }
          }

          if (b === 0x0d) {
            // Wait to determine whether this is a standalone CR or part of CRLF.
            pendingCREnd = docPos + 1;
          } else if (b === 0x0a) {
            const lineEnd = docPos + 1;
            if (currentLine === lineNumber) {
              result = {
                start: byteOffset(lineStartOffset),
                end: byteOffset(lineEnd),
              };
              return true;
            }
            currentLine++;
            lineStartOffset = lineEnd;
          }
        }
      });

      // Trailing CR at end of document (no following byte to resolve it).
      if (result === null && pendingCREnd >= 0) {
        if (currentLine === lineNumber) {
          result = {
            start: byteOffset(lineStartOffset),
            end: byteOffset(pendingCREnd),
          };
        } else {
          currentLine++;
          lineStartOffset = pendingCREnd;
        }
      }

      // Last line with no trailing newline.
      if (result === null && currentLine === lineNumber) {
        result = {
          start: byteOffset(lineStartOffset),
          end: byteOffset(state.totalLength),
        };
      }

      return $lift("O(n)", result);
    }),
  );
}

// =============================================================================
// Buffer Compaction
// =============================================================================

/**
 * Statistics about buffer usage and waste.
 */
export interface BufferStats {
  /** Total bytes in the add buffer */
  addBufferSize: number;
  /** Bytes referenced by pieces */
  addBufferUsed: number;
  /** Bytes wasted (allocated but not referenced) */
  addBufferWaste: number;
  /** Waste ratio (0-1) */
  wasteRatio: number;
}

/**
 * Get statistics about buffer usage.
 * Useful for deciding when to compact.
 *
 * O(1) via subtreeAddLength maintained on every PieceNode by
 * createPieceNode/withPieceNode, without traversing the tree.
 */
export function getBufferStats(state: PieceTableState): ConstCost<BufferStats> {
  const addBufferUsed = state.root?.subtreeAddLength ?? 0;
  const addBufferSize = state.addBuffer.length;
  const addBufferWaste = addBufferSize - addBufferUsed;
  const wasteRatio = addBufferSize > 0 ? addBufferWaste / addBufferSize : 0;

  return $proveCtx($beginCost("O(1)"), {
    addBufferSize,
    addBufferUsed,
    addBufferWaste,
    wasteRatio,
  });
}

/**
 * Compact the add buffer by removing unreferenced bytes.
 * Returns a new PieceTableState with a compacted buffer.
 *
 * This operation is O(n) where n is the document size.
 * Use getBufferStats() to decide when compaction is worthwhile.
 *
 * @param state - Current piece table state
 * @param threshold - Only compact if waste ratio exceeds this (default: 0.5)
 * @returns New state with compacted buffer, or original if no compaction needed
 */
export function compactAddBuffer(
  state: PieceTableState,
  threshold: number = 0.5,
): LinearCost<PieceTableState> {
  return $prove(
    "O(n)",
    $checked(() =>
      $pipe(
        $from(getBufferStats(state)),
        $andThen((stats) => {
          // Avoid rebuilding the tree and copying bytes when every add-buffer
          // byte is still live (notably exact checkpoint capture at threshold 0).
          if (stats.addBufferWaste === 0 || stats.wasteRatio < threshold) {
            return $lift("O(n)", state);
          }

          // Don't compact if there's nothing to compact
          if (stats.addBufferUsed === 0) {
            // No add buffer content - reset to empty
            return $lift(
              "O(n)",
              freezePieceTableState({
                ...state,
                addBuffer: GrowableBuffer.empty(1024),
              }),
            );
          }

          if (state.root === null) {
            return $lift("O(n)", state);
          }

          return $pipe(
            $from(collectPieces(state.root)),
            $map((pieces) => {
              // Build an ordered list of {newStart} entries for "add" pieces,
              // indexed by their traversal order. Using an indexed array (rather
              // than a Map keyed by piece.start) avoids collisions when two
              // different add pieces share the same start value after splits.
              const addOffsets: Array<{ newStart: number }> = [];
              const newBuffer = new Uint8Array(Math.max(stats.addBufferUsed * 2, 1024));
              let writeOffset = 0;

              for (const piece of pieces) {
                if (piece.bufferType === "add") {
                  addOffsets.push({ newStart: writeOffset });
                  newBuffer.set(
                    state.addBuffer.subarray(piece.start, piece.start + piece.length),
                    writeOffset,
                  );
                  writeOffset += piece.length;
                }
              }

              // Rebuild tree with updated offsets, consuming addOffsets in the
              // same in-order traversal that collectPieces used.
              const counter = { index: 0 };
              const newRoot = rebuildTreeWithNewOffsets(state.root, addOffsets, counter);

              return freezePieceTableState({
                ...state,
                root: newRoot,
                addBuffer: new GrowableBuffer(newBuffer, writeOffset),
              });
            }),
          );
        }),
      ),
    ),
  );
}

/**
 * Rebuild tree with updated add buffer offsets.
 * `addOffsets` is consumed in in-order traversal order (matching collectPieces),
 * so the shared `counter` must be passed by reference across recursive calls.
 */
function rebuildTreeWithNewOffsets(
  node: PieceNode | null,
  addOffsets: Array<{ newStart: number }>,
  counter: { index: number },
): PieceNode | null {
  if (node === null) return null;

  const newLeft = rebuildTreeWithNewOffsets(node.left, addOffsets, counter);

  // Process this node after its left subtree.
  let updatedNode: PieceNode = node;
  if (node.bufferType === "add") {
    const entry = addOffsets[counter.index++];
    if (entry !== undefined && entry.newStart !== node.start) {
      updatedNode = withPieceNode(node, { start: byteOffset(entry.newStart) });
    }
  }

  const newRight = rebuildTreeWithNewOffsets(updatedNode.right, addOffsets, counter);

  if (newLeft !== node.left || newRight !== node.right || updatedNode !== node) {
    return withPieceNode(updatedNode, { left: newLeft, right: newRight });
  }

  return node;
}

// =============================================================================
// Byte/Character Offset Conversion
// =============================================================================
//
// The pure byte↔char conversion helpers live in ./piece-table-offset-convert.ts.
// They are re-exported here to preserve the public `piece-table.js` import surface.

export { charToByteOffset, byteToCharOffset } from "./piece-table-offset-convert.js";
