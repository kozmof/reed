/**
 * Test chunked documents and the lengths declared for their chunks:
 * declaring, loading, evicting, checkpoints, and the managers.
 */

import { describe, it, expect, vi } from "vitest";
import type { ChunkMetadata } from "../../types/state.js";
import { byteOffset } from "../../types/branded.js";
import { validateAction } from "../../types/actions.js";
import { getValue } from "../core/piece-table.js";
import { getValueStream } from "../core/piece-table-stream.js";
import { planFixedChunks } from "../core/chunk-layout.js";
import { query } from "../../api/query.js";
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

describe("chunk integer bounds", () => {
  it("reserves the resident lines when accumulating declared line counts", () => {
    const warn = vi.fn();
    const store = createDocumentStore({ chunked: true, logger: { warn } });
    const max = Number.MAX_SAFE_INTEGER;
    const first = { chunkIndex: 0, byteLength: max - 1, lineCount: max - 1 };
    const second = { chunkIndex: 1, byteLength: 1, lineCount: 1 };
    const before = store.getSnapshot();
    expect(store.dispatch(DocumentActions.declareChunkMetadata([first, second]))).toBe(before);
    const exact = store.dispatch(DocumentActions.declareChunkMetadata([first, first]));
    expect(query.getLineCount(exact)).toBe(max);
    expect(store.dispatch(DocumentActions.declareChunkMetadata([second]))).toBe(exact);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(query.getLineCount(restoreCheckpoint(createCheckpoint(store.getEagerSnapshot())))).toBe(
      max,
    );
    store.dispose();
  });

  it("checks added line counts against resident text before installing a loader", () => {
    const store = createDocumentStore({ chunked: true });
    const loaded = store.dispatch(DocumentActions.loadChunk(0, encode("a\n")));
    const max = Number.MAX_SAFE_INTEGER;
    expect(() =>
      createStreamingDocumentLoader(store, loaderFor(CHUNKS), [
        { chunkIndex: 0, byteLength: 2 },
        { chunkIndex: 1, byteLength: max - 1, lineCount: max - 1 },
      ]),
    ).toThrow(/line count/);
    expect(store.getSnapshot()).toBe(loaded);
    store.dispose();
  });

  it("keeps totals safe when edits or undeclared chunks add lines later", () => {
    const warn = vi.fn();
    const store = createDocumentStore({ chunked: true, logger: { warn } });
    const lineCount = Number.MAX_SAFE_INTEGER - 1;
    const before = store.dispatch(
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: lineCount, lineCount }]),
    );
    expect(() => store.dispatch(DocumentActions.insert(byteOffset(0), "\n"))).toThrow(/line count/);
    expect(store.dispatch(DocumentActions.loadChunk(1, encode("\n")))).toBe(before);
    expect(warn.mock.calls[0]![0]).toContain("line count");
    store.dispose();
  });

  it("refuses eviction when bringing back a declared count would overflow", () => {
    const store = createDocumentStore({ chunked: true });
    store.dispatch(DocumentActions.loadChunk(0, encode("a")));
    store.dispatch(
      DocumentActions.declareChunkMetadata([
        { chunkIndex: 0, byteLength: 1, lineCount: Number.MAX_SAFE_INTEGER - 1 },
      ]),
    );
    const loaded = store.dispatch(DocumentActions.loadChunk(1, encode("\n")));
    expect(store.dispatch(DocumentActions.evictChunk(0))).toBe(loaded);
    expect(query.getLineCount(loaded)).toBe(2);
    store.dispose();
  });

  it("checks declared counts on restore even for resident chunks", () => {
    const store = createDocumentStore({ chunked: true });
    store.dispatch(DocumentActions.loadChunk(0, encode("a")));
    const saved = createCheckpoint(store.getEagerSnapshot());
    const pieceTable = { ...saved.pieceTable, chunkMetadata: [[0, 1, Number.MAX_SAFE_INTEGER]] };
    expect(() => restoreCheckpoint({ ...saved, pieceTable })).toThrow(/line count/);
    store.dispose();
  });

  it("rejects indices without a safe successor and unsafe metadata before committing", () => {
    const store = createDocumentStore({ chunked: true });
    const before = store.getSnapshot();
    const chunkIndex = Number.MAX_SAFE_INTEGER;
    const data = encode("a");
    for (const action of [
      DocumentActions.loadChunk(chunkIndex, data),
      DocumentActions.loadChunks([
        { chunkIndex: 0, data },
        { chunkIndex, data },
      ]),
      DocumentActions.declareChunkMetadata([{ chunkIndex, byteLength: 1 }]),
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 2 ** 53 }]),
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 1, lineCount: 2 ** 53 }]),
    ]) {
      expect(validateAction(action).valid).toBe(false);
      expect(store.dispatch(action)).toBe(before);
    }
    store.dispose();
  });

  it("rejects checkpoint metadata for an index without a safe successor", () => {
    const store = createDocumentStore({ chunked: true });
    const saved = createCheckpoint(store.getEagerSnapshot());
    const pieceTable = { ...saved.pieceTable, chunkMetadata: [[Number.MAX_SAFE_INTEGER, 1]] };
    expect(() => restoreCheckpoint({ ...saved, pieceTable })).toThrow(/safe integer successor/);
    store.dispose();
  });

  it("round-trips a chunk with the largest safe successor", () => {
    const store = createDocumentStore({ chunked: true });
    const index = Number.MAX_SAFE_INTEGER - 1;
    store.dispatch(DocumentActions.loadChunk(index, encode("a")));
    const restored = decodeCheckpoint(encodeCheckpoint(store.getEagerSnapshot()));
    expect(restored.pieceTable.nextExpectedChunk).toBe(Number.MAX_SAFE_INTEGER);
    expect(getValue(restored.pieceTable)).toBe("a");
    store.dispose();
  });
});

