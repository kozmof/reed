/**
 * The query namespace reads document state with cached values and tree lookups.
 * Functions here are read-only selectors over immutable document state.
 * For O(n) traversals see `scan.*`. For rendering utilities see `rendering.*`.
 */

import { allLinesResident } from "../store/core/chunk-layout.js";
import type { DocumentState } from "../types/state.js";
import type { ByteOffset } from "../types/branded.js";
import { $uncostedFn } from "../types/cost-doc.js";
import {
  getText,
  getPresentedText,
  getLength,
  isUtf8Boundary,
  findPieceAtPosition,
  getBufferStats,
} from "../store/core/piece-table.js";
import {
  findLineAtPosition as findLineAtPositionFromRoot,
  findLineByNumber as findLineByNumberFromRoot,
  getLineStartOffset as getLineStartOffsetFromRoot,
  getLineRange as getLineRangeFromIndex,
  getLineRangePrecise as getLineRangePreciseFromIndex,
  getLineCountFromIndex as getLineCountFromIndexState,
  getCharStartOffset as getCharStartOffsetFromRoot,
  findLineAtCharPosition as findLineAtCharPositionFromRoot,
} from "../store/core/line-index.js";
import { toFileLine, toResidentLine } from "../store/core/file-lines.js";
import {
  findCellAtPosition,
  getCellCount,
  getCellRange,
  getCellText,
  getColumnCount,
  getRowCount,
} from "../store/core/cell-index.js";
import {
  findColumn,
  findRow,
  getColumnRef,
  getOperationTargets,
  getRowRef,
  getRowRefAtFileRow,
} from "../store/core/table-query.js";
import { asEagerLineIndex } from "../store/core/state.js";
import type { QueryApi } from "./interfaces.js";

function assertTextBoundaries(
  state: Parameters<typeof getText>[0],
  start: Parameters<typeof getText>[1],
  end: Parameters<typeof getText>[2],
): void {
  if (!isUtf8Boundary(state, start)) {
    throw new RangeError(`text start (${start}) must be a UTF-8 code-point boundary`);
  }
  if (!isUtf8Boundary(state, end)) {
    throw new RangeError(`text end (${end}) must be a UTF-8 code-point boundary`);
  }
}

/**
 * Read text in [start, end) using the same rules as `getValue`. Omit a byte
 * order mark at the start of the file. A U+FEFF anywhere else is content and is kept, such as
 * at the start of a range past offset 0, or at resident offset 0 in chunk mode
 * while a chunk before the first resident byte is not loaded.
 */
function getTextAtBoundaries(
  state: Parameters<typeof getText>[0],
  start: Parameters<typeof getText>[1],
  end: Parameters<typeof getText>[2],
) {
  assertTextBoundaries(state, start, end);
  return getPresentedText(state, start, end);
}

/** Text in [start, end) as the line index counts it, every U+FEFF kept. */
function getContentTextAtBoundaries(
  state: Parameters<typeof getText>[0],
  start: Parameters<typeof getText>[1],
  end: Parameters<typeof getText>[2],
) {
  assertTextBoundaries(state, start, end);
  return getText(state, start, end);
}

function isReconciledState(state: DocumentState): state is DocumentState<"eager"> {
  return state.lineIndex.rebuildPending === false && state.lineIndex.dirtyRanges.length === 0;
}

function findLineAtPosition(
  state: DocumentState,
  position: Parameters<typeof findLineAtPositionFromRoot>[1],
) {
  return findLineAtPositionFromRoot(state.lineIndex.root, position);
}

function findLineByNumber(state: DocumentState, lineNumber: number) {
  return findLineByNumberFromRoot(state.lineIndex.root, lineNumber);
}

function getLineStartOffset(state: DocumentState, lineNumber: number) {
  return getLineStartOffsetFromRoot(state.lineIndex.root, lineNumber);
}

/**
 * Return the byte range of a line. Requires an eager state (all offsets resolved).
 *
 * Pass a `DocumentState<'eager'>` from `doc.reconcileNow()` or
 * `doc.getEagerSnapshot()`. The type requires resolved offsets without a runtime check.
 * Returns `null` when the line does not exist.
 *
 * Decision guide:
 *  - Caller has eager state (post-reconcile) → use `getLineRange`
 *  - Caller has unknown state and wants a throw on violation → use `getLineRangeChecked`
 *  - Caller needs an exact range from eager or lazy state → use `getLineRangePrecise`
 *  - Caller needs to reconcile on demand → call `store.reconcileNow()` first
 */
