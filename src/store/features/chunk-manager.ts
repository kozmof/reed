/**
 * ChunkManager loads and evicts chunks for large-file streaming.
 *
 * Sits between user code and the DocumentStore, coordinating:
 * - Async chunk loading via a user-supplied ChunkLoader
 * - In-flight deduplication (concurrent ensureLoaded calls for the same chunk
 *   share a single fetch)
 * - LRU eviction toward maxLoadedChunks and maxLoadedBytes when unpinned chunks
 *   can be removed
 * - Chunk pinning (setActiveChunks prevents LRU eviction of hot chunks)
 *
 * Apply all state transitions through store.dispatch(DocumentActions.*).
 */

import type { ChunkIndex } from "../../types/branded.js";
import type { ReedLogger } from "../../types/state.js";
import type { DocumentStore } from "../../types/store.js";
import { createChunkEviction } from "./chunk-eviction.js";
import { createChunkRequests, NO_FAILURES, type FetchedChunk } from "./chunk-requests.js";
import { describeChunkGeometry, isChunkByteLengthValid } from "../core/chunk-layout.js";
import { DocumentActions } from "./actions.js";
import { tableChunkProblem } from "./table-rules.js";

// =============================================================================
// Public interfaces
// =============================================================================

/**
 * User-provided interface for loading raw chunk bytes from any source
 * (file system, network, IndexedDB, etc.).
 */
export interface ChunkLoader {
  /**
   * Fetch the raw bytes for the given chunk index.
   * When provided, `signal` is aborted if the manager is disposed before the
   * load completes. Loaders should pass it to their underlying I/O operation.
   * Keep the returned Uint8Array valid until LOAD_CHUNK is dispatched.
   * Do not mutate it afterward.
   * Return an empty Uint8Array or throw to signal a load failure.
   */
  loadChunk(chunkIndex: ChunkIndex, signal?: AbortSignal): Promise<Uint8Array>;

  /**
   * Optional: total number of chunks in the file.
   * Requests must fit both this count and the store's declared layout.
   * Without either bound, any valid chunk index is accepted.
   */
  readonly totalChunkCount?: number;
}

/**
 * Configuration for ChunkManager behaviour.
 */
export interface ChunkManagerConfig {
  /**
   * Maximum number of chunks to keep in memory simultaneously.
   * When exceeded, evict the least recently used unpinned chunk if possible.
   * Must be >= 1. Default: 8.
   */
  maxLoadedChunks?: number;
  /**
   * Maximum bytes of loaded chunks to keep in memory, a positive integer.
   * Default: no limit. Applies along with `maxLoadedChunks`, so raise that too
   * when many small chunks should fit. Use it when chunk lengths vary.
   *
   * Counts each chunk at the length it was loaded with. Text typed or pasted
   * does not count, because eviction cannot free it.
   *
   * In a table, a column operation changes how much a chunk counts. When that
   * takes the chunks over the limit, an eviction pass runs in a later task.
   */
  maxLoadedBytes?: number;
  /** Maximum simultaneous fetches within ensureLoadedMany. Default: 8. */
  maxConcurrentFetches?: number;
  /**
   * Fetch strategy for concurrent ensureLoaded calls on different chunks.
   * - 'parallel'  — fire all fetches concurrently (default, lower latency)
   * - 'queue'     — serialise fetches one at a time (lower peak I/O)
   *
   * Under 'queue', a canceled fetch settles at once, but the next loader call
   * waits until the canceled one's loader call has settled, so loader calls
   * never overlap. A loader that ignores its signal and never settles stalls
   * the fetches queued behind it; canceling them settles them.
   */
  fetchStrategy?: "parallel" | "queue";
  /**
   * Optional diagnostics sink. Omit to keep the manager silent.
   *
   * The manager warns when chunks stay resident over a limit. When
   * an eviction the manager dispatches discards undo history, the store that
   * commits it warns through the store's own `logger`, or through this one
   * when the store has none, also through a wrapper that forwards the action
   * to `dispatch` synchronously, rebuilt or not, as long as it changes nothing
   * before it. A store with events also fires `history-drop`. A store logger
   * without `warn` keeps the warning silent. When `warn` throws here, the
   * error goes to `error` if this logger has one.
   */
  logger?: Pick<ReedLogger, "warn" | "error">;
}

/**
 * Manages async chunk loading, LRU eviction, and fetch deduplication for a
 * DocumentStore operating in chunked mode.
 *
 * The manager owns the chunks it loads and those already loaded when it is
 * created, such as by an earlier manager or a checkpoint, and evicts them
 * least recently used first. It leaves alone a chunk another live manager
 * owns, and takes over those a disposed manager owned. It never evicts a
 * chunk the app loaded outside a manager after it was created.
 */
export interface ChunkManager {
  /**
   * Ensure chunk `chunkIndex` is loaded into the store.
   * Resolves when LOAD_CHUNK has been dispatched and the chunk is in memory.
   * If the chunk is already loaded, resolves immediately without fetching or
   * evicting. When the load finds a transaction open, left open by the caller
   * across the await, its eviction pass runs once that transaction closes.
   * Concurrent calls for the same index share a single in-flight fetch.
   * A direct request can start a chunk queued in a busy batch. The "queue"
   * strategy still serializes loader calls.
   * Rejects if the store is not configured for chunked mode.
   */
  ensureLoaded(chunkIndex: ChunkIndex): Promise<void>;

