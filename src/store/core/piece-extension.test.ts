/**
 * Test that typing at one place grows one piece (see `extendPieceBefore`), and
 * where attention ranges end up when it does.
 */

import { describe, it, expect } from "vitest";
import { createPieceTableState } from "./state.js";
import {
  collectPieces,
  getValue,
  pieceTableInsert,
  pieceTableInsertPlaceholder,
} from "./piece-table.js";
import {
  createAttention,
  createPoint,
  deleteWithAttention,
  emptyAttentionLayerState,
  insertWithAttention,
  resolveAttention,
} from "./attention.js";
import { createDocumentStore } from "../features/store.js";
import { DocumentActions } from "../features/actions.js";
import { byteOffset } from "../../types/branded.js";
import type { PieceTableState } from "../../types/state.js";

const insert = (state: PieceTableState, at: number, text: string, key?: number) =>
  pieceTableInsert(state, byteOffset(at), text, key).state;
const lengths = (state: PieceTableState) => collectPieces(state.root).map((piece) => piece.length);
const encode = (text: string) => new TextEncoder().encode(text);

describe("piece extension", () => {
  it("keeps only a few pieces after typing 20,000 characters in the middle", () => {
    const store = createDocumentStore({ content: "before after", reconcileMode: "none" });
    for (let i = 0; i < 20_000; i++) {
      store.dispatch(DocumentActions.insert(byteOffset(6 + i), "x"));
    }
    const { pieceTable } = store.getSnapshot();
    expect(getValue(pieceTable)).toBe("before" + "x".repeat(20_000) + " after");
    expect(lengths(pieceTable)).toEqual([6, 20_000, 6]);
  });

  it("extends a piece at the end of the document, and the first one typed", () => {
    let table = createPieceTableState("");
    for (const char of "héllo") table = insert(table, table.totalLength, char);
    expect(getValue(table)).toBe("héllo");
    expect(lengths(table)).toEqual([6]);
  });

  it("starts a new piece when typing moves, even back to where it was", () => {
    let table = createPieceTableState("ab");
    table = insert(table, 1, "1");
    table = insert(table, 0, "2");
    table = insert(table, 3, "3");
    expect(getValue(table)).toBe("2a13b");
    expect(lengths(table)).toEqual([1, 1, 1, 1, 1]);
  });

  it("never lets a piece cross add-buffer segments", () => {
    let table = createPieceTableState("ab");
    const block = "x".repeat(1000);
    for (let i = 0; i < 200; i++) table = insert(table, 1 + i * 1000, block);
    expect(getValue(table)).toBe("a" + block.repeat(200) + "b");
    const typed = collectPieces(table.root).filter((piece) => piece.bufferType === "add");
    expect(typed.length).toBeGreaterThan(1);
    expect(typed.length).toBeLessThan(6);
    for (const piece of typed) {
      const ranges = [...table.addBuffer.ranges(piece.start, piece.start + piece.length)];
      expect(ranges).toHaveLength(1);
    }
  });

  it("leaves earlier snapshots alone and lets two edits continue from the same one", () => {
    const start = insert(createPieceTableState("ab"), 1, "1");
    const left = insert(start, 2, "L");
    const right = insert(start, 2, "R");
    expect([start, left, right].map(getValue)).toEqual(["a1b", "a1Lb", "a1Rb"]);
    expect(getValue(insert(left, 3, "l"))).toBe("a1Llb");
    expect(getValue(insert(right, 3, "r"))).toBe("a1Rrb");
    expect(getValue(left)).toBe("a1Lb");
  });

  it("does not extend a piece under another placement key", () => {
    const store = createDocumentStore({
      chunked: true,
      totalFileSize: 12,
      reconcileMode: "none",
    });
    store.dispatch(DocumentActions.loadChunk(0, encode("aaaa")));
    store.dispatch(DocumentActions.loadChunk(2, encode("cccc")));
    let table = store.getSnapshot().pieceTable;
    table = insert(table, 4, "x", 0);
    table = insert(table, 5, "y", 0);
    table = insert(table, 6, "z", 1);
    const typed = collectPieces(table.root).filter((piece) => piece.bufferType === "add");
    expect(typed.map((piece) => [piece.length, piece.afterChunk])).toEqual([
      [2, 0],
      [1, 1],
    ]);
  });

  it("does not extend a piece with a placeholder", () => {
    const table = insert(createPieceTableState("ab"), 1, "1");
    const next = pieceTableInsertPlaceholder(table, byteOffset(2), 5, -1);
    expect(lengths(next)).toEqual([1, 1, 5, 1]);
  });
});

