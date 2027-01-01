/** Insert, delete and restore rows, retaining edited values while rows are hidden. */

import { byteOffset } from "../../types/branded.js";
import type { DocumentState } from "../../types/state.js";
import type {
  RowDeleteChange,
  RowInsertChange,
  RowRange,
  RowRef,
  RowSegment,
  TableColumn,
  TableOperation,
  TableState,
} from "../../types/table.js";
import { emptyAttentionLayerState } from "../core/attention-state.js";
import { canonicalFormProblem, CELL_DELIMITER, LF, TableFormatError } from "../core/cell-format.js";
import { contentDecoder, textEncoder } from "../core/encoding.js";
import { getBytes } from "../core/piece-table.js";
import {
  columnNumber,
  cellsOfRow,
  joinCells,
  sameColumns,
  type Rows,
} from "../core/row-rebuild.js";
import { PersistentMap } from "../core/persistent-map.js";
import { asReadonlyMap } from "../core/runtime-readonly.js";
import { withState } from "../core/state.js";
import {
  blockOfRow,
  findRowPlace,
  firstLineOfBlock,
  isResident,
  isVisible,
  keyOfBlock,
  lastBlock,
  lineStart,
  rowAfter,
  rowsOfBlock,
  segmentPlace,
  segmentsOfRows,
  tableOf,
  toggleBlockIndex,
} from "../core/table-state.js";
import { assertCellText } from "./table-rules.js";
import { HiddenEditor } from "./table-hidden.js";
import {
  type CellTextEdit,
  NO_BYTES,
  joinTouching,
  spliceText,
  withAttentionsMoved,
} from "./table-text.js";
import {
  type Step,
  type TableDocument,
  withTable,
  sameBytes,
  startCell,
  fileRowsReader,
  addOperation,
  assertCount,
} from "./table-operation.js";

/** What the cells of a row started as. `rows` holds the block's rows of the file. */
function startCells(rows: Rows | null, row: RowRef, columns: readonly TableColumn[]): Uint8Array {
  if (typeof row[0] === "number") return cellsOfRow(rows!, row[1], columns);
  return joinCells(columns.map(({ value }) => textEncoder.encode(value)));
}

/**
 * Bring rows that `operation` inserted or deleted in line with `next`.
 *
 * @throws TableFormatError when a row to hide is not in the canonical form, since its
 * text could not be told apart by column
 */
export function toggleRows(
  state: DocumentState,
  next: TableState,
  operation: TableOperation,
): Step {
  const table = tableOf(state);
  const columns = table.visibleColumns;
  const hidden = new HiddenEditor(table);
  const deltas: (readonly [number, number])[] = [];
  const blocks = new Map<number, Set<number>>();
  for (const range of operation.rows) {
    const block = blockOfRow(state, range.first)!;
    const segments = blocks.get(block) ?? new Set();
    blocks.set(block, segments);
    for (const segment of segmentsOfRows(state, block, range)) segments.add(segment);
  }
  // The attentions move once for all edits, as each edit would look at every one that is
  // on the piece it is in. An unedited file is one piece.
  let text = withState(state, { attention: emptyAttentionLayerState });
  const edits: CellTextEdit[] = [];
  const apply = (edit: CellTextEdit) => {
    text = spliceText(text, edit);
    edits.push(edit);
  };
  // From the last block to the first, so each edit leaves earlier rows in place.
  const toggled = new Map<number, readonly number[]>();
  for (const [block, segments] of [...blocks].sort(([a], [b]) => b - a)) {
    const key = keyOfBlock(state.pieceTable, block);
    const fileRows = fileRowsReader(state, block);
    const changed: { segment: RowSegment; line: number; show: boolean }[] = [];
    const firstLine = firstLineOfBlock(state, block);
    const switched: number[] = [];
    for (const at of [...segments].sort((a, b) => a - b)) {
      const { rows, visible, resident, linesBefore } = segmentPlace(state, block, at);
      const show = isVisible(next, rows.first, rows.deletedBy);
      if (visible === show) continue;
      switched.push(at);
      if (resident) changed.push({ segment: rows, line: firstLine + linesBefore, show });
    }
    toggled.set(block, switched);
    let delta = 0;
    for (const { segment, line, show } of changed.reverse()) {
      const { first, count } = segment;
      const start = lineStart(text, line);
      if (show) {
        const rows: Uint8Array[] = [];
        for (let i = 0; i < count; i++) {
          const row = rowAfter(first, i);
          rows.push(shownRow(hidden, block, row, columns, fileRows(row)));
        }
        const bytes = joinRows(rows);
        apply({ start, end: start, bytes, key, part: "rows" });
        delta += bytes.length;
      } else {
        const end = lineStart(text, line + count);
        const bytes = getBytes(text.pieceTable, byteOffset(start), byteOffset(end));
        const found = canonicalFormProblem(bytes, columns.length);
        if (found !== null) {
          throw new TableFormatError(`row ${line + found.row} is not valid: ${found.problem}`);
        }
        let from = 0;
        for (let i = 0; i < count; i++) {
          const row = rowAfter(first, i);
          const to = bytes.indexOf(LF, from);
          const cells = bytes.subarray(from, to);
          if (!sameBytes(cells, startCells(fileRows(row), row, columns))) {
            hidden.hideRow(block, { row, columns, text: contentDecoder.decode(cells) });
          }
          from = to + 1;
        }
        apply({ start, end, bytes: NO_BYTES, key, part: "rows" });
        delta -= end - start;
      }
    }
    if (delta !== 0) deltas.push(Object.freeze([key, delta] as const));
  }
  text = withAttentionsMoved(
    state,
    withState(text, { attention: state.attention }),
    joinTouching(state, edits.reverse()),
  );
  const result = withTable(text, { ...next, hidden: hidden.finish() });
  for (const [block, segments] of toggled) toggleBlockIndex(state, result, block, segments);
  return {
    state: result,
    keyDeltas: Object.freeze(deltas.reverse()),
    keptBytes: Math.abs(hidden.kept),
  };
}

