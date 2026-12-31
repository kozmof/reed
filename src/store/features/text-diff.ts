/**
 * Memory-bounded Myers diff implementation for bulk text replacement.
 * Produces a minimal edit script while its trace and search fit the configured budgets,
 * then safely falls back to a coarse replacement.
 *
 * Reference: "An O(ND) Difference Algorithm and Its Variations" by Eugene W. Myers
 * http://www.xmailserver.org/diff2.pdf
 */

import type { DocumentAction } from "../../types/actions.js";
import { byteOffset } from "../../types/branded.js";
import { DocumentActions } from "./actions.js";
import { normalizeLineEndings, splitsCRLF, utf8ByteLength } from "../core/encoding.js";
import { charToByteOffset } from "../core/piece-table-offset-convert.js";
import { $beginCost, $proveCtx, type LinearCost, type QuadCost } from "../../types/cost-doc.js";

// =============================================================================
// Types
// =============================================================================

/**
 * A single edit operation in the diff.
 */
export interface DiffEdit {
  /** Type of edit */
  type: "insert" | "delete" | "equal";
  /** Text involved in this edit */
  text: string;
  /** Position in the old text (for delete/equal) */
  oldPos: number;
  /** Position in the new text (for insert/equal) */
  newPos: number;
}

/**
 * Result of a diff operation.
 */
export interface DiffResult {
  /** The sequence of edits */
  edits: DiffEdit[];
  /** Number of changes (inserts + deletes) */
  distance: number;
}

// =============================================================================
// Myers Diff Algorithm
// =============================================================================

/**
 * Hard ceiling for the Myers frontier plus its backtracking snapshots.
 *
 * Only active diagonals are retained, using O(D²) trace memory independent of
 * input length. If a large edit distance exhausts the budget, return a correct
 * coarse replacement. The fast setValue path is unaffected.
 */
const MAX_MYERS_MEMORY_BYTES = 16 * 1024 * 1024;
// Count frontier visits and matching code units, rather than using a clock.
// This keeps fallback deterministic and bounds long repeated snakes as well
// as high edit distances. Prefix/suffix trimming remains linear in input size.
const MAX_MYERS_WORK = 8 * 1024 * 1024;

/**
 * Compute the diff between two strings using Myers algorithm.
 * Returns a minimal edit script when it fits the memory and work budgets, otherwise a
 * correct coarse replacement.
 */