function getLineRange(state: DocumentState<"eager">, lineNumber: number) {
  return getLineRangeFromIndex(state.lineIndex, lineNumber);
}

/**
 * Return the byte range of a line after asserting the state is eager at runtime.
 *
 * Accepts any `DocumentState` but throws if `dirtyRanges` is non-empty or
 * `rebuildPending` is true (`asEagerLineIndex` invariant). Use when the caller
 * cannot guarantee eager state at compile time but wants an explicit failure
 * rather than a silent null.
 *
 * @throws if state has unreconciled dirty ranges or a pending rebuild
 */
function getLineRangeChecked(state: DocumentState, lineNumber: number) {
  return getLineRangeFromIndex(asEagerLineIndex(state.lineIndex), lineNumber);
}

/**
 * Return the byte range of a line without requiring reconciliation.
 *
 * Works on any `DocumentState` regardless of mode. The range stays exact in lazy
 * states because it is derived from current subtree byte-length aggregates rather
 * than cached `documentOffset` values. Returns `null` only when the line does not
 * exist.
 */
function getLineRangePrecise(state: DocumentState, lineNumber: number) {
  return getLineRangePreciseFromIndex(state.lineIndex, lineNumber);
}

function getResidentLineCount(state: DocumentState): number {
  return state.lineIndex.lineCount;
}

function getLineCountInfo(state: DocumentState) {
  const resident = state.lineIndex.lineCount;
  const unloaded = state.lineIndex.unloadedLineCount;
  return Object.freeze({
    resident,
    unloaded,
    expected: resident + unloaded,
    isComplete: allLinesResident(state),
  });
}

function getLineCount(state: DocumentState) {
  return getLineCountFromIndexState(state.lineIndex);
}

function getCharStartOffset(state: DocumentState, lineNumber: number) {
  return getCharStartOffsetFromRoot(state.lineIndex.root, lineNumber);
}

function findLineAtCharPosition(state: DocumentState, charPosition: number) {
  return findLineAtCharPositionFromRoot(state.lineIndex.root, charPosition);
}

/**
 * Read the cursor position from the primary selection range after undo or redo.
 * Return its head as a `ByteOffset`, or `undefined` if there are no ranges.
 */
function getSelectionHead(state: DocumentState): ByteOffset | undefined {
  return state.selection.ranges[state.selection.primaryIndex]?.head;
}