function joinRows(rows: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(rows.reduce((sum, { length }) => sum + length + 1, 0));
  let at = 0;
  for (const row of rows) {
    bytes.set(row, at);
    at += row.length;
    bytes[at++] = LF;
  }
  return bytes;
}

/** The text of a row that comes back, taking its edited values out of `hidden`. */
function shownRow(
  hidden: HiddenEditor,
  block: number,
  row: RowRef,
  columns: readonly TableColumn[],
  fileRows: Rows | null,
): Uint8Array {
  if (!hidden.has(block)) return startCells(fileRows, row, columns);
  const kept = hidden.takeRow(block, row);
  if (kept !== undefined && sameColumns(kept.columns, columns)) {
    return textEncoder.encode(kept.text);
  }
  const cells =
    kept === undefined || kept.columns.length === 0 ? [] : kept.text.split(CELL_DELIMITER);
  // The columns can have changed while the row was hidden.
  kept?.columns.forEach((column, cell) => {
    if (columnNumber(columns, column.ref) >= 0) return;
    if (sameBytes(textEncoder.encode(cells[cell]!), startCell(fileRows, row, column))) return;
    hidden.hideCell(block, { row, column: column.ref, text: cells[cell]! });
  });
  return joinCells(
    columns.map((column) => {
      const cell = kept === undefined ? -1 : columnNumber(kept.columns, column.ref);
      const value = cell >= 0 ? cells[cell] : hidden.takeCell(block, row, column.ref);
      return value === undefined ? startCell(fileRows, row, column) : textEncoder.encode(value);
    }),
  );
}

/** `state` with the rows of `block` in `segments`, which are frozen. */
function withBlock({ blocks }: TableState, block: number, segments: readonly RowSegment[]) {
  const next = PersistentMap.from(blocks).with(block, Object.freeze(segments));
  return { blocks: asReadonlyMap(next) };
}

