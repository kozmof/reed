/**
 * Test chunked documents whose chunk lengths come from a declaration instead of
 * `chunkSize`: declaring, loading, evicting, checkpoints, and the managers.
 */

import { describe, it, expect, vi } from "vitest";
import type { ChunkMetadata } from "../../types/state.js";
import { byteOffset } from "../../types/branded.js";
import { validateAction } from "../../types/actions.js";
import { getValue } from "../core/piece-table.js";
import { getValueStream } from "../core/piece-table-stream.js";
import { deserializeAction, DocumentActions, serializeAction } from "./actions.js";
import {
  createCheckpoint,
  decodeCheckpoint,
  encodeCheckpoint,
  restoreCheckpoint,
} from "./checkpoint.js";
import { createChunkManager } from "./chunk-manager.js";
import { createDocumentStore, createDocumentStoreFromCheckpoint } from "./store.js";
import { createStreamingDocumentLoader } from "./streaming-loader.js";

const CHUNKS = ["id,name\n", "1,a long row\n2,b\n", "3,c\n"];
const encode = (text: string) => new TextEncoder().encode(text);
const bytes = (texts: readonly string[]) => texts.reduce((sum, text) => sum + text.length, 0);
const metadataOf = (texts: readonly string[]): ChunkMetadata[] =>
  texts.map((text, chunkIndex) => ({
    chunkIndex,
    byteLength: text.length,
    lineCount: text.split("\n").length - 1,
  }));

function layoutStore(texts: readonly string[] = CHUNKS, config: { chunkSize?: number } = {}) {
  const warn = vi.fn();
  const store = createDocumentStore({
    chunked: true,
    totalFileSize: bytes(texts),
    reconcileMode: "none",
    logger: { warn },
    ...config,
  });
  warn.mockClear();
  return { store, warn };
}

const load = (chunkIndex: number, texts = CHUNKS) =>
  DocumentActions.loadChunk(chunkIndex, encode(texts[chunkIndex]!));
const loaderFor = (texts: readonly string[]) => ({
  loadChunk: vi.fn(async (chunkIndex: number) => encode(texts[chunkIndex]!)),
});

describe("the chunked option", () => {
  it("rejects a store it could never load into", () => {
    expect(() => createDocumentStore({ chunked: true })).toThrow("positive totalFileSize");
    expect(() => createDocumentStore({ chunked: true, content: "a", totalFileSize: 1 })).toThrow(
      "requires empty content",
    );
    expect(() => createDocumentStore({ chunked: "yes" as unknown as boolean })).toThrow(TypeError);
  });

  it("leaves a store with chunkSize alone as it was, unless it is false", () => {
    const chunked = (config: object) =>
      createDocumentStore(config).getSnapshot().pieceTable.chunked;
    expect(chunked({ chunkSize: 4 })).toBe(true);
    expect(chunked({ chunkSize: 4, content: "a" })).toBe(false);
    expect(chunked({ chunkSize: 0 })).toBe(false);
    expect(chunked({ chunkSize: 4, chunked: false })).toBe(false);
    expect(chunked({})).toBe(false);
  });
});

