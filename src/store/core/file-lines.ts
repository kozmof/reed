/**
 * Conversion between resident lines and lines of the whole file.
 *
 * The line index numbers only the lines of resident text. A byte's line in the
 * file is the number of resident line breaks before it plus the line counts of
 * the unloaded chunks before it, which its placement key names (see
 * `chunk-anchor.ts`).
 *
 * Loading only some chunks joins the text on either side of a gap. One resident
 * line can then hold the start of one file line and the end of a later one, so
 * it covers a range of file lines.
 */

import type { DocumentState, LineIndexState } from "../../types/state.js";
import {
  buildLoadedChunks,
  byteKey,
  gapKey,
  keySpan,
  loadedCountAtOrBelow,
  NO_CHUNK,
  putLoaded,
  removeLoaded,
  totalAtOrBelow,
  type LoadedNode,
} from "./chunk-anchor.js";
import { knownChunkCount } from "./chunk-layout.js";
import { pieceAt } from "./piece-search.js";
import { getLineRangePrecise } from "./line-index.js";

/** The file lines that a resident line covers. */
export interface FileLineRange {
  /** File line of the first resident byte. */
  readonly startLine: number;
  /**
   * File line of the last resident byte. Above `startLine` when unloaded chunks
   * that hold line breaks lie inside the resident line.
   */
  readonly endLine: number;
  /** Whether the resident line is known to be one whole line of the file. */
  readonly complete: boolean;
}

/** The resident line that holds part of a file line. */
export interface ResidentLine {
  readonly line: number;
  /** Whether that resident line is known to be the whole file line. */
  readonly complete: boolean;
}

type LineCounts = LineIndexState["unloadedLineCountsByChunk"];

// The map is replaced, never mutated, so a tree stays valid for its map.
const lineCountTrees = new WeakMap<LineCounts, LoadedNode | null>();

function lineCountTree(counts: LineCounts): LoadedNode | null {
  const cached = lineCountTrees.get(counts);
  if (cached !== undefined) return cached;
  const root = buildLoadedChunks(counts);
  lineCountTrees.set(counts, root);
  return root;
}

/**
 * Record that `next` is `previous` with `added` counts and without the chunks
 * in `removed`, in O(log K) per chunk. Does nothing when `previous` has no tree,
 * so a document that never converts lines pays nothing for them.
 */
export function deriveUnloadedLineCounts(
  previous: LineCounts,
  next: LineCounts,
  added: Iterable<readonly [chunkIndex: number, lineCount: number]>,
  removed: Iterable<number>,
): void {
  let root = lineCountTrees.get(previous);
  if (root === undefined || lineCountTrees.has(next)) return;
  for (const chunkIndex of removed) root = removeLoaded(root, chunkIndex);
  for (const [chunkIndex, lineCount] of added) root = putLoaded(root, chunkIndex, lineCount);
  lineCountTrees.set(next, root);
}

/** Line breaks in the unloaded chunks 0..key, or null when one has no known count. */
export function unloadedLinesThrough(state: DocumentState, key: number): number | null {
  const counts = lineCountTree(state.lineIndex.unloadedLineCountsByChunk);
  const known = totalAtOrBelow(counts, key, "count") + loadedCountAtOrBelow(state.pieceTable, key);
  return known === key + 1 ? totalAtOrBelow(counts, key, "sum") : null;
}

/** Whether every chunk with an index in (from, to] is loaded. */
export function chunksLoadedBetween(state: DocumentState, from: number, to: number): boolean {
  const { pieceTable } = state;
  return (
    to <= from ||
    loadedCountAtOrBelow(pieceTable, to) - loadedCountAtOrBelow(pieceTable, from) === to - from
  );
}

const LF = 0x0a;

/** The resident byte at `offset`, which must be inside the document. */
function residentByte({ pieceTable }: DocumentState, offset: number): number {
  const { node, pieceStart } = pieceAt(pieceTable.root, offset)!;
  const at = node.start + offset - pieceStart;
  switch (node.bufferType) {
    case "original":
      return pieceTable.originalBuffer[at]!;
    case "add":
      return pieceTable.addBuffer.subarray(at, at + 1)[0]!;
    case "chunk":
      return pieceTable.chunkMap.get(node.chunkIndex)![at]!;
  }
}

/**
 * Whether the resident line that takes up `start` to `end` is known to be one whole
 * line of the file. O(log n) with K chunks counted in n.
 */
