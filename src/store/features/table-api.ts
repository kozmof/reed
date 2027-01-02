/**
 * The `table` functions of a store that edits a table.
 *
 * They take row and column numbers, and name the rows and columns in the action they
 * dispatch. The reducer checks what it is given, so the checks here are those that
 * need the numbers.
 */

import type { DocumentStore, TableApi } from "../../types/store.js";
import type { DocumentState } from "../../types/state.js";
import type { ColumnRef, RowRange, RowRef, TableEdit } from "../../types/table.js";
import { CELL_DELIMITER, encodeCell } from "../core/cell-format.js";
import { getRowCount } from "../core/cell-index.js";
import { allLinesResident } from "../core/chunk-layout.js";
import {
  findRowPlace,
  keyOfBlock,
  lastBlock,
  rowAfter,
  rowsFromLine,
  rowsOfBlock,
  tableOf,
} from "../core/table-state.js";
import { DocumentActions } from "./actions.js";
import { assertColumnInsertion, assertCount } from "./table-rules.js";

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const ID_PREFIX_LENGTH = 10;

/** A name for the operations of one store that no other store picks. */
function randomPrefix(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(ID_PREFIX_LENGTH));
  return Array.from(bytes, (byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join("");
}

function assertIndex(value: number, limit: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value >= limit) {
    throw new RangeError(`there is no ${what} ${value}: the table has ${limit} in memory`);
  }
}

function assertAvailable(count: number, available: number, what: string): void {
  assertCount(count, `the number of ${what}`);
  if (count > available) {
    throw new RangeError(`there are only ${available} ${what} from there, not ${count}`);
  }
}

/** The names of `count` rows from `row` on. */
function rowRefs(state: DocumentState, row: number, count: number): RowRef[] {
  const refs: RowRef[] = [];
  for (const { first, count: found } of rowsFromLine(state, row, count)) {
    for (let i = 0; i < found; i++) refs.push(rowAfter(first, i));
  }
  return refs;
}

/** Placement key of rows inserted on `side` of `anchor` (see `TableState.blocks`). */
function insertedRowKey(state: DocumentState, anchor: RowRef, side: "before" | "after"): number {
  const { block, segment, offset } = findRowPlace(state, anchor)!;
  const rows = rowsOfBlock(state, block);
  const isLast = segment === rows.length - 1 && offset === rows[segment]!.count - 1;
  const next = side === "after" && isLast && typeof anchor[0] === "number";
  return keyOfBlock(state.pieceTable, next ? block + 1 : block);
}

export function createTableApi(store: Pick<DocumentStore, "getSnapshot" | "dispatch">): TableApi {
  const prefix = randomPrefix();
  let operations = 0;
  const nextId = (): string => `${prefix}${(operations++).toString(36)}`;
  const apply = (changes: readonly TableEdit[]): void => {
    store.dispatch(DocumentActions.applyTableChanges(changes));
  };

  const pasteCells: TableApi["pasteCells"] = (row, col, cells) => {
    const state = store.getSnapshot();
    const { visibleColumns } = tableOf(state);
    const rows = getRowCount(state).resident;
    if (cells.length === 0) return;
    assertIndex(row, rows, "row");
    assertIndex(col, visibleColumns.length, "column");
    assertAvailable(cells.length, rows - row, "rows");
    const refs = rowRefs(state, row, cells.length);
    apply(
      cells.flatMap((values, i) => {
        if (values.length > 0)
          assertAvailable(values.length, visibleColumns.length - col, "columns");
        return values.map((value, j) => ({
          type: "cell-set" as const,
          row: refs[i]!,
          column: visibleColumns[col + j]!.ref,
          value: encodeCell(value),
        }));
      }),
    );
  };

  const insertRows: TableApi["insertRows"] = (row, rows, { side = "before" } = {}) => {
    const state = store.getSnapshot();
    const { visibleColumns } = tableOf(state);
    if (rows.length === 0) return;
    const resident = getRowCount(state).resident;
    let anchor: RowRef | null = null;
    let afterChunk: number;
    if (resident === 0) {
      assertIndex(row, 1, "row");
      if (!allLinesResident(state)) {
        throw new RangeError("load a chunk before inserting rows, to say where they go");
      }
      afterChunk = keyOfBlock(state.pieceTable, lastBlock(state) ?? 0);
    } else {
      assertIndex(row, resident, "row");
      anchor = rowRefs(state, row, 1)[0]!;
      afterChunk = insertedRowKey(state, anchor, side);
    }
    const width = visibleColumns.length;
    const texts = rows.map((values) => {
      if (values.length > width) {
        throw new RangeError(`a row has ${values.length} values in a table of ${width} columns`);
      }
      const cells = Array.from({ length: width }, (_, i) => encodeCell(values[i] ?? ""));
      return cells.join(CELL_DELIMITER);
    });
    const columns = visibleColumns.map(({ ref }) => ref);
    const id = nextId();
    apply([{ type: "row-insert", id, anchor, side, afterChunk, columns, rows: texts }]);
  };

  return Object.freeze<TableApi>({
    setCell: (row, col, value) => pasteCells(row, col, [[value]]),
    pasteCells,
    insertRow: (row, values = [], options = {}) => insertRows(row, [values], options),
    insertRows,

    deleteRow(row, count = 1) {
      const state = store.getSnapshot();
      const resident = getRowCount(state).resident;
      assertIndex(row, resident, "row");
      assertAvailable(count, resident - row, "rows");
      const rows: RowRange[] = Array.from(rowsFromLine(state, row, count), (run) => ({
        first: run.first,
        count: run.count,
      }));
      apply([{ type: "row-delete", id: nextId(), rows }]);
    },

    insertColumn(col, { count = 1, value = "", values } = {}) {
      const state = store.getSnapshot();
      const table = tableOf(state);
      const { visibleColumns } = table;
      assertIndex(col, visibleColumns.length + 1, "place for a column");
      assertColumnInsertion(table, count);
      const id = nextId();
      const before: ColumnRef | null = visibleColumns[col]?.ref ?? null;
      const changes: TableEdit[] = [
        { type: "column-insert", id, before, count, value: encodeCell(value) },
      ];
      if (values !== undefined) {
        const rows = getRowCount(state).resident;
        if (!allLinesResident(state)) {
          throw new RangeError("a column with a value for each row needs every row loaded");
        }
        if (values.length !== rows || values.some((row) => row.length > count)) {
          throw new RangeError(
            `values needs an array for each of the ${rows} rows, with at most ${count} values`,
          );
        }
        rowRefs(state, 0, rows).forEach((row, i) =>
          values[i]!.forEach((cell, j) =>
            changes.push({ type: "cell-set", row, column: [id, j], value: encodeCell(cell) }),
          ),
        );
      }
      apply(changes);
    },

    deleteColumn(col, count = 1) {
      const { visibleColumns } = tableOf(store.getSnapshot());
      assertIndex(col, visibleColumns.length, "column");
      assertAvailable(count, visibleColumns.length - col, "columns");
      const columns = visibleColumns.slice(col, col + count).map(({ ref }) => ref);
      apply([{ type: "column-delete", id: nextId(), columns }]);
    },
  });
}