  /**
   * Ensure several chunks are loaded with bounded concurrency. Completions in
   * the same turn share a transition; slow fetches do not hold up others, and
   * a chunk the store does not keep fails on its own, without failing the
   * others in that transition.
   * Until it settles, no eviction pass of this manager evicts one of
   * `chunkIndices`, including those already loaded. It settles once every
   * fetch it waits on has settled or been canceled, so its holds last exactly
   * as long as it is pending: it resolves when every fetch succeeded, and
   * otherwise rejects with the first failure; successful chunks remain
   * loaded. A canceled fetch settles at once, even when the loader ignores
   * its signal, so `cancelPendingOutside` or `dispose` ends a call waiting on
   * a loader that never settles. An eviction pass then runs in a later task,
   * once no transaction is open, so when it asked for more than
   * maxLoadedChunks, the chunks stay loaded as the call resolves, and the
   * cache returns toward the limit after.
   */
  ensureLoadedMany(chunkIndices: readonly ChunkIndex[]): Promise<void>;

  /**
   * Start a background load for `chunkIndex` without waiting.
   * Do nothing if the chunk is already loaded or a fetch is in progress.
   */
  prefetch(chunkIndex: ChunkIndex): void;

  /**
   * Pin chunks that are currently in active use.
   * Pinned chunks are excluded from LRU eviction until the next call to
   * setActiveChunks removes them from the active set.
   * Pass an empty array to unpin everything. The eviction pass it runs waits,
   * like a load's, for a transaction the store has open to close. The new
   * active set applies even when that pass throws, such as from a store
   * wrapper's dispatch of EVICT_CHUNKS, so the error goes to the logger's
   * `error` instead of to the caller.
   */
  setActiveChunks(chunkIndices: readonly ChunkIndex[]): void;

  /**
   * Cancel pending loads for chunks outside `chunkIndices`.
   *
   * Canceled requests settle without dispatching `LOAD_CHUNK`. This is useful
   * when a newer viewport makes older fetches unnecessary.
   */
  cancelPendingOutside(chunkIndices: readonly ChunkIndex[]): void;

