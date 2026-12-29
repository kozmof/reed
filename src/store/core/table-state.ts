/**
 * The record of a table (see `TableState`), and looking things up in it.
 *
 * Rows are kept by block. Block `k` holds the rows after the last row of chunk
 * `k - 1`, up to the last row of chunk `k`, so all of its text has the placement
 * key `k - 1`. A row inserted after the last row of a chunk is the first of the
 * next block. A document that does not load in chunks is block 0.
 *
 * A resident row is found by its place in its block, counted from the first line
 * of the block. That line follows from the placement key.
 */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState, PieceTableState } from "../../types/state.js";
import type {
  ChunkColumns,
  ColumnRef,
  HiddenValues,
  RowRef,
  RowSegment,
  TableColumn,
  TableState,
} from "../../types/table.js";
import { partitionPoint } from "./binary-search.js";
import { LF, US } from "./cell-format.js";
import { buildLoadedChunks, byteKey, keySpan, NO_CHUNK, type LoadedNode } from "./chunk-anchor.js";
import { knownChunkCount } from "./chunk-layout.js";
import { findLineAtPosition } from "./line-index-query.js";
import { rebuiltLength, sameColumn, type Rows } from "./row-rebuild.js";
import { asReadonlyMap, unwrapReadonlyUint8Array } from "./runtime-readonly.js";

const EMPTY_MAP: ReadonlyMap<never, never> = asReadonlyMap(new Map<never, never>());

export const NO_HIDDEN_VALUES: HiddenValues = Object.freeze({ rows: EMPTY_MAP, cells: EMPTY_MAP });

/** The columns of a file with `count` columns. */
export function fileColumnList(count: number): readonly TableColumn[] {
  return Object.freeze(
    Array.from({ length: count }, (_, ref) =>
      Object.freeze({ ref, value: "", deletedBy: Object.freeze([]) }),
    ),
  );
}

/** The record of a table that no operation has changed. */
export function createTableState(fileColumns: number | null, fileRows: number): TableState {
  const columns = fileColumnList(fileColumns ?? 0);
  return Object.freeze({
    fileColumns,
    fileRows,
    columns,
    visibleColumns: columns,
    operations: EMPTY_MAP,
    blocks: EMPTY_MAP,
    hidden: EMPTY_MAP,
    chunkColumns: EMPTY_MAP,
    hiddenChunkBytes: 0,
  });
}

/** How many cells the first row of `bytes` has, or 0 without rows. */
export function countFirstRowCells(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  const end = bytes.indexOf(LF);
  let count = 1;
  for (let i = 0; i < (end < 0 ? bytes.length : end); i++) if (bytes[i] === US) count++;
  return count;
}

/** The parts of a state that name rows. */
export type TableDocumentParts = Pick<DocumentState, "pieceTable" | "lineIndex" | "table">;

/** The table record of `state`. Only call this for a store with `table`. */
export function tableOf(state: DocumentState): TableState {
  if (state.table === undefined) throw new TypeError("the document is not a table");
  return state.table;
}

// =============================================================================
// References
// =============================================================================

// Operation names hold no control characters, so these keys cannot collide.
const refKey = (ref: ColumnRef | RowRef): string =>
  typeof ref === "number"
    ? String(ref)
    : typeof ref[0] === "number"
      ? `${ref[0]}:${ref[1]}`
      : `\n${ref[0]}\n${ref[1]}`;

const CONTROL_CHARACTERS = /\p{Cc}/u;

/** Whether `id` can name an operation (see `refKey`). */
export const isOperationId = (id: unknown): boolean =>
  typeof id === "string" && id.length > 0 && !CONTROL_CHARACTERS.test(id);

/** A map key for a row, or for a cell of it. */
export const rowKey = (row: RowRef): string => refKey(row);
export const cellKey = (row: RowRef, column: ColumnRef): string =>
  `${refKey(row)}\t${refKey(column)}`;

/** Whether nothing hides a row or column named `ref` that `deletedBy` delete. */
export function isVisible(
  { operations }: Pick<TableState, "operations">,
  ref: RowRef | ColumnRef,
  deletedBy: readonly string[],
): boolean {
  const source = typeof ref === "number" ? ref : ref[0];
  if (typeof source === "string" && operations.get(source)!.reverted) return false;
  return deletedBy.every((id) => operations.get(id)!.reverted);
}

const columnNumbers = new WeakMap<readonly TableColumn[], ReadonlyMap<string, number>>();

