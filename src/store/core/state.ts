import { prepareBufferMetrics } from "./utf8-metrics.js";
/**
 * State factory functions for the Reed document editor.
 * Creates initial immutable state structures.
 */

import type {
  DocumentState,
  DocumentStoreConfig,
  DocumentStoreConfigBase,
  DocumentStoreRuntimeConfig,
  PieceTableState,
  PieceNode,
  OriginalPieceNode,
  AddPieceNode,
  ChunkPieceNode,
  EvaluationMode,
  LineIndexState,
  LineIndexNode,
  SelectionState,
  HistoryState,
  HistoryEvictionPolicy,
  DocumentMetadata,
  ChunkMetadata,
  BufferType,
} from "../../types/state.js";
import { HISTORY_EVICTION_POLICIES } from "../../types/state.js";
import type { ReadonlyUint8Array } from "../../types/branded.js";
import { byteOffset, byteLength, pieceID } from "../../types/branded.js";
import type { ByteOffset, ByteLength, PieceID } from "../../types/branded.js";
import { textEncoder } from "./encoding.js";
import { emptyAttentionLayerState } from "./attention-state.js";
import { CR, canonicalFormProblem, LF, TableFormatError } from "./cell-format.js";
import { EMPTY_FILE_OFFSETS } from "./chunk-layout.js";
import { countFirstRowCells, createTableState } from "./table-state.js";
import { GrowableBuffer } from "./growable-buffer.js";
import {
  asReadonlyMap,
  asReadonlySet,
  asReadonlyUint8Array,
  isReadonlyMapView,
  isReadonlySetView,
} from "./runtime-readonly.js";

// =============================================================================
// Piece ID generation
// =============================================================================

let _nextPieceID = 0;
export function generatePieceID(): PieceID {
  return pieceID(`p${_nextPieceID++}`);
}

/**
 * Default configuration values.
 */
const DEFAULT_CONFIG: Required<
  Omit<DocumentStoreConfigBase, "logger" | "historyMaxBytes" | "chunked" | "table">
> = {
  content: "",
  historyLimit: 1000,
  encoding: "utf-8",
  lineEnding: "lf",
  undoGroupTimeout: 0,
  historyEvictionPolicy: "pin-bounded",
  totalFileSize: 0,
  maxDirtyRanges: 32,
  normalizeInsertedLineEndings: false,
};

export function assertValidHistoryEvictionPolicy(policy: unknown): void {
  if (policy !== undefined && !(HISTORY_EVICTION_POLICIES as readonly unknown[]).includes(policy)) {
    throw new Error(
      `historyEvictionPolicy must be one of ${HISTORY_EVICTION_POLICIES.map((p) => `'${p}'`).join(", ")}: ${String(policy)}`,
    );
  }
}

export function assertValidHistoryMaxBytes(maxBytes: unknown): void {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || (maxBytes as number) < 1)) {
    throw new Error("historyMaxBytes must be a positive safe integer");
  }
}

export function assertValidDocumentStoreRuntimeConfig(config: DocumentStoreRuntimeConfig): void {
  if (config.scheduler !== undefined && config.reconcileMode !== undefined) {
    throw new Error(
      "DocumentStoreConfig cannot include both 'scheduler' and 'reconcileMode' at the same time",
    );
  }
  if (
    config.reconcileMode !== undefined &&
    config.reconcileMode !== "idle" &&
    config.reconcileMode !== "sync" &&
    config.reconcileMode !== "none"
  ) {
    throw new Error(
      `reconcileMode must be one of 'idle', 'sync', or 'none': ${String(config.reconcileMode)}`,
    );
  }
  if (
    config.scheduler !== undefined &&
    typeof config.scheduler !== "function" &&
    (typeof config.scheduler !== "object" ||
      config.scheduler === null ||
      typeof config.scheduler.schedule !== "function" ||
      typeof config.scheduler.cancel !== "function" ||
      typeof config.scheduler.runNow !== "function" ||
      typeof config.scheduler.isRunning !== "boolean")
  ) {
    throw new TypeError(
      "scheduler must be a factory function or an object with schedule, cancel, and runNow methods plus boolean isRunning",
    );
  }
}

/** Check the `table` option, which a restored store takes too. */
export function assertValidTableConfig(table: unknown): void {
  if (table === undefined) return;
  if (typeof table !== "object" || table === null) {
    throw new TypeError(`table must be an object: ${String(table)}`);
  }
  const { validateOnLoad } = table as { validateOnLoad?: unknown };
  if (validateOnLoad !== undefined && validateOnLoad !== "lazy" && validateOnLoad !== "eager") {
    throw new Error(`table.validateOnLoad must be 'lazy' or 'eager': ${String(validateOnLoad)}`);
  }
}

