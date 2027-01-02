/** Apply cache limits, pin requested chunks and defer eviction across transactions. */
import type { DocumentState } from "../../types/state.js";
import type { DocumentStore, Unsubscribe } from "../../types/store.js";
import type { ChunkManagerConfig } from "./chunk-manager.js";
import { createChunkOwnership, transactionStateOf } from "./chunk-ownership.js";
import { DocumentActions } from "./actions.js";
import {
  chunkHoldReason,
  exceedsChunkLimits,
  hasAttentionAnchoredToChunk,
  loadedChunkBytes,
} from "./chunk-actions.js";
import { reportCaughtError, warnSafely, withEvictionWarnSink } from "./diagnostics.js";

/**
 * Why a chunk stays resident while the cache is over the limit after an
 * eviction pass:
 * - `"pinned"`: in the active set (`setActiveChunks`).
 * - `"requested"`: asked for by the fetch that ran the pass, or by an
 *   `ensureLoadedMany` call that has not settled.
 * - `"anchored"`: offered for eviction and refused, since an attention is
 *   anchored inside it.
 * - `"held"`: offered for eviction and refused, since user edits or undo
 *   history point into it.
 * - `"untracked"`: loaded without this manager after it was created, or
 *   owned by another live manager, so it never offers it.
 *
 * Each chunk counts under one cause. The warning also says how many
 * `"anchored"` chunks edits or history would keep without the attention.
 */
type PressureCause = "pinned" | "requested" | "anchored" | "held" | "untracked";

/** Each cause's text, in the order the pressure warning lists them. */
const PRESSURE_CAUSE_TEXT: Readonly<Record<PressureCause, string>> = {
  pinned: "pinned as active",
  requested: "requested by a pending call",
  anchored: "hold an attention anchor",
  held: "hold user edits or undo history",
  untracked: "loaded outside this ChunkManager after it was created, or owned by another",
};

/** Every `PressureCause`, in the order the pressure warning lists them. */
const PRESSURE_CAUSES = Object.keys(PRESSURE_CAUSE_TEXT) as readonly PressureCause[];

/**
 * Subscribe `listener` to `store` without the store keeping it alive, so a
 * listener that holds a manager does not keep a manager the app dropped
 * alive. The caller must hold `listener` for as long as it should run. Once
 * it has been collected, the next notification unsubscribes it.
 */
function subscribeWeakly(store: DocumentStore, listener: () => void): Unsubscribe {
  const ref = new WeakRef(listener);
  let unsubscribe: Unsubscribe | null = null;
  unsubscribe = store.subscribe(() => {
    const live = ref.deref();
    if (live !== undefined) live();
    else unsubscribe?.();
  });
  return unsubscribe;
}

/** No chunks, for passes that protect none beyond the usual. */
const NONE: ReadonlySet<number> = new Set();

/** What EVICT_CHUNKS measures a candidate in. */
type EvictionInputs = Pick<DocumentState, "pieceTable" | "history" | "attention">;

/**
 * A test of whether a state shares `state`'s pieces, history, and attention,
 * so the reducer would refuse the same evictions in it. `state`'s are held
 * weakly, so they keep no evicted chunk or dropped history in memory; once
 * one is collected, no state matches.
 */
function sameEvictionInputsAs(state: EvictionInputs): (other: EvictionInputs) => boolean {
  const pieceTable = new WeakRef(state.pieceTable);
  const history = new WeakRef(state.history);
  const attention = new WeakRef(state.attention);
  return (other) =>
    pieceTable.deref() === other.pieceTable &&
    history.deref() === other.history &&
    attention.deref() === other.attention;
}