/** The place of column `ref` in `columns`, or -1. O(1) after a first call. */
export function columnNumber(columns: readonly TableColumn[], ref: ColumnRef): number {
  let numbers = columnNumbers.get(columns);
  if (numbers === undefined) {
    numbers = new Map(columns.map((column, i) => [refKey(column.ref), i]));
    columnNumbers.set(columns, numbers);
  }
  return numbers.get(refKey(ref)) ?? -1;
}

// =============================================================================
// Rows
// =============================================================================

/** The block that holds the row named `row`, or null when no such row can exist. */
export function blockOfRow({ table, pieceTable }: TableDocumentParts, row: RowRef): number | null {
  const [source, index] = row;
  if (!Number.isInteger(index) || index < 0) return null;
  if (typeof source === "string") {
    const operation = table!.operations.get(source);
    return operation === undefined ||
      !operation.rows.some(({ first, count }) => first[0] === source && index < count)
      ? null
      : operation.block;
  }
  const rows = pieceTable.chunked
    ? (pieceTable.chunkMetadata.get(source)?.lineCount ?? 0)
    : source === 0
      ? table!.fileRows
      : 0;
  return index < rows ? source : null;
}

/** Placement key of the rows in `block`. */
export const keyOfBlock = ({ chunked }: PieceTableState, block: number): number =>
  chunked ? block - 1 : NO_CHUNK;

/** The rows of `block`, in order. */
export function rowsOfBlock({ table, pieceTable }: TableDocumentParts, block: number) {
  const changed = table!.blocks.get(block);
  if (changed !== undefined) return changed;
  const count = pieceTable.chunked
    ? (pieceTable.chunkMetadata.get(block)?.lineCount ?? 0)
    : table!.fileRows;
  const rows: readonly RowSegment[] =
    count > 0 ? [{ first: [block, 0], count, deletedBy: [] }] : [];
  return rows;
}

/** Whether the rows of `segment` are in memory when nothing hides them. */
export function isResident({ pieceTable }: TableDocumentParts, { first }: RowSegment): boolean {
  return typeof first[0] === "string" || !pieceTable.chunked || pieceTable.chunkMap.has(first[0]);
}

/** The last block of the document, or null while its chunks are not declared. */
export function lastBlock({ pieceTable }: TableDocumentParts): number | null {
  return pieceTable.chunked ? (knownChunkCount(pieceTable) ?? null) : 0;
}

/** The line where the text of `block` starts, or would. O(log n). */
export function firstLineOfBlock(
  { pieceTable, lineIndex }: TableDocumentParts,
  block: number,
): number {
  if (!pieceTable.chunked) return 0;
  const { start } = keySpan(pieceTable.root, block - 1);
  return findLineAtPosition(lineIndex.root, byteOffset(start))?.lineNumber ?? 0;
}

/** Where a row is in its block. */
export interface RowPlace {
  readonly block: number;
  /** Index of its segment in the block, and of the row in the segment. */
  readonly segment: number;
  readonly offset: number;
  readonly visible: boolean;
  readonly resident: boolean;
  /** Rows before it in the block that are visible, and those that have a line. */
  readonly visibleBefore: number;
  readonly linesBefore: number;
}

/** A segment of a block, and the rows of the block before it (see `RowPlace`). */
interface SegmentPlace {
  readonly rows: RowSegment;
  readonly segment: number;
  readonly visible: boolean;
  readonly resident: boolean;
  readonly visibleBefore: number;
  readonly linesBefore: number;
}

/** The segments of a block, for finding a row by its name or its line. */
interface BlockIndex {
  /** What the index depends on besides the segments. */
  readonly operations: TableState["operations"];
  readonly loaded: boolean;
  /** By where their rows come from. Rows of one source keep their order. */
  readonly bySource: ReadonlyMap<string | number, readonly SegmentPlace[]>;
  /** Those whose rows have lines. */
  readonly shown: readonly SegmentPlace[];
}

const blockIndexes = new WeakMap<readonly RowSegment[], BlockIndex>();

