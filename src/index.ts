/**
 * Reed is a fast, immutable text engine for building editors.
 *
 * Main entry point with public API namespaces and supporting exports:
 *
 * - `store.*`     — store lifecycle, actions, type guards, and unsafe low-level helpers
 * - `query.*`     — indexed lookups and range reads, including lazy index construction
 * - `scan.*`      — O(n) operations (full document traversals)
 * - `events.*`    — event emitter and document event factories
 * - `rendering.*` — viewport calculations and position/line-column conversion
 * - `history.*`   — undo/redo state queries
 * - `diff.*`      — diff algorithm and setValue operations
 * - `position.*`  — branded position constructors, arithmetic, and constants
 * - `attention.*` — track references to text across edits
 * - `checkpoint.*` — capture state as JSON-safe data and load it back
 *
 * Each namespace member documents its cost with `@complexity` JSDoc tags.
 * The cost algebra is internal to `store/core`.
 *
 * Types are exported flat and can be imported directly:
 *   import type { DocumentState, InsertAction } from '@kozmof/reed'
 */

// =============================================================================
// Types exported directly from the package.
// =============================================================================

// State types
export type {
  BufferType,
  OriginalBufferRef,
  AddBufferRef,
  BufferReference,
  NodeColor,
  RBNode,
  PieceNode,
  PieceTableState,
  LineIndexNode,
  LineIndexState,
  EvaluationMode,
  DirtyLineRange,
  DirtyLineRangeList,
  SelectionRange,
  CharSelectionRange,
  SelectionState,
  HistoryInsertChange,
  HistoryDeleteChange,
  HistoryReplaceChange,
  HistoryAnchor,
  HistorySelectionRange,
  HistorySelectionState,
  HistoryEvictionPolicy,
  HistoryChange,
  HistoryTextChange,
  HistoryCellSelectionState,
  HistoryEntry,
  HistoryGroup,
  HistoryState,
  DocumentMetadata,
  DocumentState,
  DocumentStoreConfigBase,
  DocumentStoreConfig,
  DocumentStoreRuntimeConfig,
  DocumentStoreRestoreConfig,
  ReedLogger,
  ChunkMetadata,
} from "./types/index.js";

// Checkpoint format types
export type {
  DocumentCheckpoint,
  CheckpointEnvelope,
  RestorableCheckpointEnvelope,
  CheckpointOptions,
  CheckpointRestoreOptions,
  CheckpointMode,
  CheckpointFormat,
  CheckpointBufferTag,
  CheckpointPiece,
  CheckpointChunk,
  CheckpointChunkMetadata,
  CheckpointLine,
  CheckpointPieceTable,
  CheckpointLineIndex,
  CheckpointSelection,
  CheckpointHistory,
  CheckpointHistoryEntry,
  CheckpointHistoryChange,
  CheckpointCellPosition,
  CheckpointCellSelection,
  CheckpointHistorySelection,
  CheckpointLogicalChange,
  CheckpointTable,
  CheckpointMetadata,
  CheckpointAttention,
  CheckpointAttentionLayer,
  CheckpointErrorCode,
} from "./types/index.js";

export { CHECKPOINT_FORMAT, CHECKPOINT_VERSION, CheckpointError } from "./types/index.js";

// Action types
export type {
  InsertAction,
  DeleteAction,
  ReplaceAction,
  ApplyEditsAction,
  ApplyTableChangesAction,
  SetSelectionAction,
  UndoAction,
  RedoAction,
  HistoryClearAction,
  MarkSavedAction,
  RemoteChange,
  ApplyRemoteAction,
  CreateAttentionAction,
  DeleteAttentionAction,
  LoadChunkAction,
  LoadChunksAction,
  ChunkLoad,
  EvictChunkAction,
  EvictChunksAction,
  DeclareChunkMetadataAction,
  DocumentAction,
  DocumentActionType,
  ActionValidationResult,
} from "./types/index.js";