function assertValidDocumentStoreConfig(config: DocumentStoreConfig): void {
  assertValidDocumentStoreRuntimeConfig(config);
  assertValidTableConfig(config.table);
  if (config.table !== undefined) {
    if (config.normalizeInsertedLineEndings === true) {
      throw new Error("table cannot be combined with normalizeInsertedLineEndings");
    }
    if (config.chunked === true && config.totalFileSize === undefined) {
      throw new Error("table with chunked: true requires totalFileSize");
    }
  }
  if (config.content !== undefined && typeof config.content !== "string") {
    throw new TypeError("content must be a string");
  }
  if (config.encoding !== undefined && config.encoding !== "utf-8") {
    throw new Error(`encoding must be 'utf-8': ${String(config.encoding)}`);
  }
  // Ignoring it would quietly open an empty document that accepts no chunks.
  if ("chunkSize" in config && config.chunkSize !== undefined) {
    throw new TypeError("Reed 7.0.0 removed chunkSize: pass chunked: true instead");
  }
  if (
    config.totalFileSize !== undefined &&
    (!Number.isSafeInteger(config.totalFileSize) || config.totalFileSize < 0)
  ) {
    throw new Error("totalFileSize must be a non-negative safe integer");
  }
  if (config.chunked !== undefined && typeof config.chunked !== "boolean") {
    throw new TypeError(`chunked must be a boolean: ${String(config.chunked)}`);
  }
  if (config.chunked === true && config.content !== undefined && config.content.length > 0) {
    throw new Error("chunked: true requires empty content, because chunks supply the content");
  }
  if (
    config.historyLimit !== undefined &&
    (!Number.isInteger(config.historyLimit) || config.historyLimit < 0)
  ) {
    throw new Error("historyLimit must be a non-negative integer");
  }
  assertValidHistoryMaxBytes(config.historyMaxBytes);
  if (
    config.undoGroupTimeout !== undefined &&
    (!Number.isFinite(config.undoGroupTimeout) || config.undoGroupTimeout < 0)
  ) {
    throw new Error("undoGroupTimeout must be a non-negative number");
  }
  assertValidHistoryEvictionPolicy(config.historyEvictionPolicy);
  if (
    config.maxDirtyRanges !== undefined &&
    (!Number.isInteger(config.maxDirtyRanges) || config.maxDirtyRanges < 1)
  ) {
    throw new Error("maxDirtyRanges must be a positive integer");
  }
  if (
    config.normalizeInsertedLineEndings !== undefined &&
    typeof config.normalizeInsertedLineEndings !== "boolean"
  ) {
    throw new TypeError("normalizeInsertedLineEndings must be a boolean");
  }
  if (
    config.lineEnding !== undefined &&
    config.lineEnding !== "lf" &&
    config.lineEnding !== "crlf" &&
    config.lineEnding !== "cr"
  ) {
    throw new Error(
      `lineEnding must be one of 'lf', 'crlf', or 'cr': ${String(config.lineEnding)}`,
    );
  }
}

function freezeChunkMetadata(metadata: ChunkMetadata): ChunkMetadata {
  return Object.isFrozen(metadata) ? metadata : Object.freeze({ ...metadata });
}

function normalizeChunkMap(chunkMap: PieceTableState["chunkMap"]): PieceTableState["chunkMap"] {
  if (isReadonlyMapView(chunkMap)) {
    return chunkMap;
  }

  const normalized = new Map<number, ReadonlyUint8Array>();
  for (const [chunkIndex, bytes] of chunkMap) {
    normalized.set(chunkIndex, asReadonlyUint8Array(bytes));
  }
  return asReadonlyMap(normalized);
}

function normalizeChunkMetadata(
  chunkMetadata: PieceTableState["chunkMetadata"],
): PieceTableState["chunkMetadata"] {
  if (isReadonlyMapView(chunkMetadata)) {
    return chunkMetadata;
  }

  const normalized = new Map<number, ChunkMetadata>();
  for (const [chunkIndex, metadata] of chunkMetadata) {
    normalized.set(chunkIndex, freezeChunkMetadata(metadata));
  }
  return asReadonlyMap(normalized);
}

function normalizeLoadedChunks(
  loadedChunks: PieceTableState["loadedChunks"],
): PieceTableState["loadedChunks"] {
  return isReadonlySetView(loadedChunks) ? loadedChunks : asReadonlySet(new Set(loadedChunks));
}

function normalizeDirtyRanges<M extends EvaluationMode>(
  dirtyRanges: LineIndexState<M>["dirtyRanges"],
): LineIndexState<M>["dirtyRanges"] {
  if (Object.isFrozen(dirtyRanges)) return dirtyRanges;
  return Object.freeze([...dirtyRanges]) as LineIndexState<M>["dirtyRanges"];
}

function normalizeUnloadedLineCounts(
  unloadedLineCountsByChunk: LineIndexState["unloadedLineCountsByChunk"],
): LineIndexState["unloadedLineCountsByChunk"] {
  return isReadonlyMapView(unloadedLineCountsByChunk)
    ? unloadedLineCountsByChunk
    : asReadonlyMap(new Map(unloadedLineCountsByChunk));
}