/** O(s) in the segments of the block when the table changed since the last call. */
function indexOfBlock(state: TableDocumentParts, block: number): BlockIndex {
  const { chunked, chunkMap } = state.pieceTable;
  const { operations, blocks } = state.table!;
  const loaded = !chunked || chunkMap.has(block);
  const segments = rowsOfBlock(state, block);
  const known = blockIndexes.get(segments);
  if (known?.operations === operations && known.loaded === loaded) return known;
  const bySource = new Map<string | number, SegmentPlace[]>();
  const shown: SegmentPlace[] = [];
  let visibleBefore = 0;
  let linesBefore = 0;
  segments.forEach((rows, segment) => {
    const { first, count, deletedBy } = rows;
    const visible = isVisible(state.table!, first, deletedBy);
    const resident = isResident(state, rows);
    const place = { rows, segment, visible, resident, visibleBefore, linesBefore };
    const places = bySource.get(first[0]);
    if (places === undefined) bySource.set(first[0], [place]);
    else places.push(place);
    if (visible) visibleBefore += count;
    if (!visible || !resident) return;
    shown.push(place);
    linesBefore += count;
  });
  const index = { operations, loaded, bySource, shown };
  if (blocks.has(block)) blockIndexes.set(segments, index);
  return index;
}

/**
 * Find the row named `row`, or null when there is none. O(log s) in the segments of
 * its block, after a first call that reads them all.
 */
export function findRowPlace(state: TableDocumentParts, row: RowRef): RowPlace | null {
  const block = blockOfRow(state, row);
  const places = block === null ? undefined : indexOfBlock(state, block).bySource.get(row[0]);
  if (places === undefined) return null;
  const after = partitionPoint(places.length, (i) => places[i]!.rows.first[1] <= row[1]);
  const place = places[after - 1];
  if (place === undefined) return null;
  const { rows, segment, visible, resident, visibleBefore, linesBefore } = place;
  const offset = row[1] - rows.first[1];
  if (offset >= rows.count) return null;
  return {
    block: block!,
    segment,
    offset,
    visible,
    resident,
    visibleBefore: visibleBefore + (visible ? offset : 0),
    linesBefore: linesBefore + (visible && resident ? offset : 0),
  };
}

/** The line of the row named `row`, or null when it has none. */
export function lineOfRow(state: DocumentState, row: RowRef): number | null {
  const place = findRowPlace(state, row);
  return place !== null && place.visible && place.resident
    ? firstLineOfBlock(state, place.block) + place.linesBefore
    : null;
}

/** The name of a row, from the name of an earlier row of its segment. */
export const rowAfter = (first: RowRef, offset: number): RowRef =>
  Object.freeze([first[0], first[1] + offset]) as unknown as RowRef;

/** Rows with lines next to each other, from `line` on. */
export interface LineRun {
  readonly line: number;
  readonly block: number;
  readonly first: RowRef;
  readonly count: number;
}

/** The rows of `block` that have lines, in order. Skips those before line `from`. */
export function* linesOfBlock(state: DocumentState, block: number, from = 0): Generator<LineRun> {
  const start = firstLineOfBlock(state, block);
  const { shown } = indexOfBlock(state, block);
  const skipped = partitionPoint(shown.length, (i) => {
    const { linesBefore, rows } = shown[i]!;
    return start + linesBefore + rows.count <= from;
  });
  for (let i = skipped; i < shown.length; i++) {
    const { linesBefore, rows } = shown[i]!;
    yield { line: start + linesBefore, block, first: rows.first, count: rows.count };
  }
}

/**
 * The names of `count` rows from `line` on. Fewer when the table ends first, or when
 * the text has a line that is no row, as only a state made by hand does.
 */
export function* rowsFromLine(
  state: DocumentState,
  line: number,
  count: number,
): Generator<LineRun> {
  const { pieceTable, lineIndex } = state;
  let from = line;
  const end = line + count;
  while (from < end) {
    const start = lineStart(state, from);
    if (start >= pieceTable.totalLength || from >= lineIndex.lineCount) return;
    const block = pieceTable.chunked ? byteKey(pieceTable.root, start) + 1 : 0;
    const before = from;
    for (const run of linesOfBlock(state, block, from)) {
      const skipped = from - run.line;
      const taken = Math.min(run.count - skipped, end - from);
      yield { line: from, block, first: rowAfter(run.first, skipped), count: taken };
      from += taken;
      if (from >= end) return;
    }
    if (from === before) return;
  }
}

/** Where line `line` starts. O(log n). */
export function lineStart({ lineIndex }: TableDocumentParts, line: number): number {
  let node = lineIndex.root;
  let rank = line;
  let offset = 0;
  while (node !== null) {
    const before = node.left?.subtreeLineCount ?? 0;
    if (rank < before) node = node.left;
    else {
      offset += node.left?.subtreeByteLength ?? 0;
      if (rank === before) return offset;
      offset += node.lineLength;
      rank -= before + 1;
      node = node.right;
    }
  }
  return offset;
}