describe("declaring a layout", () => {
  it.each([
    ["without chunkSize", {}],
    ["with a chunkSize that its lengths ignore", { chunkSize: 5 }],
  ])("loads chunks of varying length %s", (_, config) => {
    const { store, warn } = layoutStore(CHUNKS, config);
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    expect(store.getSnapshot().pieceTable.chunkOffsets).toEqual([0, 8, 25, 29]);
    for (const chunkIndex of [2, 0, 1]) store.dispatch(load(chunkIndex));
    expect(getValue(store.getSnapshot().pieceTable)).toBe(CHUNKS.join(""));
    expect(warn).not.toHaveBeenCalled();
  });

  it("refuses to load before the declaration, and says so", () => {
    const { store, warn } = layoutStore();
    const before = store.getSnapshot();
    expect(store.dispatch(load(0))).toBe(before);
    expect(warn.mock.calls).toEqual([
      [
        "[Reed] LOAD_CHUNK was rejected and loaded nothing: the store has no chunkSize, so " +
          "declare every chunk with DECLARE_CHUNK_METADATA first.",
      ],
    ]);
  });

  it.each<[string, (metadata: ChunkMetadata[]) => ChunkMetadata[]]>([
    ["leaves out a chunk", (metadata) => metadata.slice(1)],
    ["leaves out the last chunk", (metadata) => metadata.slice(0, -1)],
    ["does not add up to the file size", ([a, ...rest]) => [{ ...a!, byteLength: 9 }, ...rest]],
    ["declares an empty chunk", (all) => [...all, { chunkIndex: 3, byteLength: 0, lineCount: 0 }]],
  ])("refuses a declaration that %s, and says so", (_, change) => {
    const { store, warn } = layoutStore();
    const before = store.getSnapshot();
    expect(store.dispatch(DocumentActions.declareChunkMetadata(change(metadataOf(CHUNKS))))).toBe(
      before,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(
      "DECLARE_CHUNK_METADATA was rejected and declared nothing: a store without chunkSize needs " +
        "one declaration that covers every chunk from 0 and adds up to totalFileSize=29",
    );
  });

  it("does not change once declared", () => {
    const { store, warn } = layoutStore();
    const declared = store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    // The same declaration again asks for nothing new.
    expect(store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)))).toBe(declared);
    expect(warn).not.toHaveBeenCalled();
    const other = [CHUNKS[0]! + "1,a", ...CHUNKS.slice(1)];
    other[1] = CHUNKS[1]!.slice(3);
    expect(store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(other)))).toBe(declared);
    expect(
      store.dispatch(
        DocumentActions.declareChunkMetadata([{ chunkIndex: 3, byteLength: 1, lineCount: 0 }]),
      ),
    ).toBe(declared);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("accepts only the declared length of a declared chunk", () => {
    const { store, warn } = layoutStore();
    const declared = store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    expect(store.dispatch(DocumentActions.loadChunk(0, encode("id,name")))).toBe(declared);
    expect(store.dispatch(DocumentActions.loadChunk(3, encode("x")))).toBe(declared);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining("(declared chunks=3, declared byteLength=8, totalFileSize=29)"),
      expect.stringContaining("chunk 3 has 1 bytes"),
    ]);
  });

  it("keeps the fixed lengths of a store that has already loaded a chunk", () => {
    const { store, warn } = layoutStore(["aaaa", "bbbb", "c"], { chunkSize: 4 });
    const loaded = store.dispatch(DocumentActions.loadChunk(0, encode("aaaa")));
    const varying = metadataOf(["aaaa", "bb", "ccc"]);
    expect(store.dispatch(DocumentActions.declareChunkMetadata(varying))).toBe(loaded);
    expect(warn.mock.calls[0]![0]).toContain("chunk 1 declares 2 bytes; expected 4");
  });
});

