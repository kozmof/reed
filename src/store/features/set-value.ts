import { pieceByteRanges } from "../core/decoded-metrics.js";
import { decodeRun } from "../core/encoding.js";
import { byteOffset } from "../../types/branded.js";
import type { DocumentAction } from "../../types/actions.js";
import type { DocumentState, PieceTableState } from "../../types/state.js";
import { $beginCost, $proveCtx, type LinearCost, type QuadCost } from "../../types/cost-doc.js";
import { getBytes, getRawByte, residentStartIsFileStart } from "../core/piece-table.js";
import { computeSetValueActions } from "./text-diff.js";
import { streamingReplacement } from "./streaming-replacement.js";
import { documentReducer } from "./reducer.js";

/**
 * Check whether `part` matches the substring of `text` starting at `offset`.
 * Use substring equality as an alternative to a character-by-character prefix check.
 */
function matchesAt(text: string, part: string, offset: number): boolean {
  return text.slice(offset, offset + part.length) === part;
}

/** Compare with bounded temporary storage instead of materializing the document. */
function hasValue(state: PieceTableState, text: string): boolean {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: !residentStartIsFileStart(state) });
  let offset = 0;
  for (const range of pieceByteRanges(state, 0, state.totalLength)) {
    for (let start = range.start; start < range.end; start += 65536) {
      const content = decoder.decode(
        range.bytes.subarray(start, Math.min(range.end, start + 65536)),
        { stream: true },
      );
      if (!matchesAt(text, content, offset)) return false;
      offset += content.length;
    }
  }
  const tail = decoder.decode();
  return matchesAt(text, tail, offset) && offset + tail.length === text.length;
}

/** Preserve a file BOM omitted by decoded reads, even when split across pieces. */
function replacementTarget(state: PieceTableState, text: string): string {
  const keepBOM =
    !text.startsWith("\uFEFF") &&
    state.totalLength >= 3 &&
    getRawByte(state, byteOffset(0)) === 0xef &&
    getRawByte(state, byteOffset(1)) === 0xbb &&
    getRawByte(state, byteOffset(2)) === 0xbf &&
    residentStartIsFileStart(state);
  return keepBOM ? "\uFEFF" + text : text;
}

function applyDocumentActions(
  state: DocumentState,
  actions: readonly DocumentAction[],
): DocumentState {
  let nextState = state;
  for (const action of actions) {
    nextState = documentReducer(nextState, action);
  }
  return nextState;
}

/**
 * Return a detached state, replacing one range in O(n) by default.
 * Pass `{ strategy: "diff" }` for finer edits in O(n²) worst-case time.
 */
export function setValue(state: DocumentState, newContent: string): LinearCost<DocumentState>;
export function setValue(
  state: DocumentState,
  newContent: string,
  options?: SetValueOptions,
): QuadCost<DocumentState>;
export function setValue(
  state: DocumentState,
  newContent: string,
  options?: SetValueOptions,
): QuadCost<DocumentState> {
  if (options?.strategy === "diff") return setValueWithDiff(state, newContent);
  return $proveCtx(
    $beginCost("O(n)"),
    applyDocumentActions(state, computeSetValueActionsFromState(state, newContent)),
  );
}

/**
 * Options for store and detached value replacement.
 */
export interface SetValueOptions {
  /**
   * Strategy to use when computing the edit:
   * - `'fast'` (default) — single REPLACE operation, O(n). Best for interactive edits.
   * - `'diff'` — memory- and work-bounded Myers script, O(n²). Usually produces finer-grained history.
   */
  strategy?: "fast" | "diff";
}

/** Compatibility alias for callers that already select a strategy. */
export const setValueAuto = setValue;

/**
 * Set the entire document value to new content using the Myers diff algorithm.
 * Compute a minimal edit script while its trace and search fit their budgets.
 * Fall back to one coarse replacement for larger unrelated inputs.
 *
 * Prefer `setValue` for interactive use. Use this when finer diff granularity matters.
 *
 * Use `store.batch()` to notify once and roll back the batch if an action fails.
 *
 * @param state - Current document state
 * @param newContent - The new content to set
 * @returns New document state with the content changed
 */
export function setValueWithDiff(
  state: DocumentState,
  newContent: string,
): QuadCost<DocumentState> {
  return $proveCtx(
    $beginCost("O(n^2)"),
    applyDocumentActions(state, computeSetValueActionsFromStateWithDiff(state, newContent)),
  );
}

/**
 * Compute the optimized REPLACE actions needed to transform a piece table to new content.
 * O(n), comparing piece bytes with bounded temporary encoding buffers.
 *
 * @param state - Pass the full state when the store normalizes inserted line endings.
 * @param newContent - The desired new content
 * @returns Array of DocumentActions to apply
 */
export function computeSetValueActionsFromState(
  state: PieceTableState | DocumentState,
  newContent: string,
): LinearCost<DocumentAction[]> {
  const pieceTable = "pieceTable" in state ? state.pieceTable : state;
  // Check for a no-op first, for every document. The decoded comparison runs
  // natively and stops at the first differing block, so it is far cheaper than
  // the byte-level scan below. It also preserves decoded-value no-ops where raw
  // bytes differ: malformed chunk bytes, and a leading BOM the decoder strips.
  if (hasValue(pieceTable, newContent)) return $proveCtx($beginCost("O(n)"), []);
  const normalize = "metadata" in state && state.metadata.normalizeInsertedLineEndings;
  const target = replacementTarget(pieceTable, newContent);
  return $proveCtx($beginCost("O(n)"), streamingReplacement(pieceTable, target, normalize));
}

/**
 * Compute memory-bounded Myers-diff actions needed to transform a piece table.
 * Produces minimal actions while the trace and search fit their budgets and a coarse
 * replacement otherwise. O(n²) worst-case time.
 *
 * @param state - Pass the full document to account for insert normalization.
 *   A piece table alone assumes inserts keep their line endings.
 * @param newContent - The desired new content
 * @returns Array of DocumentActions to apply
 */
export function computeSetValueActionsFromStateWithDiff(
  state: PieceTableState | DocumentState,
  newContent: string,
): QuadCost<DocumentAction[]> {
  const pieceTable = "pieceTable" in state ? state.pieceTable : state;
  if (hasValue(pieceTable, newContent)) return $proveCtx($beginCost("O(n^2)"), []);

  // Diff offsets must include every physical byte. decodeRun keeps the BOM and
  // distinguishes real U+FFFD characters from malformed sequences.
  const { text, exact } = decodeRun(
    getBytes(pieceTable, byteOffset(0), byteOffset(pieceTable.totalLength)),
  );
  const target = replacementTarget(pieceTable, newContent);
  const metadata = "pieceTable" in state ? state.metadata : undefined;
  // A malformed sequence can occupy fewer bytes than its decoded replacement.
  if (!exact)
    return $proveCtx(
      $beginCost("O(n^2)"),
      streamingReplacement(pieceTable, target, metadata?.normalizeInsertedLineEndings),
    );
  return computeSetValueActions(
    text,
    target,
    metadata?.normalizeInsertedLineEndings ? metadata.lineEnding : undefined,
  );
}
