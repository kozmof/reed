/**
 * Document store implementation for the Reed document editor.
 * Factory function that creates a DocumentStore with encapsulated state.
 */

import { createStoreMaintenance } from "./store-maintenance.js";
import type {
  DocumentState,
  DocumentStoreConfig,
  DocumentStoreRestoreConfig,
  DocumentStoreRuntimeConfig,
} from "../../types/state.js";
import type { CheckpointRestoreOptions } from "../../types/checkpoint.js";
import type { DocumentAction } from "../../types/actions.js";
import type { TableConfig } from "../../types/table.js";
import type {
  DocumentStore,
  ReconcilableDocumentStore,
  DocumentStoreWithEvents,
  TableStore,
  TransactionOptions,
} from "../../types/store.js";
import {
  assertValidDocumentStoreRuntimeConfig,
  assertValidHistoryEvictionPolicy,
  assertValidHistoryMaxBytes,
  assertValidTableConfig,
  createInitialState,
  withState,
} from "../core/state.js";
import { restoreCheckpoint } from "./checkpoint.js";
import { closeHistoryGroup, openHistoryGroup } from "./history-group.js";
import { reduceDocument, type DocumentTransition } from "./reducer.js";
import { reconcileFull, reconcileViewport } from "../core/line-index.js";
import { createTransactionManager, makeBatch, type CommitResult } from "./transaction.js";
import {
  evictionWarnSinkFor,
  reportCaughtError,
  warnSafely,
  type WarnSink,
} from "./diagnostics.js";
import { withEvents } from "./event-store.js";
import { createStoreListeners } from "./store-listeners.js";
import { createTableApi } from "./table-api.js";
import { openRestoredState } from "./table-restore.js";
import { chunkFormatProblem } from "./table-rules.js";
import { createReconciliationScheduler } from "./reconciliation-scheduler.js";

/**
 * Create a document store with private listeners and transaction state.
 *
 * @param config - Optional configuration for the store
 * @returns A new DocumentStore instance
 */
export function createDocumentStore(
  config: DocumentStoreConfig & { readonly table: TableConfig },
): ReconcilableDocumentStore & TableStore;
export function createDocumentStore(config?: DocumentStoreConfig): ReconcilableDocumentStore;
export function createDocumentStore(config: DocumentStoreConfig = {}): ReconcilableDocumentStore {
  return withTableApi(createStoreFromConfig(config).store);
}

/** `store`, with `table` functions when it edits a table. */
function withTableApi<T extends DocumentStore>(store: T): T {
  return store.getSnapshot().table === undefined
    ? store
    : Object.assign(store, { table: createTableApi(store) });
}

function createStoreFromConfig(config: DocumentStoreConfig): StoreCore {
  return createStoreOverState(createInitialState(config), config);
}

/**
 * A store together with its commit function. `commit` applies an action like
 * `dispatch` but returns the reducer's transition for it: the state it
 * produced, before any listener notified by it dispatches again, and whether
 * it dropped stale history. The event layer describes that transition, so it
 * does not depend on the order of the store's listeners.
 */
interface StoreCore {
  readonly store: ReconcilableDocumentStore;
  readonly commit: (action: DocumentAction) => DocumentTransition;
}

/**
 * The warning for history an EVICT_CHUNKS discarded, or null.
 *
 * EVICT_CHUNKS chooses which chunks go, so its caller, such as ChunkManager
 * keeping within maxLoadedChunks, does not choose the history lost. Undo then
 * stops short with no other sign, so the store that commits it says so.
 * EVICT_CHUNK names its chunk, so its caller chose the loss, and
 * `history-drop` reports both.
 */
