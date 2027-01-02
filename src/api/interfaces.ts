/**
 * Explicit interface types for API namespaces.
 *
 * Each namespace export uses an explicit interface annotation to define its
 * public parameter and return types.
 *
 * Public results omit the internal cost brands. The `api/*` wrappers remove
 * these brands with `$uncostedFn` while preserving position and identity brands.
 * Algorithmic complexity is documented with `@complexity` JSDoc tags on each
 * namespace member instead of being carried in the type.
 */

import type {
  CellCount,
  CellLocation,
  CellRange,
  CellTextOptions,
  CellViewportConfig,
  RowCount,
  VisibleRow,
} from "../store/core/cell-index.js";
import type {
  DocumentState,
  HistoryState,
  SelectionRange,
  CharSelectionRange,
  LineIndexState,
  LineIndexNode,
  PieceTableState,
  PieceNode,
} from "../types/state.js";
import type {
  ByteOffset,
  ByteLength,
  CharOffset,
  AttentionID,
  TableRowIndex,
  TableFileRowIndex,
  TableColumnIndex,
} from "../types/branded.js";
import type { LineLocation } from "../store/core/line-index.js";
import type {
  PieceLocation,
  BufferStats,
  DocumentChunk,
  StreamOptions,
  SplitRecord,
} from "../store/core/piece-table.js";
import type {
  AttentionPoint,
  Attention,
  AttentionLayerState,
  ResolvedRange,
} from "../types/attention.js";
import type {
  InsertWithAttentionResult,
  DeleteWithAttentionResult,
} from "../store/core/attention.js";
import type {
  DocumentCheckpoint,
  CheckpointEnvelope,
  RestorableCheckpointEnvelope,
  CheckpointOptions,
  CheckpointRestoreOptions,
} from "../types/checkpoint.js";
import type {
  VisibleLine,
  ViewportConfig,
  VisibleLinesResult,
  ScrollPosition,
  LineHeightConfig,
} from "../store/features/rendering.js";
import type { FileLineRange, ResidentLine } from "../store/core/file-lines.js";
import type {
  ColumnLocation,
  ColumnRef,
  OperationTargets,
  RowLocation,
  RowRef,
} from "../types/table.js";

export type { FileLineRange, ResidentLine };

// =============================================================================
// Query namespace interfaces
// =============================================================================

/** Resident and expected line counts for eager and partially loaded documents. */
export interface LineCountInfo {
  /** Lines represented by the current resident piece/line trees. */
  readonly resident: number;
  /**
   * Newline-terminated lines declared for chunks that are not resident. Chunks
   * declared without a line count are left out.
   */
  readonly unloaded: number;
  /** Expected total line count, equal to `resident + unloaded` and `query.getLineCount(state)`. */
  readonly expected: number;
  /**
   * Whether every declared chunk is resident. Without a declared layout, chunks
   * declared without a line count are left out.
   */
  readonly isComplete: boolean;
}

/**
 * Contract for the `query.lineIndex` sub-namespace.
 * Low-level selectors read `LineIndexState` or `LineIndexNode` directly.
 */
export interface QueryLineIndexApi {
  findLineAtPosition(root: LineIndexNode | null, position: ByteOffset): LineLocation | null;
  findLineByNumber(root: LineIndexNode | null, lineNumber: number): LineIndexNode | null;
  getLineStartOffset(root: LineIndexNode | null, lineNumber: number): ByteOffset;
  getLineRange(
    state: LineIndexState<"eager">,
    lineNumber: number,
  ): { start: ByteOffset; length: ByteLength } | null;
  getLineRangePrecise(
    state: LineIndexState,
    lineNumber: number,
  ): { start: ByteOffset; length: ByteLength } | null;
  getLineCount(state: LineIndexState): number;
  getCharStartOffset(root: LineIndexNode | null, lineNumber: number): CharOffset;
  findLineAtCharPosition(
    root: LineIndexNode | null,
    charPosition: number,
  ): { lineNumber: number; charOffsetInLine: number } | null;
}

/**
 * Contract for the `query` namespace.
 * Lookups use cached values or tree traversal. Range reads also depend on the
 * amount of text returned. See the `@complexity` tags on `query` members.
 */
