/**
 * Test the conversion between resident lines and lines of the whole file,
 * against the file rebuilt in full and numbered by brute force.
 */

import { describe, it, expect } from "vitest";
import { query } from "../../api/query.js";
import type { DocumentState, DocumentStoreConfig } from "../../types/state.js";
import { byteOffset } from "../../types/branded.js";
import { DocumentActions } from "../features/actions.js";
import { createDocumentStore } from "../features/store.js";
import { pieceKey } from "./chunk-anchor.js";
import { inOrderPieces } from "./piece-table-stream.js";
import { getValue } from "./piece-table.js";

const encode = (text: string) => new TextEncoder().encode(text);
const breaksIn = (text: string) => text.split("\n").length - 1;

function layoutStore(chunks: readonly string[], config: Pick<DocumentStoreConfig, "table"> = {}) {
  const store = createDocumentStore({
    ...config,
    chunked: true,
    totalFileSize: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
    reconcileMode: "none",
  });
  store.dispatch(
    DocumentActions.declareChunkMetadata(
      chunks.map((text, chunkIndex) => ({
        chunkIndex,
        byteLength: text.length,
        lineCount: breaksIn(text),
      })),
      config.table && 1,
    ),
  );
  return {
    store,
    load: (...indices: number[]) =>
      store.dispatch(
        DocumentActions.loadChunks(
          indices.map((chunkIndex) => ({ chunkIndex, data: encode(chunks[chunkIndex]!) })),
        ),
      ),
  };
}

/** Start offsets of the lines of `text`, LF-terminated, the last one possibly empty. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

/** Compare every conversion for `state` with the file rebuilt from all its chunks. */
function checkAgainstWholeFile(state: DocumentState, chunks: readonly string[]): string {
  const { pieceTable } = state;
  const resident = getValue(pieceTable);
  // Place each missing chunk before the first piece keyed at or above it.
  let file = "";
  const inFile: number[] = [];
  let nextChunk = 0;
  const placeThrough = (key: number) => {
    for (; nextChunk <= key; nextChunk++) {
      if (!pieceTable.chunkMap.has(nextChunk)) file += chunks[nextChunk]!;
    }
  };
  for (const { piece, docOffset } of inOrderPieces(pieceTable.root)) {
    placeThrough(pieceKey(piece));
    for (let i = 0; i < piece.length; i++) {
      inFile.push(file.length);
      file += resident[docOffset + i]!;
    }
  }
  placeThrough(chunks.length - 1);

  const fileStarts = lineStarts(file);
  const fileLineAt = (offset: number) => fileStarts.filter((start) => start <= offset).length - 1;
  const residentStarts = lineStarts(resident);
  const firstResidentLine = new Map<number, { line: number; complete: boolean }>();

  residentStarts.forEach((start, line) => {
    const end = residentStarts[line + 1] ?? resident.length;
    // An empty last line sits just after the text before it.
    const from = end > start ? inFile[start]! : start > 0 ? inFile[start - 1]! + 1 : 0;
    const to = end > start ? inFile[end - 1]! + 1 : from;
    const gapBefore = from !== (start > 0 ? inFile[start - 1]! + 1 : 0);
    const gapInside = to - from !== end - start;
    const closed =
      (end > start && resident[end - 1] === "\n") || to === (inFile[end] ?? file.length);
    // Every chunk of a table holds whole rows.
    const isRow = state.table !== undefined && end > start;
    const complete = isRow || (!gapBefore && !gapInside && closed);
    const startLine = fileLineAt(from);
    const endLine = end > start ? fileLineAt(to - 1) : startLine;
    expect(query.toFileLine(state, line)).toEqual({ startLine, endLine, complete });
    if (complete) {
      expect(resident.slice(start, end)).toBe(
        file.slice(fileStarts[startLine], fileStarts[startLine + 1] ?? file.length),
      );
    }
    if (end === start && complete) firstResidentLine.set(startLine, { line, complete });
    for (let i = start; i < end; i++) {
      const fileLine = fileLineAt(inFile[i]!);
      if (!firstResidentLine.has(fileLine)) firstResidentLine.set(fileLine, { line, complete });
    }
  });
  expect(query.toFileLine(state, residentStarts.length)).toBeNull();
  for (let fileLine = 0; fileLine <= fileStarts.length; fileLine++) {
    expect(query.toResidentLine(state, fileLine)).toEqual(firstResidentLine.get(fileLine) ?? null);
  }
  return file;
}