export function freezePieceTableState(state: PieceTableState): PieceTableState {
  return Object.freeze({
    ...state,
    originalBuffer: asReadonlyUint8Array(state.originalBuffer),
    addBuffer: state.addBuffer,
    chunkMap: normalizeChunkMap(state.chunkMap),
    loadedChunks: normalizeLoadedChunks(state.loadedChunks),
    chunkMetadata: normalizeChunkMetadata(state.chunkMetadata),
  });
}

export function freezeLineIndexState<M extends EvaluationMode = EvaluationMode>(
  state: LineIndexState<M>,
): LineIndexState<M> {
  return Object.freeze({
    ...state,
    dirtyRanges: normalizeDirtyRanges(state.dirtyRanges),
    unloadedLineCountsByChunk: normalizeUnloadedLineCounts(state.unloadedLineCountsByChunk),
  }) as LineIndexState<M>;
}

/**
 * Create an empty piece table state.
 * @param chunked - Whether the content loads as chunks.
 * @param totalFileSize - Known total byte length of the file. 0 = unknown, or an empty
 * file when `rowAligned`.
 * @param rowAligned - Whether every chunk holds whole lines, as in a table.
 */
export function createEmptyPieceTableState(
  chunked: boolean = false,
  totalFileSize: number = DEFAULT_CONFIG.totalFileSize,
  rowAligned: boolean = false,
): PieceTableState {
  return freezePieceTableState({
    root: null,
    nextPieceID: 0,
    originalBuffer: asReadonlyUint8Array(new Uint8Array(0)),
    addBuffer: GrowableBuffer.empty(),
    totalLength: 0,
    chunkMap: new Map<number, ReadonlyUint8Array>(),
    chunked,
    rowAligned,
    baseLengths: null,
    chunkOffsets: chunked && rowAligned && totalFileSize === 0 ? EMPTY_FILE_OFFSETS : null,
    nextExpectedChunk: 0,
    loadedChunks: new Set<number>(),
    chunkMetadata: new Map<number, ChunkMetadata>(),
    totalFileSize,
  });
}

/**
 * Create a piece node for 'original' or 'add' buffers. Used internally by piece table operations.
 *
 * Compute subtree byte lengths from the piece and its children.
 * Use createChunkPieceNode for chunk pieces.
 *
 * Pass an explicit `id` to preserve identity across splits (left half of a split
 * inherits the original piece's id). Omit to auto-generate a fresh id.
 */
export function createPieceNode(
  bufferType: "original" | "add",
  start: ByteOffset,
  length: ByteLength,
  color: "red" | "black" = "black",
  left: PieceNode | null = null,
  right: PieceNode | null = null,
  id: PieceID = generatePieceID(),
  afterChunk: number = -1,
): PieceNode {
  const leftLength = left?.subtreeLength ?? 0;
  const rightLength = right?.subtreeLength ?? 0;
  const leftAddLength = left?.subtreeAddLength ?? 0;
  const rightAddLength = right?.subtreeAddLength ?? 0;
  const subtreeLength = length + leftLength + rightLength;

  // Only add pieces carry a placement key, and only their own bytes count
  // toward subtreeAddLength. Each buffer type gets its own literal rather than
  // a conditional spread: a spread takes V8's slow object-construction path,
  // and this function runs for every node an edit rebuilds.
  if (bufferType === "add") {
    return Object.freeze({
      _nodeKind: "piece" as const,
      id,
      color,
      left,
      right,
      bufferType,
      afterChunk,
      start,
      length,
      subtreeLength,
      subtreeAddLength: length + leftAddLength + rightAddLength,
    }) satisfies AddPieceNode;
  }
  return Object.freeze({
    _nodeKind: "piece" as const,
    id,
    color,
    left,
    right,
    bufferType,
    start,
    length,
    subtreeLength,
    subtreeAddLength: leftAddLength + rightAddLength,
  }) satisfies OriginalPieceNode;
}

/**
 * Create a chunk piece node that references a loaded chunk buffer.
 *
 * @param chunkIndex - Index into PieceTableState.chunkMap
 * @param offsetInChunk - Byte offset within the chunk (not an absolute file offset)
 * @param length - Number of bytes this piece covers
 * @param color - RB-tree color (default: black)
 * @param left - Left child (default: null)
 * @param right - Right child (default: null)
 * @param id - Stable piece identity, generated automatically if omitted
 */
