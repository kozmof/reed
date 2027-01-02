/**
 * Keeps the text of a table in the canonical form (see `cell-format.ts`).
 *
 * Text edits stay inside one cell. Only table operations add or remove rows and
 * columns. The checks run when the state holds a table record, so a document
 * that is not a table pays one comparison per edit.
 */

import type { TableState } from "../../types/table.js";
import type { ChunkMetadata, DocumentState } from "../../types/state.js";
import { byteOffset } from "../../types/branded.js";
import {
  CELL_DELIMITER,
  CELL_ESCAPE,
  CR,
  DLE,
  isCellText,
  isEncodedCell,
  LF,
  US,
} from "../core/cell-format.js";
import { getBytes, getRawByte } from "../core/piece-table.js";
import { assertColumnCapacity } from "../core/table-state.js";

export function assertCount(count: number, what: string): void {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(`${what} must be a positive integer: ${count}`);
  }
}

/** Both the convenience API and direct actions must respect the same allocation limit. */
export function assertColumnInsertion(table: TableState, count: number): void {
  assertCount(count, "the number of columns to insert");
  assertColumnCapacity(table.maxColumns, table.columns.length, count);
}

export function assertCellText(text: string): void {
  if (!isEncodedCell(text)) {
    throw new RangeError(`not the text of a cell: ${JSON.stringify(text)}. Encode the value first`);
  }
}

/** Whether an escape pair starts right before `offset`, so `offset` splits it. */
export function splitsEscape({ pieceTable }: DocumentState, offset: number): boolean {
  if (offset === 0 || getRawByte(pieceTable, byteOffset(offset - 1)) !== DLE) return false;
  // A literal DLE is doubled. Count the entire run, even across piece boundaries.
  let start = offset - 1;
  let window = 32;
  while (start > 0) {
    const from = Math.max(0, start - window);
    const bytes = getBytes(pieceTable, byteOffset(from), byteOffset(start));
    while (start > from && bytes[start - from - 1] === DLE) start--;
    if (start > from) break;
    window = Math.min(window * 2, 4096);
  }
  return (offset - start) % 2 === 1;
}

/**
 * Throw unless replacing [start, end) with `text` changes the text of one cell and
 * nothing else. With `escapes`, `text` may hold whole escape pairs, as the edits
 * of another user do.
 *
 * @throws RangeError
 */
export function assertCellEdit(
  state: DocumentState,
  start: number,
  end: number,
  text: string,
  escapes = false,
): void {
  if (escapes ? !isCellText(text) : !isCellText(text) || text.includes(CELL_ESCAPE)) {
    throw new RangeError(
      "text typed into a table cannot hold a line break, " +
        `${JSON.stringify(CELL_DELIMITER)} or ${JSON.stringify(CELL_ESCAPE)}: ` +
        "use table.setCell, which encodes them",
    );
  }
  if (start >= state.pieceTable.totalLength && text.length > 0) {
    throw new RangeError("text cannot go after the last row of a table: use table.insertRow");
  }
  if (end > start) {
    const removed = getBytes(state.pieceTable, byteOffset(start), byteOffset(end));
    if (removed.includes(US) || removed.includes(LF)) {
      throw new RangeError(
        `[${start}, ${end}) reaches past one cell: edits of a table stay inside a cell`,
      );
    }
  }
  for (const offset of end > start ? [start, end] : [start]) {
    if (splitsEscape(state, offset)) {
      throw new RangeError(`offset ${offset} lies inside an escape`);
    }
  }
}

/** Why `columns` and the line counts cannot declare the chunks of a table, or null. */
export function tableDeclarationProblem(
  entries: Iterable<ChunkMetadata>,
  columns: number | undefined,
  maxColumns?: number,
): string | null {
  if (columns === undefined) return "a table needs its number of columns";
  if (!Number.isSafeInteger(columns) || columns < 1) {
    return `columns must be a positive integer: ${columns}`;
  }
  if (maxColumns !== undefined && columns > maxColumns) {
    return `Table exceeds table.maxColumns (${maxColumns})`;
  }
  for (const { chunkIndex, lineCount, byteLength } of entries) {
    if (lineCount === undefined || lineCount < 1) {
      return `chunk ${chunkIndex} of a table needs its number of rows`;
    }
    // Even an empty row needs one delimiter per gap and a final LF.
    if (lineCount > Math.floor(byteLength / columns)) {
      return `chunk ${chunkIndex} cannot fit ${lineCount} rows of ${columns} columns in ${byteLength} bytes`;
    }
  }
  return null;
}

/**
 * Why `data` cannot load as chunk `chunkIndex` of a table, or null. Leaves out the
 * canonical form of each row, which `chunkFormatProblem` checks.
 */
export function tableChunkProblem(
  { table, pieceTable }: Pick<DocumentState, "table" | "pieceTable">,
  chunkIndex: number,
  data: Uint8Array,
): string | null {
  if (table === undefined) return null;
  if (table.fileColumns === null) return "a table needs all of its chunks declared first";
  return rowCountProblem(chunkIndex, data, pieceTable.chunkMetadata.get(chunkIndex)?.lineCount);
}

/** Why `data` is not the `declared` whole rows of chunk `chunkIndex`, or null. */
export function rowCountProblem(
  chunkIndex: number,
  data: Uint8Array,
  declared: number | undefined,
): string | null {
  if (data[data.length - 1] !== LF) return `chunk ${chunkIndex} does not end with LF`;
  if (data.includes(CR)) return `chunk ${chunkIndex} holds a CR`;
  let rows = 0;
  for (let i = data.indexOf(LF); i >= 0; i = data.indexOf(LF, i + 1)) rows++;
  return rows === declared
    ? null
    : `chunk ${chunkIndex} has ${rows} rows, but ${declared} are declared`;
}