  /**
   * Dispose this manager.
   * After disposal, ensureLoaded, prefetch and setActiveChunks are no-ops, and in-flight fetches
   * receive an abort signal. Fetches that have not yet dispatched LOAD_CHUNK
   * will not dispatch, even when their loader ignores cancellation.
   * The underlying DocumentStore remains usable.
   */
  dispose(): void;
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Create a ChunkManager that wraps `store` and uses `loader` to fetch chunks.
 *
 * The manager evicts the chunks it owns: those it loads, and those already
 * resident when it is created that no live manager owns, whoever loaded them,
 * such as a checkpoint restore, an earlier manager or the app. A chunk the app
 * loads with LOAD_CHUNK after the manager exists is never evicted by it. To
 * keep a chunk resident either way, pin it with `setActiveChunks`.
 *
 * @example
 * ```typescript
 * const manager = createChunkManager(store, {
 *   loadChunk: async (i) => fetchBytes(`/file/chunk/${i}`),
 * });
 * await manager.ensureLoaded(0);
 * const text = scan.getValue(store.getSnapshot().pieceTable);
 * ```
 */
export function createChunkManager(
  store: DocumentStore,
  loader: ChunkLoader,
  config: ChunkManagerConfig = {},
): ChunkManager {
  if (
    config.maxLoadedChunks !== undefined &&
    (!Number.isInteger(config.maxLoadedChunks) || config.maxLoadedChunks < 1)
  ) {
    // Require a positive integer cap. An invalid cap can
    // disable LRU eviction and allow unbounded memory growth.
    // For example, `count > NaN` is always false.
    throw new Error(
      `maxLoadedChunks must be a positive integer: ${String(config.maxLoadedChunks)}`,
    );
  }
  if (
    config.maxLoadedBytes !== undefined &&
    (!Number.isSafeInteger(config.maxLoadedBytes) || config.maxLoadedBytes < 1)
  ) {
    throw new Error(`maxLoadedBytes must be a positive integer: ${String(config.maxLoadedBytes)}`);
  }
  if (
    config.fetchStrategy !== undefined &&
    config.fetchStrategy !== "parallel" &&
    config.fetchStrategy !== "queue"
  ) {
    throw new RangeError(
      `fetchStrategy must be 'parallel' or 'queue': ${String(config.fetchStrategy)}`,
    );
  }
  if (
    config.maxConcurrentFetches !== undefined &&
    (!Number.isInteger(config.maxConcurrentFetches) || config.maxConcurrentFetches < 1)
  ) {
    throw new RangeError("maxConcurrentFetches must be a positive integer");
  }

  let disposed = false;
  const eviction = createChunkEviction(store, config);
  const requests = createChunkRequests(store, loader, config, {
    touchIfOwned: eviction.touchIfOwned,
    holdRequested: eviction.holdRequested,
    commitLoads,
    isDisposed: () => disposed,
  });

  /**
   * Throw when the bytes the loader returned for `chunkIndex` are empty or
   * contradict the declared file geometry. Otherwise the reducer drops the
   * load and the retention check after dispatch reports a misleading error.
   */
  function checkLoadedBytes(chunkIndex: number, data: Uint8Array): void {
    const { pieceTable } = store.getSnapshot();
    if (isChunkByteLengthValid(pieceTable, chunkIndex, data.length)) return;
    if (data.length === 0) {
      throw new Error(`ChunkLoader returned empty data for chunk ${chunkIndex}`);
    }
    throw new Error(
      `ChunkLoader returned ${data.length} bytes for chunk ${chunkIndex}, which ` +
        `violates the declared file geometry (${describeChunkGeometry(pieceTable, chunkIndex)})`,
    );
  }

  /**
   * Load `chunks` in one transition, take ownership of those it brought into
   * memory, and run an eviction pass protecting `protectedChunks`. Returns
   * the chunks that failed, each with its error.
   *
   * Each chunk's bytes are checked against the document as it is now, since
   * it may have changed since the fetch, such as with DECLARE_CHUNK_METADATA,
   * and LOAD_CHUNKS loads every chunk or none: a chunk that fails the check
   * fails alone. When the store refuses a batch for a reason it alone knows, such
   * as a row that is not valid, its chunks load one by one. A chunk not resident
   * after dispatch fails too, whether the
   * store refused the load or a listener the load notified evicted it, so a
   * load that succeeds always leaves its chunk in memory, as `ensureLoaded`
   * promises. A state change alone does not show the load took effect: a
   * store wrapper can change state before forwarding a load the reducer then
   * refuses. The error says a listener may have evicted the chunk, which a
   * retry would not help while that listener keeps evicting it, only when
   * both signs of one are there: the chunk map changed, and the store
   * notified more than once during the dispatch, as it does when a listener
   * changes the state again. Either alone misleads: a wrapper may hand back
   * a new map on every read, a batch's other chunks change the map, and a
   * wrapper may dispatch other actions before forwarding the load. `batch` chooses LOAD_CHUNKS over
   * LOAD_CHUNK.
   */
  function commitLoads(
    chunks: readonly FetchedChunk[],
    batch: boolean,
    protectedChunks: ReadonlySet<number>,
  ): ReadonlyMap<number, unknown> {
    if (disposed) return NO_FAILURES;
    let failures: Map<number, unknown> | null = null;
    const fail = (chunkIndex: number, error: unknown) => {
      (failures ??= new Map()).set(chunkIndex, error);
    };
    const valid = chunks.filter((chunk) => {
      // A listener on an earlier retry can cancel this request and start a
      // new one for the same index. Only the original signal identifies it.
      if (chunk.signal.aborted) return false;
      try {
        checkLoadedBytes(chunk.chunkIndex, chunk.data);
        return true;
      } catch (error) {
        fail(chunk.chunkIndex, error);
        return false;
      }
    });
    if (valid.length === 0) return failures ?? NO_FAILURES;
    const action = batch
      ? DocumentActions.loadChunks(valid)
      : DocumentActions.loadChunk(valid[0]!.chunkIndex, valid[0]!.data);
    const before = store.getSnapshot().pieceTable.chunkMap;
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications++;
    });
    try {
      store.dispatch(action);
    } finally {
      unsubscribe();
    }
    const current = store.getSnapshot();
    const after = current.pieceTable.chunkMap;
    if (valid.length > 1 && after === before && notifications === 0) {
      for (const chunk of valid) {
        for (const [chunkIndex, error] of commitLoads([chunk], batch, protectedChunks)) {
          fail(chunkIndex, error);
        }
      }
      return failures ?? NO_FAILURES;
    }
    for (const { chunkIndex, data } of valid) {
      if (after.has(chunkIndex)) {
        eviction.adoptLoaded(chunkIndex, before);
        continue;
      }
      const problem = tableChunkProblem(current, chunkIndex, data);
      fail(
        chunkIndex,
        new Error(
          after === before || notifications < 2
            ? `Chunk ${chunkIndex} was fetched but the store did not load it on ${action.type} dispatch` +
                (problem === null ? "" : `: ${problem}`)
            : `Chunk ${chunkIndex} was fetched and dispatched with ${action.type}, but was not in memory afterwards: the store refused it, or a store listener evicted it`,
        ),
      );
    }
    eviction.afterLoad(protectedChunks);
    return failures ?? NO_FAILURES;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    try {
      eviction.dispose();
    } finally {
      requests.abortAll();
    }
  }

  return {
    ensureLoaded: requests.ensureLoaded,
    ensureLoadedMany: requests.ensureLoadedMany,
    prefetch: requests.prefetch,
    setActiveChunks: eviction.setActiveChunks,
    cancelPendingOutside: requests.cancelPendingOutside,
    dispose,
  };
}