export interface QueryApi {
  getText(state: PieceTableState, start: ByteOffset, end: ByteOffset): string;
  getContentText(state: PieceTableState, start: ByteOffset, end: ByteOffset): string;
  getLength(state: PieceTableState): number;
  isUtf8Boundary(state: PieceTableState, position: ByteOffset): boolean;
  getBufferStats(state: PieceTableState): BufferStats;
  findPieceAtPosition(root: PieceNode | null, position: ByteOffset): PieceLocation | null;
  isReconciledState(state: DocumentState): boolean;
  findLineAtPosition(state: DocumentState, position: ByteOffset): LineLocation | null;
  findLineByNumber(state: DocumentState, lineNumber: number): LineIndexNode | null;
  getLineStartOffset(state: DocumentState, lineNumber: number): ByteOffset;
  getLineRange(
    state: DocumentState<"eager">,
    lineNumber: number,
  ): { start: ByteOffset; length: ByteLength } | null;
  getLineRangeChecked(
    state: DocumentState,
    lineNumber: number,
  ): { start: ByteOffset; length: ByteLength } | null;
  getLineRangePrecise(
    state: DocumentState,
    lineNumber: number,
  ): { start: ByteOffset; length: ByteLength } | null;
  getResidentLineCount(state: DocumentState): number;
  getLineCountInfo(state: DocumentState): LineCountInfo;
  getLineCount(state: DocumentState): number;
  toFileLine(state: DocumentState, residentLine: number): FileLineRange | null;
  toResidentLine(state: DocumentState, fileLine: number): ResidentLine | null;
  getRowRef(state: DocumentState, row: TableRowIndex): RowRef | null;
  getColumnRef(state: DocumentState, col: TableColumnIndex): ColumnRef | null;
  getRowRefAtFileRow(state: DocumentState, fileRow: TableFileRowIndex): RowRef | null;
  findRow(state: DocumentState, ref: RowRef): RowLocation | null;
  findColumn(state: DocumentState, ref: ColumnRef): ColumnLocation | null;
  getOperationTargets(state: DocumentState, id: string): OperationTargets | null;
  getRowCount(state: DocumentState): RowCount;
  getColumnCount(state: DocumentState): number;
  getCellCount(state: DocumentState, row: TableRowIndex): CellCount | null;
  getCellRange(state: DocumentState, row: TableRowIndex, col: TableColumnIndex): CellRange | null;
  findCellAtPosition(state: DocumentState, position: ByteOffset): CellLocation | null;
  getCellText(
    state: DocumentState,
    row: TableRowIndex,
    col: TableColumnIndex,
    options?: CellTextOptions,
  ): string | null;
  getCharStartOffset(state: DocumentState, lineNumber: number): CharOffset;
  findLineAtCharPosition(
    state: DocumentState,
    charPosition: number,
  ): { lineNumber: number; charOffsetInLine: number } | null;
  getSelectionHead(state: DocumentState): ByteOffset | undefined;
  lineIndex: QueryLineIndexApi;
}

// =============================================================================
// Scan namespace interface
// =============================================================================

/**
 * Contract for the `scan` namespace.
 * See the `@complexity` tags on `scan` for its O(n) operations.
 */
export interface ScanApi {
  /** Read resident text only. Use store.saveText for a complete plain-text save. */
  getValue(state: PieceTableState): string;
  /** Stream resident text only. Missing chunks are skipped. */
  getValueStream(
    state: PieceTableState,
    options?: StreamOptions,
  ): Generator<DocumentChunk, void, undefined>;
  collectPieces(root: PieceNode | null): readonly PieceNode[];
  collectLines(root: LineIndexNode | null): readonly LineIndexNode[];
  rebuildLineIndex(content: string): LineIndexState;
}

// =============================================================================
// Rendering namespace interface
// =============================================================================

/**
 * Contract for the `rendering` namespace.
 * Complexity is documented on each member rather than carried in result types.
 */
