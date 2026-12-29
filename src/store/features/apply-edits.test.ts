/**
 * Test `APPLY_EDITS` against the same edits dispatched one at a time, from the
 * last to the first, in one history group. Both must leave the same document,
 * lines, attention, selection, and history, before and after undo and redo.
 */

import { describe, it, expect } from "vitest";
import {
  assertLineIndexInvariants,
  assertLineIndexRedBlackProperties,
  assertPieceTableInvariants,
} from "../../../test-utils/invariants.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";
import { validateAction, type TextEdit } from "../../types/actions.js";
import { byteOffset } from "../../types/branded.js";
import { pstackToArray, type DocumentState } from "../../types/state.js";
import type { ReconcilableDocumentStore } from "../../types/store.js";
import { resolveAllAttentions } from "../core/attention.js";
import { contentDecoder } from "../core/encoding.js";
import { getLineStartOffset } from "../core/line-index-query.js";
import { rebuildLineIndex } from "../core/line-index.js";
import { getBytes, getValue, isUtf8Boundary } from "../core/piece-table.js";
import { deserializeAction, DocumentActions, serializeAction } from "./actions.js";
import { applyEdits } from "./apply-edits.js";
import { createDocumentStore, withTransaction } from "./store.js";

type Store = ReconcilableDocumentStore;
type Rng = () => number;

const edit = (start: number, end: number, text: string): TextEdit => ({
  start: byteOffset(start),
  end: byteOffset(end),
  text,
});

/** The edits as separate actions, last first, in one history group. */
function applyOneByOne(store: Store, edits: readonly TextEdit[]): void {
  withTransaction(
    store,
    () => {
      for (const { start, end, text } of [...edits].reverse()) {
        if (start === end && text === "") continue;
        store.dispatch(
          start === end
            ? DocumentActions.insert(start, text)
            : text === ""
              ? DocumentActions.delete(start, end)
              : DocumentActions.replace(start, end, text),
        );
      }
    },
    { groupHistory: true },
  );
}

/** The whole text, with a leading U+FEFF that `getValue` would drop. */
const textOf = ({ pieceTable }: DocumentState): string =>
  contentDecoder.decode(getBytes(pieceTable, byteOffset(0), byteOffset(pieceTable.totalLength)));

/** What a reader can see of a state, apart from how its trees are shaped. */
function describeState(state: DocumentState) {
  const { pieceTable, lineIndex, history, selection, metadata } = state;
  const lines: number[] = [];
  for (let line = 0; line < lineIndex.lineCount; line++) {
    lines.push(getLineStartOffset(lineIndex.root, line));
  }
  const keys: [number, number][] = [];
  (function visit(node: typeof pieceTable.root): void {
    if (node === null) return;
    visit(node.left);
    const key =
      node.bufferType === "add"
        ? node.afterChunk
        : node.bufferType === "chunk"
          ? 1e6 + node.chunkIndex
          : -2;
    const last = keys[keys.length - 1];
    if (last !== undefined && last[0] === key) last[1] += node.length;
    else keys.push([key, node.length]);
    visit(node.right);
  })(pieceTable.root);
  const entries: unknown[] = [];
  for (const stack of [history.undoStack, history.redoStack]) {
    for (const entry of pstackToArray(stack)) {
      const { changes, selectionBefore, selectionAfter, grouped } = entry;
      entries.push({ changes: [...changes], selectionBefore, selectionAfter, grouped });
    }
    entries.push("end");
  }
  return {
    text: textOf(state),
    lines,
    keys,
    entries,
    selection,
    dirty: metadata.isDirty,
    attention: [...resolveAllAttentions(pieceTable.root, state.attention)],
  };
}

function checkTrees(state: DocumentState): void {
  assertPieceTableInvariants(state.pieceTable, "batch", true);
  assertLineIndexInvariants(state.lineIndex.root);
  assertLineIndexRedBlackProperties(state.lineIndex.root);
  const rebuilt = rebuildLineIndex(textOf(state));
  expect(state.lineIndex.lineCount).toBe(rebuilt.lineCount);
  for (let line = 0; line < rebuilt.lineCount; line++) {
    expect(getLineStartOffset(state.lineIndex.root, line)).toBe(
      getLineStartOffset(rebuilt.root, line),
    );
  }
  expect(state.lineIndex.root?.subtreeCharLength).toBe(rebuilt.root?.subtreeCharLength);
}

/** Each line node of a reconciled state holds the offset its tree gives it. */
function checkCachedOffsets(state: DocumentState): void {
  checkTrees(state);
  let offset = 0;
  (function visit(node: typeof state.lineIndex.root): void {
    if (node === null) return;
    visit(node.left);
    expect(node.documentOffset).toBe(offset);
    offset += node.lineLength;
    visit(node.right);
  })(state.lineIndex.root);
}

