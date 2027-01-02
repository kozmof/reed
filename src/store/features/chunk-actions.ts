/**
 * Pure chunk action transitions.
 *
 * Chunk loading and eviction coordinate piece ordering, line-index caches,
 * UTF-8/CRLF boundary handling, and immutable chunk metadata. Keeping those
 * transitions here leaves the document reducer as an action router and gives
 * the chunk lifecycle a focused test boundary.
 */

import type { ChunkMetadata, DocumentState, LineIndexState, PieceNode } from "../../types/state.js";
import { pstackSize } from "../../types/state.js";
import type {
  ChunkLoad,
  DeclareChunkMetadataAction,
  EvictChunkAction,
  EvictChunksAction,
  LoadChunkAction,
  LoadChunksAction,
} from "../../types/actions.js";
import { isValidChunkMetadata } from "../../types/actions.js";
import type { ByteOffset, PieceID, ReadonlyUint8Array } from "../../types/branded.js";
import { byteOffset, pieceID } from "../../types/branded.js";
import { withUnloadedLineCounts, withState } from "../core/state.js";
import { insertChunkPieceAt, getRawByte, pieceTableDelete } from "../core/piece-table.js";
import { canonicalFormProblem, LF, TableFormatError } from "../core/cell-format.js";
import { rebuildRows, type Rows } from "../core/row-rebuild.js";
import {
  createTableState,
  fileRowsOfChunk,
  isFileLayout,
  pinsChunk,
  withChunkColumns,
} from "../core/table-state.js";
import { tableChunkProblem, tableDeclarationProblem } from "./table-rules.js";
import { hasAttentionForPiece } from "../core/attention.js";
import {
  deriveLoadedChunks,
  keySpan,
  loadedByteLength,
  putLoaded,
  removeLoaded,
} from "../core/chunk-anchor.js";
import {
  copyChunkMetadata,
  declaredChunkOffsets,
  describeChunkGeometry,
  isChunkByteLengthValid,
  knownChunkCount,
  missingChunkProblem,
} from "../core/chunk-layout.js";
import { deriveUnloadedLineCounts } from "../core/file-lines.js";
import {
  carrySelectionAcrossChunks,
  rangeEndsBefore,
  historyForEviction,
  historyLossForEviction,
  totalLoss,
  type EvictionHistoryLoss,
} from "./history-anchor.js";
import { createFewestLossQueue } from "./fewest-loss-queue.js";
import { repairChunkLines } from "../core/chunk-line-repair.js";
import { summarizeBytes } from "../core/decoded-metrics.js";
import { PersistentMap, PersistentSet } from "../core/persistent-map.js";
import {
  asReadonlyMap,
  asReadonlySet,
  asReadonlyUint8Array,
  unwrapReadonlyUint8Array,
} from "../core/runtime-readonly.js";

interface ChunkSummary {
  min: number;
  max: number;
  hasAdd: boolean;
}
const chunkSummaries = new WeakMap<PieceNode, ChunkSummary>();
const emptySummary: ChunkSummary = {
  min: Infinity,
  max: -Infinity,
  hasAdd: false,
};

// Immutable subtrees share their summaries across edits and viewport changes.
function summarizeChunks(root: PieceNode | null): ChunkSummary {
  if (!root) return emptySummary;
  const cached = chunkSummaries.get(root);
  if (cached) return cached;
  const left = summarizeChunks(root.left),
    right = summarizeChunks(root.right);
  const chunk = root.bufferType === "chunk" ? root.chunkIndex : undefined;
  const summary = {
    min: Math.min(left.min, right.min, chunk ?? Infinity),
    max: Math.max(left.max, right.max, chunk ?? -Infinity),
    hasAdd: left.hasAdd || right.hasAdd || root.bufferType === "add",
  };
  chunkSummaries.set(root, summary);
  return summary;
}

function visitChunk(
  root: PieceNode | null,
  chunkIndex: number,
  visit: (node: PieceNode, offset: number) => boolean | void,
  offset = 0,
): boolean {
  if (!root) return false;
  const summary = summarizeChunks(root);
  if (chunkIndex < summary.min || chunkIndex > summary.max) return false;
  const ownStart = offset + (root.left?.subtreeLength ?? 0);
  return (
    visitChunk(root.left, chunkIndex, visit, offset) ||
    (root.bufferType === "chunk" &&
      root.chunkIndex === chunkIndex &&
      visit(root, ownStart) === true) ||
    visitChunk(root.right, chunkIndex, visit, ownStart + root.length)
  );
}