export function createChunkPieceNode(
  chunkIndex: number,
  offsetInChunk: ByteOffset,
  length: ByteLength,
  color: "red" | "black" = "black",
  left: PieceNode | null = null,
  right: PieceNode | null = null,
  id: PieceID = generatePieceID(),
): PieceNode {
  const leftLength = left?.subtreeLength ?? 0;
  const rightLength = right?.subtreeLength ?? 0;
  const leftAddLength = left?.subtreeAddLength ?? 0;
  const rightAddLength = right?.subtreeAddLength ?? 0;

  return Object.freeze({
    _nodeKind: "piece" as const,
    id,
    color,
    left,
    right,
    bufferType: "chunk" as const,
    chunkIndex,
    start: offsetInChunk,
    length,
    subtreeLength: length + leftLength + rightLength,
    subtreeAddLength: leftAddLength + rightAddLength, // chunk bytes don't count as "add" bytes
  });
}

/**
 * One piece in document order, as consumed by `buildPieceTree`.
 * `chunkIndex` is required for `'chunk'` pieces and ignored otherwise.
 */
export interface PieceDescriptor {
  readonly id: PieceID;
  readonly bufferType: BufferType;
  readonly start: ByteOffset;
  readonly length: ByteLength;
  readonly chunkIndex?: number;
  /** Placement key for `'add'` pieces (default `-1`). Ignored otherwise. */
  readonly afterChunk?: number;
}

/**
 * Build a balanced Red-Black tree from pieces already in document order.
 *
 * The piece-table counterpart of `buildLineIndexTree`, using the same
 * median-split recursion and the same "color the deepest real nodes red"
 * rule to equalize black-height. Because every node is built through
 * `createPieceNode` / `createChunkPieceNode`, `subtreeLength` and
 * `subtreeAddLength` are recomputed from the children rather than trusted from
 * the input, preserving the subtree aggregates in invariants §1.1.
 *
 * Used to rebuild a piece table from a checkpoint, where the original tree
 * topology was not serialized. Attention anchors depend on `PieceID` and
 * remain valid across changes to tree shape.
 */
export function buildPieceTree(
  pieces: readonly PieceDescriptor[],
  start: number = 0,
  end: number = pieces.length - 1,
  depth: number = 0,
  deepestDepth: number = Math.floor(Math.log2(pieces.length)),
): PieceNode | null {
  if (start > end) {
    return null;
  }

  const mid = Math.floor((start + end) / 2);
  const piece = pieces[mid]!; // start <= mid <= end, all within bounds

  const left = buildPieceTree(pieces, start, mid - 1, depth + 1, deepestDepth);
  const right = buildPieceTree(pieces, mid + 1, end, depth + 1, deepestDepth);

  const color = depth > 0 && depth === deepestDepth ? "red" : "black";
  return piece.bufferType === "chunk"
    ? createChunkPieceNode(
        piece.chunkIndex ?? 0,
        piece.start,
        piece.length,
        color,
        left,
        right,
        piece.id,
      )
    : createPieceNode(
        piece.bufferType,
        piece.start,
        piece.length,
        color,
        left,
        right,
        piece.id,
        piece.afterChunk,
      );
}

/** Create a piece table from content loaded eagerly without chunking. */
export function createPieceTableState(content: string): PieceTableState {
  return createPieceTableFromBytes(textEncoder.encode(content));
}

function createPieceTableFromBytes(
  originalBuffer: Uint8Array,
  rowAligned = false,
): PieceTableState {
  prepareBufferMetrics(originalBuffer);
  if (originalBuffer.length === 0) {
    return createEmptyPieceTableState();
  }

  // Create single piece spanning entire original buffer
  const root = createPieceNode(
    "original",
    byteOffset(0),
    byteLength(originalBuffer.length),
    "black",
    null,
    null,
    pieceID("p0"),
  );

  return freezePieceTableState({
    root,
    nextPieceID: 1,
    originalBuffer: asReadonlyUint8Array(originalBuffer),
    addBuffer: GrowableBuffer.empty(1024),
    totalLength: originalBuffer.length,
    chunkMap: new Map<number, ReadonlyUint8Array>(),
    chunked: false,
    rowAligned,
    baseLengths: null,
    chunkOffsets: null,
    nextExpectedChunk: 0,
    loadedChunks: new Set<number>(),
    chunkMetadata: new Map<number, ChunkMetadata>(),
    totalFileSize: 0,
  });
}

/**
 * Create an empty line index state.
 * Uses a zero-length sentinel node so root is never null when lineCount >= 1.
 * @param maxDirtyRanges - Sentinel collapse threshold for mergeDirtyRanges (default 32)
 */
export function createEmptyLineIndexState(
  maxDirtyRanges: number = DEFAULT_CONFIG.maxDirtyRanges,
): LineIndexState {
  return freezeLineIndexState({
    root: createLineIndexNode(0, 0, "black"),
    lineCount: 1, // Empty document has 1 line
    dirtyRanges: Object.freeze([]),
    lastReconciledRevision: 0,
    rebuildPending: false,
    maxDirtyRanges,
    unloadedLineCountsByChunk: new Map<number, number>(),
    unloadedLineCount: 0,
  });
}

