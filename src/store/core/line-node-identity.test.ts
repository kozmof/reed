/**
 * Test that a line whose content changes always gets a new line node, so data
 * derived from a line can be cached by its node (docs/invariants.md, 2.7).
 */

import { describe, it, expect } from "vitest";
import type { DocumentState, LineIndexNode } from "../../types/state.js";
import type { DocumentAction } from "../../types/actions.js";
import { byteLength, byteOffset } from "../../types/branded.js";
import { createDocumentStore } from "../features/store.js";
import { DocumentActions } from "../features/actions.js";
import { getBytes, isUtf8Boundary } from "./piece-table.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";

const encoder = new TextEncoder();
const CHUNK_SIZE = 8;

/** Each line node of `state` with the bytes of its line, as a Latin-1 string. */
function lineContents(state: DocumentState): Map<LineIndexNode, string> {
  const length = state.pieceTable.totalLength;
  const bytes = getBytes(state.pieceTable, byteOffset(0), byteOffset(length));
  const lines = new Map<LineIndexNode, string>();
  let offset = 0;
  const visit = (node: LineIndexNode | null): void => {
    if (node === null) return;
    visit(node.left);
    lines.set(node, String.fromCharCode(...bytes.slice(offset, offset + node.lineLength)));
    offset += node.lineLength;
    visit(node.right);
  };
  visit(state.lineIndex.root);
  expect(offset).toBe(length);
  return lines;
}

/** Remembers the content of every node seen, and finds nodes whose line changed. */
function createNodeTracker() {
  const seen = new Map<LineIndexNode, string>();
  let reused = 0;
  return {
    /** Record `state`, returning a description of the first violation, or null. */
    record(state: DocumentState): string | null {
      let violation: string | null = null;
      for (const [node, content] of lineContents(state)) {
        const before = seen.get(node);
        if (before === undefined) {
          seen.set(node, content);
          continue;
        }
        reused++;
        if (before !== content) {
          violation ??= `${JSON.stringify(before)} became ${JSON.stringify(content)}`;
        }
      }
      return violation;
    },
    get reused() {
      return reused;
    },
  };
}

// Line breaks of every kind, multibyte text, and breaks and characters that
// chunk boundaries split.
const FILE = "ab\ncd\r\nefg\rhé\n\n日本\r\nklmnop\nq\r\n\r\nrst\nuvwxyz";
const INSERTS = ["x", "yz", "\n", "\r", "\r\n", "é", "p\nq", "🎉"];

function randomAction(
  state: DocumentState,
  rng: () => number,
  chunks: readonly Uint8Array[],
): DocumentAction {
  const { pieceTable } = state;
  const pick = (max: number) => randomInt(rng, 0, max);
  /** A random code-point boundary at or before a random position. */
  const boundary = (max = pieceTable.totalLength) => {
    let at = pick(max);
    while (at > 0 && !isUtf8Boundary(pieceTable, byteOffset(at))) at--;
    return byteOffset(at);
  };
  const text = INSERTS[pick(INSERTS.length - 1)]!;
  const [start, end] = [boundary(), boundary()].sort((a, b) => a - b) as [
    ReturnType<typeof boundary>,
    ReturnType<typeof boundary>,
  ];
  // Keep most ranges short, so the document does not shrink to nothing.
  const near = byteOffset(Math.min(end, start + 4));
  const stop = isUtf8Boundary(pieceTable, near) ? near : start;
  const roll = pick(chunks.length > 0 ? 9 : 7);
  switch (roll) {
    case 0:
    case 1:
      return DocumentActions.insert(start, text);
    case 2:
      return DocumentActions.delete(start, stop);
    case 3:
      return DocumentActions.replace(start, stop, text);
    case 4: {
      // Same length, so only the content of the line changes.
      const length = stop - start;
      return DocumentActions.replace(start, stop, "#".repeat(length));
    }
    case 5:
      return DocumentActions.undo();
    case 6:
      return DocumentActions.redo();
    case 7:
      return DocumentActions.applyRemote([
        { type: "delete", start, length: byteLength(stop - start) },
        { type: "insert", start, text },
      ]);
    default: {
      const chunkIndex = pick(chunks.length - 1);
      return pieceTable.chunkMap.has(chunkIndex)
        ? DocumentActions.evictChunk(chunkIndex, true)
        : DocumentActions.loadChunk(chunkIndex, chunks[chunkIndex]!);
    }
  }
}

describe("line node identity", () => {
  it.each([
    ["a plain document", false],
    ["a chunked document", true],
  ])("never keeps a node whose line changed, in %s", (_, chunked) => {
    const bytes = encoder.encode(FILE);
    const chunks: Uint8Array[] = [];
    if (chunked) {
      for (let i = 0; i < bytes.length; i += CHUNK_SIZE)
        chunks.push(bytes.slice(i, i + CHUNK_SIZE));
    }
    const kinds = new Set<string>();
    let reused = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const rng = makeDeterministicRng(seed * 7919);
      const store = createDocumentStore({
        reconcileMode: "none",
        ...(chunked ? { chunkSize: CHUNK_SIZE, totalFileSize: bytes.length } : { content: FILE }),
      });
      const tracker = createNodeTracker();
      tracker.record(store.getSnapshot());
      for (let step = 0; step < 60; step++) {
        const action = randomAction(store.getSnapshot(), rng, chunks);
        const before = store.getSnapshot();
        if (store.dispatch(action) !== before) kinds.add(action.type);
        const context = `seed ${seed}, step ${step}, ${JSON.stringify(action)}`;
        expect(tracker.record(store.getSnapshot()), context).toBeNull();
        const maintenance = randomInt(rng, 0, 9);
        if (maintenance === 0) store.reconcileNow();
        else if (maintenance === 1) store.setViewport(0, 2);
        else continue;
        expect(tracker.record(store.getSnapshot()), `maintenance after ${context}`).toBeNull();
      }
      reused += tracker.reused;
      store.dispose();
    }
    // The run must exercise every action, and must compare nodes that survived.
    expect([...kinds].sort()).toEqual(
      [
        "APPLY_REMOTE",
        "DELETE",
        ...(chunked ? ["EVICT_CHUNK"] : []),
        "INSERT",
        ...(chunked ? ["LOAD_CHUNK"] : []),
        "REDO",
        "REPLACE",
        "UNDO",
      ].sort(),
    );
    expect(reused).toBeGreaterThan(10_000);
  });

  it("detects a node kept for a line whose content changed", () => {
    const store = createDocumentStore({ content: "ab\ncd\n", reconcileMode: "none" });
    const before = store.getSnapshot();
    const after = store.dispatch(DocumentActions.replace(byteOffset(3), byteOffset(4), "X"));
    const tracker = createNodeTracker();
    expect(tracker.record(before)).toBeNull();
    const stale = { ...after, lineIndex: before.lineIndex };
    expect(tracker.record(stale)).toBe('"cd\\n" became "Xd\\n"');
  });
});
