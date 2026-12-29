/** Payloads in the shape older checkpoint versions had, for migration tests. */

/**
 * `pieceTable` of a current checkpoint as versions 1 and 2 wrote it, with
 * `chunkSize` in place of `chunked`. The size is that of the longest chunk.
 */
export function withChunkSize(pieceTable: object): Record<string, any> {
  const { chunked, ...rest } = pieceTable as {
    chunked: boolean;
    chunks: readonly (readonly [number, string])[];
  };
  const lengths = rest.chunks.map(([, data]) => atob(data).length);
  return { ...rest, chunkSize: chunked ? Math.max(1, ...lengths) : 0 };
}
