/**
 * Types of the table feature: how rows and columns are named, the operations on
 * them, and the record of both that the state of a store with `table` holds.
 */

import type {
  ChunkIndex,
  ReadonlyUint8Array,
  TableColumnIndex,
  TableFileRowIndex,
  TableRowIndex,
} from "./branded.js";

// =============================================================================
// Configuration
// =============================================================================

/** Options of a store that edits a table. */
export interface TableConfig {
  /**
   * Maximum columns retained by this store, including hidden columns (default 65,536).
   * Deleting a column preserves its reference and does not free a slot.
   * Choose a positive integer up to 2^32 - 1. Pass it again when reopening a checkpoint.
   */
  readonly maxColumns?: number;
  /**
   * When to check that loaded text is in the canonical form (default: `"lazy"`).
   *
   * `"lazy"` checks a row on cell reads, cell assignments and row deletion.
   * Column operations that rebuild an unedited chunk check row widths only.
   * Invalid UTF-8 or escapes can therefore remain in visible or hidden cells.
   * Use `"eager"` to check the entire input on load. Both modes require
   * nonempty input to end with LF and contain no CR.
   */
  readonly validateOnLoad?: "lazy" | "eager";
}

// =============================================================================
// References
// =============================================================================

/**
 * Names a column for as long as the document lives: its number in the file, or
 * the operation that inserted it and its place among the columns of that operation.
 */
export type ColumnRef = number | readonly [operation: string, index: number];

/**
 * Names a row for as long as the document lives: its chunk in the file and its
 * place in that chunk, or the operation that inserted it and its place among the
 * rows of that operation. A document that does not load in chunks is chunk 0.
 */
export type RowRef =
  | readonly [chunkIndex: number, row: number]
  | readonly [operation: string, index: number];

/** `count` rows in a row, from `first` on. The second part of the reference counts up. */
export interface RowRange {
  readonly first: RowRef;
  readonly count: number;
}

// =============================================================================
// State
// =============================================================================

/** A column of the table, which operations can hide. */
export interface TableColumn {
  readonly ref: ColumnRef;
  /** What a cell of an inserted column holds until it is edited, as cell text. */
  readonly value: string;
  /** The operations that delete it. */
  readonly deletedBy: readonly string[];
}

/** Rows next to each other that the same operations inserted and deleted. */
export interface RowSegment extends RowRange {
  readonly deletedBy: readonly string[];
}

/** A row or column operation. Undo reverts it, and redo brings it back. */
export interface TableOperation {
  readonly id: string;
  /** Block that holds the rows it inserted (see `TableState.blocks`). */
  readonly block: number;
  /** The rows it inserted or deleted. */
  readonly rows: readonly RowRange[];
  /** The columns it inserted or deleted. */
  readonly columns: readonly ColumnRef[];
  readonly reverted: boolean;
}

/** Text of a hidden row whose cells are not all what they started as. */
export interface HiddenRow {
  readonly row: RowRef;
  /** The columns `text` has cells for. */
  readonly columns: readonly TableColumn[];
  /** The cells, joined with the cell delimiter. */
  readonly text: string;
}

/** Text of a cell in a hidden column that is not what the cell started as. */
export interface HiddenCell {
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly text: string;
}

/** Edited values that no text holds, because their row or column is hidden. */
export interface HiddenValues {
  readonly rows: ReadonlyMap<string, HiddenRow>;
  readonly cells: ReadonlyMap<string, HiddenCell>;
}

/** The columns a loaded chunk was last built with. */
export interface ChunkColumns {
  /** The columns its bytes hold. */
  readonly columns: readonly TableColumn[];
  /**
   * The cells of its other file columns, by column number. Each is the text of one
   * column, with an LF after every cell.
   */
  readonly hidden: ReadonlyMap<number, ReadonlyUint8Array>;
}

/**
 * The record of a table: every row and column, hidden ones included, and the
 * operations that inserted and deleted them. The state of a store created with
 * `table` always holds one.
 */
export interface TableState {
  /** Limit on columns, including those hidden by deletion or undo. */
  readonly maxColumns: number;
  /** Columns of the file, or null until a chunked document declares them. */
  readonly fileColumns: number | null;
  /** Rows of the file, for a document that does not load in chunks. Else 0. */
  readonly fileRows: number;
  /** Every column, in order. */
  readonly columns: readonly TableColumn[];
  /** The columns that no operation hides. A new array only when they change. */
  readonly visibleColumns: readonly TableColumn[];
  readonly operations: ReadonlyMap<string, TableOperation>;
  /**
   * Rows of the blocks that operations changed, in order. Block `k` holds the rows
   * after the last row of chunk `k - 1`, up to the last row of chunk `k`. All of
   * its text has the placement key `k - 1`.
   */
  readonly blocks: ReadonlyMap<number, readonly RowSegment[]>;
  /** Edited values of hidden rows and columns, by block. */
  readonly hidden: ReadonlyMap<number, HiddenValues>;
  /** Loaded chunks that do not hold the bytes of the file as they are. */
  readonly chunkColumns: ReadonlyMap<number, ChunkColumns>;
  /** Bytes of `chunkColumns` that no chunk holds: the cells of hidden columns. */
  readonly hiddenChunkBytes: number;
}

