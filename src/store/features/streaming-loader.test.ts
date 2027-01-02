import { describe, it, expect, vi } from "vitest";
import { createDocumentStore } from "./store.js";
import { createStreamingDocumentLoader } from "./streaming-loader.js";
import { getValue } from "../core/piece-table.js";
import { DocumentActions } from "./actions.js";

describe("StreamingDocumentLoader", () => {
  it("rejects construction before a transaction can roll back the chunk declaration", async () => {
    const store = createDocumentStore({ chunked: true, totalFileSize: 2, table: {} });
    const source = { loadChunk: async () => new TextEncoder().encode("a\n") };
    const metadata = [{ chunkIndex: 0, byteLength: 2, lineCount: 1 }];
    const open = () => createStreamingDocumentLoader(store, source, metadata, { columns: 1 });
    const subscribe = vi.spyOn(store, "subscribe");
    store.beginTransaction();
    const before = store.getSnapshot();
    expect(open).toThrow(/transaction/);
    expect(store.getSnapshot()).toBe(before);
    expect(subscribe).not.toHaveBeenCalled();
    store.rollbackTransaction();
    const loader = open();
    try {
      await loader.setViewport(0, 0);
      expect(getValue(store.getSnapshot().pieceTable)).toBe("a\n");
    } finally {
      loader.dispose();
      store.dispose();
    }
  });

  it("loads a newly visible chunk queued behind a slow prefetch only once", async () => {
    const store = createDocumentStore({ chunked: true });
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const loadChunk = vi.fn(async (index: number) => {
      if (index === 1) await slow;
      return new Uint8Array([65 + index]);
    });
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk },
      Array.from({ length: 3 }, (_, chunkIndex) => ({ chunkIndex, byteLength: 1 })),
      { prefetchWindowSize: 2, chunkManagerConfig: { maxConcurrentFetches: 1 } },
    );
    try {
      await loader.setViewport(0, 0);
      expect(loadChunk.mock.calls.map(([i]) => i)).toEqual([0, 1]);
      const visible = loader.setViewport(2, 2);
      expect(loadChunk.mock.calls.map(([i]) => i)).toEqual([0, 1, 2]);
      await visible;
      expect(getValue(store.getSnapshot().pieceTable)).toBe("AC");
      finish();
      await loader.setViewport(0, 2);
      expect(getValue(store.getSnapshot().pieceTable)).toBe("ABC");
      expect(loadChunk).toHaveBeenCalledTimes(3);
    } finally {
      finish();
      loader.dispose();
      store.dispose();
    }
  });

  it("keeps the derived five-chunk limit for an explicitly undefined option", async () => {
    const store = createDocumentStore({ chunked: true });
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk: async (i) => new Uint8Array([65 + i]) },
      Array.from({ length: 6 }, (_, chunkIndex) => ({ chunkIndex, byteLength: 1 })),
      {
        prefetchWindowSize: 0,
        // @ts-expect-error JavaScript callers can explicitly pass undefined.
        chunkManagerConfig: { maxLoadedChunks: undefined },
      },
    );
    try {
      for (let i = 0; i < 6; i++) await loader.setViewport(i, i);
      expect(getValue(store.getSnapshot().pieceTable)).toBe("BCDEF");
    } finally {
      loader.dispose();
      store.dispose();
    }
  });

  it("keeps a viewport opened by an eviction listener while changing the active window", async () => {
    const store = createDocumentStore({ chunked: true });
    const loadChunk = vi.fn(async (index: number) => new Uint8Array([65 + index]));
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk },
      Array.from({ length: 4 }, (_, chunkIndex) => ({ chunkIndex, byteLength: 1 })),
      { prefetchWindowSize: 0, chunkManagerConfig: { maxLoadedChunks: 1 } },
    );
    await loader.setViewport(0, 1);
    let latest: Promise<void> | undefined;
    const unsubscribe = store.subscribe(() => {
      unsubscribe();
      latest = loader.setViewport(3, 3);
    });
    const superseded = loader.setViewportWithStatus(2, 2);
    expect(latest).toBeDefined();
    await Promise.all([superseded, latest]);
    expect(await superseded).toBe("superseded");
    expect([...store.getSnapshot().pieceTable.chunkMap.keys()]).toEqual([3]);
    expect(loadChunk.mock.calls.map(([index]) => index)).toEqual([0, 1, 3]);
    loader.dispose();
    store.dispose();
  });

  it("skips obsolete loads when an abort handler chooses a new viewport", async () => {
    const store = createDocumentStore({ chunked: true });
    let latest: Promise<void> | undefined;
    const loadChunk = vi.fn(async (index: number, signal?: AbortSignal) => {
      if (index === 0)
        signal?.addEventListener("abort", () => {
          latest = loader.setViewport(2, 2);
        });
      return new Uint8Array([65 + index]);
    });
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk },
      Array.from({ length: 3 }, (_, chunkIndex) => ({ chunkIndex, byteLength: 1 })),
      { prefetchWindowSize: 0 },
    );
    const first = loader.setViewport(0, 0);
    const superseded = loader.setViewport(1, 1);
    expect(latest).toBeDefined();
    await Promise.all([first, superseded, latest]);
    expect(loadChunk.mock.calls.map(([index]) => index)).toEqual([0, 2]);
    expect([...store.getSnapshot().pieceTable.chunkMap.keys()]).toEqual([2]);
    loader.dispose();
    store.dispose();
  });

  it("rejects conflicting declarations before creating a manager and accepts identical ones", () => {
    const store = createDocumentStore({ chunked: true, totalFileSize: 4, table: {} });
    const metadata = [{ chunkIndex: 0, byteLength: 4, lineCount: 1 }];
    const before = store.dispatch(DocumentActions.declareChunkMetadata(metadata, 2));
    const source = { loadChunk: async () => new Uint8Array(4) };
    const subscribe = vi.spyOn(store, "subscribe");
    expect(() =>
      createStreamingDocumentLoader(store, source, [{ ...metadata[0]!, lineCount: 2 }], {
        columns: 2,
      }),
    ).toThrow(/already declared/);
    expect(() => createStreamingDocumentLoader(store, source, metadata, { columns: 1 })).toThrow(
      /already declared/,
    );
    expect(subscribe).not.toHaveBeenCalled();
    createStreamingDocumentLoader(store, source, metadata, { columns: 2 }).dispose();
    expect(store.getSnapshot()).toBe(before);
    store.dispose();
  });

  it("loads the latest viewport after an immediate A-to-B-to-A change", async () => {
    const store = createDocumentStore({ chunked: true });
    const loadChunk = vi.fn(async (index: number) => new Uint8Array([65 + index]));
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk },
      [
        { chunkIndex: 0, byteLength: 1, lineCount: 0 },
        { chunkIndex: 1, byteLength: 1, lineCount: 0 },
      ],
      { prefetchWindowSize: 0 },
    );
    const first = loader.setViewport(0, 0);
    const second = loader.setViewport(1, 1);
    const latest = loader.setViewport(0, 0);
    await Promise.all([first, second, latest]);
    expect(loadChunk.mock.calls.map(([index]) => index)).toEqual([0, 1, 0]);
    expect(store.getSnapshot().pieceTable.chunkMap.has(0)).toBe(true);
    expect(store.getSnapshot().pieceTable.chunkMap.has(1)).toBe(false);
    loader.dispose();
    store.dispose();
  });

  it("setViewport throws on invalid chunk range (start > end)", async () => {
    const store = createDocumentStore({ chunked: true });
    const metadata = [
      { chunkIndex: 0, byteLength: 1, lineCount: 1 },
      { chunkIndex: 1, byteLength: 1, lineCount: 1 },
    ];
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk: async () => new Uint8Array([0]), totalChunkCount: 2 },
      metadata,
    );
    await expect(loader.setViewport(3, 1)).rejects.toThrow(
      "setViewport: invalid chunk range [3, 1]",
    );
    loader.dispose();
  });

  it("rejects non-chunked stores at construction time", () => {
    const store = createDocumentStore();
    const loader = { loadChunk: vi.fn(async () => new Uint8Array([0])) };

    expect(() => createStreamingDocumentLoader(store, loader, [])).toThrow(
      "StreamingDocumentLoader requires a store in chunked mode",
    );
  });

  it("suppresses stale prefetches after a newer viewport supersedes an older one", async () => {
    const store = createDocumentStore({ chunked: true });
    let resolveChunk0: (() => void) | undefined;
    let resolveChunk4: (() => void) | undefined;

    const loadChunk = vi.fn(async (chunkIndex: number): Promise<Uint8Array> => {
      await new Promise<void>((resolve) => {
        if (chunkIndex === 0) {
          resolveChunk0 = resolve;
          return;
        }
        if (chunkIndex === 4) {
          resolveChunk4 = resolve;
          return;
        }
        resolve();
      });
      return new TextEncoder().encode(String(chunkIndex));
    });

    const loader = {
      loadChunk,
      totalChunkCount: 5,
    };
    const metadata = Array.from({ length: 5 }, (_, chunkIndex) => ({
      chunkIndex,
      byteLength: 1,
      lineCount: 1,
    }));
    const streamingLoader = createStreamingDocumentLoader(store, loader, metadata, {
      prefetchWindowSize: 1,
      chunkManagerConfig: { maxLoadedChunks: 10 },
    });

    const firstViewport = streamingLoader.setViewport(0, 0);
    const secondViewport = streamingLoader.setViewport(4, 4);

    resolveChunk4?.();
    await secondViewport;
    expect(loadChunk.mock.calls.map(([chunkIndex]) => chunkIndex)).toEqual([0, 4, 3]);

    resolveChunk0?.();
    await firstViewport;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(loadChunk.mock.calls.map(([chunkIndex]) => chunkIndex)).toEqual([0, 4, 3]);
    streamingLoader.dispose();
  });

  it("settles a superseded viewport while its fetch continues as prefetch", async () => {
    const store = createDocumentStore({ chunked: true });
    let finish!: (bytes: Uint8Array) => void;
    const slow = new Promise<Uint8Array>((resolve) => {
      finish = resolve;
    });
    const loadChunk = vi.fn(async (index: number) => (index === 0 ? slow : Uint8Array.of(66)));
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk },
      [
        { chunkIndex: 0, byteLength: 1 },
        { chunkIndex: 1, byteLength: 1 },
      ],
      { prefetchWindowSize: 1 },
    );
    try {
      const first = loader.setViewportWithStatus(0, 0);
      expect(await loader.setViewportWithStatus(1, 1)).toBe("loaded");
      expect(await Promise.race([first, Promise.resolve("pending")])).toBe("superseded");
      finish(Uint8Array.of(65));
      expect(await loader.setViewportWithStatus(0, 1)).toBe("loaded");
      expect(getValue(store.getSnapshot().pieceTable)).toBe("AB");
      expect(loadChunk).toHaveBeenCalledTimes(2);
    } finally {
      loader.dispose();
      store.dispose();
    }
  });

  it("trims late chunks from a superseded multi-chunk viewport", async () => {
    const store = createDocumentStore({ chunked: true });
    const resolvers = new Map<number, () => void>();
    const loadChunk = vi.fn(async (chunkIndex: number): Promise<Uint8Array> => {
      if (chunkIndex < 2) {
        await new Promise<void>((resolve) => {
          resolvers.set(chunkIndex, resolve);
        });
      }
      return new TextEncoder().encode(String(chunkIndex));
    });
    const metadata = Array.from({ length: 6 }, (_, chunkIndex) => ({
      chunkIndex,
      byteLength: 1,
      lineCount: 0,
    }));
    const streamingLoader = createStreamingDocumentLoader(
      store,
      { loadChunk, totalChunkCount: metadata.length },
      metadata,
      {
        prefetchWindowSize: 0,
        chunkManagerConfig: { maxLoadedChunks: 2 },
      },
    );

    const staleViewport = streamingLoader.setViewport(0, 1);
    await vi.waitFor(() => expect(resolvers.size).toBe(2));

    await streamingLoader.setViewport(4, 5);
    expect([...store.getSnapshot().pieceTable.chunkMap.keys()].sort()).toEqual([4, 5]);

    resolvers.get(0)?.();
    resolvers.get(1)?.();
    await staleViewport;

    expect([...store.getSnapshot().pieceTable.chunkMap.keys()].sort()).toEqual([4, 5]);
    expect(store.getSnapshot().pieceTable.chunkMap.size).toBe(2);
    streamingLoader.dispose();
  });

  it("preserves chunk order across viewport eviction and out-of-order reload", async () => {
    const chunks = ["A\n", "B\n", "C\n", "D"];
    const store = createDocumentStore({
      chunked: true,
      totalFileSize: chunks.reduce((total, chunk) => total + chunk.length, 0),
      reconcileMode: "none",
    });
    const loadChunk = vi.fn(async (chunkIndex: number) =>
      new TextEncoder().encode(chunks[chunkIndex]),
    );
    const metadata = chunks.map((chunk, chunkIndex) => ({
      chunkIndex,
      byteLength: chunk.length,
      lineCount: 1,
    }));
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk, totalChunkCount: chunks.length },
      metadata,
      {
        prefetchWindowSize: 0,
        chunkManagerConfig: { maxLoadedChunks: 2 },
      },
    );

    await loader.setViewport(0, 1);
    expect(getValue(store.getSnapshot().pieceTable)).toBe("A\nB\n");

    await loader.setViewport(2, 3);
    expect(getValue(store.getSnapshot().pieceTable)).toBe("C\nD");
    expect(store.getSnapshot().pieceTable.chunkMap.size).toBe(2);

    await loader.setViewport(1, 2);
    expect(getValue(store.getSnapshot().pieceTable)).toBe("B\nC\n");
    expect(store.getSnapshot().pieceTable.chunkMap.size).toBe(2);
    expect(loadChunk.mock.calls.map(([chunkIndex]) => chunkIndex)).toEqual([0, 1, 2, 3, 1]);

    loader.dispose();
  });

  it("rejects metadata with a duplicate chunk index at construction", () => {
    const store = createDocumentStore({ chunked: true });
    const loader = { loadChunk: vi.fn(async () => new Uint8Array([0])) };
    expect(() =>
      createStreamingDocumentLoader(store, loader, [
        { chunkIndex: 0, byteLength: 1, lineCount: 1 },
        { chunkIndex: 0, byteLength: 1, lineCount: 1 },
      ]),
    ).toThrow(/duplicate chunk metadata for index 0/);
  });

  it("rejects metadata with an out-of-range chunk index at construction", () => {
    const store = createDocumentStore({ chunked: true });
    const loader = { loadChunk: vi.fn(async () => new Uint8Array([0])) };
    // Two entries (totalChunks === 2) but an index of 5 leaves index 1 uncovered.
    expect(() =>
      createStreamingDocumentLoader(store, loader, [
        { chunkIndex: 0, byteLength: 1, lineCount: 1 },
        { chunkIndex: 5, byteLength: 1, lineCount: 1 },
      ]),
    ).toThrow(/out of range/);
  });

  it("setViewport rejects a range entirely beyond the last chunk", async () => {
    const store = createDocumentStore({ chunked: true });
    const loadChunk = vi.fn(async () => new Uint8Array([0]));
    const metadata = [
      { chunkIndex: 0, byteLength: 1, lineCount: 1 },
      { chunkIndex: 1, byteLength: 1, lineCount: 1 },
    ];
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk, totalChunkCount: 2 },
      metadata,
    );

    await expect(loader.setViewport(5, 9)).rejects.toThrow(/out of range for 2 chunks/);
    expect(loadChunk).not.toHaveBeenCalled();
    loader.dispose();
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid prefetchWindowSize %s",
    (prefetchWindowSize) => {
      const store = createDocumentStore({ chunked: true });
      const chunkLoader = { loadChunk: vi.fn(async () => new Uint8Array([0])) };
      expect(() =>
        createStreamingDocumentLoader(store, chunkLoader, [], { prefetchWindowSize }),
      ).toThrow(/prefetchWindowSize must be a non-negative integer/);
      store.dispose();
    },
  );

  it("rejects invalid manager config before mutating the store", () => {
    const store = createDocumentStore({ chunked: true, totalFileSize: 4 });
    const listener = vi.fn();
    store.subscribe(listener);
    const chunkLoader = {
      totalChunkCount: 1,
      loadChunk: vi.fn(async () => new Uint8Array([0, 0, 0, 0])),
    };

    expect(() =>
      createStreamingDocumentLoader(
        store,
        chunkLoader,
        [{ chunkIndex: 0, byteLength: 4, lineCount: 1 }],
        { chunkManagerConfig: { maxLoadedChunks: 0 } },
      ),
    ).toThrow(/maxLoadedChunks must be a positive integer/);
    expect(store.getSnapshot().pieceTable.chunkMetadata.size).toBe(0);
    expect(listener).not.toHaveBeenCalled();
    store.dispose();
  });

  it("rejects invalid metadata values before mutating the store", () => {
    const store = createDocumentStore({ chunked: true });
    const chunkLoader = { loadChunk: vi.fn(async () => new Uint8Array([0])) };

    expect(() =>
      createStreamingDocumentLoader(store, chunkLoader, [
        { chunkIndex: 0, byteLength: 4, lineCount: -1 },
      ]),
    ).toThrow(/chunk metadata requires/);
    expect(store.getSnapshot().lineIndex.unloadedLineCount).toBe(0);
    store.dispose();
  });

  it("keeps the viewport usable after a background prefetch fails", async () => {
    const store = createDocumentStore({ chunked: true });
    const loadChunk = vi.fn(async (chunkIndex: number) => {
      if (chunkIndex === 1) throw new Error("prefetch failed");
      return new Uint8Array([65 + chunkIndex]);
    });
    const loader = createStreamingDocumentLoader(
      store,
      { loadChunk },
      Array.from({ length: 3 }, (_, chunkIndex) => ({
        chunkIndex,
        byteLength: 1,
        lineCount: 0,
      })),
      { prefetchWindowSize: 1 },
    );

    await expect(loader.setViewport(0, 0)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(loadChunk).toHaveBeenCalledWith(1, expect.any(AbortSignal)));
    await expect(loader.setViewport(2, 2)).resolves.toBeUndefined();
    expect([...store.getSnapshot().pieceTable.chunkMap.keys()].sort()).toEqual([0, 2]);
    expect(getValue(store.getSnapshot().pieceTable)).toBe("AC");

    loader.dispose();
    store.dispose();
  });

  it("rejects metadata that contradicts known file geometry", () => {
    const store = createDocumentStore({ chunked: true, totalFileSize: 6 });
    const chunkLoader = {
      totalChunkCount: 2,
      loadChunk: vi.fn(async () => new Uint8Array([0])),
    };

    expect(() =>
      createStreamingDocumentLoader(store, chunkLoader, [
        { chunkIndex: 0, byteLength: 4, lineCount: 0 },
        { chunkIndex: 1, byteLength: 1, lineCount: 0 },
      ]),
    ).toThrow(/adds up to 5 bytes but/);
    store.dispose();
  });

  it("cancels pending loads outside a superseding viewport", async () => {
    const store = createDocumentStore({ chunked: true });
    let staleSignal: AbortSignal | undefined;

    const loadChunk = vi.fn((chunkIndex: number, signal?: AbortSignal): Promise<Uint8Array> => {
      if (chunkIndex === 0) {
        staleSignal = signal;
        return new Promise<Uint8Array>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return Promise.resolve(new Uint8Array([48 + chunkIndex]));
    });
    const metadata = Array.from({ length: 3 }, (_, chunkIndex) => ({
      chunkIndex,
      byteLength: 1,
      lineCount: 0,
    }));
    const streamingLoader = createStreamingDocumentLoader(
      store,
      { loadChunk, totalChunkCount: metadata.length },
      metadata,
      { prefetchWindowSize: 0, chunkManagerConfig: { maxLoadedChunks: 2 } },
    );

    const staleViewport = streamingLoader.setViewportWithStatus(0, 0);
    await vi.waitFor(() => expect(staleSignal).toBeDefined());
    const currentViewport = streamingLoader.setViewportWithStatus(2, 2);
    expect(await Promise.all([staleViewport, currentViewport])).toEqual(["superseded", "loaded"]);

    expect(staleSignal?.aborted).toBe(true);
    expect(store.getSnapshot().pieceTable.chunkMap.has(0)).toBe(false);
    expect(store.getSnapshot().pieceTable.chunkMap.has(2)).toBe(true);
    streamingLoader.dispose();
    store.dispose();
  });
});

