/**
 * StreamingDocumentLoader manages the lifecycle of a streamed document.
 *
 * Declare metadata, load chunks, and evict them in the required order.
 *
 *   1. Construction: declares all chunk metadata in one call.
 *   2. setViewport:  loads the visible range, pins a surrounding window,
 *                    prefetches nearby chunks, and lets LRU evict the rest.
 *
 * Compared to using ChunkManager directly, this removes ordering mistakes and
 * viewport-tracking boilerplate. Use ChunkManager when you need fine-grained
 * control. Use StreamingDocumentLoader for the common streaming use case.
 */

import type { DocumentStore } from "../../types/store.js";
import type { ChunkIndex } from "../../types/branded.js";
import type { ChunkMetadata } from "../../types/state.js";
import { isValidChunkMetadata } from "../../types/actions.js";
import { DocumentActions } from "./actions.js";
import { createChunkManager, type ChunkLoader, type ChunkManagerConfig } from "./chunk-manager.js";
import { chunkDeclarationRejection } from "./chunk-actions.js";
import { transactionStateOf } from "./chunk-ownership.js";

// =============================================================================
// Public interfaces
// =============================================================================

/**
 * Configuration for StreamingDocumentLoader.
 */
export interface StreamingDocumentLoaderConfig {
  /**
   * Number of extra chunks to pin and prefetch on each side of the visible
   * viewport.  A value of 2 means the window covers
   * [startChunk - 2, endChunk + 2].  Default: 2.
   *
   * The internal ChunkManager's default `maxLoadedChunks` assumes a one-chunk
   * viewport: `1 + 2 * prefetchWindowSize + 4`. If your viewport can span more
   * than one chunk, pass `chunkManagerConfig.maxLoadedChunks` explicitly.
   */
  prefetchWindowSize?: number;

  /**
   * Pass-through configuration for the underlying ChunkManager.
   * `maxLoadedChunks` defaults to a value derived from `prefetchWindowSize`
   * when not provided.
   */
  chunkManagerConfig?: ChunkManagerConfig;

  /**
   * How many columns the file has. Required for a store with `table`: pass
   * `columns` of the plan that `planRowAlignedChunks` returned.
   */
  columns?: number;
}

/** Outcome of a viewport request when it finishes. Load failures reject. */
export type ViewportLoadStatus = "loaded" | "superseded" | "disposed";

/** High-level streaming interface for chunked document loading. */
export interface StreamingDocumentLoader {
  /**
   * Update the visible viewport to cover chunks [startChunkIndex, endChunkIndex]
   * (inclusive, 0-based).
   *
   * - Waits for visible chunks unless superseded or disposed. Canceled requests
   *   also resolve. Use setViewportWithStatus to distinguish these outcomes.
   * - The surrounding prefetch window is pinned against LRU eviction.
   * - Chunks inside the window but outside the viewport are prefetched in the background.
   * - Chunks further away are subject to LRU eviction by the ChunkManager.
   *
   * Each setViewport call supersedes the previous call. A newly visible chunk
   * can start on a viewport worker while a prefetch worker is busy. The
   * "queue" strategy still serializes all loader calls.
   */
  setViewport(startChunkIndex: ChunkIndex, endChunkIndex: ChunkIndex): Promise<void>;

  /**
   * Like setViewport, but reports whether this request loaded its visible
   * range, a newer request took over, or the loader was disposed.
   * Both methods share the same request order and prefetch window.
   */
  setViewportWithStatus(
    startChunkIndex: ChunkIndex,
    endChunkIndex: ChunkIndex,
  ): Promise<ViewportLoadStatus>;

