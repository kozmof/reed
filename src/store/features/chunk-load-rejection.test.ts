/**
 * Test that the store warns when it refuses a chunk load, and stays silent for
 * a load that had nothing to do.
 */

import { describe, it, expect, vi } from "vitest";
import { createDocumentStore, createDocumentStoreWithEvents, withTransaction } from "./store.js";
import { DocumentActions } from "./actions.js";
import { createCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import { getValue } from "../core/piece-table.js";
import { planFixedChunks } from "../core/chunk-layout.js";

const encode = (text: string) => new TextEncoder().encode(text);

/** A store for a 20-byte file, in chunks of 8, 8 and 4 bytes when `declared`. */
function chunkedStore(create: typeof createDocumentStore = createDocumentStore, declared = true) {
  const warn = vi.fn();
  const store = create({
    chunked: true,
    totalFileSize: 20,
    reconcileMode: "none",
    logger: { warn },
  });
  if (declared) store.dispatch(DocumentActions.declareChunkMetadata(planFixedChunks(20, 8)));
  return { store, warn };
}

describe("rejected chunk loads", () => {
  it.each([
    ["a store", createDocumentStore],
    ["a store with events", createDocumentStoreWithEvents],
  ])("warns once in %s and leaves the state unchanged", (_, create) => {
    const { store, warn } = chunkedStore(create);
    const before = store.getSnapshot();
    expect(store.dispatch(DocumentActions.loadChunk(2, encode("12345")))).toBe(before);
    expect(warn.mock.calls).toEqual([
      [
        "[Reed] LOAD_CHUNK was rejected and loaded nothing: chunk 2 has 5 bytes, which violates " +
          "the declared file geometry (declared chunks=3, declared byteLength=4, totalFileSize=20).",
      ],
    ]);
  });

  it("names the chunk that made a batch fail, past chunks already loaded and repeats", () => {
    const { store, warn } = chunkedStore();
    store.dispatch(DocumentActions.loadChunk(0, encode("aaaaaaaa")));
    const before = store.getSnapshot();
    store.dispatch(
      DocumentActions.loadChunks([
        { chunkIndex: 0, data: encode("resident, so ignored") },
        { chunkIndex: 1, data: encode("bbbbbbbb") },
        { chunkIndex: 1, data: encode("a repeat, so ignored") },
        { chunkIndex: 2, data: new Uint8Array(0) },
      ]),
    );
    expect(store.getSnapshot()).toBe(before);
    expect(warn.mock.calls).toEqual([
      ["[Reed] LOAD_CHUNKS was rejected and loaded nothing: chunk 2 is empty."],
    ]);
  });

  it("gives the declared length when the bytes contradict it", () => {
    const { store, warn } = chunkedStore();
    store.dispatch(DocumentActions.loadChunk(0, encode("abc")));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("declared byteLength=8");
  });

  it("warns when the store is not in chunked mode", () => {
    const warn = vi.fn();
    const store = createDocumentStore({ content: "abc", logger: { warn } });
    store.dispatch(DocumentActions.loadChunk(0, encode("abc")));
    expect(warn.mock.calls).toEqual([
      ["[Reed] LOAD_CHUNK was rejected and loaded nothing: the store is not in chunked mode."],
    ]);
  });

  it("does not warn for a load that succeeds or has nothing to load", () => {
    const { store, warn } = chunkedStore();
    store.dispatch(DocumentActions.loadChunk(0, encode("aaaaaaaa")));
    store.dispatch(DocumentActions.loadChunk(0, encode("aaaaaaaa")));
    store.dispatch(DocumentActions.loadChunks([]));
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns inside a transaction that is rolled back", () => {
    const { store, warn } = chunkedStore();
    expect(() =>
      withTransaction(store, () => {
        store.dispatch(DocumentActions.loadChunk(2, encode("12345")));
        expect(warn).toHaveBeenCalledTimes(1);
        throw new Error("roll back");
      }),
    ).toThrow("roll back");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("reports a throw from the logger instead of failing the dispatch", () => {
    const error = vi.fn();
    const store = createDocumentStore({
      content: "abc",
      logger: {
        warn() {
          throw new Error("broken logger");
        },
        error,
      },
    });
    expect(() => store.dispatch(DocumentActions.loadChunk(0, encode("abc")))).not.toThrow();
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("chunks without declared metadata", () => {
  it("load, and the checkpoint holding them restores", () => {
    const { store, warn } = chunkedStore(createDocumentStore, false);
    store.dispatch(DocumentActions.loadChunk(0, encode("abc")));
    expect(warn).not.toHaveBeenCalled();
    const checkpoint = createCheckpoint(store.getEagerSnapshot());
    const restored = restoreCheckpoint(checkpoint);
    expect(getValue(restored.pieceTable)).toBe("abc");
  });

  it("are refused by loading and by restore alike when longer than the file", () => {
    const text = "x".repeat(21);
    const { store, warn } = chunkedStore(createDocumentStore, false);
    store.dispatch(DocumentActions.loadChunk(0, encode(text)));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("(totalFileSize=20)");

    store.dispatch(DocumentActions.loadChunk(0, encode("abc")));
    const saved = createCheckpoint(store.getEagerSnapshot());
    const altered = {
      ...saved,
      pieceTable: { ...saved.pieceTable, chunks: [[0, btoa(text)]] },
    };
    expect(() => restoreCheckpoint(altered)).toThrow(
      "incompatible with the declared file geometry",
    );
  });
});