export function diff(oldText: string, newText: string): QuadCost<DiffResult> {
  // Handle trivial cases
  if (oldText === newText) {
    return $proveCtx($beginCost("O(n^2)"), {
      edits: oldText.length > 0 ? [{ type: "equal", text: oldText, oldPos: 0, newPos: 0 }] : [],
      distance: 0,
    } satisfies DiffResult);
  }

  if (oldText.length === 0) {
    return $proveCtx($beginCost("O(n^2)"), {
      edits: [{ type: "insert", text: newText, oldPos: 0, newPos: 0 }],
      distance: newText.length,
    } satisfies DiffResult);
  }

  if (newText.length === 0) {
    return $proveCtx($beginCost("O(n^2)"), {
      edits: [{ type: "delete", text: oldText, oldPos: 0, newPos: 0 }],
      distance: oldText.length,
    } satisfies DiffResult);
  }

  // Find common prefix
  let prefixLen = 0;
  while (
    prefixLen < oldText.length &&
    prefixLen < newText.length &&
    oldText[prefixLen] === newText[prefixLen]
  ) {
    prefixLen++;
  }

  // Find common suffix (but don't overlap with prefix)
  let suffixLen = 0;
  while (
    suffixLen < oldText.length - prefixLen &&
    suffixLen < newText.length - prefixLen &&
    oldText[oldText.length - 1 - suffixLen] === newText[newText.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  // Extract the differing regions.
  const oldMiddle = oldText.slice(prefixLen, oldText.length - suffixLen);
  const newMiddle = newText.slice(prefixLen, newText.length - suffixLen);

  // Compute diff on the middle part
  const middleEdits = myersDiff(oldMiddle, newMiddle, prefixLen, prefixLen);

  // Build the complete edit list
  const edits: DiffEdit[] = [];

  // Add prefix as equal
  if (prefixLen > 0) {
    edits.push({
      type: "equal",
      text: oldText.slice(0, prefixLen),
      oldPos: 0,
      newPos: 0,
    });
  }

  // Add middle edits
  edits.push(...middleEdits);

  // Add suffix as equal
  if (suffixLen > 0) {
    edits.push({
      type: "equal",
      text: oldText.slice(oldText.length - suffixLen),
      oldPos: oldText.length - suffixLen,
      newPos: newText.length - suffixLen,
    });
  }

  // Calculate distance
  let distance = 0;
  for (const edit of edits) {
    if (edit.type !== "equal") {
      distance += edit.text.length;
    }
  }

  return $proveCtx($beginCost("O(n^2)"), { edits, distance });
}

/**
 * Core Myers diff algorithm.
 * Returns edits for transforming oldText into newText.
 */
function myersDiff(
  oldText: string,
  newText: string,
  oldOffset: number,
  newOffset: number,
): DiffEdit[] {
  const n = oldText.length;
  const m = newText.length;

  if (n === 0 && m === 0) {
    return [];
  }

  if (n === 0) {
    return [{ type: "insert", text: newText, oldPos: oldOffset, newPos: newOffset }];
  }

  if (m === 0) {
    return [{ type: "delete", text: oldText, oldPos: oldOffset, newPos: newOffset }];
  }

  // Use dynamic programming when n*m is less than 10,000 cells.
  if (n * m < 10000) {
    return simpleDiff(oldText, newText, oldOffset, newOffset);
  }

  // At distance d, the d + 1 reachable diagonals are k = -d, -d+2, ..., d.
  // Store completed frontiers so backtracking reads the preceding distance.
  const trace: Int32Array[] = [];
  let allocatedBytes = 0;
  let work = 0;
  for (let d = 0; d <= n + m; d++) {
    const frontierBytes = (d + 1) * Int32Array.BYTES_PER_ELEMENT;
    if (allocatedBytes + frontierBytes > MAX_MYERS_MEMORY_BYTES) {
      return coarseReplacement(oldText, newText, oldOffset, newOffset);
    }
    const current = new Int32Array(d + 1);
    const previous = trace[d - 1];
    trace.push(current);
    allocatedBytes += frontierBytes;
    for (let j = 0; j <= d; j++) {
      if (++work > MAX_MYERS_WORK) return coarseReplacement(oldText, newText, oldOffset, newOffset);
      const k = -d + 2 * j;
      let x =
        d === 0
          ? 0
          : j === 0 || (j !== d && previous![j - 1]! < previous![j]!)
            ? previous![j]!
            : previous![j - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && oldText[x] === newText[y]) {
        if (++work > MAX_MYERS_WORK)
          return coarseReplacement(oldText, newText, oldOffset, newOffset);
        x++;
        y++;
      }
      current[j] = x;
      if (x >= n && y >= m) {
        return backtrack(trace, oldText, newText, oldOffset, newOffset, d);
      }
    }
  }

  // Fall back if the search fails to reach (n, m).
  return coarseReplacement(oldText, newText, oldOffset, newOffset);
}

/**
 * Return a correct, non-minimal replacement when retaining a minimal Myers
 * trace or search would exceed its budget.
 */
function coarseReplacement(
  oldText: string,
  newText: string,
  oldOffset: number,
  newOffset: number,
): DiffEdit[] {
  return [
    { type: "delete", text: oldText, oldPos: oldOffset, newPos: newOffset },
    {
      type: "insert",
      text: newText,
      // computeSetValueActions applies edits sequentially. Positioning the
      // insert after the deleted old span makes its adjusted byte offset equal
      // the start of that span.
      oldPos: oldOffset + oldText.length,
      newPos: newOffset,
    },
  ];
}

/**
 * Backtrack through the trace to build the edit list.
 */
function backtrack(
  trace: readonly Int32Array[],
  oldText: string,
  newText: string,
  oldOffset: number,
  newOffset: number,
  d: number,
): DiffEdit[] {
  const edits: DiffEdit[] = [];
  let x = oldText.length;
  let y = newText.length;
  for (let i = d; i > 0; i--) {
    const previous = trace[i - 1]!;
    const k = x - y;
    const j = (k + i) / 2;
    const inserted = j === 0 || (j !== i && previous[j - 1]! < previous[j]!);
    const prevK = inserted ? k + 1 : k - 1;
    const prevX = previous[inserted ? j : j - 1]!;
    const prevY = prevX - prevK;
    const snakeX = prevX + (inserted ? 0 : 1);
    const snakeY = prevY + (inserted ? 1 : 0);
    if (x > snakeX) {
      edits.push({
        type: "equal",
        text: oldText.slice(snakeX, x),
        oldPos: oldOffset + snakeX,
        newPos: newOffset + snakeY,
      });
    }
    edits.push({
      type: inserted ? "insert" : "delete",
      text: inserted ? newText[prevY]! : oldText[prevX]!,
      oldPos: oldOffset + prevX,
      newPos: newOffset + prevY,
    });
    x = prevX;
    y = prevY;
  }
  if (x > 0)
    edits.push({ type: "equal", text: oldText.slice(0, x), oldPos: oldOffset, newPos: newOffset });
  edits.reverse();
  return consolidateEdits(edits);
}

/**
 * Compute a longest common subsequence for small strings.
 */
function simpleDiff(
  oldText: string,
  newText: string,
  oldOffset: number,
  newOffset: number,
): DiffEdit[] {
  // Store the longest common subsequence lengths in a flat typed array.
  const n = oldText.length;
  const m = newText.length;
  const cols = m + 1;

  // Access the zero-initialized cell dp[i][j] at dp[i * cols + j].
  const dp = new Int32Array((n + 1) * cols);

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (oldText[i - 1] === newText[j - 1]) {
        dp[i * cols + j] = dp[(i - 1) * cols + (j - 1)]! + 1;
      } else {
        dp[i * cols + j] = Math.max(dp[(i - 1) * cols + j]!, dp[i * cols + (j - 1)]!);
      }
    }
  }

  // Backtrack, accumulating consecutive same-type characters into runs to avoid a separate pass.
  const edits: DiffEdit[] = [];
  let i = n;
  let j = m;
  let runType: DiffEdit["type"] | null = null;
  let runText = "";
  let runOldPos = 0;
  let runNewPos = 0;

  function flushRun() {
    if (runType !== null) {
      edits.push({ type: runType, text: runText, oldPos: runOldPos, newPos: runNewPos });
      runType = null;
      runText = "";
    }
  }

  while (i > 0 || j > 0) {
    let type: DiffEdit["type"];
    let char: string;
    let oldPos: number;
    let newPos: number;

    if (i > 0 && j > 0 && oldText[i - 1] === newText[j - 1]) {
      type = "equal";
      char = oldText[i - 1]!;
      oldPos = oldOffset + i - 1;
      newPos = newOffset + j - 1;
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i * cols + (j - 1)]! >= dp[(i - 1) * cols + j]!)) {
      type = "insert";
      char = newText[j - 1]!;
      oldPos = oldOffset + i;
      newPos = newOffset + j - 1;
      j--;
    } else {
      type = "delete";
      char = oldText[i - 1]!;
      oldPos = oldOffset + i - 1;
      newPos = newOffset + j;
      i--;
    }

    if (type === runType) {
      // Prepend to accumulate in forward document order (backtrack walks end→start).
      runText = char + runText;
      runOldPos = oldPos;
      runNewPos = newPos;
    } else {
      flushRun();
      runType = type;
      runText = char;
      runOldPos = oldPos;
      runNewPos = newPos;
    }
  }

  flushRun();
  // Reverse the runs produced by backtracking to restore document order.
  edits.reverse();
  return edits;
}