function findPristineChunkRange(
  root: PieceNode | null,
  chunkIndex: number,
  chunkByteLength: number,
): { start: ByteOffset; end: ByteOffset; firstPiece: PieceID } | null {
  let start = -1,
    end = -1,
    expectedChunkOffset = 0,
    firstPiece: PieceID | null = null;
  const invalid = visitChunk(root, chunkIndex, (node, offset) => {
    if (firstPiece === null) {
      start = offset;
      firstPiece = node.id;
    } else if (offset !== end) return true;
    if (node.start !== expectedChunkOffset || expectedChunkOffset + node.length > chunkByteLength)
      return true;
    expectedChunkOffset += node.length;
    end = offset + node.length;
  });
  return invalid || firstPiece === null || expectedChunkOffset !== chunkByteLength
    ? null
    : { start: byteOffset(start), end: byteOffset(end), firstPiece };
}

function hasAddPieceTouchingRange(
  root: PieceNode | null,
  rangeStart: ByteOffset,
  rangeEnd: ByteOffset,
  offset = 0,
): boolean {
  if (
    !root ||
    offset > rangeEnd ||
    offset + root.subtreeLength < rangeStart ||
    !summarizeChunks(root).hasAdd
  )
    return false;
  const ownStart = offset + (root.left?.subtreeLength ?? 0);
  return (
    (root.bufferType === "add" && ownStart <= rangeEnd && ownStart + root.length >= rangeStart) ||
    hasAddPieceTouchingRange(root.left, rangeStart, rangeEnd, offset) ||
    hasAddPieceTouchingRange(root.right, rangeStart, rangeEnd, ownStart + root.length)
  );
}

/**
 * Whether an attention is anchored to a piece of chunk `chunkIndex`. Visits
 * only the subtrees whose chunk range holds `chunkIndex`, with no allocation.
 */
export function hasAttentionAnchoredToChunk(state: DocumentState, chunkIndex: number): boolean {
  if (state.attention.attentions.size === 0) return false;
  return visitChunk(state.pieceTable.root, chunkIndex, (node) =>
    hasAttentionForPiece(state.attention, node.id),
  );
}

type MetadataByChunk = ReadonlyMap<number, ChunkMetadata>;

interface DeclarationTotals {
  readonly bytes: number;
  readonly lines: number;
  /** One past the highest declared index, including gaps. */
  readonly span: number;
}

// Key by immutable metadata so loads, evictions and rollbacks reuse the right totals.
const declarationTotals = new WeakMap<MetadataByChunk, DeclarationTotals>();

function totalsOf(metadata: MetadataByChunk): DeclarationTotals {
  const known = declarationTotals.get(metadata);
  if (known !== undefined) return known;
  // Restored snapshots have no cached totals yet.
  let bytes = 0;
  let lines = 0;
  let span = 0;
  for (const entry of metadata.values()) {
    bytes += entry.byteLength;
    lines += entry.lineCount ?? 0;
    span = Math.max(span, entry.chunkIndex + 1);
  }
  const totals = { bytes, lines, span };
  declarationTotals.set(metadata, totals);
  return totals;
}

interface DeclarationPlan {
  readonly entries: MetadataByChunk;
  readonly chunkOffsets: readonly number[] | null;
  readonly totals: DeclarationTotals;
  readonly unloadedLineCount: number;
}

/**
 * Check the combined declaration and plan its new totals. A partial layout
 * keeps null offsets until every byte belongs to a declared chunk.
 */
function checkDeclaredGeometry(
  { pieceTable, lineIndex }: DocumentState,
  entries: MetadataByChunk,
): DeclarationPlan | { readonly problem: string } {
  const { totalFileSize, chunkOffsets, chunkMetadata, chunkMap } = pieceTable;
  const chunkCount = knownChunkCount(pieceTable);
  let { bytes, lines, span } = totalsOf(chunkMetadata);
  let size = chunkMetadata.size;
  let { unloadedLineCount } = lineIndex;
  for (const { chunkIndex, byteLength, lineCount } of entries.values()) {
    if (byteLength === 0) return { problem: `chunk ${chunkIndex} declares 0 bytes` };
    if (chunkCount !== undefined && chunkIndex >= chunkCount) {
      return { problem: `chunk ${chunkIndex} is out of range for ${chunkCount} chunks` };
    }
    const prior = chunkMetadata.get(chunkIndex);
    const expected = prior?.byteLength ?? chunkMap.get(chunkIndex)?.length ?? byteLength;
    if (byteLength !== expected) {
      return { problem: `chunk ${chunkIndex} declares ${byteLength} bytes; expected ${expected}` };
    }
    if (prior === undefined) {
      bytes += byteLength;
      span = Math.max(span, chunkIndex + 1);
      size++;
    }
    if (prior?.lineCount === undefined && lineCount !== undefined) {
      lines += lineCount;
      if (!chunkMap.has(chunkIndex)) unloadedLineCount += lineCount;
    }
  }
  // Counts must fit both now and with every declared chunk evicted.
  if (
    !Number.isSafeInteger(lines + 1) ||
    !Number.isSafeInteger(lineIndex.lineCount + unloadedLineCount)
  ) {
    return { problem: "the total line count exceeds the safe integer range" };
  }
  const plan = { entries, chunkOffsets, totals: { bytes, lines, span }, unloadedLineCount };
  if (chunkOffsets !== null || totalFileSize === 0) return plan;
  if (bytes > totalFileSize) {
    return {
      problem: `the chunks declare ${bytes} bytes, above totalFileSize=${totalFileSize}`,
    };
  }
  const problem = missingChunkProblem(totalFileSize, bytes, span - size);
  if (problem !== null) return { problem };
  if (bytes < totalFileSize) return plan;
  if (pieceTable.nextExpectedChunk > size) {
    return {
      problem:
        `${size} chunks make up the file, but chunk ${pieceTable.nextExpectedChunk - 1} ` +
        "has already loaded",
    };
  }
  // Only the declaration that completes the file needs all the offsets.
  const all = chunkMetadata.size === 0 ? entries : new Map([...chunkMetadata, ...entries]);
  return { ...plan, chunkOffsets: declaredChunkOffsets(all, totalFileSize) };
}

