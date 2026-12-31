/** Restore the line index and verify its metrics against the loaded and unloaded chunks. */
import type { LineIndexState, PieceTableState } from "../../types/state.js";
import { buildLineIndexTree, freezeLineIndexState, type LineDescriptor } from "../core/state.js";
import { inOrderPieces } from "../core/piece-table-stream.js";
import { decodedCharLength, joinDecoded, type DecodedSummary } from "../core/decoded-metrics.js";
import { unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";
import {
  assertResourceLimit,
  fail,
  readArray,
  readCount,
  readObject,
  type RestoreBudget,
} from "./checkpoint-read.js";

/** Validate line metrics against resident bytes without flattening the document. */
function validateLineContent(pieceTable: PieceTableState, lines: readonly LineDescriptor[]): void {
  // Count UTF-16 units arithmetically with the decoder's replacement rules,
  // keeping U+FEFF as content, in the same pass that finds line breaks. An
  // ASCII segment has one unit per byte and needs no counting. A code point
  // can span chunk pieces. joinDecoded corrects counts at seams
  // between non-ASCII segments. An ASCII byte ends any pending sequence, so it
  // also ends the seam. Decoding each line natively cost two TextDecoder
  // calls per line plus a separate scan.
  let lineIndex = 0;
  let lineBytes = 0;
  let lineChars = 0;
  let seam: DecodedSummary | null = null;
  let pendingCR = false;

  function consume(bytes: Uint8Array, start: number, end: number, ascii: boolean): void {
    if (start >= end) return;
    lineBytes += end - start;
    if (ascii) {
      lineChars += end - start;
      seam = null;
      return;
    }
    const segment: DecodedSummary = {
      length: end - start,
      chars: decodedCharLength(bytes, start, end),
      head: bytes.subarray(start, Math.min(start + 3, end)),
      tail: bytes.subarray(Math.max(start, end - 3), end),
    };
    if (seam) {
      const joined = joinDecoded(seam, segment);
      lineChars += joined.chars - seam.chars;
      seam = joined;
    } else {
      lineChars += segment.chars;
      seam = segment;
    }
  }

  function finishLine(): void {
    const line = lines[lineIndex];
    if (line === undefined || line.length !== lineBytes || line.charLength !== lineChars) {
      fail("LINE_INDEX_MISMATCH", `lineIndex.lines[${lineIndex}] disagrees with document content`);
    }
    lineIndex++;
    lineBytes = 0;
    lineChars = 0;
    seam = null;
  }

  for (const { piece } of inOrderPieces(pieceTable.root)) {
    const buffer = unwrapReadonlyUint8Array(
      piece.bufferType === "original"
        ? pieceTable.originalBuffer
        : piece.bufferType === "add"
          ? pieceTable.addBuffer.bytes
          : pieceTable.chunkMap.get(piece.chunkIndex)!,
    );
    const end = piece.start + piece.length;
    let start: number = piece.start;
    let ascii = true;
    for (let i = start; i < end; i++) {
      const byte = buffer[i]!;
      if (pendingCR) {
        pendingCR = false;
        if (byte === 0x0a) {
          consume(buffer, start, i + 1, true);
          finishLine();
          start = i + 1;
          continue;
        }
        finishLine();
      }
      if (byte >= 0x80) {
        ascii = false;
      } else if (byte === 0x0d || byte === 0x0a) {
        consume(buffer, start, i + 1, ascii);
        start = i + 1;
        ascii = true;
        if (byte === 0x0d) pendingCR = true;
        else finishLine();
      }
    }
    consume(buffer, start, end, ascii);
  }
  if (pendingCR) finishLine();
  finishLine(); // Every document includes a final line, even after a newline.
  if (lineIndex !== lines.length) {
    fail("LINE_INDEX_MISMATCH", "lineIndex.lines contains extra lines");
  }
}

export function restoreLineIndex(
  raw: unknown,
  pieceTable: PieceTableState,
  revision: number,
  budget: RestoreBudget,
): LineIndexState<"eager"> {
  const { limits } = budget;
  const { totalLength } = pieceTable;
  const source = readObject(raw, "lineIndex");
  const rawLines = readArray(source.lines, "lineIndex.lines", budget);
  assertResourceLimit(rawLines.length, limits.maxLines, "lineIndex.lines");
  if (rawLines.length === 0) {
    fail("MALFORMED", "lineIndex.lines is empty: even an empty document has one line");
  }

  // Derive each eager line offset from the lengths of preceding lines.
  // The captured tree may contain stale cached offsets.
  const lines: LineDescriptor[] = [];
  let coveredLength = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const what = `lineIndex.lines[${i}]`;
    const tuple = readArray(rawLines[i], what, budget);
    const length = readCount(tuple[0], `${what}[0]`);
    const charLength = readCount(tuple[1], `${what}[1]`);
    lines.push({ offset: coveredLength, length, charLength });
    coveredLength += length;
  }

  if (coveredLength !== totalLength) {
    fail(
      "LINE_INDEX_MISMATCH",
      `lineIndex.lines cover ${coveredLength} bytes but the document holds ${totalLength}`,
    );
  }

  validateLineContent(pieceTable, lines);

  const unloadedLineCountsByChunk = new Map<number, number>();
  let unloadedLineCount = 0;
  const rawUnloaded = readArray(source.unloadedLineCounts, "lineIndex.unloadedLineCounts", budget);
  let lastUnloadedIndex = -1;
  for (let i = 0; i < rawUnloaded.length; i++) {
    const what = `lineIndex.unloadedLineCounts[${i}]`;
    const tuple = readArray(rawUnloaded[i], what, budget);
    const chunkIndex = readCount(tuple[0], `${what}[0]`);
    const count = readCount(tuple[1], `${what}[1]`);
    if (chunkIndex <= lastUnloadedIndex) {
      fail("MALFORMED", `${what}[0] must be unique and strictly ascending`);
    }
    unloadedLineCountsByChunk.set(chunkIndex, count);
    unloadedLineCount += count;
    lastUnloadedIndex = chunkIndex;
  }

  assertResourceLimit(
    rawLines.length + unloadedLineCount,
    limits.maxLines,
    "lineIndex total lines",
  );
  const maxDirtyRanges = readCount(source.maxDirtyRanges, "lineIndex.maxDirtyRanges");
  if (maxDirtyRanges < 1) {
    fail("MALFORMED", "lineIndex.maxDirtyRanges must be a positive integer");
  }

  const lineIndex = freezeLineIndexState<"eager">({
    root: buildLineIndexTree(lines) as LineIndexState<"eager">["root"],
    lineCount: lines.length,
    dirtyRanges: Object.freeze([]),
    lastReconciledRevision: revision,
    rebuildPending: false,
    maxDirtyRanges,
    unloadedLineCountsByChunk,
    unloadedLineCount,
  });
  validateChunkLineIndex(pieceTable, lineIndex);
  return lineIndex;
}

function validateChunkLineIndex(
  pieceTable: PieceTableState,
  lineIndex: LineIndexState<"eager">,
): void {
  if (!pieceTable.chunked && lineIndex.unloadedLineCountsByChunk.size > 0) {
    fail("MALFORMED", "non-chunked checkpoints cannot carry unloaded chunk line counts");
  }

  for (const [chunkIndex, metadata] of pieceTable.chunkMetadata) {
    const unloadedCount = lineIndex.unloadedLineCountsByChunk.get(chunkIndex);
    if (pieceTable.chunkMap.has(chunkIndex)) {
      if (unloadedCount !== undefined) {
        fail("MALFORMED", `resident chunk ${chunkIndex} cannot also be counted as unloaded`);
      }
    } else if (unloadedCount !== metadata.lineCount) {
      fail("MALFORMED", `unloaded line count for chunk ${chunkIndex} disagrees with metadata`);
    }
  }

  for (const chunkIndex of lineIndex.unloadedLineCountsByChunk.keys()) {
    if (!pieceTable.chunkMetadata.has(chunkIndex)) {
      fail("MALFORMED", `lineIndex.unloadedLineCounts names chunk ${chunkIndex} without metadata`);
    }
  }
}
