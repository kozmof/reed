/**
 * Test that the store warns when it refuses a chunk load, and stays silent for
 * a load that had nothing to do.
 */

import { describe, it, expect, vi } from "vitest";
import { createDocumentStore, createDocumentStoreWithEvents, withTransaction } from "./store.js";
import { DocumentActions } from "./actions.js";
import { createCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import { getValue } from "../core/piece-table.js";
import { ignoreChunkSizeNotice } from "../../../test-utils/logger.js";

const encode = (text: string) => new TextEncoder().encode(text);

function chunkedStore(create: typeof createDocumentStore = createDocumentStore) {
  const warn = vi.fn();
  const store = create({
    chunkSize: 8,
    totalFileSize: 20,
    reconcileMode: "none",
    logger: { warn: ignoreChunkSizeNotice(warn) },
  });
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
          "the declared file geometry (chunkSize=8, totalFileSize=20).",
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
    store.dispatch(
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 8, lineCount: 0 }]),
    );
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

describe("short chunks without declared metadata", () => {
  it("load, and the checkpoint holding them restores", () => {
    const { store, warn } = chunkedStore();
    store.dispatch(DocumentActions.loadChunk(0, encode("abc")));
    expect(warn).not.toHaveBeenCalled();
    const checkpoint = createCheckpoint(store.getEagerSnapshot());
    const restored = restoreCheckpoint(checkpoint);
    expect(getValue(restored.pieceTable)).toBe("abc");
  });

  it.each([
    ["longer than chunkSize", 0, "123456789"],
    ["past the end of the file", 2, "12345"],
  ])("are refused by loading and by restore alike when %s", (_, chunkIndex, text) => {
    const { store, warn } = chunkedStore();
    store.dispatch(DocumentActions.loadChunk(chunkIndex, encode(text)));
    expect(warn).toHaveBeenCalledTimes(1);

    const { store: source } = chunkedStore();
    source.dispatch(DocumentActions.loadChunk(chunkIndex, encode("abc")));
    const saved = createCheckpoint(source.getEagerSnapshot());
    const altered = {
      ...saved,
      pieceTable: { ...saved.pieceTable, chunks: [[chunkIndex, btoa(text)]] },
    };
    expect(() => restoreCheckpoint(altered)).toThrow(
      "incompatible with the declared file geometry",
    );
  });
});