function evictionWarning(action: DocumentAction, transition: DocumentTransition): string | null {
  const loss = transition.historyDropped;
  if (action.type !== "EVICT_CHUNKS" || loss === null) return null;
  return (
    `[Reed] evicting chunks to stay within ${action.maxLoaded} loaded chunks ` +
    (action.maxLoadedBytes === undefined ? "" : `and ${action.maxLoadedBytes} loaded bytes `) +
    `discarded ${loss.undo} undo and ${loss.redo} redo entries that pointed into them, ` +
    `under the "${transition.state.history.evictionPolicy}" history eviction policy. ` +
    `Raise the ${action.maxLoadedBytes === undefined ? "chunk limit (ChunkManager's maxLoadedChunks)" : "limits (ChunkManager's maxLoadedChunks and maxLoadedBytes)"}, ` +
    `or use "pin" to keep history at the cost of memory.`
  );
}

/**
 * A warning of history an eviction discarded, with the sink it goes to, and
 * the transaction depth that holds it while it waits for the outermost commit.
 */
interface EvictionWarning {
  depth: number;
  readonly message: string;
  readonly sink: WarnSink;
}

/**
 * Shared store body. Takes the state to start from, so a store can be built
 * either from configuration (`createDocumentStore`) or from an already-assembled
 * state (`createDocumentStoreFromCheckpoint`).
 *
 * Listeners, transaction depth, the scheduler, and reconciliation waiters start
 * fresh even when the state contains restored history.
 */