/**
 * Consolidate consecutive edits of the same type.
 */
function consolidateEdits(edits: DiffEdit[]): DiffEdit[] {
  if (edits.length === 0) return [];

  const result: DiffEdit[] = [];
  let current = { ...edits[0]! };

  for (let i = 1; i < edits.length; i++) {
    const edit = edits[i]!;

    if (edit.type === current.type) {
      // Merge with current
      current.text += edit.text;
    } else {
      // Push current and start new
      result.push(current);
      current = { ...edit };
    }
  }

  result.push(current);
  return result;
}

// =============================================================================
// Document Actions from Diff
// =============================================================================

/**
 * Compute the document actions needed to transform old content to new content.
 * Returns an array of actions that can be dispatched to the store.
 *
 * @param oldContent - The current document content
 * @param newContent - The desired new content
 * @param lineEnding - When the reducer normalizes inserts, use its line ending for offsets
 * @returns Array of DocumentActions to apply
 */
export function computeSetValueActions(
  oldContent: string,
  newContent: string,
  lineEnding?: "lf" | "crlf" | "cr",
): QuadCost<DocumentAction[]> {
  if (oldContent === newContent) {
    return $proveCtx($beginCost("O(n^2)"), []);
  }

  // Myers operates on JavaScript string indices (UTF-16 code units). A diff can
  // therefore align on just one half of a surrogate pair. For example,
  // U+1F600 and U+1F602 share their high surrogate. Converting that interior code-unit boundary
  // to a UTF-8 byte offset would produce an edit in the middle of a four-byte
  // sequence and corrupt the document. The optimized single-range strategy
  // explicitly normalizes surrogate boundaries, so use it whenever either
  // input contains surrogate code units. This intentionally trades fine-grained
  // history for byte correctness on astral and malformed-surrogate input.
  if (containsSurrogateCodeUnit(oldContent) || containsSurrogateCodeUnit(newContent)) {
    return $proveCtx(
      $beginCost("O(n^2)"),
      singleReplacement(oldContent, newContent, lineEnding !== undefined) as DocumentAction[],
    );
  }

  const diffResult = diff(oldContent, newContent);
  const actions: DocumentAction[] = [];

  const edits =
    lineEnding !== undefined && diffResult.edits.some((edit) => splitsCRLF(newContent, edit.newPos))
      ? wholeLineEndings(diffResult.edits, oldContent, newContent)
      : diffResult.edits;

  // Walk the bytes of the result in order. A deletion leaves the cursor in
  // place, while an insertion advances it by what the reducer actually writes.
  let cursor = 0;
  for (const edit of edits) {
    if (edit.type === "delete") {
      actions.push(
        DocumentActions.delete(byteOffset(cursor), byteOffset(cursor + utf8ByteLength(edit.text))),
      );
    } else if (edit.type === "insert") {
      actions.push(DocumentActions.insert(byteOffset(cursor), edit.text));
      cursor += utf8ByteLength(
        lineEnding === undefined ? edit.text : normalizeLineEndings(edit.text, lineEnding),
      );
    } else {
      cursor += utf8ByteLength(edit.text);
    }
  }
  return $proveCtx($beginCost("O(n^2)"), actions);
}