/**
 * Create a line index node. Used internally by line index operations.
 */
export function createLineIndexNode(
  documentOffset: number | null,
  lineLength: number,
  color: "red" | "black" = "black",
  left: LineIndexNode | null = null,
  right: LineIndexNode | null = null,
  charLength: number = 0,
): LineIndexNode {
  const leftLineCount = left?.subtreeLineCount ?? 0;
  const leftByteLength = left?.subtreeByteLength ?? 0;
  const leftCharLength = left?.subtreeCharLength ?? 0;
  const rightLineCount = right?.subtreeLineCount ?? 0;
  const rightByteLength = right?.subtreeByteLength ?? 0;
  const rightCharLength = right?.subtreeCharLength ?? 0;

  return Object.freeze({
    _nodeKind: "lineIndex" as const,
    color,
    left,
    right,
    documentOffset,
    lineLength,
    charLength,
    subtreeLineCount: 1 + leftLineCount + rightLineCount,
    subtreeByteLength: lineLength + leftByteLength + rightByteLength,
    subtreeCharLength: charLength + leftCharLength + rightCharLength,
  });
}

/**
 * Build line index from content string.
 * Returns the line index state with all line positions.
 * @param maxDirtyRanges - Sentinel collapse threshold for mergeDirtyRanges (default 32)
 */
export function createLineIndexState(
  content: string,
  maxDirtyRanges: number = DEFAULT_CONFIG.maxDirtyRanges,
): LineIndexState {
  return createLineIndexFromBytes(content, textEncoder.encode(content), maxDirtyRanges);
}

interface ScannedLine {
  offset: number;
  length: number;
  charLength: number;
}

/**
 * Find the lines of `content`, whose UTF-8 encoding is `bytes`.
 * Keep this loop in its own function. V8 can otherwise keep replacing the optimized
 * code of the caller while the loop runs, which makes loading slower.
 */
function scanLines(content: string, bytes: Uint8Array): ScannedLine[] {
  // Scan the UTF-8 bytes for line breaks.
  // Line lengths and offsets must be in bytes, not UTF-16 code units.
  //
  // charLength is derived directly from the original JS string via a parallel
  // char-position cursor, avoiding O(L) textDecoder.decode calls.
  // The cursor advances by one UTF-16 code unit for BMP characters and two
  // for code points above U+FFFF.
  const lineStarts: ScannedLine[] = [];
  let lineStart = 0;
  let lineCharStart = 0; // UTF-16 code unit index of the current line's start in `content`
  let charI = 0; // UTF-16 code unit index, stays in sync with byte index i

  for (let i = 0; i < bytes.length; ) {
    // Advance charI by one code point, tracking the UTF-8 byte width.
    const cp = content.codePointAt(charI)!;
    const charStep = cp > 0xffff ? 2 : 1; // surrogate pair = 2 UTF-16 units
    const byteStep = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;

    i += byteStep;
    charI += charStep;

    if (bytes[i - byteStep] === 0x0a) {
      // Count '\n' as one UTF-8 byte.
      lineStarts.push({
        offset: lineStart,
        length: i - lineStart,
        charLength: charI - lineCharStart,
      });
      lineStart = i;
      lineCharStart = charI;
    } else if (bytes[i - byteStep] === 0x0d) {
      // Count '\r' as one UTF-8 byte.
      // Check for a following LF to handle CRLF.
      if (i < bytes.length && bytes[i] === 0x0a) {
        // Advance past the '\n'
        i++;
        charI++;
        lineStarts.push({
          offset: lineStart,
          length: i - lineStart,
          charLength: charI - lineCharStart,
        });
      } else {
        // CR only
        lineStarts.push({
          offset: lineStart,
          length: i - lineStart,
          charLength: charI - lineCharStart,
        });
      }
      lineStart = i;
      lineCharStart = charI;
    }
  }

  // Add last line (may not end with newline)
  if (lineStart <= bytes.length) {
    lineStarts.push({
      offset: lineStart,
      length: bytes.length - lineStart,
      charLength: content.length - lineCharStart,
    });
  }

  return lineStarts;
}

function createLineIndexFromBytes(
  content: string,
  bytes: Uint8Array,
  maxDirtyRanges: number,
): LineIndexState {
  if (content.length === 0) {
    return createEmptyLineIndexState(maxDirtyRanges);
  }

  const lineStarts = scanLines(content, bytes);

  // Build balanced tree from line starts
  const root = buildLineIndexTree(lineStarts, 0, lineStarts.length - 1);

  return freezeLineIndexState({
    root,
    lineCount: lineStarts.length,
    dirtyRanges: Object.freeze([]),
    lastReconciledRevision: 0,
    rebuildPending: false,
    maxDirtyRanges,
    unloadedLineCountsByChunk: new Map<number, number>(),
    unloadedLineCount: 0,
  });
}

