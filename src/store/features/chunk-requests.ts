/** Coordinate single and batched fetches, deduplication, and cancellation. */
import { isValidChunkIndex } from "../../types/branded.js";
import type { DocumentStore } from "../../types/store.js";
import type { ChunkLoader, ChunkManagerConfig } from "./chunk-manager.js";
import type { PieceTableState } from "../../types/state.js";
import { knownChunkCount } from "../core/chunk-layout.js";
import { createChunkFetcher } from "./chunk-fetcher.js";

/** A chunk's fetched bytes, ready to load. */
export interface FetchedChunk {
  readonly chunkIndex: number;
  readonly data: Uint8Array;
  readonly signal: AbortSignal;
}

/** No failures, for commits whose every chunk the store kept. */
export const NO_FAILURES: ReadonlyMap<number, unknown> = new Map();

/** No chunks, for passes that protect none beyond the usual. */
const NONE: ReadonlySet<number> = new Set();

interface RequestHost {
  touchIfOwned(chunkMap: PieceTableState["chunkMap"], chunkIndex: number): void;
  holdRequested(chunkIndices: readonly number[]): () => void;
  commitLoads(
    chunks: readonly FetchedChunk[],
    batch: boolean,
    protectedChunks: ReadonlySet<number>,
  ): ReadonlyMap<number, unknown>;
  isDisposed(): boolean;
}