const FRAGMENTS = ["a", "é", "😀", "\n", "\r\n", "\r", "xy\nz", "", "\uFEFF", "longer text"];
const IN_LINE = FRAGMENTS.filter((fragment) => !/[\r\n]/.test(fragment));
const pick = <T>(rng: Rng, items: readonly T[]): T => items[randomInt(rng, 0, items.length - 1)]!;

function randomText(rng: Rng, parts: number, fragments = FRAGMENTS): string {
  let text = "";
  for (let i = 0; i < parts; i++) text += pick(rng, fragments);
  return text;
}

/** A random character boundary of `state` in the `within` bytes from `from`. */
function randomBoundary(rng: Rng, state: DocumentState, from: number, within = Infinity): number {
  let offset = randomInt(rng, from, Math.min(from + within, state.pieceTable.totalLength));
  while (!isUtf8Boundary(state.pieceTable, byteOffset(offset))) offset++;
  return offset;
}

function randomEdits(rng: Rng, state: DocumentState, count: number): TextEdit[] {
  const total = state.pieceTable.totalLength;
  const cuts = Array.from({ length: count * 2 }, () => randomBoundary(rng, state, 0));
  cuts.sort((a, b) => a - b);
  const edits: TextEdit[] = [];
  for (let i = 0; i < count; i++) {
    const start = cuts[i * 2]!;
    const end = rng() < 0.4 ? start : Math.min(total, cuts[i * 2 + 1]!);
    edits.push(edit(start, end, rng() < 0.25 ? "" : randomText(rng, randomInt(rng, 1, 3))));
  }
  return edits;
}

/** Edits inside lines, with bytes between them, as a table operation makes. */
function editsInLines(rng: Rng, state: DocumentState, count: number): TextEdit[] {
  const edits: TextEdit[] = [];
  let from = 0;
  while (edits.length < count && from <= state.pieceTable.totalLength) {
    const start = randomBoundary(rng, state, from, 6);
    let end = rng() < 0.4 ? start : randomBoundary(rng, state, start, 9);
    const bytes = getBytes(state.pieceTable, byteOffset(start), byteOffset(end));
    if (bytes.some((byte) => byte === 10 || byte === 13)) end = start;
    const text = rng() < 0.25 ? "" : randomText(rng, randomInt(rng, 1, 3), IN_LINE);
    edits.push(edit(start, end, text));
    from = end + 1;
  }
  return edits;
}

/** Whether the last batch went in with one pass, which appends its text in order. */
function tookOnePass(before: DocumentState, after: DocumentState, edits: readonly TextEdit[]) {
  const from = before.pieceTable.addBuffer.length;
  const { addBuffer } = after.pieceTable;
  const forward = edits.map(({ text }) => text).join("");
  const backward = edits
    .map(({ text }) => text)
    .reverse()
    .join("");
  const appended = contentDecoder.decode(addBuffer.rawSubarray(from, addBuffer.length));
  return forward !== backward && appended === forward;
}