function createStoreOverState(
  initialState: DocumentState,
  config: DocumentStoreRuntimeConfig & Pick<DocumentStoreConfig, "table">,
): StoreCore {
  // Internal mutable state
  let state = initialState;
  const whenReconciledWaiters: Array<{
    resolve(state: DocumentState<"eager">): void;
    reject(error: Error): void;
  }> = [];
  const reconcileMode = config.reconcileMode ?? "idle";
  const logger = config.logger;
  const validateOnLoad = config.table?.validateOnLoad === "eager";
  let disposed = false;
  const { subscribe, notifyListeners, disposeListeners } = createStoreListeners(logger);
  const transaction = createTransactionManager();
  // Warnings of history lost to evictions committed inside a transaction
  // (see `evictionWarning`), each with the depth that holds it. The outermost
  // commit logs them, and a rollback discards those its level held, since it
  // restores the history.
  let deferredWarnings: EvictionWarning[] = [];

  /**
   * Replace internal state reference only when it changes.
   */
  function setState(nextState: DocumentState): void {
    if (nextState !== state) {
      maintenance.invalidate(nextState);
      state = nextState;
    }
    resolveWhenReconciledIfReady();
  }

  function resolveWhenReconciledIfReady(): void {
    if (state.lineIndex.rebuildPending || whenReconciledWaiters.length === 0) return;

    const eagerState = state as DocumentState<"eager">;
    const waiters = whenReconciledWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.resolve(eagerState);
    }
  }

  function rejectWhenReconciledWaiters(error: Error): void {
    if (whenReconciledWaiters.length === 0) return;
    const waiters = whenReconciledWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(error);
    }
  }

  const maintenance = createStoreMaintenance({
    getSnapshot,
    publish(next) {
      setState(next);
      notifyListeners();
    },
    shouldDefer: () => transaction.isActive,
    isDisposed: () => disposed,
  });
  const { schedulerOptions } = maintenance;
  const scheduler =
    typeof config.scheduler === "function"
      ? config.scheduler(schedulerOptions)
      : (config.scheduler ?? createReconciliationScheduler(reconcileMode, schedulerOptions));

  /**
   * Get current immutable state snapshot.
   * Must return the same reference if state hasn't changed.
   */
  function getSnapshot(): DocumentState {
    return state;
  }

  /**
   * Get server-side snapshot (for SSR/hydration).
   */
  function getServerSnapshot(): DocumentState {
    return state;
  }

  /**
   * Check whether a previously captured snapshot is still current.
   */
  function isCurrentSnapshot(snapshot: DocumentState): boolean {
    return snapshot === state;
  }

  /**
   * Dispatch a document action to modify state.
   * @param action - Action to dispatch
   * @returns New state after applying the action
   *
   * Notify listeners synchronously when dispatch changes state outside a transaction.
   * During a transaction, defer notification until the outermost commit or rollback.
   */
  function dispatch(action: DocumentAction): DocumentState {
    commit(action);
    return state;
  }

  /**
   * Apply an action and return the reducer's transition for it. A listener
   * the action notifies can dispatch again, so `state` can already be later.
   */
  function commit(action: DocumentAction): DocumentTransition {
    if (disposed) return { state, historyDropped: null, chunkRejected: null };
    const from = state.pieceTable;
    const formatProblem =
      validateOnLoad && (action.type === "LOAD_CHUNK" || action.type === "LOAD_CHUNKS")
        ? chunkFormatProblem(state, action)
        : null;
    const transition =
      formatProblem === null
        ? reduceDocument(state, action)
        : { state, historyDropped: null, chunkRejected: formatProblem };
    const changed = transition.state !== state;
    if (changed) setState(transition.state);
    // A refused load changes nothing a rollback could undo, so warn at once
    // even inside a transaction.
    if (transition.chunkRejected !== null) {
      warnSafely(
        logger,
        `[Reed] ${action.type} was rejected and ` +
          `${action.type === "DECLARE_CHUNK_METADATA" ? "declared" : "loaded"} nothing: ` +
          `${transition.chunkRejected}.`,
        "The logger threw after a chunk action was rejected",
      );
    }
    // Warn before listeners hear of the change, so warnings follow the order
    // their evictions committed, even when a listener evicts again.
    const message = evictionWarning(action, transition);
    if (message !== null) {
      // A store with a logger of its own warns only through it, and stays
      // silent when it has no `warn`. Without one, choose the logger of the
      // ChunkManager that dispatched this eviction now: it is set for the
      // piece table the eviction was reduced from, only while that dispatch
      // runs.
      const sink = logger ?? evictionWarnSinkFor(from);
      if (sink?.warn !== undefined) {
        const warning = { depth: transaction.depth, message, sink };
        if (transaction.isActive) deferredWarnings.push(warning);
        else logWarnings([warning]);
      }
    }
    if (changed && !transaction.isActive) afterCommit();
    return transition;
  }

  /**
   * Notify listeners of a committed change and schedule reconciliation.
   *
   * The change has already committed, so neither step may throw: a listener's
   * error is reported by `notifyListeners`, and a scheduler's error here. A
   * caller can then rely on a throw from `dispatch` or `commitTransaction`
   * meaning the change did not take effect.
   */
  function afterCommit(): void {
    notifyListeners();
    try {
      if (schedulerOptions.hasPendingWork()) {
        scheduleReconciliation();
      }
    } catch (error) {
      reportCaughtError(logger, "Reconciliation scheduler threw after a commit", error);
    }
  }

  /**
   * Begin a transaction (or nest within an existing one).
   * On invariant violation the store calls emergencyReset before rethrowing.
   *
   * A history group opens after the snapshot is taken, so rolling back this
   * level also closes it.
   */
  function beginTransaction(options?: TransactionOptions): void {
    if (disposed) return;
    try {
      transaction.begin(state);
      if (options?.groupHistory === true) setState(openHistoryGroup(state, transaction.depth));
    } catch (e) {
      emergencyReset();
      throw e;
    }
  }

  /**
   * Commit the current transaction level.
   * Notifies listeners and schedules reconciliation when the outermost transaction completes.
   * On throw (invariant violation) the store calls emergencyReset before rethrowing,
   * so a throw means the transaction did not commit. Errors after the commit
   * are reported instead (see `afterCommit`).
   * Do not attempt rollback if `commitTransaction` throws.
   */
  function commitTransaction(): void {
    if (disposed) return;
    let result: CommitResult;
    try {
      // Close a history group with the transaction that opened it.
      const { group } = state.history;
      if (group !== undefined && group.depth === transaction.depth) {
        setState(closeHistoryGroup(state));
      }
      result = transaction.commit();
    } catch (e) {
      emergencyReset();
      throw e;
    }
    if (result.isOutermost) {
      // Warn before notifying, in commit order: a listener may evict again
      // and warn of its own loss, dispose the store, which clears the queue,
      // or open a transaction of its own, whose losses have not committed yet.
      const warnings = deferredWarnings;
      deferredWarnings = [];
      logWarnings(warnings);
      afterCommit();
    } else {
      // The enclosing level now holds what this one committed.
      for (const entry of deferredWarnings) {
        if (entry.depth > transaction.depth) entry.depth = transaction.depth;
      }
    }
  }

  /**
   * Log warnings of history lost to evictions that have committed, each
   * through the sink chosen when it committed: the store's logger, or without
   * one the logger of the ChunkManager that dispatched the eviction (see
   * `withEvictionWarnSink`). The change has committed, so a logger's throw is
   * reported through that sink's `error`, not thrown. Only a store without a
   * logger uses a manager's sink, so when that sink has no `error` there is
   * no store logger to report through, and the throw is reported globally.
   */
  function logWarnings(warnings: readonly EvictionWarning[]): void {
    for (const { message, sink } of warnings) {
      warnSafely(sink, message, "The logger threw after an eviction committed");
    }
  }

  /**
   * Roll back the current transaction level to its starting snapshot.
   * Notifies listeners when the outermost rollback completes.
   * @throws if called with no active transaction (depth is 0).
   */
  function rollbackTransaction(): void {
    if (disposed) return;
    const result = transaction.rollback();
    if (deferredWarnings.length > 0) {
      deferredWarnings = deferredWarnings.filter((entry) => entry.depth <= transaction.depth);
    }
    if (result.snapshot) {
      setState(result.snapshot);
    }
    if (result.isOutermost) {
      notifyListeners();
    }
  }

  /** Whether a transaction is open. A disposed store has none. */
  function isInTransaction(): boolean {
    return !disposed && transaction.isActive;
  }

  /**
   * Batch multiple actions into a single state update.
   * Listeners are notified only once after all actions complete.
   * Actions keep their normal history behavior (one entry per action unless coalesced).
   *
   * @param actions - Array of actions to apply
   * @returns New state after applying all actions
   */
  const batch = makeBatch(
    { beginTransaction, commitTransaction, rollbackTransaction, emergencyReset },
    dispatch,
    () => state,
  );

  /**
   * Emergency reset when a rollback dispatch itself throws.
   * Clears all transaction state, restores the earliest snapshot, and notifies listeners.
   */
  function emergencyReset(): DocumentState | null {
    if (disposed) return null;
    const earliest = transaction.emergencyReset();
    deferredWarnings = [];
    if (earliest) {
      setState(earliest);
    }
    notifyListeners();
    return earliest ?? null;
  }

  function scheduleReconciliation(): void {
    if (disposed) return;
    scheduler.schedule();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    maintenance.reset();
    disposeListeners();
    deferredWarnings = [];
    rejectWhenReconciledWaiters(
      new Error("DocumentStore was disposed before reconciliation completed"),
    );
    // Finish cleanup before calling consumer code. A throwing scheduler must
    // neither strand waiters nor prevent an idempotent disposal.
    try {
      scheduler.cancel();
    } catch (error) {
      reportCaughtError(logger, "Reconciliation scheduler threw during disposal", error);
    }
  }

  /**
   * Apply `reconcileFull` to the current state and return an eager state.
   * Resolving cached offsets preserves revision because it leaves content unchanged.
   */
  function reconcileInPlace(): DocumentState<"eager"> {
    if (!state.lineIndex.rebuildPending) return state as DocumentState<"eager">;
    const newLineIndex = reconcileFull(state.lineIndex, state.revision);
    // Capture the eager state before a subscriber can make it lazy again.
    const eagerSnapshot = withState(state, { lineIndex: newLineIndex }) as DocumentState<"eager">;
    if (newLineIndex !== state.lineIndex) {
      setState(eagerSnapshot);
      // Reconciliation changes the snapshot reference even though document
      // content and revision stay unchanged. External-store consumers must be
      // notified whenever getSnapshot() can return a new reference.
      if (!transaction.isActive) {
        notifyListeners();
      }
    }
    resolveWhenReconciledIfReady();
    return eagerSnapshot;
  }

  /**
   * Get the current state with all dirty line-index ranges resolved.
   * Reconciles in-place without incrementing the revision number (offset resolution
   * does not change visible content, so no revision increment is warranted).
   */
  function getEagerSnapshot(): DocumentState<"eager"> {
    return reconcileInPlace();
  }

  /**
   * Force immediate reconciliation (blocking).
   * Prefer scheduleReconciliation() when updates can wait.
   *
   * Preserve `state.revision` because resolving offsets leaves text unchanged.
   * Callers that need to detect whether lines are ready should inspect
   * `lineIndex.rebuildPending`, not compare revision numbers.
   */
  function reconcileNow(): DocumentState<"eager"> {
    scheduler.cancel();
    return reconcileInPlace();
  }

  /**
   * Reconcile synchronously if `snapshot` is still current.
   * Return null if the store has moved to a different snapshot.
   */
  function reconcileIfCurrent(snapshot: DocumentState): DocumentState<"eager"> | null {
    if (!isCurrentSnapshot(snapshot)) return null;
    return reconcileNow();
  }

  /**
   * Return a Promise that resolves once the line index is fully reconciled.
   * Resolve immediately if rebuildPending is false, or wait until a store state
   * update leaves the index clean.
   * In reconcileMode 'none', this performs an immediate synchronous reconcile
   * because there is no background scheduler to make forward progress.
   */
  function whenReconciled(): Promise<DocumentState<"eager">> {
    if (disposed) {
      return Promise.reject(new Error("DocumentStore has been disposed"));
    }
    if (!state.lineIndex.rebuildPending) {
      return Promise.resolve(state as DocumentState<"eager">);
    }
    if (config.scheduler === undefined && reconcileMode === "none") {
      return Promise.resolve(reconcileNow());
    }
    return new Promise<DocumentState<"eager">>((resolve, reject) => {
      whenReconciledWaiters.push({ resolve, reject });
      // Register the waiter first because a custom scheduler is allowed to
      // reconcile synchronously from schedule(), in which case setState() must
      // be able to observe and resolve this waiter during the same call stack.
      scheduleReconciliation();
    });
  }

  /**
   * Set viewport bounds and ensure those lines are accurate.
   */
  function setViewport(startLine: number, endLine: number): void {
    if (disposed) return;
    const newLineIndex = reconcileViewport(state.lineIndex, startLine, endLine, state.revision);
    if (newLineIndex !== state.lineIndex) {
      setState(withState(state, { lineIndex: newLineIndex }));
      if (!transaction.isActive) {
        notifyListeners();
      }
    }

    // Schedule background reconciliation for remaining dirty ranges
    scheduleReconciliation();
  }

  // Return the store interface
  const store: ReconcilableDocumentStore = {
    subscribe,
    getSnapshot,
    getServerSnapshot,
    isCurrentSnapshot,
    dispatch,
    batch,
    beginTransaction,
    commitTransaction,
    rollbackTransaction,
    isInTransaction,
    getEagerSnapshot,
    scheduleReconciliation,
    reconcileNow,
    reconcileIfCurrent,
    setViewport,
    emergencyReset,
    whenReconciled,
    dispose,
  };
  return { store, commit };
}