/** Whether two declarations of one chunk agree. A missing line count agrees with any. */
function declarationsAgree(a: ChunkMetadata, b: ChunkMetadata): boolean {
  return (
    a.byteLength === b.byteLength &&
    (a.lineCount === undefined || b.lineCount === undefined || a.lineCount === b.lineCount)
  );
}

/** What a DECLARE_CHUNK_METADATA asks for, or why it is refused. */
function planDeclaration(
  state: DocumentState,
  metadata: readonly ChunkMetadata[],
  table: { readonly columns: number | undefined; readonly maxColumns: number } | null,
): DeclarationPlan | { readonly problem: string } {
  const { pieceTable } = state;
  if (!pieceTable.chunked) return { problem: "the store is not in chunked mode" };
  const entries = new Map<number, ChunkMetadata>();
  for (const entry of metadata) {
    if (!isValidChunkMetadata(entry)) {
      return {
        problem: "every entry needs a non-negative integer index and length, and line count if any",
      };
    }
    const { chunkIndex } = entry;
    for (const prior of [entries.get(chunkIndex), pieceTable.chunkMetadata.get(chunkIndex)]) {
      if (prior !== undefined && !declarationsAgree(prior, entry)) {
        return { problem: `chunk ${chunkIndex} is already declared with other values` };
      }
    }
    if (entries.get(chunkIndex)?.lineCount === undefined) entries.set(chunkIndex, entry);
  }
  const geometry = checkDeclaredGeometry(state, entries);
  if ("problem" in geometry) return geometry;
  const { chunkOffsets } = geometry;
  if (table !== null && entries.size > 0) {
    const problem =
      chunkOffsets === null
        ? "a table needs every chunk declared at once, with lengths that add up to totalFileSize"
        : tableDeclarationProblem(entries.values(), table.columns, table.maxColumns);
    if (problem !== null) return { problem };
  }
  return geometry;
}

/** What `planDeclaration` has to check for a table that is not declared yet. */
function undeclaredTable(state: DocumentState, action: DeclareChunkMetadataAction) {
  return state.table?.fileColumns === null
    ? { columns: action.columns, maxColumns: state.table.maxColumns }
    : null;
}

/** Why a DECLARE_CHUNK_METADATA is refused, or null when it is accepted. */
export function chunkDeclarationRejection(
  state: DocumentState,
  action: DeclareChunkMetadataAction,
): string | null {
  const plan = planDeclaration(state, action.metadata, undeclaredTable(state, action));
  if ("problem" in plan) return plan.problem;
  const declared = state.table?.fileColumns ?? null;
  return declared !== null && action.columns !== undefined && action.columns !== declared
    ? `the table is already declared with ${declared} columns`
    : null;
}

/** Keep the first bulk declaration linear, then share unchanged AVL subtrees. */
function extendMap<V>(
  previous: ReadonlyMap<number, V>,
  added: Map<number, V>,
): ReadonlyMap<number, V> {
  if (added.size === 0) return previous;
  if (previous.size === 0) return asReadonlyMap(added);
  let next = PersistentMap.from(previous);
  for (const [index, value] of added) next = next.with(index, value);
  return asReadonlyMap(next);
}