describe("file-wide lines", () => {
  it("reports a resident line joined across an unloaded chunk", () => {
    const { store, load } = layoutStore(["aaaa\nbb", "bb\ncccc", "\ndddd\n"]);
    const state = load(0, 2);
    expect(getValue(state.pieceTable)).toBe("aaaa\nbb\ndddd\n");
    expect(query.toFileLine(state, 0)).toEqual({ startLine: 0, endLine: 0, complete: true });
    expect(query.toFileLine(state, 1)).toEqual({ startLine: 1, endLine: 2, complete: false });
    expect(query.toFileLine(state, 2)).toEqual({ startLine: 3, endLine: 3, complete: true });
    expect(query.toFileLine(state, 3)).toEqual({ startLine: 4, endLine: 4, complete: true });
    expect(query.toResidentLine(state, 1)).toEqual({ line: 1, complete: false });
    expect(query.toResidentLine(state, 2)).toEqual({ line: 1, complete: false });
    expect(query.toResidentLine(state, 3)).toEqual({ line: 2, complete: true });
    store.dispose();
  });

  it("gives null for a file line that lies wholly in an unloaded chunk", () => {
    const { store, load } = layoutStore(["a\nb", "1\n2\n3\n4", "c\nd"]);
    const state = load(0, 2);
    expect(query.toFileLine(state, 1)).toEqual({ startLine: 1, endLine: 4, complete: false });
    expect([0, 1, 2, 3, 4, 5, 6].map((line) => query.toResidentLine(state, line)?.line)).toEqual([
      0,
      1,
      undefined,
      undefined,
      1,
      2,
      undefined,
    ]);
    store.dispose();
  });

  it("does not call a line complete when the missing chunk before it may hold its start", () => {
    const { store, load } = layoutStore(["a\n", "b\n"]);
    const state = load(1);
    expect(query.toFileLine(state, 0)).toEqual({ startLine: 1, endLine: 1, complete: false });
    expect(query.toFileLine(load(0), 1)).toEqual({ startLine: 1, endLine: 1, complete: true });
    store.dispose();
  });

  it("needs the byte after a CR, which may be half of a CRLF pair", () => {
    const { store, load } = layoutStore(["a\r", "b\n"]);
    expect(query.toFileLine(load(0), 0)?.complete).toBe(false);
    expect(query.toFileLine(load(1), 0)?.complete).toBe(true);
    store.dispose();
  });

  it("gives null after an unloaded chunk with no declared line count", () => {
    const store = createDocumentStore({ chunked: true, reconcileMode: "none" });
    store.dispatch(DocumentActions.loadChunk(0, encode("a\n")));
    const state = store.dispatch(DocumentActions.loadChunk(2, encode("c\n")));
    expect(query.toFileLine(state, 0)).toEqual({ startLine: 0, endLine: 0, complete: true });
    expect(query.toFileLine(state, 1)).toBeNull();
    expect(query.toResidentLine(state, 1)).toBeNull();
    // The size of the file is unknown, so its last line is not known to end here.
    const loaded = store.dispatch(DocumentActions.loadChunk(1, encode("bb")));
    expect(query.toFileLine(loaded, 1)).toEqual({ startLine: 1, endLine: 1, complete: true });
    expect(query.toFileLine(loaded, 2)).toEqual({ startLine: 2, endLine: 2, complete: false });
    expect(query.toResidentLine(loaded, 2)).toBeNull();
    store.dispose();
  });

  it("is the identity on a document that is not chunked", () => {
    const store = createDocumentStore({ content: "a\nb" });
    const state = store.getSnapshot();
    expect(query.toFileLine(state, 1)).toEqual({ startLine: 1, endLine: 1, complete: true });
    expect(query.toResidentLine(state, 1)).toEqual({ line: 1, complete: true });
    for (const line of [-1, 2, 0.5, NaN]) {
      expect(query.toFileLine(state, line)).toBeNull();
      expect(query.toResidentLine(state, line)).toBeNull();
    }
    store.dispose();
  });

  it("tells rows of a table from the empty line after them", () => {
    const chunks = ["a\nb\n", "c\nd\n", "e\n"];
    const { store, load } = layoutStore(chunks, { table: {} });
    const rowsLoaded = () =>
      [0, 1, 2, 3, 4].map((row) => query.toResidentLine(store.getSnapshot(), row)?.line);
    expect(query.toResidentLine(store.getSnapshot(), 0)).toBeNull();
    checkAgainstWholeFile(load(0), chunks);
    expect(rowsLoaded()).toEqual([0, 1, undefined, undefined, undefined]);
    checkAgainstWholeFile(load(2), chunks);
    expect(rowsLoaded()).toEqual([0, 1, undefined, undefined, 2]);
    expect(query.toFileLine(store.getSnapshot(), 2)?.complete).toBe(true);
    checkAgainstWholeFile(load(1), chunks);
    store.dispatch(DocumentActions.evictChunk(2));
    checkAgainstWholeFile(store.getSnapshot(), chunks);
    expect(rowsLoaded()).toEqual([0, 1, 2, 3, undefined]);
    store.dispose();
  });

  it("matches the whole file through random loads, evictions and edits", () => {
    let seed = 0x5eed;
    const random = (below: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * below);
    };
    const text = (max: number) =>
      Array.from({ length: random(max + 1) }, () => (random(3) === 0 ? "\n" : "abc"[random(3)]!));
    let evictions = 0;
    for (let run = 0; run < 150; run++) {
      const chunks = Array.from({ length: 1 + random(7) }, () => ["x", ...text(6)].join(""));
      // Let some chunks start or end with a line break.
      for (let i = 0; i < chunks.length; i++) {
        if (random(3) === 0) chunks[i] = `\n${chunks[i]!.slice(1)}`;
        if (random(3) === 0) chunks[i] += "\n";
      }
      const { store, load } = layoutStore(chunks);
      for (let step = 0; step < 20; step++) {
        const before = store.getSnapshot();
        const chunkIndex = random(chunks.length);
        const at = random(before.pieceTable.totalLength + 1);
        switch (random(7)) {
          case 0:
          case 1:
            load(chunkIndex);
            break;
          case 2:
          case 5:
          case 6:
            store.dispatch(DocumentActions.evictChunk(chunkIndex, true));
            if (store.getSnapshot() !== before) evictions++;
            break;
          case 3:
            store.dispatch(DocumentActions.insert(byteOffset(at), text(3).join("")));
            break;
          case 4:
            store.dispatch(
              DocumentActions.delete(
                byteOffset(at),
                byteOffset(Math.min(at + random(4), before.pieceTable.totalLength)),
              ),
            );
        }
        const file = checkAgainstWholeFile(store.getSnapshot(), chunks);
        if (step === 19) {
          // The rebuilt file is what the store shows once every chunk is loaded.
          const missing = chunks
            .map((_, i) => i)
            .filter((i) => !store.getSnapshot().pieceTable.chunkMap.has(i));
          expect(getValue(load(...missing).pieceTable)).toBe(file);
        }
      }
      store.dispose();
    }
    expect(evictions).toBeGreaterThan(100);
  });
});
