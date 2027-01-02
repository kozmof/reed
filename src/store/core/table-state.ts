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
  RowRange,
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
import { PersistentMap } from "./persistent-map.js";
import { rebuiltLength, refKey, sameColumn, type Rows } from "./row-rebuild.js";
import { asReadonlyMap, unwrapReadonlyUint8Array } from "./runtime-readonly.js";

const EMPTY_MAP: ReadonlyMap<never, never> = asReadonlyMap(new Map<never, never>());

export const NO_HIDDEN_VALUES: HiddenValues = Object.freeze({ rows: EMPTY_MAP, cells: EMPTY_MAP });

export const DEFAULT_MAX_COLUMNS = 65_536;

/** Check before allocating column records or expanding a supplied value across rows. */
export function assertColumnCapacity(maxColumns: number, existing: number, added: number): void {
  if (added > maxColumns - existing) {
    throw new RangeError(
      `Table exceeds table.maxColumns (${maxColumns}), including hidden columns`,
    );
  }
}

/** The columns of a file with `count` columns. */
export function fileColumnList(count: number): readonly TableColumn[] {
  return Object.freeze(
    Array.from({ length: count }, (_, ref) =>
      Object.freeze({ ref, value: "", deletedBy: Object.freeze([]) }),
    ),
  );
}