export function declareChunkMetadata(
  state: DocumentState,
  action: DeclareChunkMetadataAction,
): DocumentState {
  // Validate the complete declaration before changing either side-cache. The
  // reducer is the final invariant boundary because callers may dispatch the
  // public action directly instead of going through StreamingDocumentLoader.
  const plan = planDeclaration(state, action.metadata, undeclaredTable(state, action));
  if ("problem" in plan) return state;
  const { entries, chunkOffsets } = plan;

  const added = new Map<number, ChunkMetadata>();
  const counts = new Map<number, number>();
  for (const entry of entries.values()) {
    const { chunkIndex, lineCount } = entry;
    const prior = state.pieceTable.chunkMetadata.get(chunkIndex);
    // A declared chunk only changes when this adds the line count it lacks.
    if (prior !== undefined && (prior.lineCount !== undefined || lineCount === undefined)) continue;
    added.set(chunkIndex, copyChunkMetadata(entry));
    // Eviction adds the line count of a chunk that is in memory.
    if (lineCount !== undefined && !state.pieceTable.chunkMap.has(chunkIndex)) {
      counts.set(chunkIndex, lineCount);
    }
  }
  if (added.size === 0) return state;
  const metadata = extendMap(state.pieceTable.chunkMetadata, added);
  declarationTotals.set(metadata, plan.totals);
  const previous = state.lineIndex.unloadedLineCountsByChunk;
  const unloadedCounts = extendMap(previous, counts);
  deriveUnloadedLineCounts(previous, unloadedCounts, counts, []);

  return withState(state, {
    ...(state.table?.fileColumns === null && {
      table: createTableState(action.columns!, 0, state.table.maxColumns),
    }),
    pieceTable: Object.freeze({ ...state.pieceTable, chunkMetadata: metadata, chunkOffsets }),
    lineIndex: withUnloadedLineCounts(state.lineIndex, unloadedCounts, plan.unloadedLineCount),
  });
}

/**
 * Why `loadChunks` refuses to load `byteLength` bytes as chunk `chunkIndex`,
 * or null when it accepts them.
 */
function chunkLoadProblem(
  pieceTable: DocumentState["pieceTable"],
  chunkIndex: number,
  byteLength: number,
): string | null {
  if (isChunkByteLengthValid(pieceTable, chunkIndex, byteLength)) return null;
  if (byteLength === 0) return `chunk ${chunkIndex} is empty`;
  return (
    `chunk ${chunkIndex} has ${byteLength} bytes, which violates the declared file geometry ` +
    `(${describeChunkGeometry(pieceTable, chunkIndex)})`
  );
}

/** Validation, loading and rejection reporting all use the first occurrence
 * of each chunk that is missing from the snapshot. */
function* chunksToLoad(
  { pieceTable }: DocumentState,
  action: LoadChunkAction | LoadChunksAction,
): Generator<ChunkLoad> {
  if (action.type === "LOAD_CHUNK") {
    if (!pieceTable.chunkMap.has(action.chunkIndex)) yield action;
    return;
  }
  const seen = new Set<number>();
  for (const chunk of action.chunks) {
    if (seen.has(chunk.chunkIndex) || pieceTable.chunkMap.has(chunk.chunkIndex)) continue;
    seen.add(chunk.chunkIndex);
    yield chunk;
  }
}

/** Check the canonical form of the chunks an eager table store would load. */
export function chunkFormatProblem(
  state: DocumentState,
  action: LoadChunkAction | LoadChunksAction,
): string | null {
  const columns = state.table?.fileColumns;
  if (columns == null) return null;
  for (const { chunkIndex, data } of chunksToLoad(state, action)) {
    const found = canonicalFormProblem(unwrapReadonlyUint8Array(data), columns);
    if (found !== null)
      return `row ${found.row} of chunk ${chunkIndex} is not valid: ${found.problem}`;
  }
  return null;
}

/**
 * Why a LOAD_CHUNK or LOAD_CHUNKS that left `state` unchanged was rejected, or
 * null when it had nothing to load: no chunks, or only chunks already in
 * memory. Applies the checks of `loadChunks` in the same order, so it names the
 * chunk that made `loadChunks` refuse the whole action.
 */
export function chunkLoadRejection(
  state: DocumentState,
  action: LoadChunkAction | LoadChunksAction,
): string | null {
  const { pieceTable } = state;
  if (action.type === "LOAD_CHUNKS" && action.chunks.length === 0) return null;
  if (!pieceTable.chunked) return "the store is not in chunked mode";
  let hasNewChunks = false;
  for (const { chunkIndex, data } of chunksToLoad(state, action)) {
    hasNewChunks = true;
    const problem = chunkLoadProblem(pieceTable, chunkIndex, data.length);
    if (problem !== null) return problem;
    if (state.table !== undefined) {
      const rows = tableRowsToLoad(state, chunkIndex, unwrapReadonlyUint8Array(data));
      if ("problem" in rows) return rows.problem;
    }
  }
  // The only remaining refusal happens after repairing the resident lines.
  return hasNewChunks ? "the total line count exceeds the safe integer range" : null;
}

/**
 * `state` with its maps of chunks in the form that `loadChunks` copies them to. A state
 * that no chunk was loaded into can lack it. Call this before loading many chunks into
 * one state, since each load would copy every entry again.
 */
export function withPersistentChunkMaps(state: DocumentState): DocumentState {
  const { pieceTable, lineIndex } = state;
  const counts = PersistentMap.from(lineIndex.unloadedLineCountsByChunk);
  return withState(state, {
    pieceTable: {
      ...pieceTable,
      chunkMap: asReadonlyMap(PersistentMap.from(pieceTable.chunkMap)),
      loadedChunks: asReadonlySet(PersistentSet.from(pieceTable.loadedChunks)),
    },
    lineIndex: withUnloadedLineCounts(
      lineIndex,
      asReadonlyMap(counts),
      lineIndex.unloadedLineCount,
    ),
  });
}

