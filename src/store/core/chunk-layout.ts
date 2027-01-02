/**
 * Where each chunk of a file starts and ends.
 *
 * Declared metadata that covers the whole file is a layout: it gives the number
 * of chunks and the length of each. Until then only the length of the chunks
 * declared so far is known.
 */

import type { ChunkMetadata, DocumentState, PieceTableState } from "../../types/state.js";

/** Snapshot only the declared fields, including those supplied by getters. */
export function copyChunkMetadata({
  chunkIndex,
  byteLength,
  lineCount,
}: ChunkMetadata): ChunkMetadata {
  return Object.freeze({ chunkIndex, byteLength, ...(lineCount !== undefined && { lineCount }) });
}

/**
 * The file offset at which each chunk starts, followed by the file size, when
 * `metadata` declares a whole layout. That is one entry for every chunk from 0,
 * with lengths that add up to a known `totalFileSize`. Otherwise null. O(K).
 */
export function declaredChunkOffsets(
  metadata: ReadonlyMap<number, Pick<ChunkMetadata, "byteLength">>,
  totalFileSize: number,
): readonly number[] | null {
  if (totalFileSize <= 0 || metadata.size === 0) return null;
  const offsets = [0];
  let offset = 0;
  for (let chunkIndex = 0; chunkIndex < metadata.size; chunkIndex++) {
    const entry = metadata.get(chunkIndex);
    if (entry === undefined || entry.byteLength === 0) return null;
    offset += entry.byteLength;
    if (offset > totalFileSize) return null;
    offsets.push(offset);
  }
  return offset === totalFileSize ? Object.freeze(offsets) : null;
}

/**
 * The layout of a table whose file is empty: no chunks. Only a table can have a
 * `totalFileSize` of 0 that is known. For other documents 0 means not known.
 */
export const EMPTY_FILE_OFFSETS: readonly number[] = Object.freeze([0]);

/** How many chunks the file has, or undefined without a declared layout. O(1). */
export function knownChunkCount({
  chunkOffsets,
}: Pick<PieceTableState, "chunkOffsets">): number | undefined {
  return chunkOffsets === null ? undefined : chunkOffsets.length - 1;
}

/**
 * Whether every line of the file is resident, as far as the declarations say.
 * Without a layout, a missing chunk with no declared line count goes unnoticed.
 * O(1).
 */
export function allLinesResident({
  pieceTable,
  lineIndex,
}: Pick<DocumentState, "pieceTable" | "lineIndex">): boolean {
  const chunkCount = knownChunkCount(pieceTable);
  return chunkCount === undefined
    ? lineIndex.unloadedLineCount === 0
    : pieceTable.chunkMap.size === chunkCount;
}

/**
 * Metadata for a file of `totalFileSize` bytes cut into chunks of `chunkSize`
 * bytes, the last one shorter when the file does not divide evenly.
 *
 * It holds no line counts, since those need the content. A chunk that starts or
 * ends inside a character or a CRLF pair is fine: the document joins them when
 * both chunks are loaded.
 *
 * @throws RangeError when a size is not a positive safe integer
 *
 * @example
 * ```ts
 * const doc = store.createDocumentStore({ chunked: true, totalFileSize });
 * const loader = createStreamingDocumentLoader(
 *   doc,
 *   { loadChunk: (i) => read(i * 65536, 65536) },
 *   planFixedChunks(totalFileSize, 65536),
 * );
 * ```
 */
export function planFixedChunks(totalFileSize: number, chunkSize: number): ChunkMetadata[] {
  for (const [name, value] of Object.entries({ totalFileSize, chunkSize })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`planFixedChunks: ${name} must be a positive integer: ${String(value)}`);
    }
  }
  return Array.from({ length: Math.ceil(totalFileSize / chunkSize) }, (_, chunkIndex) => ({
    chunkIndex,
    byteLength: Math.min(chunkSize, totalFileSize - chunkIndex * chunkSize),
  }));
}