const CHUNKS = ["id,name\n", "1,a long row\n2,b\n", "3,c\n"];
const encode = (text: string) => new TextEncoder().encode(text);
const bytes = (texts: readonly string[]) => texts.reduce((sum, text) => sum + text.length, 0);
const metadataOf = (texts: readonly string[]): ChunkMetadata[] =>
  texts.map((text, chunkIndex) => ({
    chunkIndex,
    byteLength: text.length,
    lineCount: text.split("\n").length - 1,
  }));

function layoutStore(texts: readonly string[] = CHUNKS) {
  const warn = vi.fn();
  const store = createDocumentStore({
    chunked: true,
    totalFileSize: bytes(texts),
    reconcileMode: "none",
    logger: { warn },
  });
  return { store, warn };
}

const load = (chunkIndex: number, texts = CHUNKS) =>
  DocumentActions.loadChunk(chunkIndex, encode(texts[chunkIndex]!));
const loaderFor = (texts: readonly string[]) => ({
  loadChunk: vi.fn(async (chunkIndex: number) => encode(texts[chunkIndex]!)),
});

describe("the chunked option", () => {
  it("rejects content, and anything but a boolean", () => {
    expect(() => createDocumentStore({ chunked: true, content: "a", totalFileSize: 1 })).toThrow(
      "requires empty content",
    );
    expect(() => createDocumentStore({ chunked: "yes" as unknown as boolean })).toThrow(TypeError);
  });

  it("is off by default, and needs no totalFileSize", () => {
    const chunked = (config: object) =>
      createDocumentStore(config).getSnapshot().pieceTable.chunked;
    expect(chunked({})).toBe(false);
    expect(chunked({ totalFileSize: 4 })).toBe(false);
    expect(chunked({ chunked: true })).toBe(true);
  });
});

