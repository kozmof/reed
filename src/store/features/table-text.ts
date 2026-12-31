/** Apply byte edits to table rows and keep attention endpoints on the same cells. */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import {
  attentionEndsTouched,
  keyOfPointAt,
  placeAttentionEnds,
  type AttentionEnds,
  type PlacedEnds,
} from "../core/attention.js";
import { partitionPoint } from "../core/binary-search.js";
import { LF, US } from "../core/cell-format.js";
import { asFittedKey, byteKey } from "../core/chunk-anchor.js";
import { decodedCharLength } from "../core/decoded-metrics.js";
import { chunksLoadedBetween } from "../core/file-lines.js";
import { findLineAtPosition } from "../core/line-index-query.js";
import { changeLineLengthsLazy, type LineLengthChange } from "../core/line-index.js";
import {
  getBytes,
  getRawByte,
  pieceTableApplyEdits,
  type PieceTableEdit,
} from "../core/piece-table.js";
import { withState } from "../core/state.js";
import { lineStart } from "../core/table-state.js";
import { applyUntrackedEdit } from "./edit.js";

export const NO_BYTES = new Uint8Array(0);

/** Replaces [start, end) with `bytes`. Offsets refer to the text before all edits. */
export interface CellTextEdit {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
  readonly key: number;
  readonly part: EditedPart;
}

/** What moving attentions needs to know of a `CellTextEdit`. */
type EditExtent = Omit<CellTextEdit, "bytes"> & { readonly bytes: { readonly length: number } };

/**
 * What an edit replaces: the text of one cell, whole rows, or cells that come or go
 * with the delimiter on the side of the column that stays. That column is after them
 * for `"cells-before"` and in front of them for `"cells-after"`.
 */
type EditedPart = "cell" | "rows" | "cells-before" | "cells-after";

/** What is only known once the text is in place. */
type GapSides = Pick<PlacedEnds, "startAtGap" | "endAtGap" | "holdsGap">;

/**
 * Where the ends of an attention go. An end can leave its row for the cell on the other
 * side of the row break next to it. Its offset is then still on this side of the break.
 */
interface MovedEnds extends Omit<PlacedEnds, keyof GapSides> {
  readonly startLeavesRow: boolean;
  readonly endLeavesRow: boolean;
}

/**
 * Where the ends of an attention go that are in [start, end] of an edit. Each stays
 * with the cell it was in, so an attention does not take in rows and columns that come
 * next to it.
 *
 * Between two cells it can be either's. The start of a range goes with the text after
 * it, and the end with the text before it, except that an end next to an empty cell is
 * in that cell. An end in cells that go away moves to the cells that stay, which can be
 * those of the row after the start or before the end.
 *
 * Where a chunk is missing, an end also stays on its side of the gap.
 *
 * `start` and `end` are null when they are not in the edit.
 */
function placeEnds(
  state: DocumentState,
  { start: from, end: to, bytes, key, part }: EditExtent,
  start: number | null,
  end: number | null,
  { startKey, endKey }: Pick<AttentionEnds, "startKey" | "endKey">,
): Omit<MovedEnds, keyof GapSides | "id" | "startKey" | "endKey"> {
  const { pieceTable } = state;
  const after = from + bytes.length;
  const isRemoval = from < to;
  const isBreak = (offset: number, ...breaks: number[]) =>
    offset < 0 || breaks.includes(getRawByte(pieceTable, byteOffset(offset)));
  const atRowStart = isBreak(from - 1, LF);
  const isRange = start !== end || !chunksLoadedBetween(state, startKey, endKey);
  const isEmptyCell = () => isBreak(from - 1, US, LF) && isBreak(from, US, LF);

  let newStart = start === null ? null : after;
  const startStays = start === from && isEmptyCell();
  if (
    (part === "cell" && start === from) ||
    (part === "cells-after" && start !== null && (!isRange || startStays)) ||
    // The edit is behind a gap that the start is in front of.
    (start === from && !chunksLoadedBetween(state, startKey, key))
  ) {
    newStart = from;
  }
  const startLeavesRow =
    part === "cells-after" && isRemoval && start !== null && end === null && !startStays;

  let newEnd = end === null ? null : from;
  if (end !== null && !isRange) {
    // An attention on an empty cell takes in the text that the cell gets.
    newEnd = part === "cell" && from === to ? after : newStart;
  } else if (end !== null && part === "cell") {
    if (isRemoval ? end === to : !atRowStart) newEnd = after;
  } else if (end !== null && part === "cells-before" && !atRowStart) {
    // The delimiter in front of the cells that go stays, and is in no cell.
    if (from < end && end < to) newEnd = from - 1;
    else if (from === to && isEmptyCell()) newEnd = after;
  }
  // The edit is in front of a gap that the end is behind.
  if (end === to && !chunksLoadedBetween(state, key, endKey)) newEnd = after;

  // The end of whole rows, with their last LF, is not in a cell.
  const endLeavesRow =
    atRowStart &&
    start === null &&
    end !== null &&
    end > from &&
    (part === "cells-before" ? end < to : part === "rows" && !isBreak(end - 1, LF));

  if (start !== null && end !== null && start <= end && newEnd! < newStart!) {
    newStart = newEnd = from;
  }
  // A missing chunk can load in front of a row. An end that is still in the row, or that
  // meets the start, stays with it as the start does.
  const isEmpty = start !== null && end !== null && newStart === newEnd;
  const staysInCell = part === "cell" && end !== null && end > from && newEnd === from;
  return {
    start: newStart,
    end: newEnd,
    startFollows: atRowStart,
    endFollows: atRowStart && (isEmpty || staysInCell),
    startLeavesRow,
    endLeavesRow,
  };
}

