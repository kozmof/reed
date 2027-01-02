/**
 * Opens a restored document in the kind of store that asks for it, whether or not the
 * store that was saved edited a table.
 */

import type {
  DocumentState,
  HistoryCellSelectionState,
  HistoryEntry,
  HistorySelectionState,
} from "../../types/state.js";
import { pstackFromArray } from "../../types/state.js";
import type { TableConfig } from "../../types/table.js";
import { unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";
import { withState } from "../core/state.js";
import { countFirstRowCells, createTableState, DEFAULT_MAX_COLUMNS } from "../core/table-state.js";
import { assertResourceLimit, fail } from "./checkpoint-read.js";
import { tableTextProblem } from "./checkpoint-table.js";
import { createCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import { chunkHoldReason } from "./chunk-actions.js";
import { anchorSelection, carrySelectionAcrossChunks } from "./history-anchor.js";
import { isTextChange } from "./history-entry.js";
import { historyRedo, historyUndo } from "./history.js";
import { rowCountProblem, tableDeclarationProblem } from "./table-rules.js";
import { restoreSelection } from "./table-selection.js";

/**
 * `state` for a store with the option `table`, or without it.
 *
 * @throws CheckpointError when the text is not a table, or the store needs `table`
 */
export function openRestoredState(
  state: DocumentState<"eager">,
  table: TableConfig | undefined,
): DocumentState {
  if (table === undefined) return state.table === undefined ? state : withoutTable(state);
  const opened =
    state.table === undefined ? asTable(state, table.maxColumns ?? DEFAULT_MAX_COLUMNS) : state;
  if (table.validateOnLoad === "eager") {
    const problem = tableTextProblem(opened);
    if (problem !== null) fail("MALFORMED", problem);
  }
  return opened;
}

/** Open a document that was not a table as one. */
function asTable(state: DocumentState<"eager">, maxColumns: number): DocumentState {
  if (state.metadata.normalizeInsertedLineEndings) {
    fail("MALFORMED", "table cannot be combined with normalizeInsertedLineEndings");
  }
  return state.pieceTable.chunked
    ? chunksAsTable(state, maxColumns)
    : textAsTable(state, maxColumns);
}

function textAsTable(state: DocumentState<"eager">, maxColumns: number): DocumentState {
  // Rows are named by their place in the file, so the text as it is becomes the file.
  const flat = restoreCheckpoint(createCheckpoint(state, { mode: "normalized" }));
  const bytes = unwrapReadonlyUint8Array(flat.pieceTable.originalBuffer);
  const rows = flat.lineIndex.lineCount - 1;
  const problem = bytes.length === 0 ? null : rowCountProblem(0, bytes, rows);
  if (problem !== null) fail("MALFORMED", `the text is not a table: ${problem}`);
  const columns = countFirstRowCells(bytes);
  assertResourceLimit(columns, maxColumns, "table.columns");
  return withState(flat, {
    pieceTable: { ...flat.pieceTable, rowAligned: true },
    table: createTableState(columns, rows, maxColumns),
  });
}

function chunksAsTable(state: DocumentState, maxColumns: number): DocumentState {
  const { pieceTable } = state;
  const { chunkMap, chunkMetadata, chunkOffsets, totalFileSize, totalLength } = pieceTable;
  const undeclared = "a table needs every chunk declared";
  let columns: number | null = null;
  let loaded = 0;
  if (totalFileSize === 0) fail("MALFORMED", "a table with chunks requires totalFileSize");
  if (chunkMetadata.size > 0) {
    for (const [chunk, bytes] of chunkMap) {
      if (chunkHoldReason(state, chunk) === "edits") {
        fail("MALFORMED", `chunk ${chunk} was edited before the document was opened as a table`);
      }
      const data = unwrapReadonlyUint8Array(bytes);
      const problem = rowCountProblem(chunk, data, chunkMetadata.get(chunk)?.lineCount);
      if (problem !== null) fail("MALFORMED", `the text is not a table: ${problem}`);
      columns ??= countFirstRowCells(data);
      loaded += data.length;
    }
    if (columns === null) fail("MALFORMED", "a table needs a loaded chunk to count its columns");
    assertResourceLimit(columns, maxColumns, "table.columns");
    const problem =
      chunkOffsets === null ? undeclared : tableDeclarationProblem(chunkMetadata.values(), columns);
    if (problem !== null) fail("MALFORMED", problem);
  } else if (pieceTable.nextExpectedChunk > 0) {
    // A chunk loaded, even if it is gone now. `TableReader.finish` does not take that.
    fail("MALFORMED", undeclared);
  }
  if (totalLength !== loaded) {
    fail("MALFORMED", "text was added before the document was opened as a table");
  }
  return withState(state, {
    ...withRowAligned(state, true),
    table: createTableState(columns, 0, maxColumns),
  });
}

/**
 * The parts of `state` that depend on `rowAligned`, with another value of it. A caret
 * without a stored key is on another side of a missing chunk then (see
 * `endpointSides`), so its key is worked out before the change.
 */
function withRowAligned({ pieceTable: before, selection }: DocumentState, rowAligned: boolean) {
  const pieceTable = { ...before, rowAligned };
  return { pieceTable, selection: carrySelectionAcrossChunks(before, pieceTable, selection) };
}

function tableRequired(): never {
  fail("TABLE_REQUIRED", "the checkpoint holds changes of a table: pass the table option");
}

/** Remove the record of a table that nothing refers to. */
function withoutTable(state: DocumentState): DocumentState {
  const { table, ...document } = state;
  if (table!.operations.size > 0) tableRequired();
  const undo = textEntries(state, -1);
  const redo = textEntries(state, 1);
  const { pieceTable, selection } = withRowAligned(state, false);
  return withState(document, {
    selection,
    pieceTable: {
      ...pieceTable,
      // A size of 0 is not a known one without the table (see `EMPTY_FILE_OFFSETS`).
      ...(state.pieceTable.totalFileSize === 0 && { chunkOffsets: null }),
    },
    history: Object.freeze({
      ...state.history,
      undoStack: pstackFromArray(undo),
      redoStack: pstackFromArray(redo),
    }),
  });
}

/**
 * The entries that undo (`direction` -1) or redo (1) replays, oldest first, with their
 * selections as positions. Reject the restore on the first non-text change.
 *
 * A cell only has a position in the text of its time, so this replays the stack.
 */
function textEntries(state: DocumentState, direction: 1 | -1): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  let next = state;
  for (;;) {
    const entry = (direction < 0 ? next.history.undoStack : next.history.redoStack)?.top;
    if (entry === undefined) return entries.reverse();
    if (!entry.changes.every(isTextChange)) tableRequired();
    const step = (direction < 0 ? historyUndo : historyRedo)(next, next.revision);
    // The rest of the stack does not replay either.
    if (step.outcome !== "applied") return entries.reverse();
    const [before, after] = direction < 0 ? [step.state, next] : [next, step.state];
    entries.push(
      Object.freeze({
        changes: entry.changes,
        selectionBefore: asPositions(before, entry.selectionBefore),
        selectionAfter: asPositions(after, entry.selectionAfter),
        timestamp: entry.timestamp,
      }),
    );
    next = step.state;
  }
}

const asPositions = (
  state: DocumentState,
  selection: HistorySelectionState | HistoryCellSelectionState,
): HistorySelectionState =>
  "ranges" in selection
    ? selection
    : anchorSelection(state.pieceTable, restoreSelection(state, selection));