/**
 * One line in document order, as consumed by `buildLineIndexTree`.
 */
export interface LineDescriptor {
  /** Byte offset where the line starts. */
  readonly offset: number;
  /** Line length in bytes, including its newline. */
  readonly length: number;
  /** Line length in UTF-16 code units. */
  readonly charLength: number;
}

/**
 * Build a balanced Red-Black tree from sorted line data.
 *
 * Median-split recursion creates a near-complete tree whose leaves appear on the
 * deepest level or the one above it. Coloring the deepest real nodes red gives
 * both leaf depths the same black-height while preserving the red-parent rule
 * because those deepest nodes have no children.
 *
 * Later insertions use `fixInsertWithPath`. Deletions use the shared
 * black-deficit repair helpers in rb-tree.ts.
 */
export function buildLineIndexTree(
  lines: readonly LineDescriptor[],
  start: number = 0,
  end: number = lines.length - 1,
  depth: number = 0,
  deepestDepth: number = Math.floor(Math.log2(lines.length)),
): LineIndexNode | null {
  if (start > end) {
    return null;
  }

  // Use middle element as root for balance
  const mid = Math.floor((start + end) / 2);
  const line = lines[mid]!; // start <= mid <= end, all within bounds

  const left = buildLineIndexTree(lines, start, mid - 1, depth + 1, deepestDepth);
  const right = buildLineIndexTree(lines, mid + 1, end, depth + 1, deepestDepth);

  const color = depth > 0 && depth === deepestDepth ? "red" : "black";
  return createLineIndexNode(line.offset, line.length, color, left, right, line.charLength);
}

/**
 * Create initial selection state.
 * Default: cursor at position 0.
 */
export function createInitialSelectionState(): SelectionState {
  return Object.freeze({
    ranges: Object.freeze([Object.freeze({ anchor: byteOffset(0), head: byteOffset(0) })] as const),
    primaryIndex: 0,
  });
}

/**
 * Create initial history state.
 */
export function createInitialHistoryState(
  limit: number = DEFAULT_CONFIG.historyLimit,
  coalesceTimeout: number = DEFAULT_CONFIG.undoGroupTimeout,
  evictionPolicy: HistoryEvictionPolicy = DEFAULT_CONFIG.historyEvictionPolicy,
  maxBytes?: number,
): HistoryState {
  return Object.freeze({
    undoStack: null,
    redoStack: null,
    limit,
    coalesceTimeout,
    evictionPolicy,
    ...(maxBytes !== undefined && { maxBytes }),
  });
}

/**
 * Create initial document metadata.
 */
export function createInitialMetadata(config: DocumentStoreConfig = {}): DocumentMetadata {
  assertValidDocumentStoreConfig(config);
  return metadataFromConfig(config);
}

function metadataFromConfig(config: DocumentStoreConfig): DocumentMetadata {
  return Object.freeze({
    filePath: undefined,
    encoding: config.encoding ?? DEFAULT_CONFIG.encoding,
    lineEnding: config.lineEnding ?? DEFAULT_CONFIG.lineEnding,
    isDirty: false,
    lastSaved: undefined,
    normalizeInsertedLineEndings:
      config.normalizeInsertedLineEndings ?? DEFAULT_CONFIG.normalizeInsertedLineEndings,
  });
}

/**
 * Create initial document state from configuration.
 *
 * With `chunked`, the piece table starts in chunked mode with an empty `chunkMap`.
 * The caller then populates the document by dispatching `LOAD_CHUNK` actions.
 */
export function createInitialState(config: DocumentStoreConfig = {}): DocumentState {
  assertValidDocumentStoreConfig(config);
  const {
    content = DEFAULT_CONFIG.content,
    maxDirtyRanges = DEFAULT_CONFIG.maxDirtyRanges,
    table,
  } = config;
  const bytes = textEncoder.encode(content);
  const rowAligned = table !== undefined;
  const lineIndex = createLineIndexFromBytes(content, bytes, maxDirtyRanges);

  return Object.freeze({
    revision: 0,
    selectionRevision: 0,
    pieceTable:
      content.length > 0
        ? createPieceTableFromBytes(bytes, rowAligned)
        : createEmptyPieceTableState(config.chunked, config.totalFileSize, rowAligned),
    lineIndex,
    selection: createInitialSelectionState(),
    history: createInitialHistoryState(
      config.historyLimit,
      config.undoGroupTimeout,
      config.historyEvictionPolicy,
      config.historyMaxBytes,
    ),
    metadata: metadataFromConfig(config),
    attention: emptyAttentionLayerState,
    ...(table !== undefined && {
      table: createTableFromBytes(
        bytes,
        lineIndex.lineCount - 1,
        config.chunked === true && (config.totalFileSize ?? DEFAULT_CONFIG.totalFileSize) > 0,
        table.validateOnLoad === "eager",
      ),
    }),
  });
}

