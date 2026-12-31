/**
 * Track nested transactions and saved document snapshots.
 */

import type { DocumentState } from "../../types/state.js";
import type { DocumentAction } from "../../types/actions.js";
import type {
  ReconcilableDocumentStore,
  TransactionControl,
  TransactionOptions,
} from "../../types/store.js";

/**
 * Result of a commit operation.
 */
export interface CommitResult {
  readonly kind: "commit";
  /** Whether this completed the outermost transaction. */
  readonly isOutermost: boolean;
}

/**
 * Result of a rollback operation.
 */
export interface RollbackResult {
  readonly kind: "rollback";
  /** Whether this completed the outermost transaction. */
  readonly isOutermost: boolean;
  /** The snapshot to restore to. Null when depth was already 0. */
  readonly snapshot: DocumentState | null;
}

/**
 * Discriminated union of commit and rollback results.
 */
export type TransactionResult = CommitResult | RollbackResult;

/**
 * Track nested transaction depths and their saved snapshots.
 *
 * The store owns document state and applies actions. This coordinator
 * tracks transaction state and returns results for the store to interpret.
 */
export interface TransactionManager {
  /** Start a new transaction (or nest within an existing one). */
  begin(currentState: DocumentState): void;

  /** Commit the current transaction level. */
  commit(): CommitResult;

  /**
   * Rollback the current transaction level. Returns the snapshot to restore.
   * @throws {Error} if called when no transaction is active (depth is 0).
   */
  rollback(): RollbackResult;

  /** Current nesting depth (0 = not in transaction). */
  readonly depth: number;

  /** Whether currently inside any transaction. */
  readonly isActive: boolean;

  /**
   * Clear all transaction state and return the
   * earliest snapshot (outermost), or null if no snapshots exist.
   * Used when rollback itself fails.
   */
  emergencyReset(): DocumentState | null;
}

/**
 * Create a transaction manager with private depth and snapshot state.
 */
export function createTransactionManager(): TransactionManager {
  let depth = 0;
  let snapshotStack: DocumentState[] = [];

  function assertInvariant(op: string): void {
    if (snapshotStack.length !== depth) {
      throw new Error(
        `TransactionManager invariant violated after ${op}: ` +
          `snapshotStack.length=${snapshotStack.length}, depth=${depth}`,
      );
    }
  }

  function begin(currentState: DocumentState): void {
    snapshotStack.push(currentState);
    depth++;
    assertInvariant("begin");
  }

  function commit(): CommitResult {
    if (depth <= 0) {
      return { kind: "commit", isOutermost: false };
    }

    depth--;
    snapshotStack.pop();
    assertInvariant("commit");

    return { kind: "commit", isOutermost: depth === 0 };
  }

  function rollback(): RollbackResult {
    if (depth <= 0) {
      throw new Error(
        "TransactionManager: rollback() called with no active transaction (depth is already 0)",
      );
    }

    const snapshot = snapshotStack.pop() ?? null;
    depth--;
    assertInvariant("rollback");

    return { kind: "rollback", isOutermost: depth === 0, snapshot };
  }

  function emergencyReset(): DocumentState | null {
    const earliest = snapshotStack.length > 0 ? snapshotStack[0]! : null;
    depth = 0;
    snapshotStack = [];
    return earliest;
  }

  return {
    begin,
    commit,
    rollback,
    get depth() {
      return depth;
    },
    get isActive() {
      return depth > 0;
    },
    emergencyReset,
  };
}

type BatchTxControl = TransactionControl & { emergencyReset(): DocumentState | null };

/**
 * Shared three-phase error handling for batch dispatches.
 * Wrapped in a helper so both the base store and the event store use the same logic.
 */
export function withTransactionBatch(
  txControl: BatchTxControl,
  actionDispatch: (action: DocumentAction) => DocumentState,
  actions: readonly DocumentAction[],
): void {
  txControl.beginTransaction();
  try {
    for (const action of actions) {
      actionDispatch(action);
    }
  } catch (e) {
    try {
      txControl.rollbackTransaction();
    } catch {
      txControl.emergencyReset();
    }
    throw e;
  }
  txControl.commitTransaction();
}

/**
 * Factory that creates a `batch` function sharing the three-phase transaction
 * logic. Both the base store and the event store use this to avoid duplicating
 * the `withTransactionBatch` call site.
 */
export function makeBatch(
  txControl: BatchTxControl,
  actionDispatch: (action: DocumentAction) => DocumentState,
  getSnapshot: () => DocumentState,
): (actions: readonly DocumentAction[]) => DocumentState {
  return function batch(actions: readonly DocumentAction[]): DocumentState {
    if (actions.length === 0) return getSnapshot();
    withTransactionBatch(txControl, actionDispatch, actions);
    return getSnapshot();
  };
}

/**
 * Execute a callback within a transaction boundary on the given store.
 *
 * The callback must be synchronous. Promise and thenable results are rejected
 * and synchronous changes are rolled back. Complete asynchronous work before
 * entering the transaction. Already-started asynchronous work cannot be cancelled.
 *
 * Provides the same error-handling resilience as `batch`: the callback runs
 * inside a beginTransaction / commitTransaction bracket. On any exception from
 * the callback a rollback is attempted, falling back to `emergencyReset` if
 * rollback itself throws.
 *
 * If commitTransaction throws (invariant violation), the store has already called
 * emergencyReset internally, so no further rollback is attempted.
 *
 * If a transaction is already active, begin an inner transaction.
 * Only completion of the outermost transaction notifies listeners.
 *
 * @param store - The store to transact against
 * @param fn - Callback whose return value is forwarded to the caller
 * @param options - Pass `groupHistory` to record the edits as one undo entry
 * @returns The value returned by `fn`
 *
 * @example
 * ```ts
 * const newState = withTransaction(store, (s) => {
 *   s.dispatch(DocumentActions.insert(byteOffset(0), 'Hello'));
 *   s.dispatch(DocumentActions.insert(byteOffset(5), ' World'));
 *   return s.getSnapshot();
 * });
 * ```
 */
export function withTransaction<T, S extends ReconcilableDocumentStore = ReconcilableDocumentStore>(
  store: S,
  fn: (
    store: S,
  ) => T & (Extract<T, { then: (...args: never[]) => unknown }> extends never ? unknown : never),
  options?: TransactionOptions,
): T {
  if (Object.prototype.toString.call(fn) === "[object AsyncFunction]") {
    throw new TypeError("withTransaction requires a synchronous callback");
  }
  store.beginTransaction(options);
  let result: T;
  try {
    result = fn(store);
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      // Observe rejection while rejecting this unsupported callback and rolling back.
      void Promise.resolve(result).catch(() => {});
      throw new TypeError("withTransaction requires a synchronous callback");
    }
  } catch (e) {
    try {
      store.rollbackTransaction();
    } catch {
      store.emergencyReset();
    }
    throw e;
  }
  // Commit after the callback succeeds. Commit handles failures with emergencyReset.
  store.commitTransaction();
  return result;
}