/**
 * Take the ends that leave their row across the row break, and tie each to the text on
 * its side of a gap. `next` has the new text.
 *
 * An end can only be tied to text that is there. When none is left on its side, or a
 * chunk is missing on both sides of a row that went, it ends up on the other side of a
 * gap.
 */
function leaveRows(next: DocumentState, ends: MovedEnds): PlacedEnds {
  const { pieceTable } = next;
  const { root, totalLength } = pieceTable;
  const { id, startKey, endKey, startLeavesRow } = ends;
  const isGap = (from: number, to: number) => !chunksLoadedBetween(next, from, to);
  const isGapAt = (offset: number | null): offset is number =>
    pieceTable.chunked &&
    offset !== null &&
    offset > 0 &&
    offset < totalLength &&
    isGap(byteKey(root, offset - 1), byteKey(root, offset));
  // Rows of a chunk that is missing in front of the end are in the attention.
  const endLeavesRow =
    ends.endLeavesRow &&
    !(ends.end! > 0 && pieceTable.chunked && isGap(byteKey(root, ends.end! - 1), endKey));
  const start = startLeavesRow ? ends.start! + 1 : ends.start;
  const end = endLeavesRow ? ends.end! - 1 : ends.end;
  const isRowStart = (offset: number) =>
    offset === 0 || getRawByte(pieceTable, byteOffset(offset - 1)) === LF;
  // An end that no edit touched can be where the other one is now. Its key is not in
  // `ends`, but that of the piece it is on.
  const { attentions } = next.attention;
  const startSide = start === null ? keyOfPointAt(root, attentions.get(id)!.start, end) : startKey;
  const endSide = end === null ? keyOfPointAt(root, attentions.get(id)!.end, start) : endKey;
  const meet = start === null || end === null || start === end;
  const holdsGap = meet && startSide !== null && endSide !== null && isGap(startSide, endSide);
  if (
    (startLeavesRow || endLeavesRow) &&
    !holdsGap &&
    start !== null &&
    end !== null &&
    start >= end
  ) {
    // Only row breaks are left between the ends.
    const at = startLeavesRow ? start - 1 : end;
    const follows = isRowStart(at);
    return {
      id,
      start: at,
      end: at,
      startKey,
      endKey,
      startFollows: follows,
      endFollows: follows,
      startAtGap: false,
      endAtGap: false,
      holdsGap,
    };
  }
  const startAtGap = isGapAt(start);
  const endAtGap = isGapAt(end);
  return {
    id,
    startKey,
    endKey,
    holdsGap,
    // Rows of a missing chunk come after the start and before the end.
    start,
    startAtGap,
    startFollows: startAtGap
      ? !isGap(startKey, byteKey(root, start))
      : startLeavesRow || ends.startFollows,
    end,
    endAtGap,
    endFollows: endAtGap
      ? isGap(byteKey(root, end - 1), endKey)
      : endLeavesRow
        ? isRowStart(end!)
        : ends.endFollows,
  };
}

/** Item `i` is how far the edits before edit `i` move what follows them. */
function shiftsOf(edits: readonly EditExtent[]): readonly number[] {
  const shifts = [0];
  for (const { start, end, bytes } of edits) {
    shifts.push(shifts.at(-1)! + bytes.length - (end - start));
  }
  return shifts;
}