/**
 * Create a DocumentStore with integrated event emission.
 * Wraps a base store to automatically emit typed events on dispatch.
 *
 * Events are emitted after state changes:
 * - 'content-change': On INSERT, DELETE, REPLACE, APPLY_EDITS, APPLY_TABLE_CHANGES, APPLY_REMOTE
 * - 'table-change': On the same actions, and UNDO and REDO, in a store with `table`
 * - 'selection-change': On SET_SELECTION, and when INSERT, DELETE, REPLACE, APPLY_REMOTE, UNDO,
 *   REDO, or a chunk load or eviction moves the selection. An edit moves it past the edit, so
 *   typing at the cursor fires it, and so does a remote edit before the cursor
 * - 'history-change': On UNDO and REDO that apply an entry
 * - 'history-drop': When an action discards undo or redo entries without undoing or redoing
 *   them: EVICT_CHUNK or EVICT_CHUNKS that drops entries, UNDO or REDO that drops an entry no
 *   longer resolving inside the document, APPLY_REMOTE or HISTORY_CLEAR that clears history, and
 *   an edit that takes history past `historyMaxBytes` or drops a grouped entry at `historyLimit`
 * - 'attention-change': When the attention layer changes
 * - 'save': On MARK_SAVED
 * - 'dirty-change': When isDirty state changes
 *
 * Buffer transaction events at each nesting depth. Flush them in order
 * when the outermost transaction commits.
 * On any rollback the current depth's buffered events are discarded, preserving
 * events from enclosing transaction depths.
 *
 * @example
 * ```typescript
 * const store = createDocumentStoreWithEvents({ content: 'Hello' });
 *
 * store.addEventListener('content-change', (event) => {
 *   console.log('Content changed:', event.affectedRanges);
 * });
 *
 * store.dispatch({ type: 'INSERT', start: byteOffset(5), text: ' World' });
 * // Event fires with affectedRanges: [[5, 11]]
 * ```
 *
 * @param config - Optional configuration for the store
 * @returns A DocumentStoreWithEvents instance
 */
