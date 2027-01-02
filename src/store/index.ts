/**
 * Store exports for the Reed document editor.
 */

// Store factory
export {
  createDocumentStore,
  createDocumentStoreWithEvents,
  createDocumentStoreFromCheckpoint,
  createDocumentStoreWithEventsFromCheckpoint,
  isDocumentStore,
} from "./features/store.js";

// Checkpoint capture/restore
export {
  createCheckpoint,
  restoreCheckpoint,
  encodeCheckpoint,
  decodeCheckpoint,
  isCheckpoint,
  isRestorableCheckpoint,
} from "./features/checkpoint.js";

// Action creators
export { DocumentActions, serializeAction, deserializeAction } from "./features/actions.js";

// State factories
export {
  createInitialState,
  createEmptyPieceTableState,
  createPieceTableState,
  createPieceNode,
  createEmptyLineIndexState,
  createLineIndexState,
  createLineIndexNode,
  createInitialSelectionState,
  createInitialHistoryState,
  createInitialMetadata,
  withState,
  withPieceNode,
  withLineIndexNode,
} from "./core/state.js";

// Reducer
export { documentReducer } from "./features/reducer.js";

// Piece table operations
export {
  pieceTableInsert,
  pieceTableDelete,
  getValue,
  // Use getText for line-index coordinates, which count a leading byte order
  // mark. Use getPresentedText for the same decoding rules as getValue.
  getText,
  getPresentedText,
  getLength,
  getValueStream,
  findPieceAtPosition,
  collectPieces,
  // Byte/char conversion utilities
  charToByteOffset,
  byteToCharOffset,
  // Buffer access helpers
  getPieceBufferRef,
  getBuffer,
  getBufferSlice,
  getPieceBuffer,
} from "./core/piece-table.js";
export type { StreamOptions, DocumentChunk, PieceTableInsertResult } from "./core/piece-table.js";

// Line index operations
export {
  lineIndexInsert,
  lineIndexDelete,
  findLineAtPosition,
  findLineByNumber,
  getLineStartOffset,
  getCharStartOffset,
  findLineAtCharPosition,
  getLineRange,
  getLineCountFromIndex,
  collectLines,
  rebuildLineIndex,
  // Lazy line index operations
  lineIndexInsertLazy,
  lineIndexDeleteLazy,
  getLineRangePrecise,
  // Dirty range management
  mergeDirtyRanges,
  isLineDirty,
  getOffsetDeltaForLine,
  // Prefer reconcileNow() or setViewport() for reconciliation.
  // reconcileRange is a low-level primitive that requires callers to understand dirty-range
  // semantics (revision parameter, line bounds). See its JSDoc for details.
  reconcileRange,
  reconcileFull,
  reconcileViewport,
  type ReconciliationConfig,
  // Debug utilities
  assertEagerOffsets,
} from "./core/line-index.js";

// Diff and setValue operations
export {
  diff,
  computeSetValueActions,
  computeSetValueActionsOptimized,
  computeSetValueActionsFromState,
  computeSetValueActionsFromStateWithDiff,
  setValue,
  setValueWithDiff,
  setValueAuto,
} from "./features/diff.js";
export type { TextEdit } from "../types/actions.js";
export type { HistoryDropReason } from "./features/history-group.js";
export type { DiffEdit, DiffResult, SetValueOptions } from "./features/diff.js";

// Event system
export {
  createEventEmitter,
  createStoreEventEmitter,
  createContentChangeEvent,
  createTableChangeEvent,
  createSelectionChangeEvent,
  createHistoryChangeEvent,
  createHistoryDropEvent,
  createAttentionChangeEvent,
  createSaveEvent,
  createDirtyChangeEvent,
  diffChangedAttentionIds,
  getAffectedRanges,
} from "./features/events.js";
export type {
  DocumentEvent,
  EventOrigin,
  StoreEvent,
  StoreEventMap,
  StoreEventEmitter,
  ContentChangeEvent,
  TableChangeEvent,
  SelectionChangeEvent,
  HistoryChangeEvent,
  HistoryDropEvent,
  AttentionChangeEvent,
  SaveEvent,
  DirtyChangeEvent,
  AnyDocumentEvent,
  DocumentEventMap,
  EventHandler,
  Unsubscribe,
  DocumentEventEmitter,
} from "./features/events.js";

// Rendering utilities
export {
  getVisibleLineRange,
  getVisibleLines,
  getVisibleLine,
  getLineContent,
  estimateLineHeight,
  estimateTotalHeight,
  positionToLineColumn,
  lineColumnToPosition,
  selectionToCharOffsets,
  charOffsetsToSelection,
} from "./features/rendering.js";
export type {
  VisibleLine,
  ViewportConfig,
  VisibleLinesResult,
  ScrollPosition,
  LineHeightConfig,
} from "./features/rendering.js";

// Transaction management
export { createTransactionManager } from "./features/transaction.js";
export type { TransactionManager, TransactionResult } from "./features/transaction.js";

// History helpers
export {
  canUndo,
  canRedo,
  getUndoCount,
  getRedoCount,
  isHistoryEmpty,
} from "./features/history.js";

// Asynchronous chunk loading
export { createChunkManager } from "./features/chunk-manager.js";
export type { ChunkLoader, ChunkManagerConfig, ChunkManager } from "./features/chunk-manager.js";

// Chunk planning
export { planFixedChunks } from "./core/chunk-layout.js";
export { planRowAlignedChunks } from "./features/row-plan.js";
export { exportTable, type ExportTableOptions } from "./features/table-export.js";
export type {
  PlanRowAlignedChunksOptions,
  RowAlignedPlan,
  TableSource,
} from "./features/row-plan.js";
export type { TableSourceFormat } from "./features/row-converter.js";

// Cells of a table
export type {
  CellCount,
  CellLocation,
  CellRange,
  CellTextOptions,
  CellViewportConfig,
  RowCount,
  VisibleCell,
  VisibleRow,
} from "./core/cell-index.js";

// Canonical form of a table
export {
  CELL_DELIMITER,
  CELL_ESCAPE,
  decodeCell,
  encodeCell,
  TableFormatError,
} from "./core/cell-format.js";

// Streaming document lifecycle
export { createStreamingDocumentLoader } from "./features/streaming-loader.js";
export type {
  StreamingDocumentLoaderConfig,
  StreamingDocumentLoader,
  ViewportLoadStatus,
} from "./features/streaming-loader.js";

// Reconciliation scheduler
export { createReconciliationScheduler } from "./features/reconciliation-scheduler.js";
export type {
  ReconciliationScheduler,
  ReconciliationSchedulerFactory,
  ReconciliationSchedulerOptions,
} from "./features/reconciliation-scheduler.js";

// Piece-anchored attention references
export {
  emptyAttentionLayerState,
  createPoint,
  resolvePoint,
  createAttention,
  deleteAttention,
  getAttention,
  resolveAttention,
  getTextForAttention,
  findAttentionsAt,
  findAttentionsOverlapping,
  migrateSplits,
  migrateDelete,
  insertWithAttention,
  deleteWithAttention,
} from "./core/attention.js";
export type {
  PieceID,
  AttentionID,
  AttentionPoint,
  Attention,
  AttentionLayerState,
  ResolvedRange,
  InsertWithAttentionResult,
  DeleteWithAttentionResult,
} from "./core/attention.js";
export type { SplitRecord } from "./core/piece-table.js";
