/**
 * Where each chunk of a file starts and ends.
 *
 * A chunked document gets this in one of two ways. A declared layout gives the
 * length of every chunk before the first load, so lengths can vary. Without
 * one, every chunk is taken to hold `chunkSize` bytes, except the last.
 */

import type { ChunkMetadata, PieceTableState } from "../../types/state.js";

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

/** The parts of a piece table that say how the file is cut into chunks. */
type ChunkGeometry = Pick<
  PieceTableState,
  "chunked" | "chunkSize" | "chunkOffsets" | "totalFileSize"
>;

/** How many chunks the file has, or undefined while that is not known. O(1). */
export function knownChunkCount(pieceTable: ChunkGeometry): number | undefined {
  const { chunkOffsets, chunkSize, totalFileSize } = pieceTable;
  if (chunkOffsets !== null) return chunkOffsets.length - 1;
  return chunkSize > 0 && totalFileSize > 0 ? Math.ceil(totalFileSize / chunkSize) : undefined;
}

/**
 * True when the document is chunked but has neither a `chunkSize` nor a
 * declared layout, so the length of a chunk cannot be checked. Nothing loads
 * until the layout is declared.
 */
export function awaitsChunkLayout(pieceTable: ChunkGeometry): boolean {
  return pieceTable.chunked && pieceTable.chunkSize === 0 && pieceTable.chunkOffsets === null;
}