describe("APPLY_EDITS", () => {
  let onePass = 0;

  /** Prepare two equal stores, then compare them after every step. */
  function compare(seed: number, create: (rng: Rng) => Store): void {
    // Vary these apart, so no condition of the one-pass path hides another.
    const inLines = seed % 3 !== 0;
    const attentions = seed % 4 === 0 ? 4 : 0;
    const reconciles = seed % 2 === 1;
    const prepare = () => {
      const rng = makeDeterministicRng(seed);
      const store = create(rng);
      const state = store.getSnapshot();
      for (let i = 0; i < attentions; i++) {
        const start = randomBoundary(rng, state, 0);
        store.dispatch(
          DocumentActions.createAttention(
            byteOffset(start),
            byteOffset(randomBoundary(rng, state, start)),
          ),
        );
      }
      const ranges = [0, 1].map(() => ({
        anchor: byteOffset(randomBoundary(rng, state, 0)),
        head: byteOffset(randomBoundary(rng, state, 0)),
      }));
      store.dispatch(DocumentActions.setSelection([ranges[0]!, ranges[1]!]));
      return { store, rng };
    };
    const { store: batch, rng } = prepare();
    const { store: single } = prepare();
    const same = () => {
      checkTrees(batch.getSnapshot());
      expect(describeState(batch.getSnapshot())).toEqual(describeState(single.getSnapshot()));
    };
    for (let round = 0; round < 3; round++) {
      const before = batch.getSnapshot();
      const edits = inLines
        ? editsInLines(rng, before, randomInt(rng, 6, 24))
        : randomEdits(rng, before, randomInt(rng, 1, 16));
      applyEdits(batch, edits);
      applyOneByOne(single, edits);
      same();
      const after = batch.getSnapshot();
      if (reconciles) {
        checkCachedOffsets(batch.reconcileNow());
        single.reconcileNow();
      }
      if (tookOnePass(before, after, edits)) onePass++;
      if (after !== before) expect(after.revision).toBe(before.revision + 1);
    }
    for (const action of ["undo", "undo", "undo", "redo", "redo", "redo"] as const) {
      batch.dispatch(DocumentActions[action]());
      single.dispatch(DocumentActions[action]());
      same();
    }
    checkCachedOffsets(batch.reconcileNow());
  }

  it.each(Array.from({ length: 60 }, (_, i) => i + 1))(
    "matches single edits in a whole document (seed %i)",
    (seed) => {
      compare(seed, (rng) => {
        const store = createDocumentStore({
          content: randomText(rng, 40),
          reconcileMode: "none",
          normalizeInsertedLineEndings: seed % 3 === 0,
        });
        // Break the original piece up, so edits meet piece boundaries too.
        for (let i = 0; i < 6; i++) {
          const at = byteOffset(randomBoundary(rng, store.getSnapshot(), 0));
          store.dispatch(DocumentActions.insert(at, randomText(rng, 2)));
        }
        store.dispatch(DocumentActions.historyClear());
        return store;
      });
    },
  );

  it.each(Array.from({ length: 60 }, (_, i) => i + 1))(
    "matches single edits across loaded and unloaded chunks (seed %i)",
    (seed) => {
      compare(seed, (rng) => {
        const chunks = Array.from({ length: 6 }, () =>
          new TextEncoder().encode(`${randomText(rng, randomInt(rng, 1, 8))}.`),
        );
        const store = createDocumentStore({
          chunked: true,
          totalFileSize: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
          reconcileMode: "none",
        });
        store.dispatch(
          DocumentActions.declareChunkMetadata(
            chunks.map((data, chunkIndex) => ({
              chunkIndex,
              byteLength: data.length,
              lineCount: data.filter((byte) => byte === 10).length,
            })),
          ),
        );
        for (const [chunkIndex, data] of chunks.entries()) {
          if (rng() < 0.7) store.dispatch(DocumentActions.loadChunk(chunkIndex, data));
          const at = byteOffset(randomBoundary(rng, store.getSnapshot(), 0));
          if (rng() < 0.4) store.dispatch(DocumentActions.insert(at, randomText(rng, 2)));
        }
        store.dispatch(DocumentActions.historyClear());
        return store;
      });
    },
  );

  it.each([
    ["delete line breaks", (at: number) => [edit(at + 2, at + 3, "")]],
    ["touch at the caret", (at: number) => [edit(at, at + 1, "XY"), edit(at + 1, at + 1, "Z")]],
  ])("matches single edits when many edits %s", (_, editsAt) => {
    const stores = [0, 1].map(() => {
      const store = createDocumentStore({ content: "ab\n".repeat(10), reconcileMode: "none" });
      const caret = { anchor: byteOffset(13), head: byteOffset(13) };
      store.dispatch(DocumentActions.setSelection([caret]));
      return store;
    });
    const edits = Array.from({ length: 10 }, (_, line) => editsAt(line * 3)).flat();
    applyEdits(stores[0]!, edits);
    applyOneByOne(stores[1]!, edits);
    checkTrees(stores[0]!.getSnapshot());
    expect(describeState(stores[0]!.getSnapshot())).toEqual(
      describeState(stores[1]!.getSnapshot()),
    );
  });

  it("takes one pass in many of the cases above", () => {
    expect(onePass).toBeGreaterThan(40);
  });

  it("survives serialization", () => {
    const action = DocumentActions.applyEdits([edit(0, 1, "é"), edit(2, 2, "\n")], 5);
    expect(deserializeAction(serializeAction(action))).toEqual(action);
    expect(validateAction(action)).toEqual({ valid: true, errors: [] });
  });

  it.each([
    ["no edits array", { edits: undefined }],
    ["an edit that is not an object", { edits: [null] }],
    ["a missing text", { edits: [{ start: 0, end: 1 }] }],
    ["a negative offset", { edits: [{ start: -1, end: 1, text: "" }] }],
    ["overlapping edits", { edits: [edit(0, 2, ""), edit(1, 3, "")] }],
    ["an invalid timestamp", { edits: [], timestamp: Number.NaN }],
  ])("is invalid with %s", (_, fields) => {
    const { valid, errors } = validateAction({ type: "APPLY_EDITS", ...fields });
    expect([valid, errors.length]).toEqual([false, 1]);
  });

  it("does not let typing right after it join its entry", () => {
    const store = createDocumentStore({ content: "abc", undoGroupTimeout: 1000 });
    store.dispatch(DocumentActions.applyEdits([edit(3, 3, "d")], 10));
    store.dispatch({ ...DocumentActions.insert(byteOffset(4), "e"), timestamp: 11 });
    store.dispatch(DocumentActions.applyEdits([edit(5, 5, "f")], 12));
    store.dispatch(DocumentActions.undo());
    expect(getValue(store.getSnapshot().pieceTable)).toBe("abcde");
    store.dispatch(DocumentActions.undo());
    expect(getValue(store.getSnapshot().pieceTable)).toBe("abcd");
  });
});