/** The name of the row on line `line`, or null when there is none. */
export function rowOfLine(state: DocumentState, line: number): RowRef | null {
  if (!Number.isInteger(line) || line < 0) return null;
  for (const { first } of rowsFromLine(state, line, 1)) return first;
  return null;
}

// =============================================================================
// Rows of the file
// =============================================================================

/** The rows of the file in `block`: the bytes in memory, and the columns they hold. */
export function fileRowsOfBlock({ table, pieceTable }: DocumentState, block: number): Rows {
  if (!pieceTable.chunked) {
    return {
      bytes: unwrapReadonlyUint8Array(pieceTable.originalBuffer),
      columns: table!.columns.filter(({ ref }) => typeof ref === "number"),
      hidden: EMPTY_MAP,
    };
  }
  return fileRowsOfChunk(table!, block, pieceTable.chunkMap.get(block)!);
}

export function fileRowsOfChunk(
  table: TableState,
  chunkIndex: number,
  bytes: Parameters<typeof unwrapReadonlyUint8Array>[0],
): Rows {
  const { columns, hidden } =
    table.chunkColumns.get(chunkIndex) ??
    ({ columns: fileColumnList(table.fileColumns ?? 0), hidden: EMPTY_MAP } as const);
  return { bytes: unwrapReadonlyUint8Array(bytes), columns, hidden };
}

/** Whether `columns` are the columns of the file, as they are. */
export function isFileLayout(table: TableState, columns: readonly TableColumn[]): boolean {
  return columns.length === table.fileColumns && columns.every(({ ref }, i) => sameColumn(ref, i));
}

/**
 * The length each loaded chunk would have if nobody had edited it, or null when
 * that is the length of its bytes for every chunk. History positions count from
 * these lengths, so they hold however a column operation reached a chunk.
 */
export function baseChunkLengths(
  table: TableState,
  chunkMap: PieceTableState["chunkMap"],
): LoadedNode | null {
  let differs = false;
  const lengths: (readonly [number, number])[] = [];
  for (const [chunkIndex, bytes] of chunkMap) {
    const length = rebuiltLength(fileRowsOfChunk(table, chunkIndex, bytes), table.visibleColumns);
    differs ||= length !== bytes.length;
    lengths.push([chunkIndex, length]);
  }
  return differs ? buildLoadedChunks(lengths) : null;
}

function hiddenBytes(layout: ChunkColumns | undefined): number {
  let sum = 0;
  if (layout !== undefined) for (const bytes of layout.hidden.values()) sum += bytes.length;
  return sum;
}

/** The part of `table` about chunks, with `built` chunks and without `evicted` ones. */
export function withChunkColumns(
  table: TableState,
  built: ReadonlyMap<number, Rows>,
  evicted: Iterable<number>,
): Pick<TableState, "chunkColumns" | "hiddenChunkBytes"> {
  const chunkColumns = new Map(table.chunkColumns);
  let { hiddenChunkBytes } = table;
  for (const chunk of evicted) {
    hiddenChunkBytes -= hiddenBytes(chunkColumns.get(chunk));
    chunkColumns.delete(chunk);
  }
  for (const [chunk, { columns, hidden }] of built) {
    hiddenChunkBytes -= hiddenBytes(chunkColumns.get(chunk));
    if (isFileLayout(table, columns)) {
      chunkColumns.delete(chunk);
      continue;
    }
    const layout = Object.freeze({ columns, hidden: asReadonlyMap(new Map(hidden)) });
    chunkColumns.set(chunk, layout);
    hiddenChunkBytes += hiddenBytes(layout);
  }
  return { chunkColumns: asReadonlyMap(chunkColumns), hiddenChunkBytes };
}

/**
 * Whether the record holds something about a row of chunk `chunkIndex` that would be
 * lost without the chunk: a row inserted after its first row, hidden or not, or an
 * edited value in a hidden column.
 */
export function pinsChunk({ blocks, hidden }: TableState, chunkIndex: number): boolean {
  let ownRows = false;
  for (const { first } of blocks.get(chunkIndex) ?? []) {
    if (typeof first[0] === "number") ownRows = true;
    else if (ownRows) return true;
  }
  for (const { row } of hidden.get(chunkIndex)?.cells.values() ?? []) {
    if (typeof row[0] === "number") return true;
  }
  return false;
}
