/** Shared state and bookkeeping for structural table operations. */

import type { DocumentState } from "../../types/state.js";
import type {
  KeyDeltas,
  RowRange,
  RowRef,
  TableColumn,
  TableOperation,
  TableState,
} from "../../types/table.js";
import { PersistentMap } from "../core/persistent-map.js";
import { textEncoder } from "../core/encoding.js";
import { cellOfRows, type Rows } from "../core/row-rebuild.js";
import { asReadonlyMap } from "../core/runtime-readonly.js";
import { withState } from "../core/state.js";
import {
  carryBlockIndex,
  fileRowsOfBlock,
  isOperationId,
  rowAfter,
  tableOf,
} from "../core/table-state.js";

/** A document with its table record. */
export type TableDocument = DocumentState & { readonly table: TableState };

export const withTable = (state: DocumentState, table: Partial<TableState>): TableDocument =>
  withState(state, { table: Object.freeze({ ...tableOf(state), ...table }) }) as TableDocument;

/** The text after an operation was applied or reverted. */
export interface Step {
  readonly state: TableDocument;
  readonly keyDeltas: KeyDeltas;
  /** Bytes of values moved to or from `TableState.hidden`, plus shared column defaults. */
  readonly keptBytes: number;
}

/** The operations of a table with `operation` added or replaced. O(log n). */
export const withOperation = ({ operations }: TableState, operation: TableOperation) =>
  asReadonlyMap(PersistentMap.from(operations).with(operation.id, Object.freeze(operation)));

const copyRange = ({ first, count }: RowRange): RowRange =>
  Object.freeze({ first: rowAfter(first, 0), count });

/**
 * Add an operation that is not applied yet, for `toggleOperation` to apply. It changed
 * the rows of `blocks`.
 */
export function addOperation(
  state: DocumentState,
  operation: Omit<TableOperation, "reverted" | "id"> & { readonly id: string },
  table: Partial<TableState>,
  blocks: Iterable<number> = [],
): TableDocument {
  const { operations } = tableOf(state);
  const { id } = operation;
  if (!isOperationId(id)) {
    throw new RangeError(`an operation needs an id without control characters: ${String(id)}`);
  }
  if (operations.has(id)) throw new RangeError(`operation ${id} exists already`);
  const next = withTable(state, {
    ...table,
    // Queries share these targets with undo. Copy caller-owned ranges once.
    // Column refs have already been resolved to immutable refs from the table.
    operations: withOperation(tableOf(state), {
      ...operation,
      rows: Object.freeze(operation.rows.map(copyRange)),
      columns: Object.freeze(operation.columns),
      reverted: true,
    }),
  });
  for (const block of blocks) carryBlockIndex(state, next, block);
  return next;
}

export function assertCount(count: number, what: string): void {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(`${what} must be a positive integer: ${count}`);
  }
}

export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

export const startCell = (rows: Rows | null, row: RowRef, column: TableColumn): Uint8Array =>
  typeof row[0] === "number" ? cellOfRows(rows!, row[1], column) : textEncoder.encode(column.value);

/** The rows of the file in `block`, read on first use. */
export function fileRowsReader(state: DocumentState, block: number): (row: RowRef) => Rows | null {
  let rows: Rows | null = null;
  return (row) => (typeof row[0] === "number" ? (rows ??= fileRowsOfBlock(state, block)) : null);
}
