/**
 * Saves the record of a table in a checkpoint, and reads it back.
 *
 * A checkpoint holds only what the rest of it does not tell. A chunk that was
 * rewritten for other columns is saved with the bytes of the file, and an operation
 * by its name, since the rows and columns say which operations they belong to.
 */

import type {
  CheckpointCellPosition,
  CheckpointCellSelection,
  CheckpointLogicalChange,
  CheckpointTable,
} from "../../types/checkpoint.js";
import type {
  ChunkMetadata,
  DocumentState,
  HistoryCellSelectionState,
  HistoryEntry,
  LineIndexState,
  PieceTableState,
} from "../../types/state.js";
import { byteOffset } from "../../types/branded.js";
import type {
  CellPosition,
  ColumnRef,
  HiddenCell,
  HiddenRow,
  HiddenValues,
  KeyDeltas,
  LogicalHistoryChange,
  RowRange,
  RowRef,
  RowSegment,
  TableColumn,
  TableOperation,
  TableState,
} from "../../types/table.js";
import {
  canonicalFormProblem,
  CR,
  CELL_DELIMITER,
  isEncodedCell,
  LF,
  TableFormatError,
} from "../core/cell-format.js";
import {
  keySpan,
  loadedLengthAtOrBelow,
  loadedSumAtOrBelow,
  putLoaded,
  type LoadedNode,
} from "../core/chunk-anchor.js";
import { getBytes } from "../core/piece-table.js";
import { columnNumber, rebuildRows, rebuiltLength, type Rows } from "../core/row-rebuild.js";
import { asReadonlyMap, unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";
import {
  baseChunkLengths,
  blockOfRow,
  cellKey,
  countFirstRowCells,
  createTableState,
  DEFAULT_MAX_COLUMNS,
  fileColumnList,
  fileRowsOfChunk,
  findRowPlace,
  firstLineOfBlock,
  isOperationId,
  isResident,
  isVisible,
  lastBlock,
  lineStart,
  pinsChunk,
  rowKey,
  rowsOfBlock,
  tableOf,
  type TableDocumentParts,
  withChunkColumns,
} from "../core/table-state.js";
import { errorMessage } from "./diagnostics.js";
import {
  assertResourceLimit,
  fail,
  readArray,
  readBoolean,
  readCount,
  readInteger,
  readObject,
  readPlacementKey,
  readString,
  type RestoreBudget,
} from "./checkpoint-read.js";
import { insertedLength, isTextChange, removedLength } from "./history-entry.js";
import { rowCountProblem, tableDeclarationProblem } from "./table-rules.js";

// =============================================================================
// Capture
// =============================================================================

const byNumber = ([a]: readonly [number, ...unknown[]], [b]: readonly [number, ...unknown[]]) =>
  a - b;

/** The bytes of the file for chunk `chunkIndex`, whatever columns it was rewritten for. */
export function fileBytesOfChunk(state: DocumentState, chunkIndex: number): Uint8Array {
  const { table, pieceTable } = state;
  const bytes = pieceTable.chunkMap.get(chunkIndex)!;
  if (!table?.chunkColumns.has(chunkIndex)) return unwrapReadonlyUint8Array(bytes);
  const rows = fileRowsOfChunk(table, chunkIndex, bytes);
  return rebuildRows(rows, fileColumnList(table.fileColumns!)).bytes;
}

export function captureTable(state: DocumentState): CheckpointTable {
  const { fileColumns, operations, columns, blocks, hidden, chunkColumns } = tableOf(state);
  return {
    fileColumns,
    operations: Array.from(operations.values(), ({ id, reverted }) => [id, reverted] as const),
    columns: columns.map(({ ref, value, deletedBy }) => [ref, value, deletedBy] as const),
    blocks: Array.from(
      blocks,
      ([block, segments]) =>
        [
          block,
          segments.map(({ first, count, deletedBy }) => [first, count, deletedBy] as const),
        ] as const,
    ).sort(byNumber),
    hidden: Array.from(
      hidden,
      ([block, { rows, cells }]) =>
        [
          block,
          Array.from(
            rows.values(),
            ({ row, columns: shown, text }) => [row, shown.map(({ ref }) => ref), text] as const,
          ),
          Array.from(cells.values(), ({ row, column, text }) => [row, column, text] as const),
        ] as const,
    ).sort(byNumber),
    chunkColumns: Array.from(
      chunkColumns,
      ([chunk, layout]) => [chunk, layout.columns.map(({ ref }) => ref)] as const,
    ).sort(byNumber),
  };
}

export function captureLogicalChange(change: LogicalHistoryChange): CheckpointLogicalChange {
  return change.type === "operation"
    ? ["o", change.id, change.keyDeltas, change.keptBytes]
    : ["c", change.row, change.column, change.before, change.after, change.keyDeltas];
}

export function captureCellSelection(
  selection: HistoryCellSelectionState,
): CheckpointCellSelection {
  const position = (at: CellPosition | null): CheckpointCellPosition | null =>
    at && [at.row, at.column, at.offset];
  return {
    cells: selection.cells.map(({ anchor, head }) => [position(anchor), position(head)] as const),
    primaryIndex: selection.primaryIndex,
  };
}

// =============================================================================
// Reading references
// =============================================================================

function readPair(value: unknown, what: string, budget: RestoreBudget): readonly unknown[] {
  const pair = readArray(value, what, budget);
  if (pair.length !== 2) fail("MALFORMED", `${what} has ${pair.length} elements: expected 2`);
  return pair;
}

function readRowRef(value: unknown, what: string, budget: RestoreBudget): RowRef {
  const [source, index] = readPair(value, what, budget);
  const row = readCount(index, `${what}[1]`);
  return Object.freeze(
    typeof source === "number"
      ? ([readCount(source, `${what}[0]`), row] as const)
      : ([readString(source, `${what}[0]`, budget), row] as const),
  );
}

function readColumnRef(value: unknown, what: string, budget: RestoreBudget): ColumnRef {
  if (typeof value === "number") return readCount(value, what);
  const [source, index] = readPair(value, what, budget);
  return Object.freeze([
    readString(source, `${what}[0]`, budget),
    readCount(index, `${what}[1]`),
  ] as const);
}

/** Read the list of columns that rows were written with. */
function readShownColumns(
  value: unknown,
  what: string,
  columns: readonly TableColumn[],
  budget: RestoreBudget,
): readonly TableColumn[] {
  const shown = readArray(value, what, budget).map((raw, i) => {
    const column = columnNumber(columns, readColumnRef(raw, `${what}[${i}]`, budget));
    if (column < 0) fail("MALFORMED", `${what}[${i}] is not a column of the table`);
    return columns[column]!;
  });
  if (shown.length === 0 || new Set(shown).size !== shown.length) {
    fail("MALFORMED", `${what} must name one or more columns, each once`);
  }
  return Object.freeze(shown);
}

function readCellText(value: unknown, what: string, budget: RestoreBudget): string {
  const text = readString(value, what, budget);
  if (!isEncodedCell(text)) fail("MALFORMED", `${what} is not the text of a cell`);
  return text;
}

// =============================================================================
// Restore
// =============================================================================

type OperationKind = "inserts rows" | "deletes rows" | "inserts columns" | "deletes columns";

/** An operation while its rows and columns are collected. */
interface OpenOperation {
  readonly id: string;
  readonly reverted: boolean;
  kind: OperationKind | null;
  block: number;
  readonly rows: RowRange[];
  readonly columns: ColumnRef[];
}

/**
 * Reads the record of a table. The columns come first, since the chunks are rewritten
 * with them, and the rows after the text is there to compare them with.
 */
export class TableReader {
  readonly #source: Record<string, unknown>;
  readonly #budget: RestoreBudget;
  readonly #fileColumns: number | null;
  readonly #maxColumns: number;
  readonly #operations = new Map<string, OpenOperation>();
  readonly #columns: readonly TableColumn[];
  readonly #layouts = new Map<number, readonly TableColumn[]>();
  readonly #built = new Map<number, Rows>();

  constructor(raw: unknown, budget: RestoreBudget, storeMaxColumns?: number) {
    this.#budget = budget;
    this.#source = readObject(raw, "table");
    const { fileColumns } = this.#source;
    this.#fileColumns = fileColumns === null ? null : readCount(fileColumns, "table.fileColumns");
    this.#readOperations();
    const columns = readArray(this.#source.columns, "table.columns", this.#budget);
    // Standalone checkpoint reads keep accepting existing wide tables. A live
    // store supplies its limit before we allocate records or rebuild chunks.
    this.#maxColumns = storeMaxColumns ?? Math.max(DEFAULT_MAX_COLUMNS, columns.length);
    assertResourceLimit(columns.length, this.#maxColumns, "table.columns");
    this.#columns = this.#readColumns(columns);
    this.#readLayouts();
  }

  #readOperations(): void {
    const raw = readArray(this.#source.operations, "table.operations", this.#budget);
    raw.forEach((value, i) => {
      const what = `table.operations[${i}]`;
      const [rawId, reverted] = readPair(value, what, this.#budget);
      const id = readString(rawId, `${what}[0]`, this.#budget);
      if (!isOperationId(id)) fail("MALFORMED", `${what}[0] is not a name for an operation`);
      if (this.#operations.has(id)) fail("MALFORMED", `${what} repeats operation ${id}`);
      this.#operations.set(id, {
        id,
        reverted: readBoolean(reverted, `${what}[1]`),
        kind: null,
        block: 0,
        rows: [],
        columns: [],
      });
    });
  }

  /** The operation named `id`, which `what` says is of `kind`. */
  #operation(id: string, kind: OperationKind, what: string): OpenOperation {
    const operation = this.#operations.get(id);
    if (operation === undefined) fail("MALFORMED", `${what} names an unknown operation`);
    operation.kind ??= kind;
    if (operation.kind !== kind) {
      fail("MALFORMED", `${what} ${kind} with operation ${id}, which ${operation.kind}`);
    }
    return operation;
  }

  #readDeletedBy(value: unknown, kind: OperationKind, what: string): readonly OpenOperation[] {
    const operations = readArray(value, what, this.#budget).map((raw, i) =>
      this.#operation(readString(raw, `${what}[${i}]`, this.#budget), kind, what),
    );
    if (new Set(operations).size !== operations.length) {
      fail("MALFORMED", `${what} repeats an operation`);
    }
    return operations;
  }

  #readColumns(raw: readonly unknown[]): readonly TableColumn[] {
    let fileColumns = 0;
    const columns = raw.map((value, i) => {
      const what = `table.columns[${i}]`;
      const tuple = readArray(value, what, this.#budget);
      const ref = readColumnRef(tuple[0], `${what}[0]`, this.#budget);
      const text = readCellText(tuple[1], `${what}[1]`, this.#budget);
      if (typeof ref === "number") {
        if (ref !== fileColumns++ || text !== "") {
          fail("MALFORMED", `${what} is not column ${fileColumns - 1} of the file`);
        }
      } else {
        const operation = this.#operation(ref[0], "inserts columns", `${what}[0]`);
        if (ref[1] !== operation.columns.length) {
          fail("MALFORMED", `${what} is out of order among the columns of ${ref[0]}`);
        }
        operation.columns.push(ref);
      }
      const deletedBy = this.#readDeletedBy(tuple[2], "deletes columns", `${what}[2]`);
      for (const { columns: deleted } of deletedBy) deleted.push(ref);
      const ids = Object.freeze(deletedBy.map(({ id }) => id));
      return Object.freeze({ ref, value: text, deletedBy: ids });
    });
    if (fileColumns !== (this.#fileColumns ?? 0)) {
      fail("MALFORMED", `table.columns has ${fileColumns} columns of the file`);
    }
    return Object.freeze(columns);
  }

  #readLayouts(): void {
    readArray(this.#source.chunkColumns, "table.chunkColumns", this.#budget).forEach((value, i) => {
      const what = `table.chunkColumns[${i}]`;
      const [rawChunk, rawColumns] = readPair(value, what, this.#budget);
      const chunk = readCount(rawChunk, `${what}[0]`);
      if (this.#layouts.has(chunk)) fail("MALFORMED", `${what} repeats chunk ${chunk}`);
      this.#layouts.set(
        chunk,
        readShownColumns(rawColumns, `${what}[1]`, this.#columns, this.#budget),
      );
    });
  }

  /** The bytes that a loaded chunk had, from those of the file. */
  chunkBytes(metadata: ChunkMetadata | undefined, chunk: number, bytes: Uint8Array): Uint8Array {
    if (this.#fileColumns === null) fail("MALFORMED", "a table with chunks needs its columns");
    const problem =
      tableDeclarationProblem(
        [metadata ?? { chunkIndex: chunk, byteLength: bytes.length }],
        this.#fileColumns,
      ) ?? rowCountProblem(chunk, bytes, metadata?.lineCount);
    if (problem !== null) fail("MALFORMED", problem);
    const columns = this.#layouts.get(chunk);
    if (columns === undefined) return bytes;
    const rows: Rows = { bytes, columns: fileColumnList(this.#fileColumns), hidden: new Map() };
    try {
      // The same value goes into every row, so a small checkpoint can ask for much.
      const length = rebuiltLength(rows, columns);
      assertResourceLimit(length, this.#budget.remainingBufferBytes, `chunk ${chunk} bytes`);
      this.#budget.remainingBufferBytes -= length;
      const built = rebuildRows(rows, columns);
      this.#built.set(chunk, built);
      return built.bytes;
    } catch (error) {
      if (!(error instanceof TableFormatError)) throw error;
      fail("MALFORMED", `chunk ${chunk}: ${error.message}`);
    }
  }

  /** The table record, and the piece table that goes with it. */
  finish(
    pieceTable: PieceTableState,
    lineIndex: LineIndexState<"eager">,
  ): { readonly table: TableState; readonly pieceTable: PieceTableState } {
    const { chunked, chunkMap, chunkMetadata, chunkOffsets, nextExpectedChunk, totalFileSize } =
      pieceTable;
    if (this.#built.size !== this.#layouts.size) {
      fail("MALFORMED", "table.chunkColumns names a chunk that is not loaded");
    }
    if (chunked && totalFileSize === 0) {
      if (this.#fileColumns !== 0 || chunkMetadata.size > 0) {
        fail("MALFORMED", "a table of an empty file has no columns or chunks of the file");
      }
    } else if (chunked && this.#fileColumns !== null) {
      const problem =
        chunkOffsets === null
          ? "a table needs every chunk declared"
          : tableDeclarationProblem(chunkMetadata.values(), this.#fileColumns);
      if (problem !== null) fail("MALFORMED", problem);
    } else if (chunked && (chunkMetadata.size > 0 || nextExpectedChunk > 0)) {
      fail("MALFORMED", "a table declares its columns together with its chunks");
    }
    const original = unwrapReadonlyUint8Array(pieceTable.originalBuffer);
    let fileRows = 0;
    if (!chunked) {
      if (original.includes(CR)) fail("MALFORMED", "the file of a table holds a CR");
      for (const byte of original) if (byte === LF) fileRows++;
      if (this.#fileColumns !== countFirstRowCells(original)) {
        fail("MALFORMED", "table.fileColumns is not the number of cells in the first row");
      }
    }

    // Rows are looked up in a state, so read each part into one that has the parts before it.
    const operations = new Map<string, TableOperation>();
    for (const { id, reverted } of this.#operations.values()) {
      operations.set(id, { id, reverted, block: 0, rows: [], columns: [] });
    }
    const visible = { operations };
    let table: TableState = {
      ...createTableState(this.#fileColumns, fileRows, this.#maxColumns, this.#columns),
      visibleColumns: Object.freeze(
        this.#columns.filter(({ ref, deletedBy }) => isVisible(visible, ref, deletedBy)),
      ),
      operations: asReadonlyMap(operations),
    };
    const stateOf = (): TableDocumentParts => ({ pieceTable, lineIndex, table });
    table = { ...table, blocks: asReadonlyMap(this.#readBlocks(stateOf())) };
    for (const { id, kind, reverted, block, rows, columns } of this.#operations.values()) {
      if (kind === null) fail("MALFORMED", `operation ${id} changes no row or column`);
      operations.set(
        id,
        Object.freeze({
          id,
          reverted,
          block,
          rows: Object.freeze(rows.map((range) => Object.freeze(range))),
          columns: Object.freeze(columns),
        }),
      );
    }
    this.#checkLines(stateOf());
    table = { ...table, hidden: asReadonlyMap(this.#readHidden(stateOf())) };
    for (const chunk of [...table.blocks.keys(), ...table.hidden.keys()]) {
      if (chunked && !chunkMap.has(chunk) && pinsChunk(table, chunk)) {
        fail("MALFORMED", `chunk ${chunk} holds changes of the table but is not loaded`);
      }
    }
    table = Object.freeze({ ...table, ...withChunkColumns(table, this.#built, []) });
    try {
      const baseLengths = chunked ? baseChunkLengths(table, chunkMap) : null;
      return { table, pieceTable: Object.freeze({ ...pieceTable, rowAligned: true, baseLengths }) };
    } catch (error) {
      fail("MALFORMED", `a loaded chunk is not valid: ${errorMessage(error)}`);
    }
  }

  #readBlocks(state: TableDocumentParts): Map<number, readonly RowSegment[]> {
    const blocks = new Map<number, readonly RowSegment[]>();
    const last = lastBlock(state) ?? -1;
    let previous = -1;
    let rows = 0;
    readArray(this.#source.blocks, "table.blocks", this.#budget).forEach((value, i) => {
      const what = `table.blocks[${i}]`;
      const [rawBlock, rawSegments] = readPair(value, what, this.#budget);
      const block = readCount(rawBlock, `${what}[0]`);
      if (block <= previous || block > last) {
        fail("MALFORMED", `${what}[0] is out of order, or past the last chunk`);
      }
      previous = block;
      // The rows of the file that no operation has split.
      const fileRows = rowsOfBlock(state, block)[0]?.count ?? 0;
      let nextRow = 0;
      const segments = readArray(rawSegments, `${what}[1]`, this.#budget).map((raw, j) => {
        const segmentWhat = `${what}[1][${j}]`;
        const tuple = readArray(raw, segmentWhat, this.#budget);
        const first = readRowRef(tuple[0], `${segmentWhat}[0]`, this.#budget);
        const count = readInteger(tuple[1], `${segmentWhat}[1]`, 1);
        const deletedBy = this.#readDeletedBy(tuple[2], "deletes rows", `${segmentWhat}[2]`);
        rows += count;
        assertResourceLimit(rows, this.#budget.limits.maxLines, "rows of table.blocks");
        const [source, index] = first;
        if (typeof source === "number") {
          if (source !== block || index !== nextRow) {
            fail("MALFORMED", `${segmentWhat} is out of order among the rows of the file`);
          }
          nextRow += count;
        } else {
          const operation = this.#operation(source, "inserts rows", segmentWhat);
          const inserted = operation.rows[0];
          if (index !== (inserted?.count ?? 0) || (inserted && operation.block !== block)) {
            fail("MALFORMED", `${segmentWhat} is out of order among the rows of ${source}`);
          }
          operation.block = block;
          operation.rows[0] = { first: inserted?.first ?? first, count: index + count };
        }
        for (const { rows: deleted } of deletedBy) deleted.push({ first, count });
        const segment: RowSegment = {
          first,
          count,
          deletedBy: Object.freeze(deletedBy.map(({ id }) => id)),
        };
        if (deletedBy.length > 0 && !isResident(state, segment)) {
          fail("MALFORMED", `${segmentWhat} deletes rows of a chunk that is not loaded`);
        }
        return Object.freeze(segment);
      });
      if (nextRow !== fileRows) {
        fail("MALFORMED", `${what} holds ${nextRow} of the ${fileRows} rows of the file`);
      }
      blocks.set(block, Object.freeze(segments));
    });
    return blocks;
  }

  /** Check that the text has a line for each row that is in memory and not hidden. */
  #checkLines(state: TableDocumentParts): void {
    const { table, pieceTable, lineIndex } = state;
    const blocks = pieceTable.chunked
      ? [...new Set([...pieceTable.chunkMap.keys(), ...table!.blocks.keys()])].sort((a, b) => a - b)
      : [0];
    let line = 0;
    for (const block of blocks) {
      if (firstLineOfBlock(state, block) !== line) {
        fail("MALFORMED", `the text before chunk ${block} does not have ${line} rows`);
      }
      for (const segment of rowsOfBlock(state, block)) {
        if (isResident(state, segment) && isVisible(table!, segment.first, segment.deletedBy)) {
          line += segment.count;
        }
      }
    }
    if (line !== lineIndex.lineCount - 1 || lineStart(state, line) !== pieceTable.totalLength) {
      fail("MALFORMED", `the text does not have ${line} rows that end with LF`);
    }
    const text = getBytes(pieceTable, byteOffset(0), byteOffset(pieceTable.totalLength));
    if (text.includes(CR)) fail("MALFORMED", "the text of a table holds a CR");
  }

  #readHidden(state: TableDocumentParts): Map<number, HiddenValues> {
    const { table } = state;
    const hidden = new Map<number, HiddenValues>();
    const rowIsHidden = (row: RowRef, block: number, what: string): boolean => {
      const place = blockOfRow(state, row) === block ? findRowPlace(state, row) : null;
      if (place === null) fail("MALFORMED", `${what} is not a row of block ${block}`);
      return !place.visible;
    };
    readArray(this.#source.hidden, "table.hidden", this.#budget).forEach((value, i) => {
      const what = `table.hidden[${i}]`;
      const tuple = readArray(value, what, this.#budget);
      const block = readCount(tuple[0], `${what}[0]`);
      if (hidden.has(block)) fail("MALFORMED", `${what} repeats block ${block}`);
      const rows = new Map<string, HiddenRow>();
      readArray(tuple[1], `${what}[1]`, this.#budget).forEach((raw, j) => {
        const rowWhat = `${what}[1][${j}]`;
        const parts = readArray(raw, rowWhat, this.#budget);
        const row = readRowRef(parts[0], `${rowWhat}[0]`, this.#budget);
        const columns = readShownColumns(parts[1], `${rowWhat}[1]`, this.#columns, this.#budget);
        const text = readString(parts[2], `${rowWhat}[2]`, this.#budget);
        const cells = text.split(CELL_DELIMITER);
        if (cells.length !== columns.length || !cells.every(isEncodedCell)) {
          fail("MALFORMED", `${rowWhat}[2] is not the text of a row`);
        }
        if (!rowIsHidden(row, block, rowWhat) || rows.has(rowKey(row))) {
          fail("MALFORMED", `${rowWhat} is not hidden, or is listed twice`);
        }
        rows.set(rowKey(row), Object.freeze({ row, columns, text }));
      });
      const cells = new Map<string, HiddenCell>();
      readArray(tuple[2], `${what}[2]`, this.#budget).forEach((raw, j) => {
        const cellWhat = `${what}[2][${j}]`;
        const parts = readArray(raw, cellWhat, this.#budget);
        const row = readRowRef(parts[0], `${cellWhat}[0]`, this.#budget);
        const column = readColumnRef(parts[1], `${cellWhat}[1]`, this.#budget);
        const text = readCellText(parts[2], `${cellWhat}[2]`, this.#budget);
        const key = cellKey(row, column);
        const known = columnNumber(this.#columns, column) >= 0;
        const isHidden =
          rowIsHidden(row, block, cellWhat) || columnNumber(table!.visibleColumns, column) < 0;
        if (!known || !isHidden || cells.has(key)) {
          fail("MALFORMED", `${cellWhat} is not hidden, or is listed twice`);
        }
        cells.set(key, Object.freeze({ row, column, text }));
      });
      hidden.set(block, Object.freeze({ rows: asReadonlyMap(rows), cells: asReadonlyMap(cells) }));
    });
    return hidden;
  }
}

// =============================================================================
// History
// =============================================================================

function readKeyDeltas(
  value: unknown,
  what: string,
  { pieceTable }: TableDocumentParts,
  budget: RestoreBudget,
): KeyDeltas {
  let last = -Infinity;
  const deltas = readArray(value, what, budget).map((raw, i) => {
    const pair = readPair(raw, `${what}[${i}]`, budget);
    const key = readPlacementKey(pair[0], `${what}[${i}][0]`);
    if (key <= last || key >= pieceTable.nextExpectedChunk) {
      fail("HISTORY_INVALID", `${what} must have ascending keys of chunks that were loaded`);
    }
    last = key;
    return Object.freeze([key, readInteger(pair[1], `${what}[${i}][1]`)] as const);
  });
  return Object.freeze(deltas);
}

function assertKnownCell(
  state: TableDocumentParts,
  row: RowRef,
  column: ColumnRef,
  what: string,
): void {
  if (blockOfRow(state, row) === null || columnNumber(state.table!.columns, column) < 0) {
    fail("HISTORY_INVALID", `${what} names a row or column that the table does not have`);
  }
}

/** Read a history change that names rows and columns. `state` has its table record. */
export function restoreLogicalChange(
  tuple: readonly unknown[],
  what: string,
  state: TableDocumentParts,
  budget: RestoreBudget,
): LogicalHistoryChange {
  if (tuple[0] === "o") {
    const id = readString(tuple[1], `${what}[1]`, budget);
    if (!state.table!.operations.has(id)) {
      fail("HISTORY_INVALID", `${what} names operation ${id}, which the table does not have`);
    }
    return Object.freeze({
      type: "operation",
      id,
      keyDeltas: readKeyDeltas(tuple[2], `${what}[2]`, state, budget),
      keptBytes: readCount(tuple[3], `${what}[3]`),
    });
  }
  const row = readRowRef(tuple[1], `${what}[1]`, budget);
  const column = readColumnRef(tuple[2], `${what}[2]`, budget);
  assertKnownCell(state, row, column, what);
  return Object.freeze({
    type: "cell-set",
    row,
    column,
    before: readCellText(tuple[3], `${what}[3]`, budget),
    after: readCellText(tuple[4], `${what}[4]`, budget),
    keyDeltas: readKeyDeltas(tuple[5], `${what}[5]`, state, budget),
  });
}

/** Read a history selection that names cells. */
export function restoreCellSelection(
  source: Record<string, unknown>,
  what: string,
  state: TableDocumentParts,
  budget: RestoreBudget,
): HistoryCellSelectionState {
  const readPosition = (value: unknown, positionWhat: string): CellPosition | null => {
    if (value === null) return null;
    const tuple = readArray(value, positionWhat, budget);
    const row = readRowRef(tuple[0], `${positionWhat}[0]`, budget);
    const column = readColumnRef(tuple[1], `${positionWhat}[1]`, budget);
    assertKnownCell(state, row, column, positionWhat);
    return Object.freeze({ row, column, offset: readCount(tuple[2], `${positionWhat}[2]`) });
  };
  const cells = readArray(source.cells, `${what}.cells`, budget).map((value, i) => {
    const [anchor, head] = readPair(value, `${what}.cells[${i}]`, budget);
    return Object.freeze({
      anchor: readPosition(anchor, `${what}.cells[${i}][0]`),
      head: readPosition(head, `${what}.cells[${i}][1]`),
    });
  });
  const primaryIndex = readCount(source.primaryIndex, `${what}.primaryIndex`);
  if (primaryIndex >= cells.length) {
    fail("SELECTION_OUT_OF_RANGE", `${what}.primaryIndex names none of ${cells.length} ranges`);
  }
  return Object.freeze({
    cells: Object.freeze(cells) as unknown as HistoryCellSelectionState["cells"],
    primaryIndex,
  });
}

/**
 * Check that a stack of a table replays, as `findStackReplayFailure` does for other
 * documents. Undo (`direction` -1) reverts operations that are applied, and redo (1)
 * applies those that are reverted. Text changes stay in the text of their placement
 * key.
 *
 * A column operation changes each earlier chunk's base and resident length equally
 * apart from the recorded key deltas. The difference therefore needs only a prefix
 * sum of those deltas. Only the block containing a text edit needs its new base
 * length. Undo and redo check whether the change stays inside one cell.
 */
export function findTableReplayFailure(
  entries: readonly HistoryEntry[],
  state: TableDocumentParts,
  direction: 1 | -1,
  what: string,
): { readonly index: number; readonly message: string } | null {
  if (entries.length === 0) return null;
  const { pieceTable } = state;
  const table = state.table!;
  const operations = new Map(table.operations);
  // Signed edits by placement key, including key -1 before the first chunk.
  let deltas: LoadedNode | null = null;
  const deltaAt = (key: number) =>
    loadedSumAtOrBelow(deltas, key) - loadedSumAtOrBelow(deltas, key - 1);
  const addDelta = (key: number, bytes: number) => {
    if (bytes !== 0) deltas = putLoaded(deltas, key, deltaAt(key) + bytes);
  };
  let columns: readonly TableColumn[] | undefined = table.visibleColumns;
  const lengths = new Map<number, number>();
  // Block k + 1 holds text with key k. Cache its length before replay deltas
  // until the next column change, even when several edits touch the same row.
  const blockLength = (key: number, resident: number, baseBefore: number): number => {
    if (columns === table.visibleColumns) return resident;
    const block = key + 1;
    const bytes = pieceTable.chunkMap.get(block);
    if (bytes === undefined) return resident;
    const cached = lengths.get(block);
    if (cached !== undefined) return cached;
    columns ??= table.columns.filter(({ ref, deletedBy }) =>
      isVisible({ operations }, ref, deletedBy),
    );
    const initial = loadedLengthAtOrBelow(pieceTable, block) - baseBefore;
    const current = rebuiltLength(fileRowsOfChunk(table, block, bytes), columns);
    const length = resident + current - initial;
    lengths.set(block, length);
    return length;
  };
  try {
    for (let e = entries.length - 1; e >= 0; e--) {
      const { changes } = entries[e]!;
      for (let n = 0; n < changes.length; n++) {
        const i = direction < 0 ? changes.length - 1 - n : n;
        const change = changes[i]!;
        const fails = (problem: string) => ({
          index: e,
          message: `${what}[${e}].changes[${i}] ${problem}`,
        });
        if (isTextChange(change)) {
          const key = change.afterChunk;
          const span = pieceTable.chunked
            ? keySpan(pieceTable.root, key)
            : { start: 0, end: pieceTable.totalLength };
          const baseBefore = loadedLengthAtOrBelow(pieceTable, key);
          const start =
            change.position + baseBefore - span.start - loadedSumAtOrBelow(deltas, key - 1);
          const length = blockLength(key, span.end - span.start, baseBefore) + deltaAt(key);
          const removed = removedLength(change, direction);
          if (start < 0 || start + removed > length) {
            return fails(`lies outside the text with placement key ${change.afterChunk}`);
          }
          addDelta(key, insertedLength(change, direction) - removed);
          continue;
        }
        if (change.type === "operation") {
          const operation = operations.get(change.id)!;
          if (operation.reverted !== direction > 0) {
            return fails(`names operation ${change.id}, which is not there to replay`);
          }
          operations.set(change.id, { ...operation, reverted: !operation.reverted });
          if (operation.columns.length > 0) {
            columns = undefined;
            lengths.clear();
          }
        }
        for (const [key, bytes] of change.keyDeltas) addDelta(key, direction * bytes);
      }
    }
  } catch (error) {
    // Undo and redo report a row of the file that is not valid when they get there.
    if (!(error instanceof TableFormatError)) throw error;
  }
  return null;
}

/**
 * Why text of a table in memory is not in the canonical form, or null. Checks what the
 * file holds as well, since undo can show it again.
 */
export function tableTextProblem(state: DocumentState): string | null {
  const { pieceTable } = state;
  const { chunked, chunkMap, originalBuffer, totalLength } = pieceTable;
  const table = tableOf(state);
  const problem = (bytes: Uint8Array, columns: number, what: string): string | null => {
    const found = canonicalFormProblem(bytes, columns);
    return found === null ? null : `row ${found.row} of ${what} is not valid: ${found.problem}`;
  };
  if (!chunked) {
    const original = unwrapReadonlyUint8Array(originalBuffer);
    const found = problem(original, table.fileColumns!, "the file");
    if (found !== null) return found;
  }
  for (const [chunk, chunkBytes] of chunkMap) {
    const { bytes, columns, hidden } = fileRowsOfChunk(table, chunk, chunkBytes);
    const what = `chunk ${chunk}`;
    let found = problem(bytes, columns.length, what);
    for (const cells of hidden.values()) {
      found ??= problem(unwrapReadonlyUint8Array(cells), 1, what);
    }
    if (found !== null) return found;
  }
  const text = getBytes(pieceTable, byteOffset(0), byteOffset(totalLength));
  return problem(text, table.visibleColumns.length, "the text");
}