/** Start a table record, reusing validated column records during checkpoint restore. */
export function createTableState(
  fileColumns: number | null,
  fileRows: number,
  maxColumns = DEFAULT_MAX_COLUMNS,
  restoredColumns?: readonly TableColumn[],
): TableState {
  assertColumnCapacity(maxColumns, 0, restoredColumns?.length ?? fileColumns ?? 0);
  const columns = restoredColumns ?? fileColumnList(fileColumns ?? 0);
  return Object.freeze({
    maxColumns,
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
    count > 0
      ? [Object.freeze({ first: rowAfter([block, 0], 0), count, deletedBy: Object.freeze([]) })]
      : [];
  return rows;
}

/** How many rows of `block` nothing hides, whether or not they are in memory. */
export const visibleRowsOfBlock = (state: TableDocumentParts, block: number): number =>
  indexOfBlock(state, block).visibleBefore.at(-1)!;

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

/**
 * The segments of a block, for finding a row by its name or its line. The sums have one
 * more item than there are segments. Item `i` counts rows before segment `i`, so a
 * segment none of whose rows count has the same number as the next one. Plain numbers
 * are quick to carry over to the next state, whatever the number of segments.
 */
interface BlockIndex {
  /** What the index depends on besides the segments. */
  readonly operations: TableState["operations"];
  readonly loaded: boolean;
  readonly segments: readonly RowSegment[];
  /** 1 for a segment that nothing hides. */
  readonly visible: Uint8Array;
  readonly visibleBefore: Float64Array;
  /** Rows that have a line. */
  readonly linesBefore: Float64Array;
  /** Rows of the file, which a block holds in order and without gaps. */
  readonly fileRowsBefore: Float64Array;
  /** Segments [from, to) are new since the index that this one was made from. */
  readonly added: readonly [from: number, to: number];
  /** Segments of inserted rows by operation. Made when it is first needed. */
  inserted: ReadonlyMap<string, readonly number[]> | null;
}

const blockIndexes = new WeakMap<readonly RowSegment[], BlockIndex>();

const isLoaded = ({ pieceTable }: TableDocumentParts, block: number): boolean =>
  !pieceTable.chunked || pieceTable.chunkMap.has(block);

/** `before` as sums for `length` segments, when segments [from, to) are new. */
function carrySums(
  before: Float64Array,
  length: number,
  [from, to]: BlockIndex["added"],
  rowsOf: (segment: number) => number,
): Float64Array {
  const sums = new Float64Array(length + 1);
  sums.set(before.subarray(0, from + 1));
  for (let i = from; i < to; i++) sums[i + 1] = sums[i]! + rowsOf(i);
  const shift = before.length - sums.length;
  const change = sums[to]! - before[to + shift]!;
  for (let i = to + 1; i <= length; i++) sums[i] = before[i + shift]! + change;
  return sums;
}

const NO_SUMS = new Float64Array(1);

/**
 * Index the segments of `block`. Takes over what `before`, its index in an earlier
 * state with the same visible operations, says about segments that are still there.
 */
function buildBlockIndex(
  state: TableDocumentParts,
  block: number,
  before?: BlockIndex,
): BlockIndex {
  const table = state.table!;
  const loaded = isLoaded(state, block);
  const segments = rowsOfBlock(state, block);
  const known = before?.loaded === loaded ? before : undefined;
  const old = known?.segments ?? [];
  const shorter = Math.min(old.length, segments.length);
  let from = 0;
  while (from < shorter && old[from] === segments[from]) from++;
  let kept = 0;
  while (
    kept < shorter - from &&
    old[old.length - 1 - kept] === segments[segments.length - 1 - kept]
  ) {
    kept++;
  }
  const to = segments.length - kept;
  const added = [from, to] as const;

  const visible = new Uint8Array(segments.length);
  if (known !== undefined) {
    visible.set(known.visible.subarray(0, from));
    visible.set(known.visible.subarray(old.length - kept), to);
  }
  for (let i = from; i < to; i++) {
    const { first, deletedBy } = segments[i]!;
    if (isVisible(table, first, deletedBy)) visible[i] = 1;
  }
  const isOfFile = (i: number) => typeof segments[i]!.first[0] === "number";
  const sums = (
    which: "visibleBefore" | "linesBefore" | "fileRowsBefore",
    counts: typeof isOfFile,
  ) =>
    carrySums(known?.[which] ?? NO_SUMS, segments.length, added, (i) =>
      counts(i) ? segments[i]!.count : 0,
    );
  const visibleBefore = sums("visibleBefore", (i) => visible[i] === 1);
  return {
    operations: table.operations,
    loaded,
    segments,
    visible,
    visibleBefore,
    linesBefore: loaded
      ? visibleBefore
      : sums("linesBefore", (i) => visible[i] === 1 && !isOfFile(i)),
    fileRowsBefore: sums("fileRowsBefore", isOfFile),
    added,
    inserted: null,
  };
}

/** O(s) in the segments of the block when the table changed since the last call. */
function indexOfBlock(state: TableDocumentParts, block: number): BlockIndex {
  const { operations, blocks } = state.table!;
  const segments = rowsOfBlock(state, block);
  const known = blockIndexes.get(segments);
  if (known?.operations === operations && known.loaded === isLoaded(state, block)) return known;
  const index = buildBlockIndex(state, block);
  if (blocks.has(block)) blockIndexes.set(segments, index);
  return index;
}

/**
 * Index `block` of `next` from its index in `state`, which differs in the segments of
 * the block and in operations that change none of the others. This saves looking at
 * every segment again after each operation.
 */
export function carryBlockIndex(
  state: TableDocumentParts,
  next: TableDocumentParts,
  block: number,
): void {
  const index = buildBlockIndex(next, block, indexOfBlock(state, block));
  blockIndexes.set(index.segments, index);
}

/**
 * Index `block` of `next`, which has the segments it has in `state`. Only those at
 * `toggled`, in ascending order, were shown or hidden.
 */
export function toggleBlockIndex(
  state: TableDocumentParts,
  next: TableDocumentParts,
  block: number,
  toggled: readonly number[],
): void {
  const before = indexOfBlock(state, block);
  const { segments, loaded } = before;
  const visible = before.visible.slice();
  for (const segment of toggled) visible[segment] = 1 - visible[segment]!;
  const sums = (old: Float64Array, hasLines: boolean): Float64Array => {
    const result = old.slice();
    let change = 0;
    let next = 0;
    for (let i = toggled[0] ?? segments.length; i < segments.length; i++) {
      if (toggled[next] === i) {
        next++;
        const { first, count } = segments[i]!;
        if (!hasLines || loaded || typeof first[0] === "string") {
          change += visible[i] === 1 ? count : -count;
        }
      }
      result[i + 1] = old[i + 1]! + change;
    }
    return result;
  };
  const visibleBefore = sums(before.visibleBefore, false);
  blockIndexes.set(segments, {
    ...before,
    operations: next.table!.operations,
    visible,
    visibleBefore,
    linesBefore: loaded ? visibleBefore : sums(before.linesBefore, true),
  });
}

/** The segments of rows that operation `id` inserted, in the order of their rows. */
function segmentsInsertedBy(
  { table }: TableDocumentParts,
  index: BlockIndex,
  id: string,
): readonly number[] {
  const { segments, added } = index;
  if (index.inserted === null) {
    // The rows of a new operation are in one segment, which was just added, at most
    // with the two halves of the segment that it split. After a deletion there can be
    // many new ones, and looking through them for each operation would take long.
    for (let i = added[0]; i < added[1] && added[1] - added[0] <= 3; i++) {
      const { first, count } = segments[i]!;
      if (first[0] === id && count === table!.operations.get(id)!.rows[0]?.count) return [i];
    }
    const inserted = new Map<string, number[]>();
    segments.forEach(({ first: [source] }, i) => {
      if (typeof source === "number") return;
      const found = inserted.get(source);
      if (found === undefined) inserted.set(source, [i]);
      else found.push(i);
    });
    index.inserted = inserted;
  }
  return index.inserted.get(id) ?? [];
}

/** Where the segments of `block` with rows of `range` are in it, in ascending order. */
export function segmentsOfRows(
  state: TableDocumentParts,
  block: number,
  { first: [source, start], count }: RowRange,
): readonly number[] {
  const index = indexOfBlock(state, block);
  const { segments, fileRowsBefore } = index;
  const end = start + count;
  if (typeof source === "string") {
    const inserted = segmentsInsertedBy(state, index, source);
    const startsBefore = (row: number) =>
      partitionPoint(inserted.length, (i) => segments[inserted[i]!]!.first[1] < row);
    // The segment before the first one that starts after `start` has the row `start`.
    return inserted.slice(Math.max(startsBefore(start + 1) - 1, 0), startsBefore(end));
  }
  const found: number[] = [];
  let i = partitionPoint(segments.length, (at) => fileRowsBefore[at + 1]! <= start);
  for (; i < segments.length && fileRowsBefore[i]! < end; i++) {
    if (fileRowsBefore[i + 1]! > fileRowsBefore[i]!) found.push(i);
  }
  return found;
}

/** Segment `segment` of `block`, and where its rows are or would be. */
export function segmentPlace(state: TableDocumentParts, block: number, segment: number) {
  const { segments, visible, linesBefore } = indexOfBlock(state, block);
  const rows = segments[segment]!;
  return {
    rows,
    visible: visible[segment] === 1,
    resident: isResident(state, rows),
    linesBefore: linesBefore[segment]!,
  };
}

/**
 * Find the row named `row`, or null when there is none. O(log s) in the segments of
 * its block, after a first call that reads them all.
 */
export function findRowPlace(state: TableDocumentParts, row: RowRef): RowPlace | null {
  const block = blockOfRow(state, row);
  if (block === null) return null;
  const index = indexOfBlock(state, block);
  const { segments, fileRowsBefore, visibleBefore, linesBefore } = index;
  const [source, number] = row;
  let segment: number | undefined;
  if (typeof source === "number") {
    segment = partitionPoint(segments.length, (i) => fileRowsBefore[i + 1]! <= number);
  } else {
    const found = segmentsInsertedBy(state, index, source);
    segment =
      found[partitionPoint(found.length, (i) => segments[found[i]!]!.first[1] <= number) - 1];
  }
  const rows = segment === undefined ? undefined : segments[segment];
  if (segment === undefined || rows === undefined) return null;
  const offset = number - rows.first[1];
  if (offset >= rows.count) return null;
  const visible = index.visible[segment] === 1;
  const resident = isResident(state, rows);
  return {
    block,
    segment,
    offset,
    visible,
    resident,
    visibleBefore: visibleBefore[segment]! + (visible ? offset : 0),
    linesBefore: linesBefore[segment]! + (visible && resident ? offset : 0),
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
  Object.freeze([first[0], first[1] + offset] as const) as RowRef;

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
  const { segments, linesBefore } = indexOfBlock(state, block);
  const skipped = partitionPoint(segments.length, (i) => start + linesBefore[i + 1]! <= from);
  for (let i = skipped; i < segments.length; i++) {
    if (linesBefore[i + 1] === linesBefore[i]) continue;
    const { first, count } = segments[i]!;
    yield { line: start + linesBefore[i]!, block, first, count };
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
  // Export loads each missing chunk against the same snapshot. Share all
  // unaffected layouts instead of enumerating every resident chunk per load.
  let chunkColumns = PersistentMap.from(table.chunkColumns);
  let { hiddenChunkBytes } = table;
  for (const chunk of evicted) {
    hiddenChunkBytes -= hiddenBytes(chunkColumns.get(chunk));
    chunkColumns = chunkColumns.without(chunk);
  }
  for (const [chunk, { columns, hidden }] of built) {
    hiddenChunkBytes -= hiddenBytes(chunkColumns.get(chunk));
    if (isFileLayout(table, columns)) {
      chunkColumns = chunkColumns.without(chunk);
      continue;
    }
    const layout = Object.freeze({ columns, hidden: asReadonlyMap(new Map(hidden)) });
    chunkColumns = chunkColumns.with(chunk, layout);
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