export function loadChunks(
  state: DocumentState,
  action: LoadChunkAction | LoadChunksAction,
): DocumentState {
  if (!state.pieceTable.chunked) return state;
  if (action.type === "LOAD_CHUNKS" && action.chunks.length === 0) return state;

  const { table } = state;
  const built = new Map<number, Rows>();
  const prepared: Array<{ chunkIndex: number; data: Uint8Array }> = [];
  for (const chunk of chunksToLoad(state, action)) {
    // Copy from the raw bytes: copying through the read-only proxy reads every
    // byte through its get trap.
    const data = new Uint8Array(unwrapReadonlyUint8Array(chunk.data));
    if (!isChunkByteLengthValid(state.pieceTable, chunk.chunkIndex, data.length)) return state;
    if (table !== undefined) {
      const rows = tableRowsToLoad(state, chunk.chunkIndex, data);
      if ("problem" in rows) return state;
      built.set(chunk.chunkIndex, rows);
      prepared.push({ chunkIndex: chunk.chunkIndex, data: rows.bytes });
      continue;
    }
    prepared.push({ chunkIndex: chunk.chunkIndex, data });
  }
  if (prepared.length === 0) return state;
  prepared.sort((a, b) => a.chunkIndex - b.chunkIndex);

  let root = state.pieceTable.root;
  let totalLength = state.pieceTable.totalLength;
  let nextPieceID = state.pieceTable.nextPieceID;
  let nextExpectedChunk = state.pieceTable.nextExpectedChunk;
  let chunkMap = PersistentMap.from(state.pieceTable.chunkMap);
  let loadedChunks = PersistentSet.from(state.pieceTable.loadedChunks);
  let unloadedCounts = PersistentMap.from(state.lineIndex.unloadedLineCountsByChunk);
  let pieceTable = state.pieceTable;
  let lineIndex = state.lineIndex;
  let unloadedLineCount = state.lineIndex.unloadedLineCount;
  // Where the lowest chunk goes, in the text before the load. The chunks go
  // in ascending order, so every other one lands after it.
  const firstInsertion = keySpan(root, prepared[0]!.chunkIndex).start;

  for (const chunk of prepared) {
    // Before the first piece whose key is >= the chunk index: the first piece
    // of a higher chunk, or text recorded as lying after the chunk. For the
    // next chunk in order every key is below it, so that is the end.
    const insertionPos = byteOffset(keySpan(root, chunk.chunkIndex).start);
    const id = pieceID(`p${nextPieceID++}`);
    root = insertChunkPieceAt(root, insertionPos, chunk.chunkIndex, chunk.data.length, id);
    summarizeBytes(chunk.data); // Prepare reusable decoder summaries once during loading.
    chunkMap = chunkMap.with(chunk.chunkIndex, asReadonlyUint8Array(chunk.data));
    loadedChunks = loadedChunks.with(chunk.chunkIndex);
    totalLength += chunk.data.length;
    nextExpectedChunk = Math.max(nextExpectedChunk, chunk.chunkIndex + 1);

    const declaredLineCount = unloadedCounts.get(chunk.chunkIndex);
    if (declaredLineCount !== undefined) {
      unloadedCounts = unloadedCounts.without(chunk.chunkIndex);
      unloadedLineCount -= declaredLineCount;
    }
    const next = Object.freeze({
      ...pieceTable,
      root,
      chunkMap: asReadonlyMap(chunkMap),
      loadedChunks: asReadonlySet(loadedChunks),
      totalLength,
      nextPieceID,
      nextExpectedChunk,
    });
    lineIndex = repairChunkLines(
      lineIndex,
      next,
      insertionPos,
      insertionPos,
      chunk.data.length,
      state.revision + prepared.length,
    );
    pieceTable = next;
  }
  if (!Number.isSafeInteger(lineIndex.lineCount + unloadedLineCount)) return state;
  lineIndex = withUnloadedLineCounts(lineIndex, asReadonlyMap(unloadedCounts), unloadedLineCount);
  deriveUnloadedLineCounts(
    state.lineIndex.unloadedLineCountsByChunk,
    lineIndex.unloadedLineCountsByChunk,
    [],
    prepared.map((chunk) => chunk.chunkIndex),
  );
  // Extend the loaded-chunk lengths instead of rebuilding them for the new map.
  deriveLoadedChunks(
    state.pieceTable.chunkMap,
    pieceTable.chunkMap,
    prepared.map((chunk) => [chunk.chunkIndex, chunk.data.length] as const),
    [],
  );
  if (pieceTable.baseLengths !== null) {
    let { baseLengths } = pieceTable;
    for (const { chunkIndex, data } of prepared) {
      baseLengths = putLoaded(baseLengths, chunkIndex, data.length);
    }
    pieceTable = Object.freeze({ ...pieceTable, baseLengths });
  }

  return withState(state, {
    ...(table !== undefined &&
      !isFileLayout(table, table.visibleColumns) && {
        table: Object.freeze({ ...table, ...withChunkColumns(table, built, []) }),
      }),
    revision: state.revision + prepared.length,
    pieceTable,
    lineIndex,
    // Keep the cursor on the same text, as history positions are kept. A
    // selection wholly before every loaded chunk cannot move, which is the
    // usual case while chunks stream in at the end, so it skips the carry
    // (see `rangeEndsBefore`).
    selection:
      state.pieceTable.nextExpectedChunk !== 0 &&
      state.selection.ranges.every((range) => rangeEndsBefore(range, firstInsertion))
        ? state.selection
        : carrySelectionAcrossChunks(state.pieceTable, pieceTable, state.selection),
  });
}