export function createDocumentStoreWithEvents(
  config: DocumentStoreConfig & { readonly table: TableConfig },
): DocumentStoreWithEvents & TableStore;
export function createDocumentStoreWithEvents(
  config?: DocumentStoreConfig,
): DocumentStoreWithEvents;
export function createDocumentStoreWithEvents(
  config: DocumentStoreConfig = {},
): DocumentStoreWithEvents {
  const { store, commit } = createStoreFromConfig(config);
  return withTableApi(withEvents(store, commit, config.logger));
}

/**
 * Configuration keys that describe state rather than runtime. A restored store
 * takes each of these from its checkpoint, so passing one would be silently
 * ignored. Reject those options to prevent configuration mistakes.
 */
const STATE_BEARING_CONFIG_KEYS = [
  "content",
  "historyLimit",
  "chunked",
  "chunkSize",
  "encoding",
  "lineEnding",
  "normalizeInsertedLineEndings",
  "undoGroupTimeout",
  "totalFileSize",
  "maxDirtyRanges",
] as const;

function assertRuntimeOnlyConfig(config: DocumentStoreRestoreConfig): void {
  const offending = STATE_BEARING_CONFIG_KEYS.filter(
    (key) => (config as Record<string, unknown>)[key] !== undefined,
  );
  if (offending.length > 0) {
    throw new Error(
      `createDocumentStoreFromCheckpoint: ${offending.join(", ")} describe${offending.length === 1 ? "s" : ""} state and come${offending.length === 1 ? "s" : ""} from the checkpoint; only logger, reconcileMode/scheduler, historyEvictionPolicy, historyMaxBytes, and table may be configured`,
    );
  }
}

