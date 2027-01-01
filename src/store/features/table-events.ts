/** Describes what an action did to a table, for the events of a store. */

import { byteOffset, type ByteOffset } from "../../types/branded.js";
import { isTextEditAction, type DocumentAction, type RemoteChange } from "../../types/actions.js";
import type { DocumentState, HistoryChange, HistoryEntry } from "../../types/state.js";
import type { NonEmptyReadonlyArray } from "../../types/utils.js";
import type {
  CellEditChange,
  CellPosition,
  RowRange,
  TableChange,
  TableEdit,
} from "../../types/table.js";
import { normalizeCellText } from "../core/cell-format.js";
import { getCellText, rowOfTable } from "../core/cell-index.js";
import { utf8ByteLength } from "../core/encoding.js";
import { avlHeight, avlPut, type AvlNode } from "../core/persistent-avl.js";
import { columnNumber } from "../core/row-rebuild.js";
import {
  blockOfRow,
  firstLineOfBlock,
  isResident,
  isVisible,
  lineOfRow,
  lineStart,
  rowsOfBlock,
  tableOf,
} from "../core/table-state.js";
import { validateRange } from "./edit.js";
import { residentOffset } from "./history-anchor.js";
import { isTextChange, removedLength } from "./history-entry.js";
import { replayTableEntry } from "./table-history.js";
import { cellPositionAt } from "./table-selection.js";

/**
 * The edit of the cell that holds [from, to), or null when it changes nothing. Offsets
 * outside the document count as its ends, as they do for the reducer.
 */
function cellEdit(
  state: DocumentState,
  from: number,
  to: number,
  text: string,
): CellEditChange | null {
  const { start, end, valid } = validateRange(from, to, state.pieceTable.totalLength);
  const changes = valid && (start < end || text.length > 0);
  const at = changes ? cellPositionAt(state, start) : null;
  return at === null ? null : editAt(at, at.offset, end - start, text);
}

function editAt(at: CellPosition, start: number, removed: number, text: string): CellEditChange {
  return Object.freeze({
    type: "cell-edit",
    row: at.row,
    column: at.column,
    start,
    end: start + removed,
    text: normalizeCellText(text),
  });
}

/** Original cell start -> change in its byte length since the start of the batch. */
interface CellDelta extends AvlNode<number, number, CellDelta> {
  readonly sum: number;
}

function deltaNode(
  key: number,
  value: number,
  left: CellDelta | null,
  right: CellDelta | null,
): CellDelta {
  return {
    key,
    value,
    left,
    right,
    height: avlHeight(left, right),
    sum: (left?.sum ?? 0) + value + (right?.sum ?? 0),
  };
}

/**
 * Remote edits cannot move a delimiter to another cell. Find the last edited
 * cell starting at or before each live position, accounting for length changes
 * in earlier cells. This only needs the original snapshot and O(log m) work
 * per change for m edited cells, in addition to the original cell lookup.
 */
function remoteCellEdits(
  state: DocumentState,
  changes: readonly RemoteChange[],
): readonly CellEditChange[] {
  let root: CellDelta | null = null;
  let length = state.pieceTable.totalLength;
  const edits: CellEditChange[] = [];
  for (const [index, change] of changes.entries()) {
    const text = change.type === "insert" ? change.text : "";
    const to = change.type === "delete" ? change.start + change.length : change.start;
    const { start, end, valid } = validateRange(change.start, to, length);
    if (!valid || (start === end && !text)) continue;

    let shift = 0;
    let last: CellDelta | null = null;
    let node: CellDelta | null = root;
    while (node !== null) {
      const before = shift + (node.left?.sum ?? 0);
      if (start < node.key + before) {
        node = node.left;
      } else {
        last = node;
        shift = before + node.value;
        node = node.right;
      }
    }
    // Measure back from the end of the cell. Newly inserted bytes may
    // extend past its original width, so stop at its original start.
    const original = Math.max(last?.key ?? 0, start - shift);
    const at = cellPositionAt(state, original)!;
    const key = original - at.offset;
    const previous: number = last?.key === key ? last.value : 0;
    const offset = start - (key + shift - previous);
    edits.push(editAt(at, offset, end - start, text));
    if (index + 1 === changes.length) break;
    const delta = utf8ByteLength(text) - (end - start);
    length += delta;
    root = avlPut<number, number, CellDelta>(deltaNode, root, key, previous + delta);
  }
  return Object.freeze(edits);
}

