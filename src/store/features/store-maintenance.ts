/** Per-store background reconciliation and add-buffer compaction. */
import type { DocumentState } from "../../types/state.js";
import { withState } from "../core/state.js";
import { reconcileFull } from "../core/line-index.js";
import { getBufferStats, compactAddBuffer } from "../core/piece-table.js";
import type { ReconciliationSchedulerOptions } from "./reconciliation-scheduler.js";
import {
  advanceMaintenance,
  reconcileIncrementally,
  compactIncrementally,
  createCompactionWorkspace,
  type CompactionWorkspace,
  type ReconciliationCache,
} from "../core/incremental-maintenance.js";

// Automatically compact the add buffer when more than this fraction of allocated bytes
// are unreferenced and the buffer exceeds AUTO_COMPACT_MIN_BYTES.
// Checked after each mutation in the idle callback, alongside reconciliation.
const AUTO_COMPACT_WASTE_RATIO = 0.5;
const AUTO_COMPACT_MIN_BYTES = 16384; // 16 KB

interface MaintenanceHost {
  getSnapshot(): DocumentState;
  publish(state: DocumentState): void;
  shouldDefer(): boolean;
  isDisposed(): boolean;
}

/** Jobs belong to the index or piece table they started from. A yield callback
 * can change the snapshot, so merge finished work into the latest state only
 * when the source is still current. */
export function createStoreMaintenance({
  getSnapshot,
  publish,
  shouldDefer,
  isDisposed,
}: MaintenanceHost) {
  type EagerState = DocumentState<"eager">;
  const waiters = new Set<{
    resolve(state: EagerState): void;
    reject(error: unknown): void;
  }>();

  function waitForReconciliation(schedule: () => void): Promise<EagerState> {
    return new Promise((resolve, reject) => {
      // A custom scheduler can publish synchronously.
      const waiter = { resolve, reject };
      waiters.add(waiter);
      if (shouldDefer()) return;
      try {
        schedule();
      } catch (error) {
        waiters.delete(waiter);
        reject(error);
      }
    });
  }

  function resolveWaiters(): void {
    if (waiters.size === 0 || shouldDefer()) return;
    const state = getSnapshot();
    if (state.lineIndex.rebuildPending) return;
    for (const waiter of waiters) waiter.resolve(state as EagerState);
    waiters.clear();
  }

  function rejectWaiters(error: unknown): void {
    for (const waiter of waiters) waiter.reject(error);
    waiters.clear();
  }

  function needsCompaction(state: DocumentState): boolean {
    const stats = getBufferStats(state.pieceTable);
    return (
      stats.wasteRatio > AUTO_COMPACT_WASTE_RATIO && stats.addBufferSize > AUTO_COMPACT_MIN_BYTES
    );
  }

  function applyCompactionIfNeeded(): void {
    const state = getSnapshot();
    if (!needsCompaction(state)) return;
    const newPieceTable = compactAddBuffer(state.pieceTable, AUTO_COMPACT_WASTE_RATIO);
    if (newPieceTable !== state.pieceTable) {
      publish(withState(state, { pieceTable: newPieceTable }));
    }
  }

  let lineJob: {
    source: DocumentState["lineIndex"];
    work: ReturnType<typeof reconcileIncrementally>;
  } | null = null;
  let compactJob: {
    source: DocumentState["pieceTable"];
    work: ReturnType<typeof compactIncrementally>;
  } | null = null;

  let lineCache: ReconciliationCache = new WeakMap();
  let compactWorkspace: CompactionWorkspace | null = null;
  let preferCompaction = false;

  /** Advance one maintenance job by one bounded step batch, alternating jobs. */
  function runMaintenanceSlice(shouldYield: () => boolean): void {
    const state = getSnapshot();
    const compactPending = needsCompaction(state);
    if (!compactPending) {
      compactJob = null;
      compactWorkspace = null;
    }
    const runCompaction = compactPending && (preferCompaction || !state.lineIndex.rebuildPending);
    preferCompaction = !runCompaction;
    if (state.lineIndex.rebuildPending && !runCompaction) {
      if (!lineJob || lineJob.source !== state.lineIndex) {
        lineJob = {
          source: state.lineIndex,
          work: reconcileIncrementally(state.lineIndex, state.revision, lineCache),
        };
      }
      const job = lineJob;
      const result = advanceMaintenance(job.work, shouldYield);
      if (result.done && job.source === getSnapshot().lineIndex) {
        lineJob = null;
        lineCache = new WeakMap();
        publish(withState(getSnapshot(), { lineIndex: result.value }));
      }
    } else if (runCompaction) {
      if (!compactJob || compactJob.source !== state.pieceTable) {
        // Interrupted jobs can reserve spans later deleted by an edit.
        // Bound retained scratch space before resuming on the new tree.
        const used = state.pieceTable.root?.subtreeAddLength ?? 0;
        if (
          compactWorkspace &&
          (compactWorkspace.length > Math.max(used * 2, 65536) ||
            compactWorkspace.pages.length * 65536 > Math.max(used * 4, 65536))
        )
          compactWorkspace = null;
        compactWorkspace ??= createCompactionWorkspace(state.pieceTable);
        compactJob = {
          source: state.pieceTable,
          work: compactIncrementally(state.pieceTable, compactWorkspace),
        };
      }
      const job = compactJob;
      const result = advanceMaintenance(job.work, shouldYield);
      if (result.done && job.source === getSnapshot().pieceTable) {
        compactJob = null;
        compactWorkspace = null;
        publish(withState(getSnapshot(), { pieceTable: result.value }));
      }
    }
  }

  const schedulerOptions: ReconciliationSchedulerOptions = {
    hasPendingWork() {
      const state = getSnapshot();
      return !isDisposed() && (state.lineIndex.rebuildPending || needsCompaction(state));
    },
    shouldDefer,
    performWork(shouldYield) {
      if (isDisposed()) return false;
      if (shouldDefer()) return schedulerOptions.hasPendingWork();
      if (shouldYield) {
        // A custom yield callback can open a transaction or dispose the store.
        // Pause before advancing either generator again, including its final step.
        const shouldPause = () => shouldYield() || shouldDefer() || isDisposed();
        // A slice stops at advanceMaintenance's step cap, often after about
        // 1 ms. Keep slicing until the time budget is spent, so each callback
        // is not followed by a timer gap after a fraction of its budget.
        do {
          runMaintenanceSlice(shouldPause);
        } while (schedulerOptions.hasPendingWork() && !shouldDefer() && !shouldPause());
        return schedulerOptions.hasPendingWork();
      }
      reset();
      const state = getSnapshot();
      if (state.lineIndex.rebuildPending) {
        const newLineIndex = reconcileFull(state.lineIndex, state.revision);
        if (newLineIndex !== state.lineIndex) {
          publish(withState(state, { lineIndex: newLineIndex }));
        }
      }
      if (!isDisposed() && !shouldDefer()) applyCompactionIfNeeded();
    },
  };

  function invalidate(nextState: DocumentState): void {
    if (lineJob && lineJob.source !== nextState.lineIndex) lineJob = null;
    if (compactJob && compactJob.source !== nextState.pieceTable) compactJob = null;
  }

  function reset(): void {
    lineJob = null;
    compactJob = null;
    lineCache = new WeakMap();
    compactWorkspace = null;
  }

  return {
    schedulerOptions,
    needsCompaction,
    invalidate,
    reset,
    waitForReconciliation,
    hasWaiters: () => waiters.size > 0,
    resolveWaiters,
    rejectWaiters,
  };
}
