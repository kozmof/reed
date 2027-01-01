/**
 * Options passed to createReconciliationScheduler.
 * Callbacks read the latest store state when invoked.
 */
export interface ReconciliationSchedulerOptions {
  /** Return true when there is pending work (reconciliation or compaction). */
  hasPendingWork(): boolean;
  /**
   * Return true when work should be skipped this tick (e.g. a transaction is
   * active and state mutations should not be flushed yet).
   */
  shouldDefer(): boolean;
  /** Run maintenance until the yield predicate requests a pause. Return true if work remains. */
  performWork(shouldYield?: () => boolean): boolean | void;
}

/**
 * Factory for a custom reconciliation scheduler.
 *
 * Use a factory to receive the store's live maintenance callbacks. This lets
 * the scheduler request work without capturing the store during construction.
 */
export type ReconciliationSchedulerFactory = (
  options: ReconciliationSchedulerOptions,
) => ReconciliationScheduler;

/**
 * Coordinates when background maintenance fires.
 * Implementations differ by mode but share the same surface area.
 */
export interface ReconciliationScheduler {
  /**
   * Request that maintenance runs soon.
   * - `none`  — no-op.
   * - `sync`  — runs immediately unless `shouldDefer()` is true.
   * - `idle`  — registers a requestIdleCallback / setTimeout if not already
   *             scheduled and `hasPendingWork()` is true.
   */
  schedule(): void;

  /**
   * Cancel any pending idle callback or bounded-drain continuation.
   * Safe to call when nothing is scheduled.
   */
  cancel(): void;

  /**
   * Run maintenance synchronously right now, bypassing the idle queue.
   * Also cancels any previously scheduled callback to avoid double-execution.
   */
  runNow(): void;

  /** True while performWork() is executing, preventing re-entrant scheduling. */
  readonly isRunning: boolean;
}

/**
 * Choose either a preset `reconcileMode` or a custom `scheduler` factory or instance.
 * The two options are mutually exclusive.
 */
type ReconcileModeConfig = { reconcileMode?: "idle" | "sync" | "none"; scheduler?: never };
type CustomSchedulerConfig = {
  scheduler: ReconciliationScheduler | ReconciliationSchedulerFactory;
  reconcileMode?: never;
};
export type ReconcileOptions = ReconcileModeConfig | CustomSchedulerConfig;

export function assertValidReconcileOptions(config: ReconcileOptions): void {
  if (config.scheduler !== undefined && config.reconcileMode !== undefined) {
    throw new Error(
      "DocumentStoreConfig cannot include both 'scheduler' and 'reconcileMode' at the same time",
    );
  }
  if (
    config.reconcileMode !== undefined &&
    config.reconcileMode !== "idle" &&
    config.reconcileMode !== "sync" &&
    config.reconcileMode !== "none"
  ) {
    throw new Error(
      `reconcileMode must be one of 'idle', 'sync', or 'none': ${String(config.reconcileMode)}`,
    );
  }
  if (config.scheduler !== undefined && typeof config.scheduler !== "function") {
    validateScheduler(config.scheduler);
  }
}

/** Direct instances and factory results share the same runtime contract. */
export function validateScheduler(scheduler: ReconciliationScheduler): ReconciliationScheduler {
  if (
    typeof scheduler !== "object" ||
    scheduler === null ||
    typeof scheduler.schedule !== "function" ||
    typeof scheduler.cancel !== "function" ||
    typeof scheduler.runNow !== "function" ||
    typeof scheduler.isRunning !== "boolean"
  ) {
    throw new TypeError(
      "scheduler must be a factory function or an object with schedule, cancel, and runNow methods plus boolean isRunning. A factory must return such an object.",
    );
  }
  return scheduler;
}