/** What `change`, undone (-1) or redone (1) in `state`, does to the table. */
function historyChange(
  state: DocumentState,
  change: HistoryChange,
  direction: 1 | -1,
): TableChange | null {
  if (change.type === "operation") {
    return Object.freeze({ type: "revert", target: change.id, reverted: direction < 0 });
  }
  if (change.type === "cell-set") {
    const { row, column, before, after } = change;
    const value = direction < 0 ? before : after;
    return Object.freeze({ type: "cell-set", row, column, value });
  }
  const start = residentOffset(state.pieceTable, change);
  const text =
    direction > 0
      ? change.type === "delete"
        ? ""
        : change.text
      : change.type === "insert"
        ? ""
        : change.type === "delete"
          ? change.text
          : change.oldText;
  return cellEdit(state, start, start + removedLength(change, direction), text);
}

/** The entry that an undo (-1) or redo (1) applied, or null when it applied none. */
function replayedEntry(
  prevState: DocumentState,
  nextState: DocumentState,
  direction: 1 | -1,
): HistoryEntry | null {
  const stack = direction < 0 ? "redoStack" : "undoStack";
  const entry = nextState.history[stack]?.top ?? null;
  return entry === prevState.history[stack]?.top ? null : entry;
}

/** Whether `action`, which led from one state to the other, changed the table. */
export function changesTable(
  action: DocumentAction,
  prevState: DocumentState,
  nextState: DocumentState,
): boolean {
  if (nextState.table === undefined) return false;
  switch (action.type) {
    case "UNDO":
      return replayedEntry(prevState, nextState, -1) !== null;
    case "REDO":
      return replayedEntry(prevState, nextState, 1) !== null;
    default:
      return (
        isTextEditAction(action) ||
        action.type === "APPLY_TABLE_CHANGES" ||
        action.type === "APPLY_REMOTE"
      );
  }
}

/**
 * What `action` changed in the table between two states. Each change applies to the
 * table that those before it left. Empty for an action that changes no table text or
 * record, such as a chunk load.
 */
export function tableChanges(
  action: DocumentAction,
  prevState: DocumentState,
  nextState: DocumentState,
): readonly TableChange[] {
  const changes: (TableChange | null)[] = [];
  switch (action.type) {
    case "APPLY_TABLE_CHANGES":
      return action.changes;
    case "INSERT":
      changes.push(cellEdit(prevState, action.start, action.start, action.text));
      break;
    case "DELETE":
      changes.push(cellEdit(prevState, action.start, action.end, ""));
      break;
    case "REPLACE":
      changes.push(cellEdit(prevState, action.start, action.end, action.text));
      break;
    case "APPLY_EDITS":
      // Offsets are those before every edit, which hold when the last edit goes first.
      for (let i = action.edits.length - 1; i >= 0; i--) {
        const { start, end, text } = action.edits[i]!;
        changes.push(cellEdit(prevState, start, end, text));
      }
      break;
    case "APPLY_REMOTE":
      return remoteCellEdits(prevState, action.changes);
    case "UNDO":
    case "REDO": {
      const direction = action.type === "UNDO" ? -1 : 1;
      const entry = replayedEntry(prevState, nextState, direction);
      if (entry === null) break;
      const pending = direction > 0 ? entry.changes : [...entry.changes].reverse();
      // Only text has positions, which are in the text that the changes before it left.
      const replay = pending.length > 1 && pending.some(isTextChange);
      let state = prevState;
      for (const change of pending) {
        changes.push(historyChange(state, change, direction));
        if (replay) {
          const only: NonEmptyReadonlyArray<HistoryChange> = [change];
          state = replayTableEntry(state, { ...entry, changes: only }, direction).state;
        }
      }
      break;
    }
  }
  return Object.freeze(changes.filter((change) => change !== null));
}

