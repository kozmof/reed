/** Plans row-aligned chunks for a table file, and converts each chunk as it loads. */

import type { ChunkMetadata } from "../../types/state.js";
import { TableFormatError } from "../core/cell-format.js";
import { RowConverter, type TableSourceFormat } from "./row-converter.js";

/** The bytes of a file, whole or in pieces cut anywhere. */
export type TableSource = Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export interface PlanRowAlignedChunksOptions {
  /**
   * The format of the source, in UTF-8.
   *
   * - `"csv"` and `"tsv"` read a cell that starts with `"` up to the closing
   *   quote, with `""` for a quote inside it
   * - `"canonical"` is text that is already in the canonical form. It is checked,
   *   and not repaired
   */
  readonly from: TableSourceFormat;
}

/** Row-aligned chunks for a table file. */
export interface RowAlignedPlan {
  /** One entry for every chunk, to declare before the first load. */
  readonly metadata: readonly ChunkMetadata[];
  /** Bytes in all the converted chunks together, for the `totalFileSize` option. */
  readonly totalFileSize: number;
  /** Cells in each row, which is the most any row of the file has. 0 for an empty file. */
  readonly columns: number;
  /** Where each chunk lies in the file, in bytes. */
  readonly sourceRanges: readonly { readonly start: number; readonly end: number }[];
  /**
   * Invalid UTF-8 sequences replaced with U+FFFD. The file may be in another
   * encoding when this is not 0.
   */
  readonly invalidSequences: number;
  /** Whether the file ends inside quotes, which often means a stray quote. */
  readonly unclosedQuote: boolean;
  /**
   * Convert the bytes of `sourceRanges[chunkIndex]` to the bytes to load.
   *
   * @throws RangeError when there is no such chunk or `bytes` has another length
   * @throws TableFormatError when the bytes are not the ones that were planned
   */
  transform(chunkIndex: number, bytes: Uint8Array): Uint8Array;
}

/** The most bytes to convert at once, so that a whole file in one piece needs no large buffer. */
const BLOCK_BYTES = 1 << 16;
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];

async function* blocksOf(source: TableSource): AsyncGenerator<Uint8Array> {
  for await (const piece of source instanceof Uint8Array ? [source] : source) {
    for (let i = 0; i < piece.length; i += BLOCK_BYTES) yield piece.subarray(i, i + BLOCK_BYTES);
  }
}

/**
 * Read a table file once and cut it into chunks that hold whole rows.
 *
 * A chunk holds up to `targetChunkSize` converted bytes, before short rows are
 * padded with empty cells. A longer row gets a chunk of its own. A byte order
 * mark at the start of a CSV or TSV file is left out.
 *
 * @throws RangeError when `targetChunkSize` is not a positive integer
 * @throws TableFormatError when canonical text is not in the canonical form
 *
 * @example
 * ```ts
 * const plan = await planRowAlignedChunks(file.stream(), 65_536, { from: "csv" });
 * const loader = {
 *   async loadChunk(chunkIndex: number) {
 *     const { start, end } = plan.sourceRanges[chunkIndex]!;
 *     const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
 *     return plan.transform(chunkIndex, bytes);
 *   },
 * };
 * ```
 *
 * @complexity O(n) in the length of the source, holding one chunk in memory
 */
export async function planRowAlignedChunks(
  source: TableSource,
  targetChunkSize: number,
  { from }: PlanRowAlignedChunksOptions,
): Promise<RowAlignedPlan> {
  if (!Number.isSafeInteger(targetChunkSize) || targetChunkSize <= 0) {
    throw new RangeError(
      `planRowAlignedChunks: targetChunkSize must be a positive integer: ${String(targetChunkSize)}`,
    );
  }
  if (from !== "csv" && from !== "tsv" && from !== "canonical") {
    throw new TypeError(`planRowAlignedChunks: unknown format ${JSON.stringify(from)}`);
  }

  const chunks: { byteLength: number; rows: number; cells: number }[] = [];
  const sourceRanges: { start: number; end: number }[] = [];
  let columns = 0;
  let invalidSequences = 0;
  // The chunk being filled.
  let start = 0;
  let end = 0;
  let length = 0;
  let rows = 0;
  let cells = 0;
  const closeChunk = () => {
    const taken = converter.take(length);
    invalidSequences += taken.invalidSequences;
    chunks.push({ byteLength: taken.bytes.length, rows, cells });
    sourceRanges.push(Object.freeze({ start, end }));
    start = end;
    length = rows = cells = 0;
  };
  const onRow = (sourceEnd: number, converted: number, rowCells: number) => {
    if (rows > 0 && converted > targetChunkSize) {
      converted -= length;
      closeChunk();
    }
    end = sourceEnd;
    length = converted;
    rows++;
    cells += rowCells;
    columns = Math.max(columns, rowCells);
  };

  let converter = new RowConverter({ from, onRow });
  // Bytes held back while they may be the start of a byte order mark.
  let head: number[] | null = from === "canonical" ? null : [];
  const pushHead = () => {
    if (head === null) return;
    if (head.length === BYTE_ORDER_MARK.length) {
      start = end = head.length;
      converter = new RowConverter({ from, start, onRow });
    } else converter.push(Uint8Array.from(head));
    head = null;
  };
  for await (const block of blocksOf(source)) {
    let i = 0;
    while (head !== null && i < block.length) {
      if (block[i] === BYTE_ORDER_MARK[head.length]) head.push(block[i++]!);
      else pushHead();
      if (head?.length === BYTE_ORDER_MARK.length) pushHead();
    }
    converter.push(block.subarray(i));
  }
  pushHead();
  const unclosedQuote = converter.end();
  if (rows > 0) closeChunk();

  // The width is known only now. Each cell a row lacks takes one delimiter.
  const metadata = chunks.map((chunk, chunkIndex) =>
    Object.freeze({
      chunkIndex,
      byteLength: chunk.byteLength + chunk.rows * columns - chunk.cells,
      lineCount: chunk.rows,
    }),
  );
  return Object.freeze({
    metadata: Object.freeze(metadata),
    totalFileSize: metadata.reduce((sum, { byteLength }) => sum + byteLength, 0),
    columns,
    sourceRanges: Object.freeze(sourceRanges),
    invalidSequences,
    unclosedQuote,
    transform(chunkIndex: number, bytes: Uint8Array): Uint8Array {
      const range = sourceRanges[chunkIndex];
      if (range === undefined) throw new RangeError(`transform: there is no chunk ${chunkIndex}`);
      if (bytes.length !== range.end - range.start) {
        throw new RangeError(
          `transform: chunk ${chunkIndex} has ${range.end - range.start} bytes in the file; ` +
            `got ${bytes.length}`,
        );
      }
      const chunk = new RowConverter({ from, columns, start: range.start });
      chunk.push(bytes);
      chunk.end();
      const converted = chunk.take().bytes;
      if (converted.length !== metadata[chunkIndex]!.byteLength) {
        throw new TableFormatError(
          `transform: chunk ${chunkIndex} is not the one that was planned`,
        );
      }
      return converted;
    },
  });
}