describe("declaring a layout", () => {
  it("reserves a byte for each gap and accepts exact fits in any order", () => {
    const { store, warn } = layoutStore(["a", "b", "c", "d"]);
    const declare = (chunkIndex: number, byteLength: number) =>
      store.dispatch(DocumentActions.declareChunkMetadata([{ chunkIndex, byteLength }]));
    const before = store.getSnapshot();
    expect(declare(1, 4)).toBe(before);
    expect(declare(3, 2)).toBe(before);
    const partial = declare(2, 2);
    expect(declare(0, 2)).toBe(partial);
    expect(warn).toHaveBeenCalledTimes(3);
    declare(1, 1);
    expect(declare(0, 1).pieceTable.chunkOffsets).toEqual([0, 1, 2, 4]);
    expect([...partial.pieceTable.chunkMetadata.keys()]).toEqual([2]);
    store.dispose();
  });

  it("loads chunks of varying length", () => {
    const { store, warn } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    expect(store.getSnapshot().pieceTable.chunkOffsets).toEqual([0, 8, 25, 29]);
    for (const chunkIndex of [2, 0, 1]) store.dispatch(load(chunkIndex));
    expect(getValue(store.getSnapshot().pieceTable)).toBe(CHUNKS.join(""));
    expect(warn).not.toHaveBeenCalled();
  });

  it("takes the layout from several declarations, around chunks already loaded", () => {
    const { store, warn } = layoutStore();
    const metadata = metadataOf(CHUNKS);
    store.dispatch(load(1));
    store.dispatch(DocumentActions.declareChunkMetadata(metadata.slice(0, 1)));
    store.dispatch(DocumentActions.declareChunkMetadata(metadata.slice(2)));
    expect(store.getSnapshot().pieceTable.chunkOffsets).toBeNull();
    store.dispatch(DocumentActions.declareChunkMetadata(metadata.slice(1, 2)));
    expect(store.getSnapshot().pieceTable.chunkOffsets).toEqual([0, 8, 25, 29]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each<[string, (metadata: ChunkMetadata[]) => ChunkMetadata[], string]>([
    [
      "adds up to more than the file",
      ([a, ...rest]) => [{ ...a!, byteLength: 9 }, ...rest],
      "the chunks declare 30 bytes, above totalFileSize=29",
    ],
    [
      "declares an empty chunk",
      (all) => [...all, { chunkIndex: 3, byteLength: 0, lineCount: 0 }],
      "chunk 3 declares 0 bytes",
    ],
  ])("refuses a declaration that %s, and says so", (_, change, reason) => {
    const { store, warn } = layoutStore();
    const before = store.getSnapshot();
    expect(store.dispatch(DocumentActions.declareChunkMetadata(change(metadataOf(CHUNKS))))).toBe(
      before,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(
      `DECLARE_CHUNK_METADATA was rejected and declared nothing: ${reason}`,
    );
  });

  it("refuses a length that contradicts a chunk in memory", () => {
    const { store, warn } = layoutStore();
    const loaded = store.dispatch(DocumentActions.loadChunk(1, encode("short")));
    expect(store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)))).toBe(loaded);
    expect(warn.mock.calls[0]![0]).toContain("chunk 1 declares 17 bytes; expected 5");
  });

  it("refuses a layout with fewer chunks than have loaded, even after eviction", () => {
    const { store, warn } = layoutStore();
    store.dispatch(DocumentActions.loadChunk(3, encode("x")));
    const evicted = store.dispatch(DocumentActions.evictChunk(3));
    expect(store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)))).toBe(evicted);
    expect(warn.mock.calls[0]![0]).toContain(
      "3 chunks make up the file, but chunk 3 has already loaded",
    );
  });

  it("reports missing chunks that have no line count as incomplete", () => {
    const { store } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(planFixedChunks(29, 15)));
    const isComplete = () => query.getLineCountInfo(store.getSnapshot()).isComplete;
    const text = encode(CHUNKS.join(""));
    store.dispatch(DocumentActions.loadChunk(0, text.slice(0, 15)));
    expect(store.getSnapshot().lineIndex.unloadedLineCount).toBe(0);
    expect(isComplete()).toBe(false);
    store.dispatch(DocumentActions.loadChunk(1, text.slice(15)));
    expect(isComplete()).toBe(true);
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
});