export const query: QueryApi = {
  /** @complexity O(log n + m) — tree traversal to collect byte range */
  getText: $uncostedFn(getTextAtBoundaries),
  /**
   * Read text with the leading byte order mark intact. Char positions from
   * `getCharStartOffset` and `findLineAtCharPosition` index into this text.
   * @complexity O(log n + m) — tree traversal to collect byte range
   */
  getContentText: $uncostedFn(getContentTextAtBoundaries),
  /** @complexity O(1) — cached totalLength on piece table state */
  getLength: $uncostedFn(getLength),
  /** @complexity O(log n) — checks the byte at the requested document position */
  isUtf8Boundary,
  /** @complexity O(1) — cached on piece table state */
  getBufferStats: $uncostedFn(getBufferStats),
  /** @complexity O(log n) — tree walk to find piece at position */
  findPieceAtPosition: $uncostedFn(findPieceAtPosition),
  /** @complexity O(1) — runtime mode check for line-index cleanliness */
  isReconciledState,
  /** @complexity O(h) — tree walk to find line at byte position */
  findLineAtPosition: $uncostedFn(findLineAtPosition),
  /** @complexity O(h) — tree walk to find line by 0-based line number */
  findLineByNumber: $uncostedFn(findLineByNumber),
  /** @complexity O(h) — byte offset of line start via prefix sum */
  getLineStartOffset: $uncostedFn(getLineStartOffset),
  /** @complexity O(h) tree walk requiring an eager DocumentState */
  getLineRange: $uncostedFn(getLineRange),
  /** @complexity O(h) range lookup with an eager-state assertion that throws on dirty lazy state */
  getLineRangeChecked: $uncostedFn(getLineRangeChecked),
  /** @complexity O(h) — range lookup safe for eager and lazy states */
  getLineRangePrecise: $uncostedFn(getLineRangePrecise),
  /** @complexity O(1) — lines represented by the resident line tree */
  getResidentLineCount,
  /** @complexity O(1) — resident, unloaded, and expected line counts */
  getLineCountInfo,
  /** @complexity O(1) — cached lineCount */
  getLineCount: $uncostedFn(getLineCount),
  /**
   * The lines of the whole file that a resident line covers. Resident line numbers
   * skip the text of chunks that are not loaded, and a gap left by such a chunk can
   * join two file lines into one resident line.
   *
   * Returns null when the line does not exist, or when an unloaded chunk before
   * its end has no declared line count.
   * @complexity O(log n) with indexed counts. Building the chunk count indexes
   * costs O(k log k) for k chunks.
   */
  toFileLine,
  /**
   * The first resident line that holds part of a file line, or null when no part of
   * it is resident or an unloaded chunk before it has no declared line count.
   * @complexity O(log k * log n) for k chunks with indexed counts. Building
   * the chunk count indexes costs O(k log k).
   */
  toResidentLine,
  // The functions below name rows and columns of a store with `table`. The names hold
  // for as long as the document does. Without a table record they return null. Rows
  // inserted into or deleted from a chunk add to the time for that chunk.
  /**
   * Null when there is no such row in memory.
   * @complexity O(log n + log s) with a cached index for the block's s row segments.
   * Rebuilding the index also visits all s segments and checks their visibility.
   */
  getRowRef,
  /** Null when there is no such column. @complexity O(1) */
  getColumnRef,
  /**
   * Works for rows that are not loaded too.
   * @complexity O(log k * log n) for k chunks, plus a scan of the target block's
   * row segments and their visibility checks. Cold chunk counts cost O(k log k) to index.
   */
  getRowRefAtFileRow,
  /**
   * Where a row is, or was before it was deleted.
   * @complexity O(log n + log s) with cached indexes for s row segments in the block.
   * Cold lookups can also scan all s segments, check visibility, index inserted rows
   * and build chunk count indexes in O(k log k) for k chunks.
   */
  findRow,
  /** Where a column is, or was. @complexity O(1) for cached visible columns, O(c) on the first lookup or a miss */
  findColumn,
  /** The rows and columns an operation inserted or deleted. @complexity O(log k) for k recorded operations */
  getOperationTargets,
  // The functions below read text in the canonical form of a table, where each line
  // is a row. The first read of a row also scans it, in O(row length).
  /** @complexity O(log n) — rows without the empty line after the last LF */
  getRowCount,
  /** @complexity O(1) with a table record, else O(log n) for the cells of the first row */
  getColumnCount,
  /** Null when there is no such row. @complexity O(log n) */
  getCellCount,
  /** Null when there is no such cell. @complexity O(log n) */
  getCellRange,
  /**
   * The cell that holds a byte position, which may be right after its last byte.
   * Null on the empty line after the last LF, and outside the document.
   * @complexity O(log n + log c) for c cells in the row
   */
  findCellAtPosition,
  /**
   * The text of a cell, or its value with `decode: true`. Null when there is no
   * such row, and an empty string when the row has no such column.
   * @complexity O(log n + m) for m bytes in the cell
   */
  getCellText,
  /** @complexity O(h) — prefix sum via subtreeCharLength */
  getCharStartOffset: $uncostedFn(getCharStartOffset),
  /** @complexity O(h) — tree descent via subtreeCharLength */
  findLineAtCharPosition: $uncostedFn(findLineAtCharPosition),
  /** @complexity O(1) — index into selection.ranges array */
  getSelectionHead,
  /** Low-level line-index selectors for callers operating directly on LineIndexState/root. */
  lineIndex: {
    findLineAtPosition: $uncostedFn(findLineAtPositionFromRoot),
    findLineByNumber: $uncostedFn(findLineByNumberFromRoot),
    getLineStartOffset: $uncostedFn(getLineStartOffsetFromRoot),
    getLineRange: $uncostedFn(getLineRangeFromIndex),
    getLineRangePrecise: $uncostedFn(getLineRangePreciseFromIndex),
    getLineCount: $uncostedFn(getLineCountFromIndexState),
    getCharStartOffset: $uncostedFn(getCharStartOffsetFromRoot),
    findLineAtCharPosition: $uncostedFn(findLineAtCharPositionFromRoot),
  },
};