export interface RenderingApi {
  getVisibleLineRange(
    scroll: ScrollPosition,
    totalLines: number,
    overscan?: number,
  ): { startLine: number; endLine: number };
  getVisibleLines(state: DocumentState, config: ViewportConfig): VisibleLinesResult;
  getVisibleLine(state: DocumentState, lineNumber: number): VisibleLine | null;
  getVisibleCells(state: DocumentState, config: CellViewportConfig): readonly VisibleRow[];
  getLineContent(state: DocumentState, lineNumber: number): string | null;
  estimateLineHeight(line: VisibleLine, config: LineHeightConfig): number;
  estimateTotalHeight(state: DocumentState, config: LineHeightConfig): number;
  positionToLineColumn(
    state: DocumentState,
    position: ByteOffset,
  ): { line: number; column: number } | null;
  lineColumnToPosition(state: DocumentState, line: number, column: number): ByteOffset | null;
  selectionToCharOffsets(state: DocumentState, range: SelectionRange): CharSelectionRange;
  charOffsetsToSelection(state: DocumentState, range: CharSelectionRange): SelectionRange;
}

// =============================================================================
// History namespace interface
// =============================================================================

/**
 * Contract for the `history` namespace.
 * See the `@complexity` tags on `history` for its O(1) operations.
 */
export interface HistoryApi {
  canUndo(state: DocumentState | HistoryState): boolean;
  canRedo(state: DocumentState | HistoryState): boolean;
  getUndoCount(state: DocumentState | HistoryState): number;
  getRedoCount(state: DocumentState | HistoryState): number;
  isHistoryEmpty(state: DocumentState | HistoryState): boolean;
}

// =============================================================================
// Attention namespace interface
// =============================================================================

/**
 * Contract for the `attention` namespace.
 * See the `@complexity` tags on each member for operation costs.
 */
export interface AttentionApi {
  emptyState: AttentionLayerState;
  createPoint(root: PieceNode | null, offset: ByteOffset): AttentionPoint | null;
  resolvePoint(root: PieceNode | null, point: AttentionPoint): ByteOffset | null;
  createAttention(
    state: AttentionLayerState,
    start: AttentionPoint,
    end: AttentionPoint,
  ): [AttentionLayerState, AttentionID];
  getAttention(state: AttentionLayerState, id: AttentionID): Attention | null;
  deleteAttention(state: AttentionLayerState, id: AttentionID): AttentionLayerState;
  resolveAttention(
    root: PieceNode | null,
    state: AttentionLayerState,
    id: AttentionID,
  ): ResolvedRange | null;
  getTextForAttention(
    pieceTableState: PieceTableState,
    attentionState: AttentionLayerState,
    id: AttentionID,
  ): string | null;
  findAttentionsAt(
    state: AttentionLayerState,
    root: PieceNode | null,
    offset: number,
  ): AttentionID[];
  findAttentionsOverlapping(
    state: AttentionLayerState,
    root: PieceNode | null,
    start: number,
    end: number,
  ): AttentionID[];
  insertWithAttention(
    pieceTableState: PieceTableState,
    attentionState: AttentionLayerState,
    position: ByteOffset,
    text: string,
  ): InsertWithAttentionResult;
  deleteWithAttention(
    pieceTableState: PieceTableState,
    attentionState: AttentionLayerState,
    start: ByteOffset,
    end: ByteOffset,
  ): DeleteWithAttentionResult;
  migrateSplits(state: AttentionLayerState, splits: readonly SplitRecord[]): AttentionLayerState;
  migrateDelete(
    state: AttentionLayerState,
    oldRoot: PieceNode | null,
    newRoot: PieceNode | null,
    start: number,
    end: number,
  ): AttentionLayerState;
}

// =============================================================================
// Checkpoint namespace interface
// =============================================================================

/** Contract for capturing and restoring JSON-safe data with `checkpoint`. */
export interface CheckpointApi {
  create(state: DocumentState<"eager">, options?: CheckpointOptions): DocumentCheckpoint;
  restore(checkpoint: unknown, options?: CheckpointRestoreOptions): DocumentState<"eager">;
  encode(state: DocumentState<"eager">, options?: CheckpointOptions): string;
  decode(json: string, options?: CheckpointRestoreOptions): DocumentState<"eager">;
  isCheckpoint(value: unknown): value is CheckpointEnvelope;
  isRestorableCheckpoint(value: unknown): value is RestorableCheckpointEnvelope;
}