describe("attention next to extended pieces", () => {
  it("keeps text typed at the end of a range inside typed text outside it", () => {
    const store = createDocumentStore({ content: "hello world", reconcileMode: "none" });
    store.dispatch(DocumentActions.insert(byteOffset(5), "x"));
    store.dispatch(DocumentActions.insert(byteOffset(6), "x"));
    store.dispatch(DocumentActions.createAttention(byteOffset(0), byteOffset(6)));
    const { attention } = store.getSnapshot();
    const id = [...attention.attentions.keys()][0]!;
    store.dispatch(DocumentActions.insert(byteOffset(6), "x"));
    const after = store.getSnapshot();
    expect(resolveAttention(after.pieceTable.root, after.attention, id)).toEqual({
      startOffset: 0,
      endOffset: 6,
    });
  });

  /**
   * A document as a plain list of pieces. A point is an offset and whether it
   * is anchored to the start of the next piece, which text inserted there
   * pushes along. `add` is where a typed piece starts in the add buffer, or
   * null for original text.
   */
  interface Point {
    at: number;
    next: boolean;
  }
  class Model {
    text: string;
    pieces: { add: number | null; length: number }[];
    addLength = 0;
    ranges: [Point, Point][] = [];

    constructor(text: string) {
      this.text = text;
      this.pieces = [{ add: null, length: text.length }];
    }

    starts(): number[] {
      let at = 0;
      return this.pieces.map(({ length }) => (at += length) - length);
    }

    point(at: number): Point {
      return { at, next: at < this.text.length && this.starts().includes(at) };
    }

    /** Make `at` a piece boundary and return the index of the piece after it. */
    cut(at: number): number {
      const starts = this.starts();
      const index = starts.findIndex((start, i) => at < start + this.pieces[i]!.length);
      if (index < 0) return this.pieces.length;
      const head = at - starts[index]!;
      if (head === 0) return index;
      const { add, length } = this.pieces[index]!;
      this.pieces.splice(
        index,
        1,
        { add, length: head },
        { add: add === null ? null : add + head, length: length - head },
      );
      return index + 1;
    }

    insert(at: number, text: string): void {
      const index = this.cut(at);
      const before = this.pieces[index - 1];
      if (before && before.add !== null && before.add + before.length === this.addLength) {
        before.length += text.length;
      } else {
        this.pieces.splice(index, 0, { add: this.addLength, length: text.length });
      }
      this.addLength += text.length;
      this.text = this.text.slice(0, at) + text + this.text.slice(at);
      for (const point of this.ranges.flat()) {
        if (point.at > at || (point.at === at && point.next)) point.at += text.length;
      }
    }

    delete(start: number, end: number): void {
      // Points on a piece the delete cuts are anchored again. The rest shift.
      const starts = this.starts();
      const isCut = ({ at, next }: Point) => {
        const byte = next ? at : at - 1;
        return this.pieces.some(
          ({ length }, i) =>
            starts[i]! <= byte &&
            byte < starts[i]! + length &&
            starts[i]! < end &&
            starts[i]! + length > start,
        );
      };
      const cut = this.ranges.flat().filter((point) => isCut(point) && point.at >= start);
      const from = this.cut(start);
      this.pieces.splice(from, this.cut(end) - from);
      this.text = this.text.slice(0, start) + this.text.slice(end);
      for (const point of this.ranges.flat()) {
        if (cut.includes(point)) {
          Object.assign(point, this.point(point.at >= end ? point.at - (end - start) : start));
        } else if (point.at >= end) {
          point.at -= end - start;
        }
      }
    }
  }

  it("matches a list of pieces under random typing, deletes, and ranges", () => {
    for (let seed = 1; seed <= 1500; seed++) {
      let s = seed;
      const rng = (n: number) => {
        s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
        return (s >> 8) % n;
      };
      const model = new Model("hello world");
      let table = createPieceTableState(model.text);
      let layer = emptyAttentionLayerState;
      let cursor = 5;
      for (let step = 0; step < 40; step++) {
        const size = model.text.length;
        const kind = rng(10);
        if (kind < 6) {
          // Mostly type on from the cursor, and sometimes move it first.
          if (kind === 5) cursor = rng(size + 1);
          cursor = Math.min(cursor, size);
          const text = "abcdefgh".slice(0, 1 + rng(2));
          model.insert(cursor, text);
          const next = insertWithAttention(table, layer, byteOffset(cursor), text);
          table = next.pieceTableState;
          layer = next.attentionState;
          cursor += text.length;
        } else if (kind < 8) {
          const start = rng(size);
          const end = Math.min(size, start + 1 + rng(4));
          if (end - start === size) continue;
          model.delete(start, end);
          const next = deleteWithAttention(table, layer, byteOffset(start), byteOffset(end));
          table = next.pieceTableState;
          layer = next.attentionState;
          cursor = start;
        } else {
          const [a, b] = [rng(size + 1), rng(size + 1)].sort((x, y) => x - y) as [number, number];
          model.ranges.push([model.point(a), model.point(b)]);
          [layer] = createAttention(
            layer,
            createPoint(table.root, byteOffset(a))!,
            createPoint(table.root, byteOffset(b))!,
          );
        }
        const what = `seed ${seed}, step ${step}`;
        if (getValue(table) !== model.text) expect(getValue(table), what).toBe(model.text);
        const pieces = model.pieces.map((piece) => piece.length);
        if (lengths(table).join() !== pieces.join()) expect(lengths(table), what).toEqual(pieces);
        const actual = [...layer.attentions.keys()].map((id) => {
          const range = resolveAttention(table.root, layer, id)!;
          return [range.startOffset, range.endOffset];
        });
        const expected = model.ranges.map(([from, to]) => [from.at, to.at]);
        if (actual.join() !== expected.join()) expect(actual, what).toEqual(expected);
      }
    }
  }, 30_000);
});