export function insertRows(state: DocumentState, change: RowInsertChange): TableDocument {
  const table = tableOf(state);
  const { id, anchor, side, columns, rows } = change;
  if (table.visibleColumns.length === 0) {
    throw new RangeError("a table needs a column before it can have rows");
  }
  assertCount(rows.length, "the number of rows to insert");
  if (new Set(columns.map((ref) => String(ref))).size !== columns.length) {
    throw new RangeError("a column has two values in an inserted row");
  }
  const given = columns.map((ref) => {
    const column = columnNumber(table.visibleColumns, ref);
    if (column < 0) throw new RangeError(`column ${String(ref)} is not in the table`);
    return column;
  });

  let block: number;
  let at: number;
  let offset = 0;
  if (anchor === null) {
    const last = lastBlock(state);
    if (last === null || state.pieceTable.chunkMap.size < last) {
      throw new RangeError("name a row to insert next to while rows are not loaded");
    }
    block = last;
    at = rowsOfBlock(state, block).length;
  } else {
    const place = findRowPlace(state, anchor);
    if (place === null || !place.visible || !place.resident) {
      throw new RangeError(`row ${String(anchor)} is not in the text`);
    }
    ({ block, segment: at, offset } = place);
    if (side === "after") offset++;
    const segments = rowsOfBlock(state, block);
    if (offset === segments[at]!.count) {
      at++;
      offset = 0;
    }
    // Rows after the last row of a chunk belong to the block after the chunk.
    if (state.pieceTable.chunked && typeof anchor[0] === "number" && at === segments.length) {
      block++;
      at = 0;
    }
  }
  const key = keyOfBlock(state.pieceTable, block);
  if (change.afterChunk !== key) {
    throw new RangeError(`the new rows have placement key ${key}, not ${change.afterChunk}`);
  }

  const segments = [...rowsOfBlock(state, block)];
  const frozen = (first: RowRef, count: number, deletedBy: readonly string[]): RowSegment =>
    Object.freeze({ first: rowAfter(first, 0), count, deletedBy });
  const inserted = frozen([id, 0], rows.length, Object.freeze([]));
  const split = segments[at];
  if (offset > 0 && split !== undefined) {
    const { first, count, deletedBy } = split;
    segments.splice(
      at,
      1,
      frozen(first, offset, deletedBy),
      inserted,
      frozen(rowAfter(first, offset), count - offset, deletedBy),
    );
  } else segments.splice(at, 0, inserted);

  // The values go in as values of hidden rows, which showing the rows takes out.
  const hidden = new HiddenEditor(table);
  const all =
    given.length === table.visibleColumns.length && given.every((column, i) => column === i);
  // Build the default row once, then write each supplied cell directly into its column.
  const values = all || given.length === 0 ? null : table.visibleColumns.map(({ value }) => value);
  rows.forEach((text, i) => {
    if (given.length === 0) {
      if (text !== "") throw new RangeError(`row ${i} has text but no columns`);
      return;
    }
    const cells = text.split(CELL_DELIMITER);
    if (cells.length !== given.length) {
      throw new RangeError(`row ${i} has ${cells.length} cells for ${given.length} columns`);
    }
    cells.forEach(assertCellText);
    if (values !== null) {
      for (let j = 0; j < given.length; j++) values[given[j]!] = cells[j]!;
    }
    hidden.hideRow(block, {
      row: rowAfter(inserted.first, i),
      columns: table.visibleColumns,
      text: values === null ? text : values.join(CELL_DELIMITER),
    });
  });
  return addOperation(
    state,
    {
      id,
      block,
      rows: [{ first: [id, 0], count: rows.length }],
      columns: [],
    },
    { ...withBlock(table, block, segments), hidden: hidden.finish() },
    [block],
  );
}

export function deleteRows(state: DocumentState, { id, rows }: RowDeleteChange): TableDocument {
  const table = tableOf(state);
  if (rows.length === 0) throw new RangeError("no rows to delete");
  const byBlock = new Map<number, Map<string | number, RowRange[]>>();
  const reject = (row: RowRef): never => {
    throw new RangeError(`rows from ${String(row)} are not in the text, or are listed twice`);
  };
  for (const range of rows) {
    assertCount(range.count, "the number of rows to delete");
    const [source] = range.first;
    const block = blockOfRow(state, range.first) ?? reject(range.first);
    const bySource = byBlock.get(block) ?? new Map<string | number, RowRange[]>();
    byBlock.set(block, bySource);
    const ranges = bySource.get(source);
    if (ranges === undefined) bySource.set(source, [range]);
    else ranges.push(range);
  }
  let blocks = PersistentMap.from(table.blocks);
  for (const [block, bySource] of byBlock) {
    for (const ranges of bySource.values()) {
      ranges.sort((a, b) => a.first[1] - b.first[1]);
      ranges.forEach(({ first }, i) => {
        const before = ranges[i - 1];
        if (before !== undefined && before.first[1] + before.count > first[1]) reject(first);
      });
    }
    // Segments of one source are in the order of their rows, as the ranges are now.
    const next = new Map<string | number, number>();
    const segments: RowSegment[] = [];
    for (const segment of rowsOfBlock(state, block)) {
      const { first, count, deletedBy } = segment;
      const [source, start] = first;
      const ranges = bySource.get(source) ?? [];
      const end = start + count;
      const part = (from: number, to: number, by: readonly string[]) => {
        if (from >= to) return;
        const row = rowAfter(first, from - start);
        segments.push({ first: row, count: to - from, deletedBy: by });
      };
      let i = next.get(source) ?? 0;
      let from = start;
      for (; i < ranges.length && ranges[i]!.first[1] < end; i++) {
        const range = ranges[i]!;
        if (!isResident(state, segment) || !isVisible(table, first, deletedBy)) reject(range.first);
        const last = range.first[1] + range.count;
        const at = Math.max(from, range.first[1]);
        part(from, at, deletedBy);
        part(at, Math.min(last, end), Object.freeze([...deletedBy, id]));
        from = Math.min(last, end);
        // The rest of the range is in the next segment.
        if (last > end) break;
      }
      next.set(source, i);
      if (from === start) segments.push(segment);
      else part(from, end, deletedBy);
    }
    for (const [source, ranges] of bySource) {
      const left = ranges[next.get(source) ?? 0];
      if (left !== undefined) reject(left.first);
    }
    blocks = blocks.with(block, Object.freeze(segments.map((segment) => Object.freeze(segment))));
  }
  return addOperation(
    state,
    { id, block: 0, rows, columns: [] },
    { blocks: asReadonlyMap(blocks) },
    byBlock.keys(),
  );
}