  /**
   * Dispose all resources held by this loader.
   * The underlying DocumentStore is not affected.
   * After disposal, setViewport is a no-op.
   */
  dispose(): void;
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Create a StreamingDocumentLoader that wraps `store` and uses `loader` to
 * fetch chunk bytes. Create it outside a transaction so its declaration
 * cannot be rolled back while the loader is still active.
 *
 * @param store    - The document store to load chunks into.
 * @param loader   - User-supplied chunk fetch implementation.
 * @param metadata - Metadata for every chunk in the file.  The loader
 *                   declares all of it via DECLARE_CHUNK_METADATA on creation
 *                   so the store can answer line-count queries for unloaded
 *                   ranges immediately. The lengths must add up to
 *                   `totalFileSize` when the store knows it. `planFixedChunks`
 *                   makes metadata for chunks of one size.
 * @param config   - Optional configuration.
 *
 * @example
 * ```typescript
 * const loader = createStreamingDocumentLoader(store, {
 *   loadChunk: async (i) => fetchBytes(`/file/chunk/${i}`),
 * }, chunkMetadata);
 *
 * // Render lines 0-49 (assume each chunk holds ~100 lines):
 * if (await loader.setViewportWithStatus(0, 0) === "loaded") {
 *   render(store.getSnapshot());
 * }
 * ```
 */
export function createStreamingDocumentLoader(
  store: DocumentStore,
  loader: ChunkLoader,
  metadata: readonly ChunkMetadata[],
  config: StreamingDocumentLoaderConfig = {},
): StreamingDocumentLoader {
  if (!store.getSnapshot().pieceTable.chunked) {
    throw new Error("StreamingDocumentLoader requires a store in chunked mode (chunked: true)");
  }
  if (transactionStateOf(store) === "open") {
    throw new Error("createStreamingDocumentLoader: close the open transaction first");
  }

  const prefetchWindowSize = config.prefetchWindowSize ?? 2;
  if (!Number.isInteger(prefetchWindowSize) || prefetchWindowSize < 0) {
    throw new RangeError(
      `prefetchWindowSize must be a non-negative integer: ${String(prefetchWindowSize)}`,
    );
  }
  const totalChunks = metadata.length;
  let disposed = false;
  let latestViewportRequestId = 0;
  let stopWaiting: (() => void) | undefined;

  // Validate that metadata describes the contiguous chunk set {0..totalChunks-1}
  // exactly once each and that every value is usable by the chunk runtime.
  const seenChunkIndexes = new Set<number>();
  let declaredBytes = 0;
  for (const m of metadata) {
    if (!isValidChunkMetadata(m) || m.byteLength === 0) {
      throw new RangeError(
        "createStreamingDocumentLoader: chunk metadata requires non-negative integer " +
          "chunkIndex, a non-negative integer lineCount if any, and a positive integer byteLength",
      );
    }
    if (m.chunkIndex >= totalChunks) {
      throw new RangeError(
        `createStreamingDocumentLoader: chunk metadata index ${m.chunkIndex} is out of range; ` +
          `metadata must cover indexes 0..${totalChunks - 1}`,
      );
    }
    if (seenChunkIndexes.has(m.chunkIndex)) {
      throw new RangeError(
        `createStreamingDocumentLoader: duplicate chunk metadata for index ${m.chunkIndex}`,
      );
    }
    seenChunkIndexes.add(m.chunkIndex);
    declaredBytes += m.byteLength;
  }

  if (loader.totalChunkCount !== undefined && loader.totalChunkCount !== totalChunks) {
    throw new RangeError(
      `createStreamingDocumentLoader: metadata has ${totalChunks} chunks but loader declares ` +
        `${loader.totalChunkCount}`,
    );
  }
  // Dispatch reports rejected declarations through the logger. Check the same
  // rules here so construction fails before the manager subscribes to the store.
  const state = store.getSnapshot();
  const declaration = DocumentActions.declareChunkMetadata(metadata, config.columns);
  const problem = chunkDeclarationRejection(state, declaration);
  if (problem !== null) throw new RangeError(`createStreamingDocumentLoader: ${problem}`);
  const { totalFileSize } = state.pieceTable;
  if (totalFileSize > 0 && declaredBytes !== totalFileSize) {
    throw new RangeError(
      `createStreamingDocumentLoader: metadata adds up to ${declaredBytes} bytes but ` +
        `totalFileSize is ${totalFileSize}`,
    );
  }

  // Validate and construct the manager before mutating the store. A configuration
  // error must leave metadata and subscribers untouched.
  const cmConfig: ChunkManagerConfig = { ...config.chunkManagerConfig };
  if (cmConfig.maxLoadedChunks === undefined) {
    cmConfig.maxLoadedChunks = 1 + 2 * prefetchWindowSize + 4;
  }
  const manager = createChunkManager(store, loader, cmConfig);

  // Declare all chunk metadata upfront so the store can answer total line-count
  // queries even while most chunks are not yet loaded.
  if (metadata.length > 0) {
    store.dispatch(declaration);
  }

  async function setViewportWithStatus(
    startChunkIndex: number,
    endChunkIndex: number,
  ): Promise<ViewportLoadStatus> {
    if (disposed) return "disposed";
    if (
      !Number.isInteger(startChunkIndex) ||
      !Number.isInteger(endChunkIndex) ||
      startChunkIndex > endChunkIndex
    ) {
      throw new RangeError(
        `setViewport: invalid chunk range [${startChunkIndex}, ${endChunkIndex}]`,
      );
    }
    // Reject ranges that do not intersect [0, totalChunks-1]. Clamping a fully
    // out-of-range request (e.g. start beyond the last chunk) would silently
    // resolve without loading anything, masking a caller bug.
    if (totalChunks === 0 || startChunkIndex >= totalChunks || endChunkIndex < 0) {
      throw new RangeError(
        `setViewport: chunk range [${startChunkIndex}, ${endChunkIndex}] is out of range ` +
          `for ${totalChunks} chunks`,
      );
    }
    const requestId = ++latestViewportRequestId;
    stopWaiting?.();

    const start = Math.max(0, startChunkIndex);
    const end = Math.min(totalChunks - 1, endChunkIndex);

    // Compute the full window that should be pinned against eviction.
    const windowStart = Math.max(0, start - prefetchWindowSize);
    const windowEnd = Math.min(totalChunks - 1, end + prefetchWindowSize);

    // Pin the window so LRU does not evict chunks while they are loading.
    const windowChunks: number[] = [];
    for (let i = windowStart; i <= windowEnd; i++) windowChunks.push(i);
    manager.setActiveChunks(windowChunks);
    // Eviction listeners and abort handlers can synchronously choose another
    // viewport. Only the latest request may cancel or start more loads.
    if (disposed) return "disposed";
    if (requestId !== latestViewportRequestId) return "superseded";
    // Stop work owned only by older viewport requests.
    manager.cancelPendingOutside(windowChunks);
    if (disposed) return "disposed";
    if (requestId !== latestViewportRequestId) return "superseded";

    // Wait for viewport chunks to load before returning.
    const viewportChunks: number[] = [];
    for (let i = start; i <= end; i++) viewportChunks.push(i);
    // A newer window may still need a slow fetch. Stop waiting for this
    // viewport independently of cancellation. The manager releases its holds
    // and schedules eviction when the underlying batch settles.
    const interrupted = new Promise<void>((resolve) => {
      stopWaiting = resolve;
    });
    try {
      await Promise.race([manager.ensureLoadedMany(viewportChunks), interrupted]);
    } finally {
      if (requestId === latestViewportRequestId) stopWaiting = undefined;
    }
    if (disposed) return "disposed";
    if (requestId !== latestViewportRequestId) return "superseded";

    // Prefetch window chunks outside the viewport in the background.
    const prefetchChunks: number[] = [];
    for (let i = windowStart; i < start; i++) prefetchChunks.push(i);
    for (let i = end + 1; i <= windowEnd; i++) prefetchChunks.push(i);
    void manager.ensureLoadedMany(prefetchChunks).catch(() => {});
    // Calling the application's prefetch loader can itself change the viewport.
    if (disposed) return "disposed";
    if (requestId !== latestViewportRequestId) return "superseded";
    const { chunkMap } = store.getSnapshot().pieceTable;
    for (const index of viewportChunks) {
      if (!chunkMap.has(index)) throw new Error(`setViewport: chunk ${index} is no longer loaded`);
    }
    return "loaded";
  }

  async function setViewport(startChunkIndex: number, endChunkIndex: number): Promise<void> {
    await setViewportWithStatus(startChunkIndex, endChunkIndex);
  }

  function dispose(): void {
    disposed = true;
    stopWaiting?.();
    manager.dispose();
  }

  return { setViewport, setViewportWithStatus, dispose };
}
