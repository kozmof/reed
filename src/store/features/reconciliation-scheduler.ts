/**
 * ReconciliationScheduler schedules background maintenance.
 *
 * It coordinates line-index reconciliation and add-buffer compaction in
 * idle, synchronous, or disabled mode. Supply a custom scheduler through
 * DocumentStoreConfig.scheduler to control scheduling in applications or tests.
 */

import type {
  ReconciliationScheduler,
  ReconciliationSchedulerOptions,
} from "../../types/reconciliation.js";
export type {
  ReconciliationScheduler,
  ReconciliationSchedulerFactory,
  ReconciliationSchedulerOptions,
} from "../../types/reconciliation.js";

/** Maximum synchronous passes before a re-entrant drain yields to the event loop. */
export const MAX_SYNC_RECONCILIATION_STEPS = 100;

/** A fresh idle request resets the browser's timeout, so bound short-budget retries. */
const MAX_IDLE_DEFERRALS = 3;

// =============================================================================
// Factory
// =============================================================================

/**
 * Create a ReconciliationScheduler for the given mode.
 *
 * @param mode    - Scheduling strategy: 'idle' | 'sync' | 'none'.
 * @param options - Live callbacks into the store (state accessors / mutators).
 */
export function createReconciliationScheduler(
  mode: "idle" | "sync" | "none",
  options: ReconciliationSchedulerOptions,
): ReconciliationScheduler {
  if (mode !== "idle" && mode !== "sync" && mode !== "none") {
    throw new RangeError(
      `Reconciliation mode must be one of 'idle', 'sync', or 'none': ${String(mode)}`,
    );
  }
  const { hasPendingWork, shouldDefer, performWork } = options;

  let idleCallbackId: number | null = null;
  let idleDeferrals = 0;
  let running = false;

  function runWork(shouldYield?: () => boolean): boolean | void {
    running = true;
    try {
      return performWork(shouldYield);
    } finally {
      running = false;
    }
  }

  function cancel(): void {
    idleDeferrals = 0;
    if (idleCallbackId === null) return;
    if (typeof cancelIdleCallback !== "undefined") {
      cancelIdleCallback(idleCallbackId);
    } else {
      clearTimeout(idleCallbackId);
    }
    idleCallbackId = null;
  }

  function runNow(): void {
    cancel();
    if (!hasPendingWork()) return;
    runWork();
  }

  if (mode === "none") {
    return {
      schedule() {},
      cancel() {},
      runNow,
      get isRunning() {
        return running;
      },
    };
  }

  if (mode === "sync") {
    // Set when schedule() is called re-entrantly while a drain is in progress.
    let pendingReschedule = false;
    let continuationTimer: ReturnType<typeof setTimeout> | null = null;

    function cancelSync(): void {
      if (continuationTimer !== null) {
        clearTimeout(continuationTimer);
        continuationTimer = null;
      }
      pendingReschedule = false;
    }

    function scheduleSync(): void {
      // A re-entrant call (a listener dispatched during performWork) must not
      // recurse. Record the request and let the active drain loop pick it up.
      if (running) {
        pendingReschedule = true;
        return;
      }

      if (continuationTimer !== null) {
        clearTimeout(continuationTimer);
        continuationTimer = null;
      }

      // Drain ordinary follow-up work before returning. A pathological listener
      // can create work forever, so yield after a bounded number of passes.
      let steps = 0;
      do {
        pendingReschedule = false;
        if (!hasPendingWork() || shouldDefer()) return;
        runWork();
        steps++;

        if (pendingReschedule && steps >= MAX_SYNC_RECONCILIATION_STEPS) {
          continuationTimer = setTimeout(() => {
            continuationTimer = null;
            scheduleSync();
          }, 0);
          return;
        }
      } while (pendingReschedule);
    }

    return {
      schedule: scheduleSync,
      cancel: cancelSync,
      runNow() {
        cancelSync();
        scheduleSync();
      },
      get isRunning() {
        return running;
      },
    };
  }

  // mode === 'idle'
  // `hasPendingWork` and `shouldDefer` are live closures that always
  // read current store state when invoked rather than capturing it during schedule().
  function scheduleIdle(delay = 200): void {
    if (idleCallbackId !== null) return; // already scheduled
    if (!hasPendingWork()) return;

    const callback = (deadline?: IdleDeadline) => {
      idleCallbackId = null;

      if (shouldDefer()) {
        scheduleIdle();
        return;
      }

      if (!hasPendingWork()) {
        idleDeferrals = 0;
        return;
      }
      // Use short idle periods too. After repeated exhausted deadlines, let
      // advanceMaintenance run one unit before it checks the yield predicate.
      if (
        deadline &&
        !deadline.didTimeout &&
        deadline.timeRemaining() <= 1 &&
        idleDeferrals < MAX_IDLE_DEFERRALS
      ) {
        idleDeferrals++;
        scheduleIdle();
        return;
      }
      idleDeferrals = 0;
      const stopAt = performance.now() + 5;
      const remaining = runWork(
        () =>
          performance.now() >= stopAt ||
          (!!deadline && !deadline.didTimeout && deadline.timeRemaining() <= 1),
      );
      if (remaining === true) scheduleIdle(0);
    };

    if (typeof requestIdleCallback !== "undefined") {
      idleCallbackId = requestIdleCallback(callback, { timeout: 1000 });
    } else {
      // Fallback for environments without requestIdleCallback (e.g. Node.js).
      // 200 ms avoids the 16 ms frame-rate storm in high-throughput scenarios.
      idleCallbackId = setTimeout(callback, delay) as unknown as number;
    }
  }

  return {
    schedule: scheduleIdle,
    cancel,
    runNow,
    get isRunning() {
      return running;
    },
  };
}