/**
 * The rows of a chunk to load, with the columns the table has now, or why it does not
 * load. Canonical rows always do (see `chunkFormatProblem` for the others).
 */
function tableRowsToLoad(
  state: DocumentState,
  chunkIndex: number,
  data: Uint8Array,
): Rows | { readonly problem: string } {
  const problem = tableChunkProblem(state, chunkIndex, data);
  if (problem !== null) return { problem };
  const table = state.table!;
  const rows = fileRowsOfChunk(table, chunkIndex, data);
  if (isFileLayout(table, table.visibleColumns)) return rows;
  try {
    return rebuildRows(rows, table.visibleColumns);
  } catch (error) {
    if (error instanceof TableFormatError)
      return { problem: `chunk ${chunkIndex}: ${error.message}` };
    throw error;
  }
}

type EvictableRange = { readonly start: ByteOffset; readonly end: ByteOffset } | null;

/**
 * The resident range of `chunkIndex` when only history could keep it from
 * being evicted, else null: it is not loaded, an attention is anchored to it,
 * or edits have split or touched it.
 */
export function evictableRange(state: DocumentState, chunkIndex: number): EvictableRange {
  const range = uneditedRange(state, chunkIndex);
  return range === null || hasAttentionAnchoredToChunk(state, chunkIndex) ? null : range;
}

/**
 * The resident range of `chunkIndex` when no edit has split or touched it,
 * else null, attentions aside.
 *
 * O(k + log n) for a chunk in k pieces. The walk stops at the first piece out
 * of place, so a chunk edits have split costs about as little as one they
 * have not.
 */
export function uneditedRange(state: DocumentState, chunkIndex: number): EvictableRange {
  const chunkBytes = state.pieceTable.chunkMap.get(chunkIndex);
  if (chunkBytes === undefined) return null;
  const { pieceTable, table } = state;
  if (table !== undefined && pinsChunk(table, chunkIndex)) return null;
  const range = findPristineChunkRange(pieceTable.root, chunkIndex, chunkBytes.length);
  if (range === null) return null;
  if (pieceTable.rowAligned) {
    // The chunk ends with LF, so what follows it is another row. Text before it is
    // part of its first row unless it ends with LF too.
    const { start } = range;
    return start === 0 || getRawByte(pieceTable, byteOffset(start - 1)) === LF ? range : null;
  }
  return hasAddPieceTouchingRange(pieceTable.root, range.start, range.end) ? null : range;
}

/** What `chunkIdentity` returned for bytes, or gave them in `replaceChunkBytes`. */
const chunkIdentities = new WeakMap<ReadonlyUint8Array, object>();

/**
 * A key for one load of a chunk, from the bytes a store holds for it. Bytes that
 * `replaceChunkBytes` puts in their place have the same key, and every load has its
 * own. The key does not keep the bytes in memory.
 */
export function chunkIdentity(bytes: ReadonlyUint8Array): object {
  let identity = chunkIdentities.get(bytes);
  if (identity === undefined) {
    identity = Object.freeze({});
    chunkIdentities.set(bytes, identity);
  }
  return identity;
}

/**
 * Give chunk `chunkIndex`, which no edit split or touched, other bytes with as many
 * lines. The caller corrects the selection, revision, and base lengths, and places the
 * attentions on the chunk. The new piece keeps the ID of the first one, so an attention
 * at the start of the chunk is where it was.
 */
export function replaceChunkBytes(
  state: DocumentState,
  chunkIndex: number,
  bytes: Uint8Array,
): DocumentState {
  const { pieceTable } = state;
  const { chunkMap } = pieceTable;
  const replaced = chunkMap.get(chunkIndex)!;
  const { start, end, firstPiece } = findPristineChunkRange(
    pieceTable.root,
    chunkIndex,
    replaced.length,
  )!;
  const removed = pieceTableDelete(pieceTable, start, end);
  const stored = asReadonlyUint8Array(bytes);
  chunkIdentities.set(stored, chunkIdentity(replaced));
  summarizeBytes(bytes);
  const next = Object.freeze({
    ...removed,
    root: insertChunkPieceAt(removed.root, start, chunkIndex, bytes.length, firstPiece),
    totalLength: removed.totalLength + bytes.length,
    chunkMap: asReadonlyMap(PersistentMap.from(chunkMap).with(chunkIndex, stored)),
  });
  deriveLoadedChunks(chunkMap, next.chunkMap, [[chunkIndex, bytes.length]], [chunkIndex]);
  const lineIndex = repairChunkLines(
    state.lineIndex,
    next,
    start,
    end,
    bytes.length,
    state.revision + 1,
  );
  return withState(state, { pieceTable: next, lineIndex });
}