/**
 * Where `ends` go when `edits`, in ascending order, change the text of `state`. The
 * result is that of making the edits one at a time from the last to the first, but
 * an end that leaves its row does so only when all of them are made.
 *
 * `edits` can leave out those that no end is in. `shiftAt` tells how far the text at an
 * offset moves by everything before it, given how many of `edits` start before it.
 */
function moveEnds(
  state: DocumentState,
  edits: readonly EditExtent[],
  ends: readonly AttentionEnds[],
  shiftAt: (offset: number, count: number) => number,
): readonly MovedEnds[] {
  const editsUpTo = (offset: number) =>
    partitionPoint(edits.length, (i) => edits[i]!.start <= offset);
  return ends.map((ends) => {
    let { start, end } = ends;
    let startFollows = false;
    let endFollows = false;
    let startLeavesRow = false;
    let endLeavesRow = false;
    // How many edits are still to move each end.
    let startEdits = start === null ? 0 : editsUpTo(start);
    let endEdits = end === null ? 0 : editsUpTo(end);
    /** The last edit still to move the end at `offset`, or -1 when it is in none of them. */
    const editAt = (offset: number | null, count: number) =>
      offset !== null && count > 0 && edits[count - 1]!.end >= offset ? count - 1 : -1;
    // An end that leaves the text of an edit can be in the one before it.
    for (;;) {
      const startEdit = editAt(start, startEdits);
      const endEdit = editAt(end, endEdits);
      const i = Math.max(startEdit, endEdit);
      if (i < 0) break;
      const movesStart = startEdit === i;
      const movesEnd = endEdit === i;
      const placed = placeEnds(
        state,
        edits[i]!,
        movesStart ? start : null,
        movesEnd ? end : null,
        ends,
      );
      // Nothing is left between ends that are in one edit, so neither leaves its row.
      const isBetween = movesStart && movesEnd;
      if (movesStart) {
        ({ start, startFollows } = placed);
        startLeavesRow = placed.startLeavesRow || (startLeavesRow && !isBetween);
        startEdits = i;
      }
      if (movesEnd) {
        ({ end, endFollows } = placed);
        endLeavesRow = placed.endLeavesRow || (endLeavesRow && !isBetween);
        endEdits = i;
      }
    }
    return {
      ...ends,
      start: start === null ? null : start + shiftAt(ends.start!, startEdits),
      end: end === null ? null : end + shiftAt(ends.end!, endEdits),
      startFollows,
      endFollows,
      startLeavesRow,
      endLeavesRow,
    };
  });
}

/** `next`, which `edits` made of `state`, with the attentions of `state` on their cells. */
export function withAttentionsMoved(
  state: DocumentState,
  next: DocumentState,
  edits: readonly EditExtent[],
): DocumentState {
  const ends = attentionEndsTouched(state.attention, state.pieceTable.root, edits);
  if (ends.length === 0) return next;
  const shifts = shiftsOf(edits);
  return withEndsPlaced(
    next,
    moveEnds(state, edits, ends, (_, count) => shifts[count]!),
  );
}

function withEndsPlaced<S extends DocumentState>(state: S, moved: readonly MovedEnds[]): S {
  const placed = moved.map((ends) => leaveRows(state, ends));
  const attention = placeAttentionEnds(state.attention, state.pieceTable.root, placed);
  return attention === state.attention ? state : (withState(state, { attention }) as S);
}

/**
 * `edits` of whole rows, in ascending order, with those that touch as one. Rows next to
 * each other go or come together, however many edits they take. Edits on both sides of a
 * missing chunk stay apart, as an end between them stays on its side.
 */
export function joinTouching(
  state: DocumentState,
  edits: readonly CellTextEdit[],
): readonly EditExtent[] {
  const joined: EditExtent[] = [];
  for (const edit of edits) {
    const last = joined.at(-1);
    if (last?.end === edit.start && chunksLoadedBetween(state, last.key, edit.key)) {
      const length = last.bytes.length + edit.bytes.length;
      joined[joined.length - 1] = { ...last, end: edit.end, bytes: { length } };
    } else joined.push(edit);
  }
  return joined;
}

/**
 * Replace [start, end) with `bytes`, which can hold whole rows. The caller moves the
 * attentions.
 */