/**
 * Keep unchanged runs between edits, trimming any half of a target CRLF
 * from their edges so the reducer normalizes the pair in a single insert.
 */
function* wholeLineEndings(
  edits: readonly DiffEdit[],
  oldText: string,
  newText: string,
): Generator<Pick<DiffEdit, "type" | "text">> {
  let oldStart = 0;
  let newStart = 0;
  for (const { type, text, oldPos, newPos } of edits) {
    if (type !== "equal") continue;
    const start = splitsCRLF(newText, newPos) ? 1 : 0;
    const end = text.length - (splitsCRLF(newText, newPos + text.length) ? 1 : 0);
    if (start >= end) continue;
    if (oldStart < oldPos + start)
      yield { type: "delete", text: oldText.slice(oldStart, oldPos + start) };
    if (newStart < newPos + start)
      yield { type: "insert", text: newText.slice(newStart, newPos + start) };
    yield { type, text: text.slice(start, end) };
    oldStart = oldPos + end;
    newStart = newPos + end;
  }
  if (oldStart < oldText.length) yield { type: "delete", text: oldText.slice(oldStart) };
  if (newStart < newText.length) yield { type: "insert", text: newText.slice(newStart) };
}

/**
 * Convert a single string index to a byte index.
 * Used by computeSetValueActionsOptimized which calls it at most twice per invocation.
 *
 * Use `charToByteOffset` to keep the result on a code point boundary.
 * Encoding a slice that ends inside a surrogate pair would replace the lone
 * high surrogate with U+FFFD and could return an offset inside a code point.
 */