describe("checkpoints of a declared layout", () => {
  it("keep the layout, the history and the unloaded line counts", () => {
    const { store } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    store.dispatch(load(0));
    store.dispatch(load(2));
    store.dispatch(DocumentActions.insert(byteOffset(8), "X"));
    const saved = encodeCheckpoint(store.getEagerSnapshot());
    expect(JSON.parse(saved).pieceTable.chunkSize).toBe(0);
    const { pieceTable } = decodeCheckpoint(saved);
    expect(pieceTable).toMatchObject({ chunked: true, chunkSize: 0, chunkOffsets: [0, 8, 25, 29] });

    const restored = createDocumentStoreFromCheckpoint(JSON.parse(saved), {
      reconcileMode: "none",
    });
    expect(restored.getSnapshot().lineIndex.unloadedLineCount).toBe(2);
    restored.dispatch(load(1));
    restored.dispatch(DocumentActions.undo());
    expect(getValue(restored.getSnapshot().pieceTable)).toBe(CHUNKS.join(""));
  });

  it("are refused before the declaration, which the format cannot record", () => {
    const { store } = layoutStore();
    expect(() => createCheckpoint(store.getEagerSnapshot())).toThrow(
      expect.objectContaining({ code: "LAYOUT_UNDECLARED" }),
    );
  });

  it("do not restore when the lengths no longer add up", () => {
    const { store } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    store.dispatch(load(0));
    const saved = createCheckpoint(store.getEagerSnapshot());
    const altered = { ...saved, pieceTable: { ...saved.pieceTable, totalFileSize: 30 } };
    expect(() => restoreCheckpoint(altered)).toThrow("incompatible with chunkSize 0");
  });

  it("bound a selection position by the declared offsets", () => {
    const { store } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    for (const chunkIndex of [0, 1]) store.dispatch(load(chunkIndex));
    store.dispatch(DocumentActions.insert(byteOffset(20), "X"));
    const saved = JSON.stringify(createCheckpoint(store.getEagerSnapshot()));
    const withPosition = (position: number, key: number) => {
      const parsed = JSON.parse(saved);
      parsed.history.undo[0].selectionBefore.ranges = [[position, position, key, key]];
      return () => restoreCheckpoint(parsed);
    };
    // Chunk 0 is 8 bytes and chunks 0 and 1 are 25.
    for (const [key, length] of [
      [0, 8],
      [1, 25],
    ] as const) {
      expect(withPosition(-length, key)).not.toThrow();
      expect(withPosition(-length - 1, key)).toThrow();
    }
  });
});

describe("managers over a declared layout", () => {
  it("lets the streaming loader declare chunks of varying length", async () => {
    const { store } = layoutStore();
    const streaming = createStreamingDocumentLoader(store, loaderFor(CHUNKS), metadataOf(CHUNKS));
    await streaming.setViewport(0, 2);
    expect(getValue(store.getSnapshot().pieceTable)).toBe(CHUNKS.join(""));
    streaming.dispose();
  });

  it("makes the streaming loader throw for a layout the store would refuse", () => {
    const { store } = layoutStore();
    const short = metadataOf(CHUNKS.slice(0, 2));
    expect(() => createStreamingDocumentLoader(store, loaderFor(CHUNKS), short)).toThrow(
      "adds up to totalFileSize=29",
    );
  });

  it("makes ChunkManager wait for the declaration and then know the chunk count", async () => {
    const { store } = layoutStore();
    const loader = loaderFor(CHUNKS);
    const manager = createChunkManager(store, loader);
    await expect(manager.ensureLoaded(0)).rejects.toThrow("requires every chunk to be declared");
    expect(loader.loadChunk).not.toHaveBeenCalled();
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    await manager.ensureLoaded(1);
    await expect(manager.ensureLoaded(3)).rejects.toThrow("out of range for 3 chunks");
    manager.dispose();
  });
});