export function spliceText(
  state: DocumentState,
  { start, end, bytes, key }: CellTextEdit,
): DocumentState {
  const position = byteOffset(start);
  // The lines are read again from the bytes, so no text is needed.
  const deleted = { deleteEnd: byteOffset(end), deletedText: "", deletedTextInexact: true };
  const inserted = {
    insertText: "",
    insertBytes: bytes,
    placement: { kind: "fitted" as const, key: asFittedKey(key) },
  };
  return applyUntrackedEdit(
    state,
    start === end
      ? { kind: "insert", position, ...inserted }
      : bytes.length === 0
        ? { kind: "delete", position, ...deleted }
        : { kind: "replace", position, ...deleted, ...inserted },
    state.revision + 1,
  );
}

/**
 * Apply `edits`, in ascending order, none of which adds or removes a line break. The
 * caller moves the attentions.
 */
export function editCells(state: DocumentState, edits: readonly CellTextEdit[]): DocumentState {
  const { pieceTable, lineIndex } = state;
  if (edits.length === 0) return state;
  const inserted = new Uint8Array(edits.reduce((sum, { bytes }) => sum + bytes.length, 0));
  const tableEdits: PieceTableEdit[] = [];
  const lineChanges: LineLengthChange[] = [];
  let at = 0;
  for (const { start, end, bytes, key } of edits) {
    inserted.set(bytes, at);
    at += bytes.length;
    const removed =
      end > start ? getBytes(pieceTable, byteOffset(start), byteOffset(end)) : NO_BYTES;
    tableEdits.push({ start, end, length: bytes.length, key: asFittedKey(key) });
    lineChanges.push({
      position: start,
      byteDelta: bytes.length - removed.length,
      charDelta: decodedCharLength(bytes) - decodedCharLength(removed),
    });
  }
  return withState(state, {
    pieceTable: pieceTableApplyEdits(pieceTable, tableEdits, inserted),
    lineIndex: changeLineLengthsLazy(lineIndex, lineChanges),
  });
}

/**
 * The attentions of a document whose columns change, and the edits of the rows that
 * their ends are in. No line breaks come or go, so an end moves by as much as the start
 * of its row does, and by the edits before it in the row.
 */
export class RowMarks {
  readonly #state: DocumentState;
  readonly #ends: readonly AttentionEnds[];
  /** The lines that ends are in, in ascending order. */
  readonly #lines: readonly number[];
  readonly #edits: CellTextEdit[] = [];
  /** How many of the edits are in earlier lines, for each of the lines with edits. */
  readonly #firstEdit = new Map<number, number>();
  readonly #isMarked: ReadonlySet<number>;

  constructor(state: DocumentState) {
    const { attention, pieceTable } = state;
    this.#state = state;
    this.#ends = attentionEndsTouched(attention, pieceTable.root, [
      { start: 0, end: pieceTable.totalLength },
    ]);
    const lines = new Set<number>();
    for (const { start, end } of this.#ends) {
      if (start !== null) lines.add(this.#lineAt(start));
      if (end !== null) lines.add(this.#lineAt(end));
    }
    this.#lines = [...lines].sort((a, b) => a - b);
    this.#isMarked = lines;
  }

  #lineAt(offset: number): number {
    const { lineIndex } = this.#state;
    return (
      findLineAtPosition(lineIndex.root, byteOffset(offset))?.lineNumber ?? lineIndex.lineCount - 1
    );
  }

  /** The lines of [from, to) that ends are in. */
  linesIn(from: number, to: number): readonly number[] {
    const before = (line: number) =>
      partitionPoint(this.#lines.length, (i) => this.#lines[i]! < line);
    return this.#lines.slice(before(from), before(to));
  }

  /** Add an edit of `line`. Edits come in the order of the text. */
  add(line: number, edit: CellTextEdit): void {
    if (!this.#isMarked.has(line)) return;
    if (!this.#firstEdit.has(line)) this.#firstEdit.set(line, this.#edits.length);
    this.#edits.push(edit);
  }

  /** `next`, which has the new columns, with the ends on their cells. */
  place<S extends DocumentState>(next: S): S {
    if (this.#ends.length === 0) return next;
    const shifts = shiftsOf(this.#edits);
    const placed = moveEnds(this.#state, this.#edits, this.#ends, (offset, count) => {
      const line = this.#lineAt(offset);
      const inRow = shifts[count]! - shifts[this.#firstEdit.get(line) ?? count]!;
      return lineStart(next, line) - lineStart(this.#state, line) + inRow;
    });
    return withEndsPlaced(next, placed);
  }
}
