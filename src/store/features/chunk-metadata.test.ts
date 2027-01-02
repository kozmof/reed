/**
 * Tests for DECLARE_CHUNK_METADATA and line-index side-cache (issue #009, Part 3).
 * Verifies that pre-declared chunk metadata allows getLineCountFromIndex to return
 * the total expected line count before chunks are loaded, and that the side-cache
 * stays in sync across load/evict cycles.
 */

import type { ChunkMetadata, DocumentState } from "../../types/state.js";
import { describe, it, expect } from "vitest";
import { documentReducer } from "./reducer.js";
import { DocumentActions } from "./actions.js";
import { createInitialState } from "../core/state.js";
import { getLineCountFromIndex } from "../core/line-index.js";
import { byteOffset } from "../../types/branded.js";
import { textEncoder } from "../core/encoding.js";

describe("DECLARE_CHUNK_METADATA", () => {
  it("is a no-op in non-chunked mode (chunked === false)", () => {
    const state = createInitialState({ content: "hello" });
    const next = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 100, lineCount: 10 }]),
    );
    expect(next).toBe(state);
  });

  it("does not increment state.revision", () => {
    const state = createInitialState({ chunked: true });
    const revisionBefore = state.revision;
    const next = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 64, lineCount: 5 }]),
    );
    expect(next.revision).toBe(revisionBefore);
  });

  it("stores metadata in pieceTable.chunkMetadata", () => {
    const state = createInitialState({ chunked: true });
    const next = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([
        { chunkIndex: 0, byteLength: 64, lineCount: 5 },
        { chunkIndex: 1, byteLength: 32, lineCount: 3 },
      ]),
    );
    expect(next.pieceTable.chunkMetadata.get(0)).toEqual({
      chunkIndex: 0,
      byteLength: 64,
      lineCount: 5,
    });
    expect(next.pieceTable.chunkMetadata.get(1)).toEqual({
      chunkIndex: 1,
      byteLength: 32,
      lineCount: 3,
    });
  });

  it("adds unloaded line counts to the line index side-cache", () => {
    const state = createInitialState({ chunked: true });
    const next = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 64, lineCount: 10 }]),
    );
    expect(next.lineIndex.unloadedLineCountsByChunk.get(0)).toBe(10);
    expect(next.lineIndex.unloadedLineCount).toBe(10);
  });

  it("getLineCountFromIndex includes unloaded chunk line counts", () => {
    const state = createInitialState({ chunked: true });
    // Empty chunked store has 1 line (the sentinel).
    expect(getLineCountFromIndex(state.lineIndex)).toBe(1);

    const next = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([
        { chunkIndex: 0, byteLength: 64, lineCount: 10 },
        { chunkIndex: 1, byteLength: 32, lineCount: 5 },
      ]),
    );
    // 1 (sentinel) + 10 + 5 = 16
    expect(getLineCountFromIndex(next.lineIndex)).toBe(16);
    expect(next.lineIndex.unloadedLineCount).toBe(15);
  });

  it("records a loaded chunk's line count only in the metadata until eviction", () => {
    const state0 = createInitialState({ chunked: true });
    // Load chunk 0 first
    const bytes = textEncoder.encode("line1\nline2\nline3\n");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));

    const entry = { chunkIndex: 0, byteLength: bytes.length, lineCount: 3 };
    const state2 = documentReducer(state1, DocumentActions.declareChunkMetadata([entry]));
    expect(state2.pieceTable.chunkMetadata.get(0)).toEqual(entry);
    expect(state2.lineIndex.unloadedLineCountsByChunk.has(0)).toBe(false);
    const evicted = documentReducer(state2, DocumentActions.evictChunk(0));
    expect(evicted.lineIndex.unloadedLineCount).toBe(3);
  });

  it("removing unloaded count on LOAD_CHUNK", () => {
    const state0 = createInitialState({ chunked: true });
    const state1 = documentReducer(
      state0,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 10, lineCount: 5 }]),
    );
    // Side-cache has the entry before loading
    expect(state1.lineIndex.unloadedLineCountsByChunk.has(0)).toBe(true);

    const bytes = textEncoder.encode("a\nb\nc\nd\ne\n");
    const state2 = documentReducer(state1, DocumentActions.loadChunk(0, bytes));
    // Side-cache entry must be removed after LOAD_CHUNK
    expect(state2.lineIndex.unloadedLineCountsByChunk.has(0)).toBe(false);
    expect(state2.lineIndex.unloadedLineCount).toBe(0);
    // Real line count from the tree
    expect(getLineCountFromIndex(state2.lineIndex)).toBeGreaterThanOrEqual(5);
  });

  it("restores unloaded count on EVICT_CHUNK when metadata is known", () => {
    const state0 = createInitialState({ chunked: true });
    // Declare metadata, then load, then evict
    const state1 = documentReducer(
      state0,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 10, lineCount: 5 }]),
    );
    const bytes = textEncoder.encode("a\nb\nc\nd\ne\n");
    const state2 = documentReducer(state1, DocumentActions.loadChunk(0, bytes));
    const state3 = documentReducer(state2, DocumentActions.evictChunk(0));

    // After eviction the side-cache should be restored
    expect(state3.lineIndex.unloadedLineCountsByChunk.get(0)).toBe(5);
    expect(state3.lineIndex.unloadedLineCount).toBe(5);
    // getLineCountFromIndex should include the restored count
    expect(getLineCountFromIndex(state3.lineIndex)).toBeGreaterThanOrEqual(5);
  });

  it("does NOT restore unloaded count on EVICT_CHUNK when no metadata was declared", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("a\nb\nc\n");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const state2 = documentReducer(state1, DocumentActions.evictChunk(0));

    // No metadata was declared, so side-cache stays empty
    expect(state2.lineIndex.unloadedLineCountsByChunk.has(0)).toBe(false);
  });

  it("ignores invalid metadata instead of corrupting the line count", () => {
    const state = createInitialState({ chunked: true });
    const next = documentReducer(state, {
      type: "DECLARE_CHUNK_METADATA",
      metadata: [{ chunkIndex: 0, byteLength: 64, lineCount: -2 }],
    });

    expect(next).toBe(state);
    expect(getLineCountFromIndex(next.lineIndex)).toBe(1);
  });

  it("is a no-op when metadata array is empty", () => {
    const state = createInitialState({ chunked: true });
    const next = documentReducer(state, DocumentActions.declareChunkMetadata([]));
    expect(next).toBe(state);
  });

  it("accepts a chunk without a line count, and a later one that adds it", () => {
    const state0 = createInitialState({ chunked: true });
    const declare = (state: DocumentState, entry: ChunkMetadata) =>
      documentReducer(state, DocumentActions.declareChunkMetadata([entry]));
    const state1 = declare(state0, { chunkIndex: 0, byteLength: 8 });
    expect(state1.lineIndex.unloadedLineCount).toBe(0);
    const state2 = declare(state1, { chunkIndex: 0, byteLength: 8, lineCount: 2 });
    expect(state2.lineIndex.unloadedLineCount).toBe(2);
    // Neither the same count nor a missing one changes it again.
    expect(declare(state2, { chunkIndex: 0, byteLength: 8, lineCount: 2 })).toBe(state2);
    expect(declare(state2, { chunkIndex: 0, byteLength: 8 })).toBe(state2);
  });

  it("counts lines declared for a resident chunk only once it is evicted", () => {
    let state = createInitialState({ chunked: true });
    state = documentReducer(state, DocumentActions.loadChunk(0, textEncoder.encode("aaa\nbbb\n")));
    const wrong = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 9, lineCount: 2 }]),
    );
    expect(wrong).toBe(state);
    state = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 8, lineCount: 2 }]),
    );
    expect(state.lineIndex.unloadedLineCount).toBe(0);
    state = documentReducer(state, DocumentActions.evictChunk(0));
    expect(state.lineIndex.unloadedLineCount).toBe(2);
  });

  it("rejects lengths that add up to more than the file", () => {
    const state = createInitialState({ chunked: true, totalFileSize: 10 });
    const next = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([
        { chunkIndex: 1, byteLength: 8, lineCount: 1 },
        { chunkIndex: 2, byteLength: 3, lineCount: 1 },
      ]),
    );
    expect(next).toBe(state);
  });

  it("rejects conflicting redeclarations and treats identical ones as no-ops", () => {
    const state0 = createInitialState({ chunked: true });
    const declaration = { chunkIndex: 0, byteLength: 64, lineCount: 5 };
    const state1 = documentReducer(state0, DocumentActions.declareChunkMetadata([declaration]));
    const identical = documentReducer(state1, DocumentActions.declareChunkMetadata([declaration]));
    const conflicting = documentReducer(
      state1,
      DocumentActions.declareChunkMetadata([{ ...declaration, lineCount: 999 }]),
    );
    expect(identical).toBe(state1);
    expect(conflicting).toBe(state1);
    expect(conflicting.lineIndex.unloadedLineCount).toBe(5);
  });

  it("rejects conflicting duplicate indexes atomically", () => {
    const state = createInitialState({ chunked: true });
    const next = documentReducer(
      state,
      DocumentActions.declareChunkMetadata([
        { chunkIndex: 0, byteLength: 64, lineCount: 5 },
        { chunkIndex: 0, byteLength: 64, lineCount: 6 },
      ]),
    );
    expect(next).toBe(state);
    expect(next.pieceTable.chunkMetadata.size).toBe(0);
  });
});

