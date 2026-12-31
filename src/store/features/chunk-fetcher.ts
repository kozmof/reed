import type { ChunkLoader } from "./chunk-manager.js";

/** Single and batched loads share one I/O queue. Cancellation returns null. */
export function createChunkFetcher(loader: ChunkLoader, fetchStrategy: "parallel" | "queue") {
  let fetchQueue: Promise<void> = Promise.resolve();

  /**
   * Call the loader for `chunkIndex`, settling as soon as `signal` aborts,
   * even when the loader ignores it, so a canceled fetch never keeps a call
   * or its holds pending. `idle` is called once the loader call itself has
   * settled, or at once when `signal` has already aborted and it makes none.
   */
  function loadAbortable(
    chunkIndex: number,
    signal: AbortSignal,
    idle: () => void,
  ): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      if (signal.aborted) {
        idle();
        reject(signal.reason);
        return;
      }
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      new Promise<Uint8Array>((load) => load(loader.loadChunk(chunkIndex, signal)))
        .then(resolve, reject)
        .finally(() => {
          signal.removeEventListener("abort", onAbort);
          idle();
        });
    });
  }

  /**
   * Start `fetch` as the fetch strategy allows. Under 'queue', it starts once
   * the fetch queued before it is idle: its loader call has settled, which
   * can be after that fetch settled on cancellation, so loader calls never
   * overlap. `fetch` calls `idle` once its loader call has settled, or once
   * it knows it makes none. A fetch canceled while it waits settles at once
   * with null, and keeps its place until the one before it is idle.
   */
  return function fetchChunk(chunkIndex: number, signal: AbortSignal): Promise<Uint8Array | null> {
    async function fetch(idle: () => void): Promise<Uint8Array | null> {
      try {
        const data = await loadAbortable(chunkIndex, signal, idle);
        return signal.aborted ? null : data;
      } catch (error) {
        if (signal.aborted) return null;
        throw error;
      }
    }
    if (fetchStrategy === "parallel") return fetch(() => {});
    const previous = fetchQueue;
    let idle!: () => void;
    fetchQueue = new Promise<void>((resolve) => {
      idle = resolve;
    });
    return new Promise<Uint8Array | null>((resolve, reject) => {
      const onAbort = () => resolve(null);
      // An abort listener never fires for a signal already aborted, such as
      // when ensureLoadedMany's worker reaches a chunk canceled while queued.
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => {
        signal.removeEventListener("abort", onAbort);
        fetch(idle).then(resolve, reject);
      });
    });
  };
}