export function createChunkEviction(
  store: DocumentStore,
  config: Pick<ChunkManagerConfig, "maxLoadedChunks" | "maxLoadedBytes" | "logger">,
) {
  const maxLoadedChunks = config.maxLoadedChunks ?? 8;
  const maxLoadedBytes = config.maxLoadedBytes;
  const overLimit = (state: DocumentState): boolean =>
    exceedsChunkLimits(state, maxLoadedChunks, maxLoadedBytes);
  const logger = config.logger;

  const ownership = createChunkOwnership(store, maxLoadedChunks);
  // Pinned chunks: never evicted.
  let activeChunks = new Set<number>();

  // How many unsettled ensureLoadedMany calls asked for each chunk. No
  // eviction pass evicts one of them.
  const requested = new Map<number, number>();

  // While more is loaded than the limits allow, as of the last
  // eviction attempt, the reasons chunks have stayed resident since the cache
  // went over (see `PressureCause`); null while within the limit. The pressure
  // warning is logged when a reason is new, so once per cause rather than on
  // every load while the cache stays over.
  let pressureCauses: Set<PressureCause> | null = null;
  // Whether, since the cache went over, an anchored chunk was found that edits
  // or history would keep too. Reset with `pressureCauses`.
  let anchoredHeldSeen = false;

  // What the pressure warning's piece-tree visits found for each chunk, while
  // the store holds the state they were made in: whether an attention is
  // anchored in it, and what else holds it. Under "pin", being over the limit
  // is a steady state and setActiveChunks runs a pass on every call; this
  // keeps those passes from visiting the tree again until the document changes.
  let pressureMemo: {
    readonly measuredIn: (state: EvictionInputs) => boolean;
    readonly anchored: Map<number, boolean>;
    readonly holdReason: Map<number, ReturnType<typeof chunkHoldReason>>;
  } | null = null;

  // The chunks eviction passes offered and the reducer refused, while the
  // store holds the state the last pass left (see `evictIfOverLimit`). The
  // reducer would refuse them again in that state, so a pass skips them.
  // Under "pin", history keeping chunks resident is a steady state, and
  // setActiveChunks runs a pass on every call; this keeps those passes from
  // measuring the same chunks again until the document changes. Any load,
  // eviction, edit, or attention change drops it.
  let refused: {
    readonly measuredIn: (state: EvictionInputs) => boolean;
    readonly chunks: Set<number>;
  } | null = null;

  // The timer of an eviction pass scheduled for a later task, and while that
  // pass waits for a transaction to close, its store subscription and the
  // listener it runs (see `scheduleEvictionPass`). At most one of the timer
  // and the subscription is set. The store holds the listener only weakly,
  // so this keeps it alive exactly as long as the manager.
  let passTimer: ReturnType<typeof setTimeout> | null = null;
  let passAwaitingCommit: Unsubscribe | null = null;
  let commitListener: (() => void) | null = null;
  // For a table with a byte limit, the subscription that watches for column
  // operations, and its listener (see `watchColumns`). The store holds the
  // listener only weakly, as it does `commitListener`.
  let unwatchColumns: Unsubscribe | null = null;
  let columnListener: (() => void) | null = null;
  // Chunks whose loads put off their eviction pass because a transaction was
  // open. The deferred pass protects them, as each load's own pass would
  // have, and then releases them. Other passes do not, just as they would
  // not protect a chunk loaded with no transaction open.
  let deferredProtected = new Set<number>();

  // Disposed flag: prevents dispatches after dispose().
  let disposed = false;

  /**
   * Run an eviction pass that protects `protectedChunks`. It runs at once,
   * or, if the store has a transaction open (such as one the caller left
   * open across a load's await), once that transaction closes (see
   * `scheduleEvictionPass`). The pass then never evicts, or discards
   * history, as part of the caller's transaction. A deferred pass protects
   * the same chunks.
   */
  function evictWhenNoTransaction(protectedChunks: ReadonlySet<number> = NONE): void {
    if (disposed) return;
    if (transactionStateOf(store) !== "open") {
      evictIfOverLimit(protectedChunks);
      return;
    }
    for (const chunkIndex of protectedChunks) deferredProtected.add(chunkIndex);
    scheduleEvictionPass();
  }

  /**
   * Run `evictWhenNoTransaction` after a change that has already taken
   * effect: a load the manager has adopted, or a new active set. An error the
   * pass throws, such as from a store wrapper's dispatch of EVICT_CHUNKS,
   * goes to the logger's `error` under `context`, as for a deferred pass, and
   * does not fail the call.
   */
  function evictSafely(protectedChunks: ReadonlySet<number>, context: string): void {
    try {
      evictWhenNoTransaction(protectedChunks);
    } catch (error) {
      reportCaughtError(logger, context, error);
    }
  }

  function afterLoad(protectedChunks: ReadonlySet<number>): void {
    evictSafely(protectedChunks, "The ChunkManager eviction pass after a load failed");
  }

  /** Hold chunks until release, then defer eviction so the caller can read them. */
  function holdRequested(chunkIndices: readonly number[]): () => void {
    for (const chunkIndex of chunkIndices) {
      requested.set(chunkIndex, (requested.get(chunkIndex) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      let freed = false;
      for (const chunkIndex of chunkIndices) {
        const holds = requested.get(chunkIndex) ?? 0;
        if (holds <= 1) {
          requested.delete(chunkIndex);
          freed = true;
        } else requested.set(chunkIndex, holds - 1);
      }
      if (freed) scheduleEvictionPass();
    };
  }

  // ── Eviction ──────────────────────────────────────────────────────────────

  /**
   * Evict least recently used chunks until the cache is within its limits, or
   * none that may go is left, then warn when it stays over them.
   * Chunks the last pass saw refused are skipped while the document is as it
   * was (see `refused`). Chunks in `protectedChunks` and chunks still
   * requested stay.
   */
  function evictIfOverLimit(protectedChunks: ReadonlySet<number> = NONE): void {
    if (disposed) return;
    const isProtected = (chunkIndex: number) =>
      protectedChunks.has(chunkIndex) || requested.has(chunkIndex);
    // Usually one pass, and at most two: see the retry below.
    for (let state = store.getSnapshot(), retried = false; ; ) {
      if (refused !== null && !refused.measuredIn(state)) refused = null;
      const resident = state.pieceTable.chunkMap;
      if (!overLimit(state)) break;
      // Least recently used first: chunks the manager may evict that are still
      // in memory. Pinned and requested chunks stay. The reducer chooses
      // among them in one transition (see EVICT_CHUNKS): every chunk whose
      // eviction costs no history first, then as the policy allows. It stops
      // once the limit is met, so when the least recently used chunks cost no
      // history it measures only as many as must go.
      const mayGo = (chunkIndex: number) =>
        !activeChunks.has(chunkIndex) &&
        !isProtected(chunkIndex) &&
        refused?.chunks.has(chunkIndex) !== true;
      const candidates = ownership.candidates(resident, mayGo);
      if (candidates.length === 0) break;
      // The eviction may discard history, as the policy allows. The store
      // that commits it warns of that through its logger, or without one
      // through this manager's (see `withEvictionWarnSink`), and a store
      // with events fires `history-drop`.
      withEvictionWarnSink(logger, state.pieceTable, () =>
        store.dispatch(DocumentActions.evictChunks(candidates, maxLoadedChunks, maxLoadedBytes)),
      );
      // A listener the eviction notified may have disposed the manager.
      if (disposed) return;
      const after = store.getSnapshot();
      const left = after.pieceTable.chunkMap;
      if (!overLimit(after)) break;
      if (after.history === state.history && after.attention === state.attention) {
        // Still over the limit, the reducer measured every candidate, and
        // with history unchanged it evicted only those that cost none: the
        // rest were refused. Evicting chunks adds no edits, attention, or
        // history, so it frees none of them, and the reducer would refuse
        // them again while the store holds `after`. A chunk loaded since
        // could part one from the text that kept it, so record them only
        // when none was.
        let loaded = false;
        if (left !== resident) {
          for (const chunkIndex of left.keys()) {
            if (!resident.has(chunkIndex)) {
              loaded = true;
              break;
            }
          }
        }
        if (!loaded) {
          const chunks = new Set<number>();
          for (const chunkIndex of refused?.chunks ?? []) {
            if (left.has(chunkIndex)) chunks.add(chunkIndex);
          }
          for (const chunkIndex of candidates) if (left.has(chunkIndex)) chunks.add(chunkIndex);
          refused = { measuredIn: sameEvictionInputsAs(after), chunks };
        }
        break;
      }
      // The eviction discarded history, or a listener it notified changed
      // history or attention, which may have freed the chunks it refused.
      // Offer them once more, against the state now.
      if (retried) break;
      retried = true;
      state = after;
    }

    const current = store.getSnapshot();
    const { chunkMap } = current.pieceTable;
    // Forget chunks gone for good, which passes that stop early never visit.
    ownership.sweepIfNeeded(chunkMap);

    const loadedCount = chunkMap.size;
    if (!overLimit(current)) {
      pressureCauses = null;
      anchoredHeldSeen = false;
      refused = null;
      pressureMemo = null;
      return;
    }
    // Warn when the cache goes over the limit, and when a reason not seen
    // since then keeps chunks resident, not on every load while it stays
    // over: under "pin", history keeping chunks resident is a steady state.
    const counts = new Map<PressureCause, number>();
    const count = (cause: PressureCause) => counts.set(cause, (counts.get(cause) ?? 0) + 1);
    // Chunks this manager could have offered: whether an attention or the
    // document holds them takes piece-tree visits, so they are told apart
    // only when that could add a reason or the warning needs their counts.
    const offerable: number[] = [];
    for (const chunkIndex of chunkMap.keys()) {
      if (activeChunks.has(chunkIndex)) count("pinned");
      else if (isProtected(chunkIndex)) count("requested");
      else if (!ownership.isOwnedIn(chunkMap, chunkIndex)) count("untracked");
      else offerable.push(chunkIndex);
    }
    const seen = pressureCauses ?? new Set<PressureCause>();
    pressureCauses = seen;
    const isNew = (cause: PressureCause) => counts.has(cause) && !seen.has(cause);
    if (
      !PRESSURE_CAUSES.some(isNew) &&
      (offerable.length === 0 || (seen.has("anchored") && seen.has("held") && anchoredHeldSeen))
    ) {
      for (const cause of counts.keys()) seen.add(cause);
      return;
    }
    if (pressureMemo === null || !pressureMemo.measuredIn(current)) {
      pressureMemo = {
        measuredIn: sameEvictionInputsAs(current),
        anchored: new Map(),
        holdReason: new Map(),
      };
    }
    const memo = pressureMemo;
    const anchoredChunks: number[] = [];
    for (const chunkIndex of offerable) {
      let anchored = memo.anchored.get(chunkIndex);
      if (anchored === undefined) {
        anchored = hasAttentionAnchoredToChunk(current, chunkIndex);
        memo.anchored.set(chunkIndex, anchored);
      }
      if (anchored) {
        count("anchored");
        anchoredChunks.push(chunkIndex);
      } else count("held");
    }
    let newCause = PRESSURE_CAUSES.some(isNew);
    // An anchored chunk can be held by edits or history too, which matters
    // once the attention is gone. It is counted apart from "held", so the
    // counts still add up to the chunks loaded. Find out only when it could
    // add a reason or the warning needs the count.
    let anchoredHeld = 0;
    let anchoredHeldByHistory = false;
    if (anchoredChunks.length > 0 && (newCause || !anchoredHeldSeen)) {
      for (const chunkIndex of anchoredChunks) {
        let reason = memo.holdReason.get(chunkIndex);
        if (reason === undefined) {
          reason = chunkHoldReason(current, chunkIndex);
          memo.holdReason.set(chunkIndex, reason);
        }
        if (reason === null) continue;
        anchoredHeld++;
        if (reason === "history") anchoredHeldByHistory = true;
      }
      if (anchoredHeld > 0) {
        newCause ||= !anchoredHeldSeen;
        anchoredHeldSeen = true;
      }
    }
    for (const cause of counts.keys()) seen.add(cause);
    if (newCause) {
      const reasons = PRESSURE_CAUSES.filter((cause) => counts.has(cause)).map(
        (cause) =>
          `${counts.get(cause)} ${PRESSURE_CAUSE_TEXT[cause]}` +
          (cause === "anchored" && anchoredHeld > 0
            ? `, ${anchoredHeld} of which also ${PRESSURE_CAUSE_TEXT.held}`
            : ""),
      );
      // The hint names history, so it needs a chunk history may be keeping:
      // one refused eviction, or an anchored one history would keep.
      // The chunk that brought the cache over the limit has loaded, so a
      // throwing logger is reported, not thrown to the caller.
      warnSafely(
        logger,
        `[ChunkManager] eviction pressure: ${loadedCount} chunks loaded, over the memory ` +
          (maxLoadedBytes === undefined
            ? `limit (${maxLoadedChunks}), `
            : `limits (${maxLoadedChunks} chunks and ${maxLoadedBytes} bytes, with ` +
              `${loadedChunkBytes(current)} bytes loaded), `) +
          `and none can be evicted: ${reasons.join("; ")}.` +
          ((counts.has("held") || anchoredHeldByHistory) && current.history.evictionPolicy === "pin"
            ? ` The "pin" history eviction policy keeps chunks undo history points into; ` +
              `"pin-bounded" or "drop" lets eviction discard that history.`
            : ""),
        "The ChunkManager logger threw while warning of eviction pressure",
      );
    }
  }

  /**
   * Run an eviction pass in a later task, unless one is already scheduled,
   * and never inside a transaction a caller left open across an await. When
   * that task finds the store has a transaction open, the pass runs at the
   * first store notification after it has closed; a store notifies only once
   * its outermost transaction has closed. A store that cannot say whether one
   * is open is taken to have none (see `transactionStateOf`). The pass protects
   * the chunks deferred loads asked it to protect (`deferredProtected`), then
   * releases them. Nothing waits on the pass, so an error it throws goes to
   * the logger's `error`.
   */
  function scheduleEvictionPass(): void {
    if (disposed || passTimer !== null || passAwaitingCommit !== null) return;
    const run = (pass: () => void) => {
      try {
        pass();
      } catch (error) {
        reportCaughtError(logger, "The ChunkManager deferred eviction pass failed", error);
      }
    };
    const evictDeferred = () => {
      const kept = deferredProtected;
      deferredProtected = new Set();
      evictIfOverLimit(kept);
    };
    passTimer = setTimeout(() => {
      passTimer = null;
      run(() => {
        if (disposed) return;
        if (transactionStateOf(store) !== "open") {
          evictDeferred();
          return;
        }
        // Subscribed weakly, so a manager the app drops while the
        // transaction stays open can still be collected and its chunks taken
        // over (see `forgetOwner`).
        commitListener = () => {
          run(() => {
            if (transactionStateOf(store) === "open") return;
            stopAwaitingCommit();
            evictDeferred();
          });
        };
        passAwaitingCommit = subscribeWeakly(store, commitListener);
      });
    }, 0);
  }

  /** Stop the deferred eviction pass's wait for a transaction to close. */
  function stopAwaitingCommit(): void {
    passAwaitingCommit?.();
    passAwaitingCommit = null;
    commitListener = null;
  }

  /**
   * Schedule an eviction pass whenever the columns of a table change and leave
   * more bytes loaded than the limit allows. A column operation, its undo and
   * its redo rewrite the loaded chunks, and no load follows that would run a
   * pass. Other edits do not change what the limit counts.
   */
  function watchColumns(): void {
    const { table } = store.getSnapshot();
    if (maxLoadedBytes === undefined || table === undefined) return;
    let columns = table.visibleColumns;
    columnListener = () => {
      const state = store.getSnapshot();
      const current = state.table?.visibleColumns;
      if (current === undefined || current === columns) return;
      columns = current;
      if (overLimit(state)) scheduleEvictionPass();
    };
    unwatchColumns = subscribeWeakly(store, columnListener);
  }

  function setActiveChunks(chunkIndices: readonly number[]): void {
    if (disposed) return;
    activeChunks = new Set(chunkIndices);
    evictSafely(NONE, "The ChunkManager eviction pass after setActiveChunks failed");
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    ownership.dispose();
    if (passTimer !== null) clearTimeout(passTimer);
    passTimer = null;
    stopAwaitingCommit();
    unwatchColumns?.();
    unwatchColumns = null;
    columnListener = null;
    activeChunks.clear();
    requested.clear();
    deferredProtected.clear();
    refused = null;
    pressureCauses = null;
    pressureMemo = null;
  }

  watchColumns();

  return {
    adoptLoaded: ownership.adoptLoaded,
    touchIfOwned: ownership.touchIfOwned,
    holdRequested,
    afterLoad,
    setActiveChunks,
    dispose,
  };
}