/**
 * Create a store whose state comes from a checkpoint rather than from config.
 *
 * Validate the checkpoint before creating a store. Payloads that violate
 * piece-table or line-index invariants raise `CheckpointError`.
 *
 * Only runtime configuration is accepted. Content, history limit, line ending,
 * chunk layout, and the rest of the state-bearing options come from the
 * checkpoint. `historyEvictionPolicy` and `historyMaxBytes` are the exceptions: when
 * given, they replace the checkpoint's values (see `DocumentStoreRestoreConfig`).
 * Pass `table` to edit the document as a table. The store that was saved need not have
 * edited one, but a checkpoint that holds changes of a table restores only with it.
 * The new store starts with empty listener and transaction state and a fresh reconciliation scheduler. A caller restoring a
 * chunked document rebuilds its `ChunkManager` as well.
 *
 * Pass resource limits as the third argument when the checkpoint comes from
 * outside the application.
 *
 * @example
 * ```ts
 * const store = createDocumentStoreFromCheckpoint(JSON.parse(saved), {
 *   reconcileMode: "idle",
 * });
 * ```
 *
 * @throws CheckpointError when the checkpoint is not restorable
 * @throws Error when `config` carries a state-bearing option
 */
export function createDocumentStoreFromCheckpoint(
  checkpoint: unknown,
  config: DocumentStoreRestoreConfig & { readonly table: TableConfig },
  restoreOptions?: CheckpointRestoreOptions,
): ReconcilableDocumentStore & TableStore;
export function createDocumentStoreFromCheckpoint(
  checkpoint: unknown,
  config?: DocumentStoreRestoreConfig,
  restoreOptions?: CheckpointRestoreOptions,
): ReconcilableDocumentStore;
export function createDocumentStoreFromCheckpoint(
  checkpoint: unknown,
  config: DocumentStoreRestoreConfig = {},
  restoreOptions: CheckpointRestoreOptions = {},
): ReconcilableDocumentStore {
  return withTableApi(restoreStoreCore(checkpoint, config, restoreOptions).store);
}

