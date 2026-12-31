/**
 * Keeps the text of a table in the canonical form (see `cell-format.ts`).
 *
 * Text edits stay inside one cell. Only table operations add or remove rows and
 * columns. The checks run when the state holds a table record, so a document
 * that is not a table pays one comparison per edit.
 */

import type { LoadChunkAction, LoadChunksAction } from "../../types/actions.js";
import type { ChunkMetadata, DocumentState } from "../../types/state.js";
import { byteOffset } from "../../types/branded.js";
import {
  canonicalFormProblem,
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
import { unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";

export function assertCellText(text: string): void {
  if (!isEncodedCell(text)) {
    throw new RangeError(`not the text of a cell: ${JSON.stringify(text)}. Encode the value first`);
  }
}

/** Whether an escape pair starts right before `offset`, so `offset` splits it. */
function splitsEscape({ pieceTable }: DocumentState, offset: number): boolean {
  let start = offset;
  while (start > 0 && getRawByte(pieceTable, byteOffset(start - 1)) === DLE) start--;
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
): string | null {
  if (columns === undefined) return "a table needs its number of columns";
  if (!Number.isSafeInteger(columns) || columns < 1) {
    return `columns must be a positive integer: ${columns}`;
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

/**
 * Why a chunk that `action` loads is not in the canonical form, or null, for a store
 * that checks text on load (see `TableConfig.validateOnLoad`).
 */
export function chunkFormatProblem(
  { table, pieceTable }: DocumentState,
  action: LoadChunkAction | LoadChunksAction,
): string | null {
  if (table === undefined || table.fileColumns === null) return null;
  for (const { chunkIndex, data } of action.type === "LOAD_CHUNK" ? [action] : action.chunks) {
    if (pieceTable.chunkMap.has(chunkIndex)) continue;
    const found = canonicalFormProblem(unwrapReadonlyUint8Array(data), table.fileColumns);
    if (found !== null)
      return `row ${found.row} of chunk ${chunkIndex} is not valid: ${found.problem}`;
  }
  return null;
}