describe("DocumentStoreConfig.totalFileSize", () => {
  it("defaults to 0 when not provided", () => {
    const state = createInitialState({ chunked: true });
    expect(state.pieceTable.totalFileSize).toBe(0);
  });

  it("stores provided totalFileSize in pieceTable", () => {
    const state = createInitialState({ chunked: true, totalFileSize: 1024 });
    expect(state.pieceTable.totalFileSize).toBe(1024);
  });

  it("is ignored when content is provided (non-chunked mode)", () => {
    const state = createInitialState({ content: "hello", totalFileSize: 9999 });
    // Content mode is not chunked, so totalFileSize is 0.
    expect(state.pieceTable.totalFileSize).toBe(0);
  });
});

describe("LOAD_CHUNK integrity", () => {
  it("rejects a chunk whose length exceeds the known totalFileSize", () => {
    // Reject an eight-byte chunk for a declared four-byte file because
    // doing so reports totalLength: 8 and corrupts every backing-file offset.
    const state0 = createInitialState({ chunked: true, totalFileSize: 4 });
    const state1 = documentReducer(
      state0,
      DocumentActions.loadChunk(0, textEncoder.encode("aaaabbbb")),
    );
    expect(state1).toBe(state0);
    expect(state1.pieceTable.totalLength).toBe(0);
    expect(state1.pieceTable.chunkMap.has(0)).toBe(false);
  });

  it("rejects a chunk longer than the file", () => {
    const state0 = createInitialState({ chunked: true, totalFileSize: 7 });
    const state1 = documentReducer(
      state0,
      DocumentActions.loadChunk(0, textEncoder.encode("aaaabbbb")),
    );
    expect(state1).toBe(state0);
  });

  it("rejects a chunk whose length contradicts its declared byteLength", () => {
    const state0 = createInitialState({ chunked: true });
    const state1 = documentReducer(
      state0,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 4, lineCount: 1 }]),
    );
    const state2 = documentReducer(
      state1,
      DocumentActions.loadChunk(0, textEncoder.encode("aaaabbbb")),
    );
    expect(state2).toBe(state1);
    expect(state2.pieceTable.chunkMap.has(0)).toBe(false);
  });

  it("accepts a final chunk shorter than the others within totalFileSize", () => {
    // chunk 0 has 8 bytes, chunk 1 is the short final chunk (2 bytes).
    const state0 = createInitialState({ chunked: true, totalFileSize: 10 });
    const state1 = documentReducer(
      state0,
      DocumentActions.loadChunk(0, textEncoder.encode("aaaabbbb")),
    );
    expect(state1.pieceTable.totalLength).toBe(8);
    const state2 = documentReducer(state1, DocumentActions.loadChunk(1, textEncoder.encode("cc")));
    expect(state2.pieceTable.totalLength).toBe(10);
    expect(state2.pieceTable.chunkMap.has(1)).toBe(true);
  });

  it("refuses to evict a chunk that owns an attention anchor", () => {
    let state = createInitialState({ chunked: true });
    state = documentReducer(
      state,
      DocumentActions.loadChunk(0, textEncoder.encode("chunk text\n")),
    );
    state = documentReducer(state, DocumentActions.createAttention(byteOffset(0), byteOffset(5)));

    const beforeEviction = state;
    const afterEviction = documentReducer(state, DocumentActions.evictChunk(0));
    expect(afterEviction).toBe(beforeEviction);
    expect(afterEviction.pieceTable.chunkMap.has(0)).toBe(true);
    expect(afterEviction.attention.attentions.size).toBe(1);
  });
});