export function createChunkRequests(
  store: DocumentStore,
  loader: ChunkLoader,
  config: Pick<ChunkManagerConfig, "maxConcurrentFetches" | "fetchStrategy">,
  { touchIfOwned, holdRequested, commitLoads, isDisposed }: RequestHost,
) {
  const maxConcurrentFetches = config.maxConcurrentFetches ?? 8;
  const fetchChunk = createChunkFetcher(loader, config.fetchStrategy ?? "parallel");

  // Queued and running requests share their promise and cancellation signal.
  const inFlight = new Map<number, PendingLoad>();

  function getChunkedModeError(): string | null {
    return store.getSnapshot().pieceTable.chunked
      ? null
      : "ChunkManager requires a store in chunked mode (chunked: true)";
  }

  // A layout can be declared after the manager starts. Check both bounds
  // on each request, including when the loader describes a larger file.
  function getKnownTotalChunkCount(): number | undefined {
    const layoutCount = knownChunkCount(store.getSnapshot().pieceTable);
    const loaderCount = loader.totalChunkCount;
    if (loaderCount === undefined || !Number.isInteger(loaderCount) || loaderCount < 0) {
      return layoutCount;
    }
    return layoutCount === undefined ? loaderCount : Math.min(layoutCount, loaderCount);
  }

  function getChunkIndexError(
    chunkIndex: number,
    totalChunkCount: number | undefined,
  ): string | null {
    if (!isValidChunkIndex(chunkIndex)) {
      return `Chunk index must be a non-negative integer below ${Number.MAX_SAFE_INTEGER}, got ${chunkIndex}`;
    }

    if (totalChunkCount !== undefined && chunkIndex >= totalChunkCount) {
      return `Chunk index ${chunkIndex} is out of range for ${totalChunkCount} chunks`;
    }

    return null;
  }

  // A loader can synchronously request the same chunk. Register the promise
  // and controller together before invoking it, including for a single fetch.
  function registerLoad(chunkIndex: number) {
    const controller = new AbortController();
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const load = { controller, promise, resolve, reject, started: false };
    inFlight.set(chunkIndex, load);
    return load;
  }

  type PendingLoad = ReturnType<typeof registerLoad>;

  async function doFetch(
    chunkIndex: number,
    load: PendingLoad,
    enqueue?: (chunk: FetchedChunk) => Promise<void>,
  ): Promise<void> {
    const { signal } = load.controller;
    load.started = true;
    try {
      const data = await fetchChunk(chunkIndex, signal);
      if (data !== null && !isDisposed() && !signal.aborted) {
        const chunk = { chunkIndex, data, signal };
        if (enqueue) await enqueue(chunk);
        else {
          const failures = commitLoads([chunk], false, new Set([chunkIndex]));
          if (failures.has(chunkIndex)) throw failures.get(chunkIndex);
        }
      }
      load.resolve();
    } catch (error) {
      load.reject(error);
    } finally {
      // Cancellation can already have installed a replacement request.
      if (inFlight.get(chunkIndex) === load) inFlight.delete(chunkIndex);
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────

  function ensureLoaded(chunkIndex: number): Promise<void> {
    if (isDisposed()) return Promise.resolve();

    const chunkedModeError = getChunkedModeError();
    if (chunkedModeError !== null) {
      return Promise.reject(new Error(chunkedModeError));
    }

    const chunkIndexError = getChunkIndexError(chunkIndex, getKnownTotalChunkCount());
    if (chunkIndexError !== null) {
      return Promise.reject(new RangeError(chunkIndexError));
    }

    // Already in memory. No eviction pass runs here: one could evict inside a
    // transaction the caller has open, and the call stays O(1). A chunk loaded
    // outside the manager after it was created stays untracked, so the manager
    // never evicts it. One already resident when it was created, with no live
    // manager owning it, is this manager's (see `createChunkManager`).
    const { chunkMap } = store.getSnapshot().pieceTable;
    if (chunkMap.has(chunkIndex)) {
      touchIfOwned(chunkMap, chunkIndex);
      return Promise.resolve();
    }

    const existing = inFlight.get(chunkIndex);
    if (existing) {
      // Give synchronous cancellation a chance to discard queued work. If
      // the batch worker is still busy, claim the shared load ourselves.
      if (!existing.started) {
        queueMicrotask(() => {
          if (!existing.started && !existing.controller.signal.aborted) {
            void doFetch(chunkIndex, existing);
          }
        });
      }
      return existing.promise;
    }

    const load = registerLoad(chunkIndex);
    void doFetch(chunkIndex, load);
    return load.promise;
  }

  function ensureLoadedMany(chunkIndices: readonly number[]): Promise<void> {
    if (isDisposed() || chunkIndices.length === 0) return Promise.resolve();

    const chunkedModeError = getChunkedModeError();
    if (chunkedModeError !== null) return Promise.reject(new Error(chunkedModeError));

    const unique = [...new Set(chunkIndices)];
    const totalChunkCount = getKnownTotalChunkCount();
    for (const chunkIndex of unique) {
      const error = getChunkIndexError(chunkIndex, totalChunkCount);
      if (error !== null) return Promise.reject(new RangeError(error));
    }

    const pending: Promise<void>[] = [];
    const queued: number[] = [];
    const { chunkMap } = store.getSnapshot().pieceTable;
    for (const chunkIndex of unique) {
      if (chunkMap.has(chunkIndex)) {
        touchIfOwned(chunkMap, chunkIndex);
        continue;
      }
      const existing = inFlight.get(chunkIndex);
      if (existing?.started) pending.push(existing.promise);
      else queued.push(chunkIndex);
    }
    if (queued.length === 0 && pending.length === 0) return Promise.resolve();
    // Until the call settles, no eviction pass evicts a chunk it asked for,
    // the ones already in memory too.
    const release = holdRequested(unique);
    // Hold every chunk until each fetch the call waits on has settled, so a
    // failure does not release chunks a fetch still loading would then
    // evict, and settle only then, with the first failure if any, so the
    // call is pending exactly while it holds chunks. A canceled fetch settles
    // at once (see `createChunkFetcher`), so a hung loader keeps the call pending
    // only until its chunk is canceled or the manager disposed. Once
    // released, the chunks are offered for eviction again: the passes their
    // loads ran could not evict them, and may have left the cache over the
    // limit. That pass runs in a later task, so the caller can read what it
    // asked for when the call resolves.
    const settle = (promises: readonly Promise<void>[]): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        let unsettled = promises.length;
        let failure: { readonly error: unknown } | null = null;
        const settled = () => {
          if (--unsettled > 0) return;
          release();
          if (failure === null) resolve();
          else reject(failure.error);
        };
        for (const promise of promises) {
          promise.then(settled, (error: unknown) => {
            failure ??= { error };
            settled();
          });
        }
      });
    if (queued.length === 0) return settle(pending);

    // Register every chunk before the first worker calls the loader.
    const loads = new Map<number, PendingLoad>();
    for (const chunkIndex of queued) {
      const existing = inFlight.get(chunkIndex);
      const load = existing ?? registerLoad(chunkIndex);
      loads.set(chunkIndex, load);
      pending.push(load.promise);
      if (existing) continue;
      // Settle a canceled chunk even when all workers are busy and none
      // has reached this chunk yet.
      load.controller.signal.addEventListener("abort", () => load.resolve(), { once: true });
    }

    // Coalesce completions without waiting for a slow sibling. Workers bound
    // outstanding I/O and completed buffers waiting for dispatch. A commit
    // resolves to the chunks that failed, each with its error. Each of those
    // fails on its own; the rest of the transition is adopted and its
    // waiters resolve.
    let ready: FetchedChunk[] = [];
    let commit: Promise<ReadonlyMap<number, unknown>> | undefined;
    function enqueue(chunk: FetchedChunk): Promise<void> {
      ready.push(chunk);
      commit ??= Promise.resolve().then((): ReadonlyMap<number, unknown> => {
        const chunks = ready;
        ready = [];
        commit = undefined;
        return commitLoads(chunks, true, NONE);
      });
      return commit.then((failures) => {
        if (failures.has(chunk.chunkIndex)) throw failures.get(chunk.chunkIndex);
      });
    }

    let cursor = 0;
    for (let worker = 0; worker < Math.min(maxConcurrentFetches, queued.length); worker++) {
      void (async () => {
        while (cursor < queued.length) {
          const chunkIndex = queued[cursor++]!;
          const load = loads.get(chunkIndex)!;
          // A new viewport can start a queued prefetch even if the original
          // batch's workers are busy. The first worker claims it synchronously.
          if (load.started || load.controller.signal.aborted) continue;
          await doFetch(chunkIndex, load, enqueue);
        }
      })();
    }

    return settle(pending);
  }

  function prefetch(chunkIndex: number): void {
    if (isDisposed()) return;
    if (getChunkedModeError() !== null) return;
    if (getChunkIndexError(chunkIndex, getKnownTotalChunkCount()) !== null) return;
    if (store.getSnapshot().pieceTable.chunkMap.has(chunkIndex)) return;
    if (inFlight.has(chunkIndex)) return;
    // Start prefetch without waiting and ignore its errors.
    ensureLoaded(chunkIndex).catch(() => {});
  }

  function cancelPendingOutside(chunkIndices: readonly number[]): void {
    if (isDisposed()) return;
    const retained = new Set(chunkIndices);
    const canceled: AbortController[] = [];
    for (const [chunkIndex, { controller }] of inFlight) {
      if (!retained.has(chunkIndex)) {
        // Detach before abort callbacks run so a retry gets a fresh request.
        inFlight.delete(chunkIndex);
        canceled.push(controller);
      }
    }
    // Preserve replacement loads started by abort callbacks.
    for (const controller of canceled) controller.abort();
  }

  function abortAll(): void {
    for (const { controller } of inFlight.values()) {
      controller.abort();
    }
    inFlight.clear();
  }

  return { ensureLoaded, ensureLoadedMany, prefetch, cancelPendingOutside, abortAll };
}