/** The table record of a document that starts with `bytes`, or has rows to load as chunks. */
function createTableFromBytes(
  bytes: Uint8Array,
  rows: number,
  chunked: boolean,
  validate: boolean,
) {
  if (chunked) return createTableState(null, 0);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== LF) {
    throw new TableFormatError("the content of a table must end with LF");
  }
  // A CR is a line break too, so it would add lines that are no rows.
  if (bytes.includes(CR)) throw new TableFormatError("the content of a table cannot hold a CR");
  const columns = countFirstRowCells(bytes);
  const found = validate ? canonicalFormProblem(bytes, columns) : null;
  if (found !== null) {
    throw new TableFormatError(`row ${found.row} is not valid: ${found.problem}`);
  }
  return createTableState(columns, rows);
}

/**
 * Helper to create modified state with structural sharing.
 * Only creates new objects for changed properties.
 */
export function withState(state: DocumentState, changes: Partial<DocumentState>): DocumentState {
  const nextState = { ...state, ...changes };
  if (changes.pieceTable !== undefined) {
    nextState.pieceTable = freezePieceTableState(changes.pieceTable);
  }
  if (changes.lineIndex !== undefined) {
    nextState.lineIndex = freezeLineIndexState(changes.lineIndex);
  }
  return Object.freeze(nextState);
}

/**
 * Helper to create modified line index state with structural sharing.
 * Construct line index states with consistent defaults.
 * Preserves the evaluation mode parameter for type safety.
 *
 * When `M` is inferred as the union `EvaluationMode` (e.g., because
 * the `state` argument is typed as plain `LineIndexState` without a concrete mode), the
 * `changes` parameter accepts `Partial<LineIndexState<EvaluationMode>>`, which allows
 * `rebuildPending: boolean` even on a nominally eager state. To get compile-time protection
 * against mode violations, ensure `state` is typed with a concrete mode:
 * `LineIndexState<'eager'>` or `LineIndexState<'lazy'>`.
 */
export function withLineIndexState<M extends EvaluationMode = EvaluationMode>(
  state: LineIndexState<M>,
  changes: Partial<Omit<LineIndexState<M>, "unloadedLineCount">>,
): LineIndexState<M> {
  const next = { ...state, ...changes };
  if ("unloadedLineCountsByChunk" in changes) {
    let unloadedLineCount = 0;
    for (const count of next.unloadedLineCountsByChunk.values()) {
      unloadedLineCount += count;
    }
    next.unloadedLineCount = unloadedLineCount;
  }
  return freezeLineIndexState(next as LineIndexState<M>);
}

/**
 * Replace unloaded-chunk line counts when the caller already knows their sum.
 * This avoids an O(chunk count) recount on each chunk load or eviction.
 */
export function withUnloadedLineCounts<M extends EvaluationMode = EvaluationMode>(
  state: LineIndexState<M>,
  unloadedLineCountsByChunk: ReadonlyMap<number, number>,
  unloadedLineCount: number,
): LineIndexState<M> {
  return freezeLineIndexState({
    ...state,
    unloadedLineCountsByChunk,
    unloadedLineCount,
  });
}

/**
 * Narrow a LineIndexState to eager mode with runtime validation.
 * Throws if the state has dirty ranges or a pending rebuild.
 * Use at mode boundaries (e.g., undo/redo) where eager state is required.
 */
export function asEagerLineIndex(state: LineIndexState): LineIndexState<"eager"> {
  if (state.dirtyRanges.length !== 0 || state.rebuildPending) {
    throw new Error("Expected eager LineIndexState but found dirty ranges or pending rebuild");
  }
  return state as LineIndexState<"eager">;
}

/**
 * Fields that `withPieceNode` can update.
 *
 * Preserve `id` as the piece identity and `bufferType` as the discriminant.
 * `chunkIndex` belongs only to ChunkPieceNode and cannot be changed here.
 * Use createPieceNode with an explicit ID when splitting a piece.
 * Recompute subtreeLength and subtreeAddLength automatically.
 */
export type PieceNodeUpdates = Partial<
  Pick<PieceNode, "color" | "left" | "right" | "start" | "length">
>;

/**
 * Create a modified piece node with structural sharing.
 * Preserve the concrete node type and its buffer discriminant. Recompute
 * subtreeLength and subtreeAddLength when children or piece length change.
 */