export function isWholeFileLine(state: DocumentState, start: number, end: number): boolean {
  const { pieceTable } = state;
  // In a table every chunk holds whole rows, but the empty line after the last loaded
  // row can stand for a row of a missing chunk.
  if (!pieceTable.chunked || (pieceTable.rowAligned && end > start)) return true;
  const { root, totalLength } = pieceTable;
  const endKey = end > start ? byteKey(root, end - 1) : gapKey(root, start, "before");
  // A chunk missing just before the line may end without a line break, and then
  // hold the beginning of this line.
  const previousKey = start > 0 ? byteKey(root, start - 1) : NO_CHUNK;
  // An LF ends the file line whatever follows. A CR may be half of a CRLF pair,
  // so it needs the byte that follows, or the end of the file, to be known.
  const endsWithLf = end > start && residentByte(state, end - 1) === LF;
  const nextKey =
    end < totalLength ? byteKey(root, end) : (knownChunkCount(pieceTable) ?? Infinity) - 1;
  return (
    chunksLoadedBetween(state, previousKey, endKey) &&
    (endsWithLf || chunksLoadedBetween(state, endKey, nextKey))
  );
}

/**
 * The file lines that resident line `line` covers. Null when the line does not
 * exist, or when an unloaded chunk before its end has no known line count.
 *
 * O(log n) with K chunks counted in n. The first call after a declaration also
 * sums the declared line counts, in O(K log K).
 */
export function toFileLine(state: DocumentState, line: number): FileLineRange | null {
  const range = Number.isInteger(line) ? getLineRangePrecise(state.lineIndex, line) : null;
  if (range === null) return null;
  const { pieceTable } = state;
  if (!pieceTable.chunked) return Object.freeze({ startLine: line, endLine: line, complete: true });

  const { root } = pieceTable;
  const start: number = range.start;
  const end = start + range.length;
  const startKey = end > start ? byteKey(root, start) : gapKey(root, start, "before");
  const endKey = end > start ? byteKey(root, end - 1) : startKey;
  const before = unloadedLinesThrough(state, startKey);
  const through = endKey === startKey ? before : unloadedLinesThrough(state, endKey);
  if (before === null || through === null) return null;

  return Object.freeze({
    startLine: line + before,
    endLine: line + through,
    complete: isWholeFileLine(state, start, end),
  });
}

/**
 * Resident line breaks in the first `offset` bytes. At the end of the document it
 * counts one too many, for a last line without a break. That is harmless to
 * `toResidentLine`, since no byte follows. O(log n).
 */
function lineBreaksBefore({ lineIndex }: DocumentState, offset: number): number {
  let node = lineIndex.root;
  let remaining = offset;
  let lines = 0;
  while (node !== null) {
    const throughNode = (node.left?.subtreeByteLength ?? 0) + node.lineLength;
    if (throughNode <= remaining) {
      remaining -= throughNode;
      lines += (node.left?.subtreeLineCount ?? 0) + 1;
      node = node.right;
    } else {
      node = node.left;
    }
  }
  return lines;
}

/**
 * The resident line that holds part of file line `fileLine`. Null when no part
 * of it is resident, or when an unloaded chunk before that part has no known
 * line count. When unloaded chunks split the file line into several resident
 * lines, returns the first.
 *
 * O(log K * log n) for K unloaded chunks, after the same first call as
 * `toFileLine`.
 */
export function toResidentLine(state: DocumentState, fileLine: number): ResidentLine | null {
  if (!Number.isInteger(fileLine) || fileLine < 0) return null;
  const { pieceTable, lineIndex } = state;

  // Find the last unloaded chunk that starts before the file line does. File
  // lines never decrease in document order, so the first resident byte of the
  // file line can only lie after it. A chunk starts on the file line numbered by
  // all line breaks before it.
  let node = lineCountTree(lineIndex.unloadedLineCountsByChunk);
  let unloadedLines = 0;
  let from = 0;
  while (node !== null) {
    const linesBefore = unloadedLines + (node.left?.sum ?? 0);
    const chunkStart = keySpan(pieceTable.root, node.key).start;
    if (linesBefore + lineBreaksBefore(state, chunkStart) < fileLine) {
      unloadedLines = linesBefore + node.value;
      from = chunkStart;
      node = node.right;
    } else {
      node = node.left;
    }
  }

  const line = fileLine - unloadedLines;
  const range = line < 0 ? null : getLineRangePrecise(lineIndex, line);
  if (range === null) return null;
  const mapped = toFileLine(state, line);
  if (range.length === 0) {
    // An empty last line holds no bytes, so it stands for a file line only when
    // that line is known to be empty.
    return mapped?.complete && mapped.startLine === fileLine
      ? Object.freeze({ line, complete: true })
      : null;
  }
  // The first byte of the line past `from` is on the file line, or no byte is.
  const first = Math.max(range.start, from);
  if (first >= range.start + range.length) return null;
  const before = unloadedLinesThrough(state, byteKey(pieceTable.root, first));
  if (before === null || line + before !== fileLine) return null;
  return Object.freeze({ line, complete: mapped?.complete ?? false });
}