describe("planFixedChunks", () => {
  it.each([
    [1, 4, [1]],
    [8, 4, [4, 4]],
    [9, 4, [4, 4, 1]],
  ])("cuts %d bytes into chunks of %d", (totalFileSize, chunkSize, lengths) => {
    expect(planFixedChunks(totalFileSize, chunkSize)).toEqual(
      lengths.map((byteLength, chunkIndex) => ({ chunkIndex, byteLength })),
    );
  });

  it("rejects sizes that are not positive integers", () => {
    for (const size of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => planFixedChunks(size, 4)).toThrow("totalFileSize must be a positive integer");
      expect(() => planFixedChunks(4, size)).toThrow("chunkSize must be a positive integer");
    }
  });
});

describe("checkpoints of a declared layout", () => {
  it("rejects partial declarations without room for the missing chunks", () => {
    const { store } = layoutStore(["a", "b", "c"]);
    store.dispatch(DocumentActions.declareChunkMetadata([{ chunkIndex: 2, byteLength: 1 }]));
    const saved = createCheckpoint(store.getEagerSnapshot());
    const pieceTable = { ...saved.pieceTable, totalFileSize: 2 };
    expect(() => restoreCheckpoint({ ...saved, pieceTable })).toThrow(/missing chunk/);
    store.dispose();
  });

  it("keep the layout, the history and the unloaded line counts", () => {
    const { store } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    store.dispatch(load(0));
    store.dispatch(load(2));
    store.dispatch(DocumentActions.insert(byteOffset(8), "X"));
    const saved = encodeCheckpoint(store.getEagerSnapshot());
    expect(JSON.parse(saved).pieceTable.chunked).toBe(true);
    const { pieceTable } = decodeCheckpoint(saved);
    expect(pieceTable).toMatchObject({ chunked: true, chunkOffsets: [0, 8, 25, 29] });

    const restored = createDocumentStoreFromCheckpoint(JSON.parse(saved), {
      reconcileMode: "none",
    });
    expect(restored.getSnapshot().lineIndex.unloadedLineCount).toBe(2);
    restored.dispatch(load(1));
    restored.dispatch(DocumentActions.undo());
    expect(getValue(restored.getSnapshot().pieceTable)).toBe(CHUNKS.join(""));
  });

  it.each([
    ["nothing", []],
    ["one chunk, without its line count", [{ chunkIndex: 1, byteLength: 17 }]],
  ])("restore a document with %s declared", (_, declared) => {
    const { store } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(declared));
    const saved = JSON.parse(encodeCheckpoint(store.getEagerSnapshot()));
    expect(saved.pieceTable.chunkMetadata).toEqual(declared.map(() => [1, 17]));
    const restored = createDocumentStoreFromCheckpoint(saved, { reconcileMode: "none" });
    expect(restored.getSnapshot().pieceTable).toMatchObject({ chunked: true, chunkOffsets: null });
    restored.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    for (const chunkIndex of [0, 1, 2]) restored.dispatch(load(chunkIndex));
    expect(getValue(restored.getSnapshot().pieceTable)).toBe(CHUNKS.join(""));
  });

  it("do not restore when the lengths add up to more than the file", () => {
    const { store } = layoutStore();
    store.dispatch(DocumentActions.declareChunkMetadata(metadataOf(CHUNKS)));
    store.dispatch(load(0));
    const saved = createCheckpoint(store.getEagerSnapshot());
    const altered = { ...saved, pieceTable: { ...saved.pieceTable, totalFileSize: 28 } };
    expect(() => restoreCheckpoint(altered)).toThrow("declares 29 bytes, above totalFileSize 28");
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
      "adds up to 25 bytes but totalFileSize is 29",
    );
  });

  it("tells ChunkManager the chunk count", async () => {
    const { store } = layoutStore();
    const loader = loaderFor(CHUNKS);
    const manager = createChunkManager(store, loader);
    await manager.ensureLoaded(0);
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

it("cuts the output of getValueStream by bufferSize", () => {
  const { pieceTable } = createDocumentStore({ content: "abcdef" }).getSnapshot();
  const chunks = [...getValueStream(pieceTable, { bufferSize: 4 })];
  expect(chunks.map((chunk) => chunk.byteLength)).toEqual([4, 2]);
  expect(() => getValueStream(pieceTable, { bufferSize: 0 })).toThrow("bufferSize must be");
});