describe("the byte limit", () => {
  const texts = ["aaaaaaaa", "bb", "cc", "dddddddd"];
  function loadedStore() {
    const made = layoutStore(texts);
    made.store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(texts)));
    for (const chunkIndex of texts.keys()) made.store.dispatch(load(chunkIndex, texts));
    return made;
  }
  const loaded = (store: ReturnType<typeof loadedStore>["store"]) =>
    [...store.getSnapshot().pieceTable.chunkMap.keys()].sort();

  it("evicts until both limits of EVICT_CHUNKS are met", () => {
    const evict = (maxLoaded: number, maxLoadedBytes?: number) => {
      const { store } = loadedStore();
      store.dispatch(DocumentActions.evictChunks([1, 0, 2, 3], maxLoaded, maxLoadedBytes));
      return loaded(store);
    };
    expect(evict(4)).toEqual([0, 1, 2, 3]);
    expect(evict(4, 20)).toEqual([0, 1, 2, 3]);
    expect(evict(4, 19)).toEqual([0, 2, 3]);
    expect(evict(4, 10)).toEqual([2, 3]);
    expect(evict(1, 10)).toEqual([3]);
    expect(evict(4, 0)).toEqual([]);
  });

  it("does not evict for text that was typed", () => {
    const { store } = loadedStore();
    const before = store.dispatch(DocumentActions.insert(byteOffset(20), "x".repeat(100)));
    expect(store.dispatch(DocumentActions.evictChunks([0, 1, 2], 4, 20))).toBe(before);
  });

  it("survives serializing the action", () => {
    for (const action of [
      DocumentActions.evictChunks([0], 1, 5),
      DocumentActions.evictChunks([0], 1),
    ]) {
      expect(deserializeAction(serializeAction(action))).toEqual(action);
    }
  });

  it("is checked by validateAction", () => {
    expect(validateAction(DocumentActions.evictChunks([0], 1, 5)).valid).toBe(true);
    expect(
      validateAction({ ...DocumentActions.evictChunks([0], 1), maxLoadedBytes: -1 }).valid,
    ).toBe(false);
  });

  it("keeps ChunkManager within maxLoadedBytes", async () => {
    const { store } = layoutStore(texts);
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(texts)));
    const manager = createChunkManager(store, loaderFor(texts), { maxLoadedBytes: 12 });
    for (const chunkIndex of texts.keys()) await manager.ensureLoaded(chunkIndex);
    expect(loaded(store)).toEqual([1, 2, 3]);
    await manager.ensureLoaded(0);
    expect(loaded(store)).toEqual([0]);
    manager.dispose();
    for (const maxLoadedBytes of [0, 1.5, NaN]) {
      expect(() => createChunkManager(store, loaderFor(texts), { maxLoadedBytes })).toThrow(
        "maxLoadedBytes must be a positive integer",
      );
    }
  });

  it("names both limits when warning", async () => {
    const { store, warn } = layoutStore(texts);
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(texts)));
    const managerWarn = vi.fn();
    const manager = createChunkManager(store, loaderFor(texts), {
      maxLoadedBytes: 12,
      logger: { warn: managerWarn },
    });
    manager.setActiveChunks([0, 3]);
    await manager.ensureLoadedMany([0, 3]);
    await vi.waitFor(() => expect(managerWarn).toHaveBeenCalled());
    expect(managerWarn.mock.calls[0]![0]).toContain(
      "2 chunks loaded, over the memory limits (8 chunks and 12 bytes, with 16 bytes loaded)",
    );
    manager.setActiveChunks([]);
    manager.dispose();

    // Evicting a chunk that undo needs names the byte limit too.
    const { store: edited, warn: editedWarn } = loadedStore();
    edited.dispatch(DocumentActions.insert(byteOffset(4), "X"));
    edited.dispatch(DocumentActions.undo());
    edited.dispatch(DocumentActions.evictChunks([0], 4, 12));
    expect(editedWarn.mock.calls[0]![0]).toContain("within 4 loaded chunks and 12 loaded bytes");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("deprecated chunkSize", () => {
  it("warns once through the logger of a store created with it", () => {
    const warn = vi.fn();
    createDocumentStore({ chunkSize: 4, logger: { warn } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("chunkSize is deprecated");
    createDocumentStore({ chunked: true, totalFileSize: 4, logger: { warn } });
    createDocumentStore({ content: "a", logger: { warn } });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("is still accepted by getValueStream, under bufferSize", () => {
    const { pieceTable } = createDocumentStore({ content: "abcdef" }).getSnapshot();
    const sizes = (options: object) =>
      [...getValueStream(pieceTable, options)].map((chunk) => chunk.byteLength);
    expect(sizes({ bufferSize: 4 })).toEqual([4, 2]);
    expect(sizes({ chunkSize: 4 })).toEqual([4, 2]);
    expect(sizes({ bufferSize: 3, chunkSize: 4 })).toEqual([3, 3]);
    expect(() => getValueStream(pieceTable, { bufferSize: 0 })).toThrow("bufferSize must be");
    expect(() => getValueStream(pieceTable, { chunkSize: 0 })).toThrow("chunkSize must be");
  });
});