it("distinguishes disposal from a failed or completed viewport", async () => {
  const store = createDocumentStore({ chunked: true });
  const loader = createStreamingDocumentLoader(
    store,
    {
      loadChunk: async (i) => {
        if (i === 0) throw new Error("load failed");
        return new Promise<Uint8Array>(() => {});
      },
    },
    [
      { chunkIndex: 0, byteLength: 1 },
      { chunkIndex: 1, byteLength: 1 },
    ],
    { prefetchWindowSize: 0 },
  );
  await expect(loader.setViewportWithStatus(0, 0)).rejects.toThrow("load failed");
  const pending = loader.setViewportWithStatus(1, 1);
  loader.dispose();
  expect(await pending).toBe("disposed");
  expect(await loader.setViewportWithStatus(0, 0)).toBe("disposed");
  expect(await loader.setViewport(0, 0)).toBeUndefined();
  store.dispose();
});

it("does not report loaded if an external eviction removed a visible chunk", async () => {
  const store = createDocumentStore({ chunked: true });
  const loader = createStreamingDocumentLoader(
    store,
    { loadChunk: async () => new Uint8Array([65]) },
    [{ chunkIndex: 0, byteLength: 1 }],
  );
  await loader.setViewport(0, 0);
  const pending = loader.setViewportWithStatus(0, 0);
  store.dispatch(DocumentActions.evictChunk(0));
  await expect(pending).rejects.toThrow(/no longer loaded/);
  loader.dispose();
  store.dispose();
});

it("batches adjacent prefetch completions into one store notification", async () => {
  const store = createDocumentStore({ chunked: true });
  const loader = createStreamingDocumentLoader(
    store,
    { loadChunk: async (index) => new Uint8Array([65 + index]) },
    Array.from({ length: 5 }, (_, chunkIndex) => ({ chunkIndex, byteLength: 1, lineCount: 0 })),
    { prefetchWindowSize: 2 },
  );
  const notify = vi.fn();
  const unsubscribe = store.subscribe(notify);
  await loader.setViewport(2, 2);
  await vi.waitFor(() => expect(store.getSnapshot().pieceTable.chunkMap.size).toBe(5));
  expect(notify).toHaveBeenCalledTimes(2);
  unsubscribe();
  loader.dispose();
  store.dispose();
});
