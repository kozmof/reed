/** Plans row-aligned chunks for a table file, and converts each chunk as it loads. */

import type { ReadonlyUint8Array } from "../../types/branded.js";
import type { ChunkMetadata } from "../../types/state.js";
import { isUint8Array, unwrapReadonlyUint8Array } from "../core/runtime-readonly.js";
import { TableFormatError } from "../core/cell-format.js";
import { RowConverter, type TableSourceFormat } from "./row-converter.js";

/** The bytes of a file, whole or in pieces cut anywhere. */
export type TableSource =
  | ReadonlyUint8Array
  | Iterable<ReadonlyUint8Array>
  | AsyncIterable<ReadonlyUint8Array>;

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
  /** Maximum number of rows in the file. */
  readonly maxRows?: number;
  /** Maximum number of cells in the widest row. */
  readonly maxColumns?: number;
  /** Maximum converted bytes in any chunk, including padding and oversized rows. */
  readonly maxChunkBytes?: number;
  /** Maximum converted bytes in the whole file, including padding. */
  readonly maxTotalBytes?: number;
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
   * @throws TableFormatError when the source fingerprint or converted size differs from the plan
   */
  transform(chunkIndex: number, bytes: ReadonlyUint8Array): Uint8Array;
}

/** The most bytes to convert at once, so that a whole file in one piece needs no large buffer. */
const BLOCK_BYTES = 1 << 16;
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];

// Two rolling 32-bit checksums detect accidental changes to the raw source,
// including changes that disappear during conversion. Keep the prefix at
// each boundary so a loader can verify any one range independently.
type Fingerprint = { a: number; b: number };
const INITIAL: Fingerprint = { a: 0x811c9dc5, b: 5381 };

function updateFingerprint(hash: Fingerprint, bytes: Uint8Array, start: number, end: number): void {
  let { a, b } = hash;
  for (let i = start; i < end; i++) {
    const byte = bytes[i]!;
    a = Math.imul(a ^ byte, 0x01000193);
    b = (Math.imul(b, 33) + byte) | 0;
  }
  hash.a = a;
  hash.b = b;
}

async function* blocksOf(source: TableSource): AsyncGenerator<Uint8Array> {
  // Treat even an empty non-byte view as one invalid piece.
  const pieces = ArrayBuffer.isView(source) || isUint8Array(source) ? [source] : source;
  for await (const piece of pieces) {
    if (!isUint8Array(piece)) {
      throw new TypeError("planRowAlignedChunks: expected Uint8Array pieces");
    }
    const bytes = unwrapReadonlyUint8Array(piece);
    for (let i = 0; i < bytes.length; i += BLOCK_BYTES) yield bytes.subarray(i, i + BLOCK_BYTES);
  }
}

/**
 * Read a table file once and cut it into chunks that hold whole rows.
 *
 * A chunk holds up to `targetChunkSize` converted bytes after UTF-8 repair, before short rows are
 * padded with empty cells. A longer row gets a chunk of its own. A byte order
 * mark at the start of a CSV or TSV file is left out.
 *
 * @throws RangeError when the target or a limit is not a positive safe integer,
 * or when the converted table exceeds a limit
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
 * @complexity O(n) in the length of the source, holding one row plus the plan in memory
 */