/**
 * What would keep the loaded chunk `chunkIndex` resident even with no
 * attention anchored to it: `"edits"` when edits have split or touched it,
 * `"history"` when history points inside it under `"pin"`, else null. Under
 * the other policies an over-limit eviction pass discards such history.
 */
export function chunkHoldReason(
  state: DocumentState,
  chunkIndex: number,
): "edits" | "history" | null {
  if (!state.pieceTable.chunkMap.has(chunkIndex)) return null;
  const range = uneditedRange(state, chunkIndex);
  if (range === null) return "edits";
  return state.history.evictionPolicy === "pin" &&
    totalLoss(historyLossForEviction(state.pieceTable, state.history, chunkIndex, range.start)) > 0
    ? "history"
    : null;
}

/**
 * The resident range of `chunkIndex` and how many undo and redo entries
 * evicting it discards when the policy lets it drop history (`"drop"`, or
 * `"pin-bounded"` with `overLimit`), or null when it cannot be evicted
 * whatever happens to history (see `evictableRange`). Under `"pin"`, only a
 * chunk with no loss evicts.
 */
export function evictionCandidate(
  state: DocumentState,
  chunkIndex: number,
): { readonly range: NonNullable<EvictableRange>; readonly loss: EvictionHistoryLoss } | null {
  const range = evictableRange(state, chunkIndex);
  if (range === null) return null;
  const loss = historyLossForEviction(state.pieceTable, state.history, chunkIndex, range.start);
  return { range, loss };
}

export function evictChunk(state: DocumentState, action: EvictChunkAction): DocumentState {
  const next = tryEvict(state, action.chunkIndex, action.overLimit === true);
  return next === null ? state : withSelectionCarried(state, next);
}

/**
 * `next`, which evicted chunks from `state`, with the selection of `state`
 * carried across: an offset inside an evicted chunk lands where the chunk was.
 * Carrying it once for a whole batch gives the selection carrying it across
 * each eviction would, since each endpoint keeps its chunk key.
 */
function withSelectionCarried(state: DocumentState, next: DocumentState): DocumentState {
  if (next === state) return state;
  const selection = carrySelectionAcrossChunks(state.pieceTable, next.pieceTable, state.selection);
  return selection === next.selection ? next : withState(next, { selection });
}

/**
 * Evict `chunkIndex` as EVICT_CHUNK does, or return null when it is refused:
 * the chunk cannot be evicted (see `evictableRange`), or history points
 * inside it and the policy keeps it (see `historyForEviction`).
 */
function tryEvict(state: DocumentState, chunkIndex: number, overLimit: boolean) {
  const range = evictableRange(state, chunkIndex);
  if (range === null) return null;
  // History positions survive eviction except those inside the chunk.
  const history = historyForEviction(
    state.pieceTable,
    state.history,
    chunkIndex,
    range.start,
    overLimit,
  );
  if (history === null) return null;
  return evictRange(state, chunkIndex, range, history);
}

/**
 * Remove `chunkIndex`, which lies at `range`, keeping `history`. The selection
 * is left as it was, for the caller to carry across (see
 * `withSelectionCarried`).
 */
function evictRange(
  state: DocumentState,
  chunkIndex: number,
  range: { readonly start: ByteOffset; readonly end: ByteOffset },
  history: DocumentState["history"],
): DocumentState | null {
  const deleted = pieceTableDelete(state.pieceTable, range.start, range.end);
  const nextChunkMap = PersistentMap.from(state.pieceTable.chunkMap).without(chunkIndex);
  const nextPieceTable = Object.freeze({
    ...deleted,
    chunkMap: asReadonlyMap(nextChunkMap),
    baseLengths: removeLoaded(deleted.baseLengths, chunkIndex),
  });
  deriveLoadedChunks(state.pieceTable.chunkMap, nextPieceTable.chunkMap, [], [chunkIndex]);
  const nextRevision = state.revision + 1;
  let lineIndex: LineIndexState = repairChunkLines(
    state.lineIndex,
    nextPieceTable,
    range.start,
    range.end,
    0,
    nextRevision,
  );

  const lineCount = state.pieceTable.chunkMetadata.get(chunkIndex)?.lineCount;
  if (lineCount !== undefined) {
    if (!Number.isSafeInteger(lineIndex.lineCount + lineIndex.unloadedLineCount + lineCount)) {
      return null;
    }
    const counts = PersistentMap.from(lineIndex.unloadedLineCountsByChunk).with(
      chunkIndex,
      lineCount,
    );
    lineIndex = withUnloadedLineCounts(
      lineIndex,
      asReadonlyMap(counts),
      lineIndex.unloadedLineCount + lineCount,
    );
    deriveUnloadedLineCounts(
      state.lineIndex.unloadedLineCountsByChunk,
      lineIndex.unloadedLineCountsByChunk,
      [[chunkIndex, lineCount]],
      [],
    );
  }

  const { table } = state;
  return withState(state, {
    revision: nextRevision,
    pieceTable: nextPieceTable,
    lineIndex,
    history,
    ...(table?.chunkColumns.has(chunkIndex) && {
      table: Object.freeze({ ...table, ...withChunkColumns(table, new Map(), [chunkIndex]) }),
    }),
  });
}