// Store types
export type {
  StoreListener,
  Unsubscribe,
  DocumentStore,
  TransactionControl,
  TransactionOptions,
  TableApi,
  TableStore,
  InsertRowOptions,
  InsertColumnOptions,
  ReconcilableDocumentStore,
  DocumentStoreWithEvents,
  ReadonlyDocumentStore,
  DocumentReducer,
} from "./types/index.js";

// Branded position types
export type {
  ByteOffset,
  ByteLength,
  CharOffset,
  LineNumber,
  ColumnNumber,
  TableRowIndex,
  TableFileRowIndex,
  TableColumnIndex,
  ChunkIndex,
} from "./types/index.js";

// Piece table types
export type { StreamOptions, DocumentChunk } from "./store/index.js";

// Chunk manager types
export type { ChunkLoader, ChunkManagerConfig, ChunkManager } from "./store/index.js";
export { createChunkManager } from "./store/index.js";

// Streaming document loader types
export type {
  StreamingDocumentLoaderConfig,
  StreamingDocumentLoader,
  ViewportLoadStatus,
} from "./store/index.js";
export { createStreamingDocumentLoader, planFixedChunks } from "./store/index.js";

// Tables
export type {
  TableConfig,
  ColumnRef,
  RowRef,
  RowRange,
  TableColumn,
  RowSegment,
  TableOperation,
  HiddenRow,
  HiddenCell,
  HiddenValues,
  RowInsertChange,
  RowDeleteChange,
  ColumnInsertChange,
  ColumnDeleteChange,
  CellSetChange,
  TableEdit,
  RevertChange,
  CellEditChange,
  TableChange,
  KeyDeltas,
  HistoryTableOperation,
  HistoryCellSet,
  LogicalHistoryChange,
  CellPosition,
  HistoryCellRange,
  RowLocation,
  ColumnLocation,
  OperationTargets,
  ChunkColumns,
  TableState,
} from "./types/index.js";
export type {
  CellCount,
  CellLocation,
  CellRange,
  CellTextOptions,
  CellViewportConfig,
  RowCount,
  VisibleCell,
  VisibleRow,
} from "./store/index.js";
export type {
  ExportTableOptions,
  PlanRowAlignedChunksOptions,
  RowAlignedPlan,
  TableSource,
  TableSourceFormat,
} from "./store/index.js";
export {
  CELL_DELIMITER,
  CELL_ESCAPE,
  decodeCell,
  encodeCell,
  exportTable,
  planRowAlignedChunks,
  TableFormatError,
} from "./store/index.js";

// Reconciliation scheduler
export type {
  ReconciliationScheduler,
  ReconciliationSchedulerFactory,
  ReconciliationSchedulerOptions,
} from "./store/index.js";
export { createReconciliationScheduler } from "./store/index.js";

// Diff types
export type { DiffEdit, DiffResult, SetValueOptions, TextEdit } from "./store/index.js";

// Event types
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
  HistoryDropReason,
  AttentionChangeEvent,
  SaveEvent,
  DirtyChangeEvent,
  AnyDocumentEvent,
  DocumentEventMap,
  EventHandler,
  DocumentEventEmitter,
} from "./store/index.js";

// Rendering types
export type {
  VisibleLine,
  ViewportConfig,
  VisibleLinesResult,
  ScrollPosition,
  LineHeightConfig,
} from "./store/index.js";

// Line index types
export type { ReconciliationConfig } from "./store/index.js";

// Attention layer types
export type {
  PieceID,
  AttentionID,
  AttentionPoint,
  Attention,
  AttentionLayerState,
  ResolvedRange,
  InsertWithAttentionResult,
  DeleteWithAttentionResult,
} from "./store/index.js";

// Public namespace contracts
export type {
  QueryApi,
  QueryLineIndexApi,
  LineCountInfo,
  FileLineRange,
  ResidentLine,
  ScanApi,
  RenderingApi,
  HistoryApi,
  AttentionApi,
  CheckpointApi,
} from "./api/index.js";

// =============================================================================
// Namespaced runtime exports
// =============================================================================

export {
  store,
  query,
  scan,
  events,
  rendering,
  history,
  diff,
  position,
  attention,
  checkpoint,
} from "./api/index.js";