export async function planRowAlignedChunks(
  source: TableSource,
  targetChunkSize: number,
  {
    from,
    maxRows = Number.MAX_SAFE_INTEGER,
    maxColumns = Number.MAX_SAFE_INTEGER,
    maxChunkBytes = Number.MAX_SAFE_INTEGER,
    maxTotalBytes = Number.MAX_SAFE_INTEGER,
  }: PlanRowAlignedChunksOptions,
): Promise<RowAlignedPlan> {
  for (const [name, value] of Object.entries({
    targetChunkSize,
    maxRows,
    maxColumns,
    maxChunkBytes,
    maxTotalBytes,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`planRowAlignedChunks: ${name} must be a positive safe integer`);
    }
  }
  if (from !== "csv" && from !== "tsv" && from !== "canonical") {
    throw new TypeError(`planRowAlignedChunks: unknown format ${JSON.stringify(from)}`);
  }

  const chunks: { byteLength: number; rows: number; cells: number }[] = [];
  const fingerprints: Fingerprint[] = [INITIAL];
  const hash = { ...INITIAL };
  // The next row determines whether the previous row ended a chunk. Save
  // the fingerprint at the last whole row, even if a block cuts the next.
  const lastRow = { ...INITIAL };
  let currentBlock: Uint8Array = new Uint8Array();
  let blockStart = 0;
  let hashed = 0;
  const hashThrough = (offset: number) => {
    updateFingerprint(hash, currentBlock, hashed - blockStart, offset - blockStart);
    hashed = offset;
  };
  const sourceRanges: { start: number; end: number }[] = [];
  let columns = 0;
  let totalRows = 0;
  let valueBytes = 0;
  let invalidSequences = 0;
  // The chunk being filled.
  let start = 0;
  let end = 0;
  let length = 0;
  let rows = 0;
  let cells = 0;
  const closeChunk = () => {
    chunks.push({ byteLength: length, rows, cells });
    fingerprints.push({ ...lastRow });
    sourceRanges.push(Object.freeze({ start, end }));
    start = end;
    length = rows = cells = 0;
  };
  // An unfinished row may end up in a chunk of its own. Charge only its
  // minimum padded size until we know where the chunk boundary falls.
  const checkRow = (converted: number, rowCells: number) => {
    if (totalRows >= maxRows) throw new RangeError("Table exceeds maxRows");
    if (rowCells > maxColumns) throw new RangeError("Table exceeds maxColumns");
    const width = Math.max(columns, rowCells);
    const padded = converted + (width - rowCells);
    if (padded > maxChunkBytes) throw new RangeError("Row exceeds maxChunkBytes");
    if (valueBytes + totalRows * width + padded > maxTotalBytes) {
      throw new RangeError("Table exceeds maxTotalBytes");
    }
  };
  const onRow = (sourceEnd: number, converted: number, rowCells: number, invalid: number) => {
    checkRow(converted, rowCells);
    totalRows++;
    columns = Math.max(columns, rowCells);
    // Exclude delimiters and LF here. Each row adds one byte per column
    // at the final width, including padding.
    valueBytes += converted - rowCells;
    if (rows > 0 && length + converted > targetChunkSize) closeChunk();
    hashThrough(sourceEnd);
    lastRow.a = hash.a;
    lastRow.b = hash.b;
    invalidSequences += invalid;
    end = sourceEnd;
    length += converted;
    rows++;
    cells += rowCells;
    if (length - cells + rows * columns > maxChunkBytes) {
      throw new RangeError(`Chunk ${chunks.length} exceeds maxChunkBytes`);
    }
  };

  const options = { from, onRow, onPartialRow: checkRow };
  let converter = new RowConverter(options);
  const push = (bytes: Uint8Array) => {
    currentBlock = bytes;
    blockStart = hashed;
    converter.push(bytes);
    hashThrough(blockStart + bytes.length);
  };
  // Bytes held back while they may be the start of a byte order mark.
  let head: number[] | null = from === "canonical" ? null : [];
  const pushHead = () => {
    if (head === null) return;
    if (head.length === BYTE_ORDER_MARK.length) {
      start = end = hashed = head.length;
      converter = new RowConverter({ ...options, start });
    } else push(Uint8Array.from(head));
    head = null;
  };
  for await (const block of blocksOf(source)) {
    let i = 0;
    while (head !== null && i < block.length) {
      if (block[i] === BYTE_ORDER_MARK[head.length]) head.push(block[i++]!);
      else pushHead();
      if (head?.length === BYTE_ORDER_MARK.length) pushHead();
    }
    push(block.subarray(i));
  }
  pushHead();
  const unclosedQuote = converter.end();
  if (rows > 0) closeChunk();

  // The width is known only now. Each cell a row lacks takes one delimiter.
  const metadata = chunks.map((chunk, chunkIndex) => {
    const byteLength = chunk.byteLength - chunk.cells + chunk.rows * columns;
    if (byteLength > maxChunkBytes) {
      throw new RangeError(`Chunk ${chunkIndex} exceeds maxChunkBytes`);
    }
    return Object.freeze({ chunkIndex, byteLength, lineCount: chunk.rows });
  });
  return Object.freeze({
    metadata: Object.freeze(metadata),
    totalFileSize: valueBytes + totalRows * columns,
    columns,
    sourceRanges: Object.freeze(sourceRanges),
    invalidSequences,
    unclosedQuote,
    transform: createTransform(from, columns, sourceRanges, metadata, fingerprints),
  });
}

// Capture only the finished plan. A view of even the last source block could
// otherwise keep the entire file and the converter's scratch buffer alive.
function createTransform(
  from: TableSourceFormat,
  columns: number,
  sourceRanges: RowAlignedPlan["sourceRanges"],
  metadata: RowAlignedPlan["metadata"],
  fingerprints: readonly Fingerprint[],
): RowAlignedPlan["transform"] {
  return (chunkIndex, source) => {
    const bytes = unwrapReadonlyUint8Array(source);
    const range = sourceRanges[chunkIndex];
    if (range === undefined) throw new RangeError(`transform: there is no chunk ${chunkIndex}`);
    if (bytes.length !== range.end - range.start) {
      throw new RangeError(
        `transform: chunk ${chunkIndex} has ${range.end - range.start} bytes in the file; ` +
          `got ${bytes.length}`,
      );
    }
    const actual = { ...fingerprints[chunkIndex]! };
    updateFingerprint(actual, bytes, 0, bytes.length);
    const expected = fingerprints[chunkIndex + 1]!;
    if (actual.a !== expected.a || actual.b !== expected.b) {
      throw new TableFormatError(`transform: chunk ${chunkIndex} is not the one that was planned`);
    }
    const chunk = new RowConverter({ from, columns, start: range.start });
    // Bound scratch space for source bytes even when quoting makes the
    // source range much longer than the planned output.
    for (let i = 0; i < bytes.length; i += BLOCK_BYTES) {
      chunk.push(bytes.subarray(i, i + BLOCK_BYTES));
    }
    chunk.end();
    const converted = chunk.take();
    if (converted.length !== metadata[chunkIndex]!.byteLength) {
      throw new TableFormatError(`transform: chunk ${chunkIndex} is not the one that was planned`);
    }
    return converted;
  };
}