/**
 * Total length of the loaded chunks, as they were loaded, and in a table the cells of
 * hidden columns kept beside them. O(1).
 */
export function loadedChunkBytes({
  pieceTable,
  table,
}: Pick<DocumentState, "pieceTable" | "table">): number {
  return loadedByteLength(pieceTable) + (table?.hiddenChunkBytes ?? 0);
}

/**
 * Whether more than `maxChunks` chunks, or more than `maxBytes` bytes of them,
 * are loaded. Text typed or pasted does not count, since eviction cannot free
 * it. O(1).
 */
export function exceedsChunkLimits(
  state: Pick<DocumentState, "pieceTable" | "table">,
  maxChunks: number,
  maxBytes: number | undefined,
): boolean {
  return (
    state.pieceTable.chunkMap.size > maxChunks ||
    (maxBytes !== undefined && loadedChunkBytes(state) > maxBytes)
  );
}

/**
 * Evict chunks from `chunkIndices` until at most `maxLoaded` chunks stay
 * loaded, holding at most `maxLoadedBytes` when given (see `EvictChunksAction`).
 *
 * First every candidate whose eviction discards no history, in the order
 * given, whatever the policy. A candidate that edits or an attention keep is
 * skipped. Only if that is not enough does history decide the rest, and never
 * under `"pin"`: `"drop"` takes them in the order given, and `"pin-bounded"`
 * takes the one that discards the fewest entries each time, which keeps as
 * much undo as the limit allows, with ties going to the earlier candidate
 * (see `createFewestLossQueue`).
 *
 * Each candidate's loss is measured once, and the selection is carried across
 * once, after the last eviction. `reduceDocument` reports the history it
 * discarded (see `DocumentTransition`), and the store that commits it warns.
 */
export function evictChunks(state: DocumentState, action: EvictChunksAction): DocumentState {
  const { maxLoaded, maxLoadedBytes } = action;
  let next = state;
  const overLimit = () => exceedsChunkLimits(next, maxLoaded, maxLoadedBytes);
  // History never decides under "pin", so only the other policies collect
  // the candidates whose eviction discards some. A chunk listed twice is
  // collected once. Remove each chunk from consideration after eviction.
  const policy = state.history.evictionPolicy;
  const lossy: { readonly chunk: number; readonly loss: EvictionHistoryLoss }[] = [];
  const collected = policy === "pin" ? null : new Set<number>();
  for (const chunk of action.chunkIndices) {
    if (!overLimit()) break;
    const candidate = evictionCandidate(next, chunk);
    if (candidate === null) continue;
    const { range, loss } = candidate;
    if (totalLoss(loss) === 0) next = evictRange(next, chunk, range, next.history) ?? next;
    else if (collected !== null && !collected.has(chunk)) {
      collected.add(chunk);
      lossy.push({ chunk, loss });
    }
  }

  if (lossy.length > 0) {
    // Evicting other chunks moved each candidate, so tryEvict reads its range
    // again. They cannot have made it unevictable: eviction adds no edits or
    // attention. Should it be refused anyway, no history was dropped, so the
    // other losses stay as measured.
    if (policy === "drop") {
      for (const { chunk } of lossy) {
        if (!overLimit()) break;
        next = tryEvict(next, chunk, true) ?? next;
      }
    } else {
      // Anything other than "drop" here gets the default "pin-bounded".
      const queue = createFewestLossQueue(lossy.map(({ loss }) => loss));
      while (overLimit()) {
        const pick = queue.take();
        if (pick === undefined) break;
        const evicted = tryEvict(next, lossy[pick.index]!.chunk, true);
        if (evicted === null) continue;
        // Report what the eviction dropped, not the predicted loss, so the
        // queue stays exact even if a prediction is off.
        const before = next.history;
        next = evicted;
        queue.dropped({
          undo: pstackSize(before.undoStack) - pstackSize(next.history.undoStack),
          redo: pstackSize(before.redoStack) - pstackSize(next.history.redoStack),
        });
      }
    }
  }
  return withSelectionCarried(state, next);
}