/**
 * Where `rows` are in the text of `state`, hidden ones as empty ranges. The ranges can
 * overlap. Reads each block once, however many of its rows are asked for.
 */
function* rangesOfRows(
  state: DocumentState,
  rows: readonly RowRange[],
): Generator<readonly [number, number]> {
  const table = tableOf(state);
  // By block, and by where the rows come from.
  const wanted = new Map<number, Map<string | number, RowRange[]>>();
  for (const range of rows) {
    const block = blockOfRow(state, range.first)!;
    const [source] = range.first;
    const bySource = wanted.get(block) ?? new Map<string | number, RowRange[]>();
    wanted.set(block, bySource);
    const ranges = bySource.get(source);
    if (ranges === undefined) bySource.set(source, [range]);
    else ranges.push(range);
  }
  for (const [block, bySource] of wanted) {
    for (const ranges of bySource.values()) ranges.sort((a, b) => a.first[1] - b.first[1]);
    // The ranges of a source that start at or before the current segment, and where the
    // last of them ends. Segments of one source are in the order of their rows.
    const reached = new Map<string | number, { next: number; end: number }>();
    let line = firstLineOfBlock(state, block);
    for (const segment of rowsOfBlock(state, block)) {
      const { first, count, deletedBy } = segment;
      const [source, index] = first;
      const shown = isResident(state, segment) && isVisible(table, first, deletedBy) ? count : 0;
      const ranges = bySource.get(source);
      if (ranges !== undefined) {
        let at = reached.get(source);
        if (at === undefined) reached.set(source, (at = { next: 0, end: 0 }));
        for (; at.next < ranges.length && ranges[at.next]!.first[1] <= index; at.next++) {
          const range = ranges[at.next]!;
          at.end = Math.max(at.end, range.first[1] + range.count);
        }
        // An operation splits segments at its ends, so each is all of it or none.
        if (index < at.end) yield [lineStart(state, line), lineStart(state, line + shown)];
      }
      line += shown;
    }
  }
}

/** The byte ranges of `state` that `action`, which led to it, changed. */
export function tableAffectedRanges(
  changes: readonly TableEdit[],
  state: DocumentState,
  prevState?: DocumentState,
): readonly (readonly [ByteOffset, ByteOffset])[] {
  const { visibleColumns, operations } = tableOf(state);
  const ranges: (readonly [number, number])[] = [];
  const rows: RowRange[] = [];
  for (const change of changes) {
    if (change.type === "cell-set") {
      const line = lineOfRow(state, change.row);
      const column = columnNumber(visibleColumns, change.column);
      if (line === null || column < 0) continue;
      // Standalone getAffectedRanges receives the original action. A cell that
      // differs from its initial value at any step contributes its final range.
      // Store events already have the applied list and skip this extra read.
      if (prevState?.table) {
        const oldLine = lineOfRow(prevState, change.row);
        const oldCol = columnNumber(prevState.table.visibleColumns, change.column);
        if (
          oldLine !== null &&
          oldCol >= 0 &&
          getCellText(prevState, oldLine, oldCol) === change.value
        )
          continue;
      }
      const { start, end, delimiters } = rowOfTable(state, line)!;
      ranges.push([
        column === 0 ? start : start + delimiters[column - 1]! + 1,
        column === delimiters.length ? end : start + delimiters[column]!,
      ]);
    } else if (change.type === "row-insert" || change.type === "row-delete") {
      for (const range of operations.get(change.id)!.rows) rows.push(range);
    } else {
      // A column has a cell in every row.
      return [[byteOffset(0), byteOffset(state.pieceTable.totalLength)]];
    }
  }
  for (const range of rangesOfRows(state, rows)) ranges.push(range);
  const merged: [ByteOffset, ByteOffset][] = [];
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = byteOffset(Math.max(last[1], end));
    else merged.push([byteOffset(start), byteOffset(end)]);
  }
  return merged.length === 0 ? [[byteOffset(0), byteOffset(0)]] : merged;
}
