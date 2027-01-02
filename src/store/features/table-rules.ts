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
import { pieceByteRanges } from "../core/decoded-metrics.js";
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

/** The run of DLE bytes immediately before the previous edit's start, possibly empty. */
interface EscapeRun {
  start: number;
  end: number;
}

function escapeRunStart({ pieceTable }: DocumentState, offset: number, known?: EscapeRun): number {
  // An edit preserves the bytes before its start, even in a remote batch with live offsets.
  const prefix = known !== undefined && offset >= known.start ? known : undefined;
  const floor = prefix?.end ?? 0;
  if (offset <= floor) return prefix?.start ?? 0;
  if (getRawByte(pieceTable, byteOffset(offset - 1)) !== DLE) return offset;
  let start = offset - 1;
  let window = 32;
  while (start > floor) {
    const from = Math.max(floor, start - window);
    const bytes = getBytes(pieceTable, byteOffset(from), byteOffset(start));
    while (start > from && bytes[start - from - 1] === DLE) start--;
    if (start > from) return start;
    window = Math.min(window * 2, 4096);
  }
  return prefix?.start ?? 0;
}

/** A literal DLE is doubled, so an odd run ends inside an escape. */
export function splitsEscape(state: DocumentState, offset: number): boolean {
  return (offset - escapeRunStart(state, offset)) % 2 === 1;
}

/**
 * Throw unless replacing [start, end) with `text` changes the text of one cell and
 * nothing else. With `escapes`, `text` may hold whole escape pairs, as the edits
 * of another user do. Pass one initially empty `previous` run per batch.
 *
 * @throws RangeError
 */
export function assertCellEdit(
  state: DocumentState,
  start: number,
  end: number,
  text: string,
  escapes = false,
  previous?: EscapeRun,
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
  // A valid start has an even number of preceding DLEs. Track the parity at
  // the end while looking for delimiters, including across buffer seams.
  let splitEnd = false;
  if (end > start) {
    for (const range of pieceByteRanges(state.pieceTable, start, end)) {
      for (let i = range.start; i < range.end; i++) {
        const byte = range.bytes[i];
        if (byte === US || byte === LF) {
          throw new RangeError(
            `[${start}, ${end}) reaches past one cell: edits of a table stay inside a cell`,
          );
        }
        splitEnd = byte === DLE && !splitEnd;
      }
    }
  }
  const runStart = escapeRunStart(state, start, previous);
  if ((start - runStart) % 2 === 1) throw new RangeError(`offset ${start} lies inside an escape`);
  if (splitEnd) throw new RangeError(`offset ${end} lies inside an escape`);
  if (previous !== undefined) {
    previous.start = runStart;
    previous.end = start;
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