export function withPieceNode<T extends PieceNode>(node: T, changes: PieceNodeUpdates): T {
  // Every edit rebuilds the nodes along its tree path here. Use object literals
  // to avoid V8's slower object spread path. Match the corresponding
  // create*PieceNode field order so nodes of each buffer type share a shape.
  const color = changes.color ?? node.color;
  const left = "left" in changes ? (changes.left ?? null) : node.left;
  const right = "right" in changes ? (changes.right ?? null) : node.right;
  const start = changes.start ?? node.start;
  const length = changes.length ?? node.length;

  let subtreeLength = node.subtreeLength;
  let subtreeAddLength = node.subtreeAddLength;
  if ("left" in changes || "right" in changes || "length" in changes) {
    subtreeLength = length + (left?.subtreeLength ?? 0) + (right?.subtreeLength ?? 0);
    subtreeAddLength =
      (node.bufferType === "add" ? length : 0) +
      (left?.subtreeAddLength ?? 0) +
      (right?.subtreeAddLength ?? 0);
  }

  switch (node.bufferType) {
    case "add":
      return Object.freeze({
        _nodeKind: "piece" as const,
        id: node.id,
        color,
        left,
        right,
        bufferType: "add" as const,
        afterChunk: node.afterChunk,
        start,
        length,
        subtreeLength,
        subtreeAddLength,
      }) satisfies AddPieceNode as T;
    case "chunk":
      return Object.freeze({
        _nodeKind: "piece" as const,
        id: node.id,
        color,
        left,
        right,
        bufferType: "chunk" as const,
        chunkIndex: node.chunkIndex,
        start,
        length,
        subtreeLength,
        subtreeAddLength,
      }) satisfies ChunkPieceNode as T;
    default:
      return Object.freeze({
        _nodeKind: "piece" as const,
        id: node.id,
        color,
        left,
        right,
        bufferType: "original" as const,
        start,
        length,
        subtreeLength,
        subtreeAddLength,
      }) satisfies OriginalPieceNode as T;
  }
}

/**
 * Settable fields on a LineIndexNode, parameterized by evaluation mode.
 *
 * When `M` is a concrete `'eager'` or `'lazy'`, the `documentOffset` field is
 * constrained accordingly (eager requires `number`, lazy allows `number | null`).
 * Internal rb-tree/line-index callers use the default union mode (`M = EvaluationMode`)
 * and receive these constraints only when they explicitly use a concrete mode.
 *
 * subtreeLineCount, subtreeByteLength, and subtreeCharLength are always recomputed
 * from children and lineLength, so they cannot be set directly.
 */
export type LineIndexNodeUpdates<M extends EvaluationMode = EvaluationMode> = Partial<
  Pick<
    LineIndexNode<M>,
    "color" | "left" | "right" | "documentOffset" | "lineLength" | "charLength"
  >
>;

/**
 * Helper to create modified line index node with structural sharing.
 *
 * When `M` is a concrete mode (`'eager'` or `'lazy'`), the `changes.documentOffset`
 * field is type-checked against that mode. Callers using the default union mode are
 * unconstrained because internal rb-tree operations use unparameterized nodes.
 */
/**
 * Rewrite a node during an offset repair, copying its subtree aggregates.
 *
 * The accepted changes are `documentOffset` and children that themselves differ
 * only in their offsets. No such edit can alter `subtreeLineCount`,
 * `subtreeByteLength`, or `subtreeCharLength`, so recomputing them is wasted
 * work. Skipping it roughly halves the cost of repairing a line, which is
 * nearly all of what a viewport reconcile does.
 *
 * Use `withLineIndexNode` for anything that changes a line's length or the
 * structure of the tree. The narrow `changes` type keeps those out by
 * construction.
 */
export function withLineIndexNodeOffsets<M extends EvaluationMode = EvaluationMode>(
  node: LineIndexNode<M>,
  changes: {
    readonly left?: LineIndexNode<M> | null;
    readonly right?: LineIndexNode<M> | null;
    readonly documentOffset?: LineIndexNode<M>["documentOffset"];
  },
): LineIndexNode<M> {
  return Object.freeze({ ...node, ...changes }) as LineIndexNode<M>;
}

export function withLineIndexNode<M extends EvaluationMode = EvaluationMode>(
  node: LineIndexNode<M>,
  changes: LineIndexNodeUpdates<M>,
): LineIndexNode<M> {
  const newNode = { ...node, ...changes };

  // Recalculate subtree metadata if children or per-node lengths changed
  if (
    "left" in changes ||
    "right" in changes ||
    "lineLength" in changes ||
    "charLength" in changes
  ) {
    const leftLineCount = newNode.left?.subtreeLineCount ?? 0;
    const leftByteLength = newNode.left?.subtreeByteLength ?? 0;
    const leftCharLength = newNode.left?.subtreeCharLength ?? 0;
    const rightLineCount = newNode.right?.subtreeLineCount ?? 0;
    const rightByteLength = newNode.right?.subtreeByteLength ?? 0;
    const rightCharLength = newNode.right?.subtreeCharLength ?? 0;

    newNode.subtreeLineCount = 1 + leftLineCount + rightLineCount;
    newNode.subtreeByteLength = newNode.lineLength + leftByteLength + rightByteLength;
    newNode.subtreeCharLength = newNode.charLength + leftCharLength + rightCharLength;
  }

  return Object.freeze(newNode) as LineIndexNode<M>;
}
