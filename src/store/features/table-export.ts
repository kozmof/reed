/** Writes a table as CSV or TSV. */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import type { ColumnRef, RowRef } from "../../types/table.js";
import {
  canonicalFormProblem,
  CELL_DELIMITER,
  decodeCell,
  TableFormatError,
} from "../core/cell-format.js";
import { contentDecoder, textEncoder, utf8ByteLength } from "../core/encoding.js";
import { findLineAtPosition } from "../core/line-index-query.js";
import { isChunkByteLengthValid } from "../core/chunk-layout.js";
import { getBytes } from "../core/piece-table.js";
import {
  isResident,
  lastBlock,
  linesOfBlock,
  lineStart,
  rowAfter,
  rowsOfBlock,
  type LineRun,
} from "../core/table-state.js";
import { DocumentActions } from "./actions.js";
import { withPersistentChunkMaps } from "./chunk-actions.js";
import { reduceDocument } from "./reducer.js";

export interface ExportTableOptions {
  /**
   * Returns the bytes of a chunk that is not loaded, as for `LOAD_CHUNK`. Without it,
   * a table with such chunks cannot be written.
   */
  readonly loadChunk?: (chunkIndex: number) => Uint8Array | Promise<Uint8Array>;
  /** Returns what to write for the value of a cell. */
  readonly formatCell?: (
    value: string,
    cell: { readonly row: RowRef; readonly column: ColumnRef },
  ) => string;
}

/** The most text to turn into one piece, unless a single row is longer. */
const PIECE_BYTES = 1 << 16;

/**
 * Write the table in `state` as CSV or TSV, in pieces of UTF-8 bytes that together
 * are the file. Rows end with LF, and a cell is quoted only when it has to be.
 *
 * Chunks that are not loaded are read one at a time and get the current columns. They
 * do not stay in memory. The store can change in the meantime, since a state does not.
 *
 * @throws TypeError when `state` is not from a store with `table`
 * @throws RangeError when a chunk is not loaded and `loadChunk` is missing or returns
 * other bytes than declared
 * @throws TableFormatError when a row has the wrong width or its visible cells are
 * malformed, including rows from `loadChunk`. Invalid UTF-8 or escapes confined to
 * deleted columns do not prevent export.
 *
 * @example
 * ```ts
 * const pieces = [];
 * for await (const piece of exportTable(doc.getSnapshot(), "csv", loader)) pieces.push(piece);
 * const file = new Blob(pieces, { type: "text/csv" });
 * ```
 *
 * @complexity Linear in bytes read and written, plus tree lookups per run
 * and piece and the cost of temporarily loading each missing chunk. Updating
 * one chunk's column layout takes O(log k) for k resident layouts.
 */
export async function* exportTable(
  state: DocumentState,
  format: "csv" | "tsv",
  options: ExportTableOptions = {},
): AsyncGenerator<Uint8Array<ArrayBuffer>, void, undefined> {
  if (format !== "csv" && format !== "tsv") {
    throw new TypeError(`exportTable: unknown format ${JSON.stringify(format)}`);
  }
  if (state.table === undefined) {
    throw new TypeError("exportTable: the state is not from a store with the table option");
  }
  const { formatCell } = options;
  const last = lastBlock(state);
  if (last === null) throw new RangeError("exportTable: the chunks are not declared");

  const delimiter = format === "csv" ? "," : "\t";
  // A byte order mark at the start of a file is left out when it is read.
  const quoted = format === "csv" ? /[",\r\n]|^\ufeff/ : /["\t\r\n]|^\ufeff/;
  const columns = state.table.visibleColumns.map(({ ref }) => ref);
  // Many readers take a blank line for no row at all.
  const blank = columns.length === 1 ? /^\s*$/ : null;

  /** One row of the file, for the row named `row` with the text `line`. */
  const writeRow = (line: string, row: RowRef): string => {
    const cells = line.split(CELL_DELIMITER);
    let text = "";
    for (let i = 0; i < cells.length; i++) {
      let value = decodeCell(cells[i]!);
      if (formatCell !== undefined) value = formatCell(value, { row, column: columns[i]! });
      if (i > 0) text += delimiter;
      text += quoted.test(value) || blank?.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
    }
    return `${text}\n`;
  };

  function* writeRun(from: DocumentState, { line, first, count }: LineRun) {
    for (let done = 0; done < count; ) {
      const start = lineStart(from, line + done);
      const target = findLineAtPosition(from.lineIndex.root, byteOffset(start + PIECE_BYTES));
      const until = Math.min(count, Math.max(done + 1, (target?.lineNumber ?? Infinity) - line));
      const bytes = getBytes(
        from.pieceTable,
        byteOffset(start),
        byteOffset(lineStart(from, line + until)),
      );
      // Decoding would replace bytes that are not UTF-8 without a trace.
      const found = canonicalFormProblem(bytes, columns.length);
      if (found !== null) {
        const row = rowAfter(first, done + found.row);
        throw new TableFormatError(`row ${String(row)} is not valid: ${found.problem}`);
      }
      const lines = contentDecoder.decode(bytes).split("\n");
      let piece = "";
      let size = 0;
      for (let i = 0; done < until; i++, done++) {
        // Quoting and formatCell can expand even a short input row.
        const row = writeRow(lines[i]!, rowAfter(first, done));
        const length = utf8ByteLength(row);
        if (size > 0 && size + length > PIECE_BYTES) {
          yield textEncoder.encode(piece);
          piece = "";
          size = 0;
        }
        if (length >= PIECE_BYTES) {
          yield textEncoder.encode(row);
        } else {
          piece += row;
          size += length;
        }
      }
      if (size > 0) yield textEncoder.encode(piece);
    }
  }

  let base: DocumentState | null = null;
  for (let block = 0; block <= last; block++) {
    let loaded = state;
    if (rowsOfBlock(state, block).some((segment) => !isResident(state, segment))) {
      if (options.loadChunk === undefined) {
        throw new RangeError(
          `exportTable: chunk ${block} is not loaded; pass loadChunk to read it`,
        );
      }
      // Loading it into the same state each time gives it the current columns. The
      // result is dropped.
      const data = await options.loadChunk(block);
      const action = DocumentActions.loadChunk(block, data);
      base ??= withPersistentChunkMaps(state);
      const transition = reduceDocument(base, action);
      if (transition.state === base) {
        // A row that is not valid can be why, unless these are not the declared bytes.
        const found = isChunkByteLengthValid(state.pieceTable, block, data.length)
          ? canonicalFormProblem(data, state.table.fileColumns!)
          : null;
        if (found !== null) {
          throw new TableFormatError(`row ${block},${found.row} is not valid: ${found.problem}`);
        }
        throw new RangeError(`exportTable: ${transition.chunkRejected}`);
      }
      loaded = transition.state;
    }
    for (const run of linesOfBlock(loaded, block)) yield* writeRun(loaded, run);
  }
}