function restoreStoreCore(
  checkpoint: unknown,
  config: DocumentStoreRestoreConfig,
  restoreOptions: CheckpointRestoreOptions,
): StoreCore {
  assertValidDocumentStoreRuntimeConfig(config);
  assertValidHistoryEvictionPolicy(config.historyEvictionPolicy);
  assertValidHistoryMaxBytes(config.historyMaxBytes);
  assertValidTableConfig(config.table);
  assertRuntimeOnlyConfig(config);
  const restored = openRestoredState(restoreCheckpoint(checkpoint, restoreOptions), config.table);
  const { historyEvictionPolicy: evictionPolicy, historyMaxBytes: maxBytes } = config;
  const state =
    evictionPolicy === undefined && maxBytes === undefined
      ? restored
      : withState(restored, {
          history: Object.freeze({
            ...restored.history,
            ...(evictionPolicy !== undefined && { evictionPolicy }),
            ...(maxBytes !== undefined && { maxBytes }),
          }),
        });
  return createStoreOverState(state, config);
}

/**
 * Checkpoint-restoring counterpart of `createDocumentStoreWithEvents`.
 *
 * The restored store starts with no listeners and emits no restore events.
 * Later dispatches emit events for subscribed listeners.
 *
 * Pass resource limits as the third argument when the checkpoint comes from
 * outside the application.
 *
 * @throws CheckpointError when the checkpoint is not restorable
 * @throws Error when `config` carries a state-bearing option
 */
export function createDocumentStoreWithEventsFromCheckpoint(
  checkpoint: unknown,
  config: DocumentStoreRestoreConfig & { readonly table: TableConfig },
  restoreOptions?: CheckpointRestoreOptions,
): DocumentStoreWithEvents & TableStore;
export function createDocumentStoreWithEventsFromCheckpoint(
  checkpoint: unknown,
  config?: DocumentStoreRestoreConfig,
  restoreOptions?: CheckpointRestoreOptions,
): DocumentStoreWithEvents;
export function createDocumentStoreWithEventsFromCheckpoint(
  checkpoint: unknown,
  config: DocumentStoreRestoreConfig = {},
  restoreOptions: CheckpointRestoreOptions = {},
): DocumentStoreWithEvents {
  const { store, commit } = restoreStoreCore(checkpoint, config, restoreOptions);
  return withTableApi(withEvents(store, commit, config.logger));
}

export { withTransaction } from "./transaction.js";

/**
 * Check if a value is a DocumentStore.
 * Useful for type narrowing.
 */
export function isDocumentStore(value: unknown): value is DocumentStore {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const store = value as Partial<DocumentStore>;
  return (
    typeof store.subscribe === "function" &&
    typeof store.getSnapshot === "function" &&
    typeof store.isCurrentSnapshot === "function" &&
    typeof store.dispatch === "function" &&
    typeof store.batch === "function"
  );
}