function stringIndexToByteIndex(str: string, index: number): number {
  return charToByteOffset(str, index);
}

/**
 * Check if a character code is a low surrogate (second half of surrogate pair).
 */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Check if a character code is a high surrogate (first half of surrogate pair).
 */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function containsSurrogateCodeUnit(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code) || isLowSurrogate(code)) return true;
  }
  return false;
}

/**
 * Compute actions using REPLACE operations where possible.
 * This can be more efficient for contiguous changes.
 */
export function computeSetValueActionsOptimized(
  oldContent: string,
  newContent: string,
): LinearCost<DocumentAction[]> {
  return singleReplacement(oldContent, newContent, false);
}

function singleReplacement(
  oldContent: string,
  newContent: string,
  normalize: boolean,
): LinearCost<DocumentAction[]> {
  if (oldContent === newContent) {
    return $proveCtx($beginCost("O(n)"), []);
  }

  // Find the differing region (in string indices)
  let start = 0;
  while (
    start < oldContent.length &&
    start < newContent.length &&
    oldContent[start] === newContent[start]
  ) {
    start++;
  }

  // Keep surrogate pairs intact. If the boundary falls on a paired low surrogate, back
  // up. A lone low surrogate is already a character on its own, and backing up over it could land
  // inside the pair that precedes it.
  if (
    start > 0 &&
    isLowSurrogate(oldContent.charCodeAt(start)) &&
    isHighSurrogate(oldContent.charCodeAt(start - 1))
  ) {
    start--;
  }

  let oldEnd = oldContent.length;
  let newEnd = newContent.length;
  while (oldEnd > start && newEnd > start && oldContent[oldEnd - 1] === newContent[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  // Don't split surrogate pairs at the end either. Extend only when the high surrogate we
  // stopped after is paired with the code unit at the end index. Treat a lone
  // high surrogate as its own character to avoid extending into the next pair.
  if (
    oldEnd < oldContent.length &&
    isHighSurrogate(oldContent.charCodeAt(oldEnd - 1)) &&
    isLowSurrogate(oldContent.charCodeAt(oldEnd))
  ) {
    oldEnd++;
  }
  if (
    newEnd < newContent.length &&
    isHighSurrogate(newContent.charCodeAt(newEnd - 1)) &&
    isLowSurrogate(newContent.charCodeAt(newEnd))
  ) {
    newEnd++;
  }

  if (normalize && splitsCRLF(newContent, start)) start--;
  if (normalize && splitsCRLF(newContent, newEnd)) {
    oldEnd++;
    newEnd++;
  }

  // The remaining range contains the changed text.
  const deletedText = oldContent.slice(start, oldEnd);
  const insertedText = newContent.slice(start, newEnd);

  if (deletedText.length === 0 && insertedText.length === 0) {
    return $proveCtx($beginCost("O(n)"), []);
  }

  // Convert string indices to byte indices for the piece table
  const byteStart = byteOffset(stringIndexToByteIndex(oldContent, start));
  const byteOldEnd = byteOffset(stringIndexToByteIndex(oldContent, oldEnd));

  if (deletedText.length === 0) {
    // Pure insert
    return $proveCtx($beginCost("O(n)"), [DocumentActions.insert(byteStart, insertedText)]);
  }

  if (insertedText.length === 0) {
    // Pure delete
    return $proveCtx($beginCost("O(n)"), [DocumentActions.delete(byteStart, byteOldEnd)]);
  }

  // Replace
  return $proveCtx($beginCost("O(n)"), [
    DocumentActions.replace(byteStart, byteOldEnd, insertedText),
  ]);
}