// =============================================================================
// Changes
// =============================================================================

/** Inserts rows next to a row. */
export interface RowInsertChange {
  readonly type: "row-insert";
  /** Name of the operation. No other operation of the document may have it. */
  readonly id: string;
  /** The row to insert next to, or null for the end of a table with no row to name. */
  readonly anchor: RowRef | null;
  readonly side: "before" | "after";
  /** Placement key of the new rows (see `TableState.blocks`). */
  readonly afterChunk: number;
  /** The columns `rows` has cells for. Other cells get what their column starts with. */
  readonly columns: readonly ColumnRef[];
  /** Cells in the order of `columns`, joined with US. Use "" for each row if `columns` is empty. */
  readonly rows: readonly string[];
}

export interface RowDeleteChange {
  readonly type: "row-delete";
  readonly id: string;
  readonly rows: readonly RowRange[];
}

export interface ColumnInsertChange {
  readonly type: "column-insert";
  readonly id: string;
  /** The column to insert before, or null for the end. */
  readonly before: ColumnRef | null;
  readonly count: number;
  /** Text of the new cells of every row (default: empty). */
  readonly value?: string;
}

export interface ColumnDeleteChange {
  readonly type: "column-delete";
  readonly id: string;
  readonly columns: readonly ColumnRef[];
}

/** Replaces the text of a cell. */
export interface CellSetChange {
  readonly type: "cell-set";
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly value: string;
}

/** A change to a table, for `APPLY_TABLE_CHANGES`. */
export type TableEdit =
  | RowInsertChange
  | RowDeleteChange
  | ColumnInsertChange
  | ColumnDeleteChange
  | CellSetChange;

/** Undoes a row or column operation, or redoes it. */
export interface RevertChange {
  readonly type: "revert";
  /** Name of the operation. */
  readonly target: string;
  /** True for undo, and false for redo. */
  readonly reverted: boolean;
}

/** Replaces part of the text of a cell, as typing does. */
export interface CellEditChange {
  readonly type: "cell-edit";
  readonly row: RowRef;
  readonly column: ColumnRef;
  /** Bytes from the start of the cell's text, as [start, end). */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** A change to a table, as a `table-change` event reports it. */
export type TableChange = TableEdit | RevertChange | CellEditChange;

// =============================================================================
// History
// =============================================================================

/** Bytes that a change added, by placement key. Leaves out what a chunk that nobody
 * edited gains or loses with the columns. */
export type KeyDeltas = readonly (readonly [afterChunk: number, bytes: number])[];

/** A row or column operation in history, which undo reverts by its name. */
export interface HistoryTableOperation {
  readonly type: "operation";
  readonly id: string;
  readonly keyDeltas: KeyDeltas;
  /**
   * UTF-8 bytes kept for deleted cells, inserted rows and shared column defaults.
   * Each column operation counts a default once per insertion that supplied it.
   */
  readonly keptBytes: number;
}

/** A replaced cell in history. */
export interface HistoryCellSet {
  readonly type: "cell-set";
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly before: string;
  readonly after: string;
  readonly keyDeltas: KeyDeltas;
}

/** A history change that names rows and columns instead of holding a position. */
export type LogicalHistoryChange = HistoryTableOperation | HistoryCellSet;

/** A place in a cell. */
export interface CellPosition {
  readonly row: RowRef;
  readonly column: ColumnRef;
  /** Bytes from the start of the cell's text. */
  readonly offset: number;
}

/** A selection range in the history of a table. Null stands for the end of the text. */
export interface HistoryCellRange {
  readonly anchor: CellPosition | null;
  readonly head: CellPosition | null;
}

// =============================================================================
// Locations
// =============================================================================

/** Where a row is. File rows count every row of the file that is not deleted. */
export type RowLocation =
  | { readonly status: "visible"; readonly row: TableRowIndex; readonly fileRow: TableFileRowIndex }
  | {
      readonly status: "unloaded";
      readonly chunkIndex: ChunkIndex;
      readonly fileRow: TableFileRowIndex;
    }
  /** `fileRow` is the row that follows. */
  | { readonly status: "deleted"; readonly fileRow: TableFileRowIndex };

/** Where a column is. */
export type ColumnLocation =
  | { readonly status: "visible"; readonly column: TableColumnIndex }
  /** `column` is the visible column that follows. */
  | { readonly status: "deleted"; readonly column: TableColumnIndex };

/** The rows and columns that an operation inserted or deleted, hidden ones included. */
export interface OperationTargets {
  readonly rows: readonly RowRange[];
  readonly columns: readonly ColumnRef[];
}
