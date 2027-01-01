import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createReconciliationScheduler,
  MAX_SYNC_RECONCILIATION_STEPS,
} from "./reconciliation-scheduler.js";

const g = globalThis as typeof globalThis & {
  requestIdleCallback?: (
    callback: (deadline?: IdleDeadline) => void,
    options?: { timeout: number },
  ) => number;
  cancelIdleCallback?: (id: number) => void;
};

describe("ReconciliationScheduler", () => {
  const originalRequestIdleCallback = g.requestIdleCallback;
  const originalCancelIdleCallback = g.cancelIdleCallback;

  afterEach(() => {
    g.requestIdleCallback = originalRequestIdleCallback;
    g.cancelIdleCallback = originalCancelIdleCallback;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("rejects an invalid mode at the public runtime boundary", () => {
    expect(() =>
      createReconciliationScheduler("later" as unknown as "idle", {
        hasPendingWork: () => false,
        shouldDefer: () => false,
        performWork() {},
      }),
    ).toThrow("Reconciliation mode must be one of 'idle', 'sync', or 'none'");
  });

  it("mode 'none' ignores schedule but still supports runNow", () => {
    let workCount = 0;
    const scheduler = createReconciliationScheduler("none", {
      hasPendingWork: () => true,
      shouldDefer: () => false,
      performWork: () => {
        workCount++;
      },
    });

    scheduler.schedule();
    expect(workCount).toBe(0);

    scheduler.runNow();
    expect(workCount).toBe(1);
  });

  it("mode 'sync' defers work until shouldDefer becomes false", () => {
    let shouldDefer = true;
    let workCount = 0;
    const scheduler = createReconciliationScheduler("sync", {
      hasPendingWork: () => true,
      shouldDefer: () => shouldDefer,
      performWork: () => {
        workCount++;
      },
    });

    scheduler.schedule();
    expect(workCount).toBe(0);

    shouldDefer = false;
    scheduler.schedule();
    expect(workCount).toBe(1);
  });

  it("mode 'idle' reschedules when the deadline has no time remaining", () => {
    const callbacks: IdleRequestCallback[] = [];
    let cancelCount = 0;
    let workCount = 0;

    g.requestIdleCallback = (callback) => {
      callbacks.push(callback);
      return callbacks.length;
    };
    g.cancelIdleCallback = () => {
      cancelCount++;
    };

    const scheduler = createReconciliationScheduler("idle", {
      hasPendingWork: () => true,
      shouldDefer: () => false,
      performWork: () => {
        workCount++;
      },
    });

    scheduler.schedule();
    expect(callbacks).toHaveLength(1);

    callbacks[0]!({
      didTimeout: false,
      timeRemaining: () => 0,
    } as IdleDeadline);
    expect(workCount).toBe(0);
    expect(callbacks).toHaveLength(2);

    callbacks[1]!({
      didTimeout: false,
      timeRemaining: () => 10,
    } as IdleDeadline);
    expect(workCount).toBe(1);

    scheduler.cancel();
    expect(cancelCount).toBe(0);
  });

  it("bounds exhausted idle deadlines and resets the deferral count on cancel", () => {
    const callbacks: IdleRequestCallback[] = [];
    g.requestIdleCallback = (callback) => callbacks.push(callback);
    g.cancelIdleCallback = () => {
      callbacks.length = 0;
    };
    const exhausted = { didTimeout: false, timeRemaining: () => 0 };
    const performWork = vi.fn((shouldYield?: () => boolean) => {
      expect(shouldYield?.()).toBe(true);
    });
    const scheduler = createReconciliationScheduler("idle", {
      hasPendingWork: () => true,
      shouldDefer: () => false,
      performWork,
    });
    scheduler.schedule();
    for (let i = 0; i < 3; i++) callbacks.shift()!(exhausted);
    scheduler.cancel();
    scheduler.schedule();
    for (let i = 0; i < 3; i++) callbacks.shift()!(exhausted);
    expect(performWork).not.toHaveBeenCalled();
    callbacks.shift()!(exhausted);
    expect(performWork).toHaveBeenCalledTimes(1);
    expect(callbacks).toHaveLength(0);
  });

  it("mode 'idle' runs work when the idle callback times out", () => {
    const callbacks: IdleRequestCallback[] = [];
    let workCount = 0;

    g.requestIdleCallback = (callback) => {
      callbacks.push(callback);
      return callbacks.length;
    };

    const scheduler = createReconciliationScheduler("idle", {
      hasPendingWork: () => true,
      shouldDefer: () => false,
      performWork: () => {
        workCount++;
      },
    });

    scheduler.schedule();

    callbacks[0]!({
      didTimeout: true,
      timeRemaining: () => 0,
    } as IdleDeadline);

    expect(workCount).toBe(1);
    expect(callbacks).toHaveLength(1);
  });

  it("mode 'idle' cancels the scheduled callback and reschedules after deferral", () => {
    const callbacks: IdleRequestCallback[] = [];
    let cancelCount = 0;
    let shouldDefer = true;
    let workCount = 0;

    g.requestIdleCallback = (callback) => {
      callbacks.push(callback);
      return callbacks.length;
    };
    g.cancelIdleCallback = () => {
      cancelCount++;
    };

    const scheduler = createReconciliationScheduler("idle", {
      hasPendingWork: () => true,
      shouldDefer: () => shouldDefer,
      performWork: () => {
        workCount++;
      },
    });

    scheduler.schedule();
    expect(callbacks).toHaveLength(1);

    scheduler.cancel();
    expect(cancelCount).toBe(1);

    scheduler.schedule();
    callbacks[1]!({
      didTimeout: false,
      timeRemaining: () => 10,
    } as IdleDeadline);
    expect(workCount).toBe(0);
    expect(callbacks).toHaveLength(3);

    shouldDefer = false;
    callbacks[2]!({
      didTimeout: false,
      timeRemaining: () => 10,
    } as IdleDeadline);
    expect(workCount).toBe(1);
  });

  describe("isRunning lifecycle", () => {
    it("mode 'none' reports isRunning only while performWork executes (via runNow)", () => {
      let observedDuringWork: boolean | null = null;
      const scheduler = createReconciliationScheduler("none", {
        hasPendingWork: () => true,
        shouldDefer: () => false,
        performWork: () => {
          observedDuringWork = scheduler.isRunning;
        },
      });

      expect(scheduler.isRunning).toBe(false);
      scheduler.runNow();
      expect(observedDuringWork).toBe(true);
      expect(scheduler.isRunning).toBe(false);
    });

    it("mode 'sync' reports isRunning only while performWork executes", () => {
      let observedDuringWork: boolean | null = null;
      const scheduler = createReconciliationScheduler("sync", {
        hasPendingWork: () => true,
        shouldDefer: () => false,
        performWork: () => {
          observedDuringWork = scheduler.isRunning;
        },
      });

      expect(scheduler.isRunning).toBe(false);
      scheduler.schedule();
      expect(observedDuringWork).toBe(true);
      expect(scheduler.isRunning).toBe(false);
    });

    it("mode 'idle' reports isRunning only while the idle callback runs work", () => {
      const callbacks: IdleRequestCallback[] = [];
      g.requestIdleCallback = (callback) => {
        callbacks.push(callback);
        return callbacks.length;
      };

      let observedDuringWork: boolean | null = null;
      const scheduler = createReconciliationScheduler("idle", {
        hasPendingWork: () => true,
        shouldDefer: () => false,
        performWork: () => {
          observedDuringWork = scheduler.isRunning;
        },
      });

      expect(scheduler.isRunning).toBe(false);
      scheduler.schedule();
      expect(scheduler.isRunning).toBe(false);

      callbacks[0]!({ didTimeout: true, timeRemaining: () => 0 } as IdleDeadline);
      expect(observedDuringWork).toBe(true);
      expect(scheduler.isRunning).toBe(false);
    });

    it("resets isRunning to false even when performWork throws", () => {
      const scheduler = createReconciliationScheduler("sync", {
        hasPendingWork: () => true,
        shouldDefer: () => false,
        performWork: () => {
          throw new Error("boom");
        },
      });

      expect(() => scheduler.schedule()).toThrow("boom");
      expect(scheduler.isRunning).toBe(false);
    });

    it("mode 'sync' does not recurse on a re-entrant schedule() but drains the follow-up work", () => {
      // Models a listener that dispatches one more edit during reconciliation:
      // pending work for the first run, plus one extra unit created re-entrantly.
      let pendingUnits = 1;
      let workCount = 0;
      let workCountAtReentrantCall: number | null = null;
      let reentrantRunningFlag: boolean | null = null;
      const scheduler = createReconciliationScheduler("sync", {
        hasPendingWork: () => pendingUnits > 0,
        shouldDefer: () => false,
        performWork: () => {
          workCount++;
          pendingUnits--;
          if (workCount === 1) {
            // The running guard prevents recursion by recording the
            // request instead of executing performWork synchronously here.
            reentrantRunningFlag = scheduler.isRunning;
            pendingUnits++; // a listener flips pending work back on
            scheduler.schedule();
            workCountAtReentrantCall = workCount;
          }
        },
      });

      scheduler.schedule();
      // The re-entrant schedule() did not execute performWork inline...
      expect(reentrantRunningFlag).toBe(true);
      expect(workCountAtReentrantCall).toBe(1);
      // ...but the drain loop reconciled the follow-up work before returning.
      expect(workCount).toBe(2);
      expect(scheduler.isRunning).toBe(false);
    });

    it("mode 'sync' yields after a bounded number of re-entrant passes", () => {
      vi.useFakeTimers();
      let workCount = 0;
      let scheduler: ReturnType<typeof createReconciliationScheduler>;
      scheduler = createReconciliationScheduler("sync", {
        hasPendingWork: () => true,
        shouldDefer: () => false,
        performWork: () => {
          workCount++;
          scheduler.schedule();
        },
      });

      scheduler.schedule();

      expect(workCount).toBe(MAX_SYNC_RECONCILIATION_STEPS);
      expect(scheduler.isRunning).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      scheduler.cancel();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("pending work disappearing before execution", () => {
    it("mode 'none' runNow skips work when nothing is pending", () => {
      let workCount = 0;
      const scheduler = createReconciliationScheduler("none", {
        hasPendingWork: () => false,
        shouldDefer: () => false,
        performWork: () => {
          workCount++;
        },
      });

      scheduler.runNow();
      expect(workCount).toBe(0);
    });

    it("mode 'sync' schedule skips work when nothing is pending", () => {
      let workCount = 0;
      const scheduler = createReconciliationScheduler("sync", {
        hasPendingWork: () => false,
        shouldDefer: () => false,
        performWork: () => {
          workCount++;
        },
      });

      scheduler.schedule();
      expect(workCount).toBe(0);
    });

    it("mode 'idle' skips work when pending work vanishes before the callback fires", () => {
      const callbacks: IdleRequestCallback[] = [];
      g.requestIdleCallback = (callback) => {
        callbacks.push(callback);
        return callbacks.length;
      };

      let pending = true;
      let workCount = 0;
      const scheduler = createReconciliationScheduler("idle", {
        hasPendingWork: () => pending,
        shouldDefer: () => false,
        performWork: () => {
          workCount++;
        },
      });

      scheduler.schedule();
      expect(callbacks).toHaveLength(1);

      // Work completes through another path before the idle callback runs.
      pending = false;
      callbacks[0]!({ didTimeout: true, timeRemaining: () => 0 } as IdleDeadline);
      expect(workCount).toBe(0);
    });
  });
});
