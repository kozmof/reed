/**
 * Types of the table feature: how rows and columns are named, the operations on
 * them, and the record of both that the state of a store with `table` holds.
 */

import type { ReadonlyUint8Array } from "./branded.js";

// =============================================================================
// Configuration
// =============================================================================

/** Options of a store that edits a table. */
export interface TableConfig {
  /**
   * When to check that loaded text is in the canonical form (default: `"lazy"`).
   *
   * `"lazy"` checks a row when it is first read or changed by a table operation,
   * which throws a `TableFormatError` for a bad row. `"eager"` checks everything
   * on load, for text that did not come from `planRowAlignedChunks`.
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

/** Text of a hidden row that is not what the file holds. */
export interface HiddenRow {
  readonly row: RowRef;
  /** The columns `text` has cells for. */
  readonly columns: readonly TableColumn[];
  /** The cells, joined with the cell delimiter. */
  readonly text: string;
}

/** Text of a cell in a hidden column that is not what the file holds. */
export interface HiddenCell {
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly text: string;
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
  readonly hiddenRows: ReadonlyMap<string, HiddenRow>;
  readonly hiddenCells: ReadonlyMap<string, HiddenCell>;
  /** Loaded chunks that do not hold the bytes of the file as they are. */
  readonly chunkColumns: ReadonlyMap<number, ChunkColumns>;
}
