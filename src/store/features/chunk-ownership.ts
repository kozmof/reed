/** Track resident chunk identities and recency across managers and rollbacks. */
import type { ReadonlyUint8Array } from "../../types/branded.js";
import type { DocumentStore, ReconcilableDocumentStore } from "../../types/store.js";
import { chunkIdentity } from "./chunk-actions.js";

/** A manager, as an owner of chunks. */
interface ChunkOwner {
  disposed: boolean;
  /**
   * Whether chunks a disposed manager owned may be resident in this
   * manager's store, so its next pass with no transaction open scans for
   * them (see `reconcileOwnership`).
   */
  scanForOrphans: boolean;
  /**
   * The store this manager wraps. Only the manager holds its owner strongly
   * (`chunkOwners` and `liveOwners` hold it weakly), so this keeps the store
   * alive no longer than the manager does.
   */
  readonly store: DocumentStore;
}

/**
 * What `chunkOwners` records for a chunk's bytes: undefined when no manager
 * owns them, `"gone"` when the manager that owned them was dropped without
 * being disposed and has been collected, and otherwise the owning manager.
 */
type RecordedOwner = ChunkOwner | "gone" | undefined;

/**
 * The manager that owns each chunk, keyed by the identity of the bytes the
 * store holds for it (see `chunkIdentity`), across every manager. A manager
 * owns a chunk exactly while it is resident with bytes recorded here for that
 * manager. Keying by bytes, not by store, lets managers on different wrappers
 * of one store see each other's chunks.
 *
 * This relies on the store keeping a resident chunk's bytes object across
 * every transition that leaves the chunk resident, a rollback included, and
 * on every load bringing bytes of its own (`DocumentActions.loadChunk` copies
 * them). chunk-manager.test.ts pins both ("bytes identity of resident chunks").
 * Only a column operation of a table replaces the bytes of a resident chunk,
 * and the new ones keep the identity of the old.
 */
const chunkOwners = new WeakMap<object, WeakRef<ChunkOwner>>();

/** What `chunkOwners` holds for `bytes`. */
const ownerRefOf = (bytes: ReadonlyUint8Array): WeakRef<ChunkOwner> | undefined =>
  chunkOwners.get(chunkIdentity(bytes));

/** Record `ref` as the owner of `bytes`. */
function recordOwner(bytes: ReadonlyUint8Array, ref: WeakRef<ChunkOwner>): void {
  chunkOwners.set(chunkIdentity(bytes), ref);
}

/** The manager recorded as owning `bytes` (see `RecordedOwner`). */
function ownerOf(bytes: ReadonlyUint8Array): RecordedOwner {
  const ref = ownerRefOf(bytes);
  if (ref === undefined) return undefined;
  return ref.deref() ?? "gone";
}

/** A store's chunk map, as ownership checks read it. */
type ChunkMap = ReadonlyMap<number, ReadonlyUint8Array>;

/**
 * Every manager not yet disposed, held weakly so a manager the app drops
 * without disposing it is not kept alive, with its store, held weakly too.
 * A manager leaving this map, by being disposed or collected, marks those
 * that may hold chunks it owned to scan for them (see `markOrphanHolders`).
 */
const liveOwners = new Map<WeakRef<ChunkOwner>, WeakRef<DocumentStore>>();

/**
 * Whether `store` has a transaction open. Returns `"unknown"` for a store
 * with transaction controls but no `isInTransaction`, such as a wrapper
 * written before it.
 */
export function transactionStateOf(store: DocumentStore): "open" | "closed" | "unknown" {
  const { isInTransaction, beginTransaction } = store as Partial<ReconcilableDocumentStore>;
  if (typeof isInTransaction === "function") {
    return isInTransaction.call(store) ? "open" : "closed";
  }
  return typeof beginTransaction === "function" ? "unknown" : "closed";
}

/**
 * Mark to scan, on their next pass, the live managers that may now find
 * chunks a manager on `store` owned and no live manager does: those on
 * `store` itself, those whose chunk map `holds` says holds such a chunk, and,
 * when `rollbacks` is set, those whose store has a transaction open, or one
 * it cannot rule out, since a rollback there could restore such a chunk.
 * Every live manager is marked when `holds` is null.
 *
 * Managers on one store, or on wrappers of it, share its chunk map, so each
 * map is asked once; store identity alone would miss wrappers. A store whose
 * `getSnapshot` throws, such as a wrapper that throws once disposed, is taken
 * as holding such chunks, so this never throws.
 */
function markOrphanHolders(
  store: DocumentStore | undefined,
  holds: ((chunkMap: ChunkMap) => boolean) | null,
  rollbacks: boolean,
): void {
  const answers = new Map<ChunkMap, boolean>();
  for (const ref of liveOwners.keys()) {
    const owner = ref.deref();
    if (owner === undefined || owner.scanForOrphans) continue;
    if (holds === null || owner.store === store) {
      owner.scanForOrphans = true;
      continue;
    }
    let theirs: ChunkMap;
    try {
      if (rollbacks && transactionStateOf(owner.store) !== "closed") {
        owner.scanForOrphans = true;
        continue;
      }
      theirs = owner.store.getSnapshot().pieceTable.chunkMap;
    } catch {
      owner.scanForOrphans = true;
      continue;
    }
    let answer = answers.get(theirs);
    if (answer === undefined) {
      answer = holds(theirs);
      answers.set(theirs, answer);
    }
    if (answer) owner.scanForOrphans = true;
  }
}

/** A test of whether a chunk map is `ours` or holds one of `orphans`. */
function holdsAnyOf(
  ours: ChunkMap,
  orphans: ReadonlyArray<readonly [number, ReadonlyUint8Array]>,
): (theirs: ChunkMap) => boolean {
  return (theirs) =>
    theirs === ours ||
    orphans.some(([chunkIndex, bytes]) => {
      const held = theirs.get(chunkIndex);
      return held !== undefined && chunkIdentity(held) === chunkIdentity(bytes);
    });
}

/**
 * Forget `ref`, a manager the app dropped without disposing it, once it has
 * been collected. Its chunks are then orphans, recorded as `"gone"`, so the
 * live managers that may hold them scan for them. If its store is still
 * alive, they are found from its chunk map, as for a dispose (see
 * `markOrphanScans`). If the store was collected too, a manager on a store it
 * wrapped may still hold them, so each live chunk map is searched once for
 * bytes recorded for `ref`. Forgetting a manager already forgotten does
 * nothing.
 */
function forgetOwner(ref: WeakRef<ChunkOwner>): void {
  const storeRef = liveOwners.get(ref);
  if (storeRef === undefined) return;
  liveOwners.delete(ref);
  const store = storeRef.deref();
  if (store === undefined) {
    const recordedForRef = (chunkMap: ChunkMap) => {
      for (const bytes of chunkMap.values()) {
        if (ownerRefOf(bytes) === ref) return true;
      }
      return false;
    };
    markOrphanHolders(undefined, recordedForRef, true);
    return;
  }
  let ours: ChunkMap | null = null;
  try {
    if (transactionStateOf(store) === "closed") ours = store.getSnapshot().pieceTable.chunkMap;
  } catch {
    // A store that cannot answer is treated as having a transaction open.
  }
  if (ours === null) {
    markOrphanHolders(store, null, false);
    return;
  }
  const orphans: Array<readonly [number, ReadonlyUint8Array]> = [];
  for (const [chunkIndex, bytes] of ours) {
    if (ownerRefOf(bytes) === ref) orphans.push([chunkIndex, bytes]);
  }
  if (orphans.length === 0) return;
  markOrphanHolders(store, holdsAnyOf(ours, orphans), false);
}

/**
 * Forget the managers that have been collected but whose finalizer has not
 * run. A finalizer may run long after its manager is collected, or never, so
 * eviction passes call this rather than rely on `droppedOwners`. It costs a
 * deref per live manager.
 */
function forgetCollectedOwners(): void {
  for (const ref of liveOwners.keys()) {
    if (ref.deref() === undefined) forgetOwner(ref);
  }
}

/** Forgets a manager the app dropped without disposing it, once it is collected. */
const droppedOwners = new FinalizationRegistry<WeakRef<ChunkOwner>>(forgetOwner);

/** Whether a manager that has not been disposed owns `bytes`. */
function hasLiveOwner(bytes: ReadonlyUint8Array): boolean {
  const owner = ownerOf(bytes);
  return owner !== undefined && owner !== "gone" && !owner.disposed;
}

export function createChunkOwnership(store: DocumentStore, maxLoadedChunks: number) {
  // This manager in `chunkOwners`. It owns the chunks it loaded, those
  // resident when it was created that no live manager owned, and those a
  // disposed manager left. A resident chunk is the manager's to evict exactly
  // when its bytes are recorded for it. Each LOAD_CHUNK action carries a
  // fresh copy of the bytes, so a load outside the manager brings bytes of
  // its own, while a rollback restores the very bytes a chunk held, however
  // the chunk left memory.
  // It starts out scanning, since a dispose inside a transaction open when it
  // was created leaves chunks a rollback can restore.
  const self: ChunkOwner = { disposed: false, scanForOrphans: true, store };
  const selfRef = new WeakRef(self);
  liveOwners.set(selfRef, new WeakRef(store));
  droppedOwners.register(self, selfRef, selfRef);

  // Recency of the chunks this manager owns, least recently used first.
  // Eviction passes drop entries for chunks no longer resident with bytes the
  // manager owns, and so does a sweep once the set grows past `lruSweepAt`,
  // so it stays within twice the chunks it must track.
  //
  // A pass never runs while the store says a transaction is open (see
  // `evictWhenNoTransaction`), so no rollback can bring back a chunk whose
  // entry a pass dropped. A chunk that leaves memory inside a transaction
  // keeps its entry until the next pass, so if a rollback restores it, it is
  // offered as recently used as it was when it went.
  const lru = new Set<number>();
  let lruSweepAt = Math.max(16, 2 * maxLoadedChunks);

  // Chunks already resident, such as those an earlier manager or a checkpoint
  // left, are this manager's, so it can evict them toward its limit. No other
  // manager evicts them any more, so without this they would stay for good.
  // A chunk another live manager owns stays that manager's: it may have it
  // pinned or requested, which this one cannot see.
  for (const [chunkIndex, bytes] of store.getSnapshot().pieceTable.chunkMap) {
    if (!hasLiveOwner(bytes)) adopt(chunkIndex, bytes);
  }

  /** Whether `chunkIndex` is resident in `chunkMap` with bytes this manager loaded. */
  function isOwnedIn(
    chunkMap: ReadonlyMap<number, ReadonlyUint8Array>,
    chunkIndex: number,
  ): boolean {
    const bytes = chunkMap.get(chunkIndex);
    return bytes !== undefined && ownerOf(bytes) === self;
  }

  /** Take ownership of `chunkIndex`, resident with `bytes`, as the most recently used. */
  function adopt(chunkIndex: number, bytes: ReadonlyUint8Array): void {
    recordOwner(bytes, selfRef);
    lru.delete(chunkIndex);
    lru.add(chunkIndex);
  }

  /**
   * Put in `lru`, as the least recently used, the resident chunks a disposed
   * manager owned. They were loaded by a manager, not by the app, and no
   * other manager evicts them any more, such as after a remount that created
   * this manager before disposing the one it replaced.
   *
   * Such chunks appear only when a manager is disposed, so the scan runs only
   * when, since the last scan, a manager has been disposed that owned chunks
   * this store holds, or was disposed inside a transaction (see
   * `markOrphanScans`). A rollback can restore a disposed manager's bytes
   * too, but no pass runs while a transaction is open, so a dispose inside
   * one is still unseen once it closes.
   *
   * On a store that cannot say whether a transaction is open, passes run
   * inside transactions, so a rollback can restore chunks this manager owns
   * after a pass dropped their entries. Passes on such a store scan every
   * time and also put those chunks back, as the least recently used.
   */
  function reconcileOwnership(chunkMap: ReadonlyMap<number, ReadonlyUint8Array>): void {
    forgetCollectedOwners();
    const state = transactionState();
    if (state === "closed" && !self.scanForOrphans) return;
    let found: Array<readonly [number, ReadonlyUint8Array]> | null = null;
    for (const [chunkIndex, bytes] of chunkMap) {
      const owner = ownerOf(bytes);
      if (owner === undefined) continue;
      if (owner === self ? !lru.has(chunkIndex) : owner === "gone" || owner.disposed) {
        (found ??= []).push([chunkIndex, bytes]);
      }
    }
    if (state === "closed") self.scanForOrphans = false;
    if (found === null) return;
    const rest = [...lru];
    lru.clear();
    for (const [chunkIndex, bytes] of found) {
      recordOwner(bytes, selfRef);
      lru.add(chunkIndex);
    }
    for (const chunkIndex of rest) lru.add(chunkIndex);
  }

  /** Mark a chunk this manager owns the most recently used. */
  function lruTouch(chunkIndex: number): void {
    if (!lru.delete(chunkIndex)) return;
    lru.add(chunkIndex);
  }

  /**
   * Take ownership of `chunkIndex` after a load this manager dispatched, when
   * that load brought it into memory: it was not resident in `before`, the
   * chunkMap the load was dispatched against. One already resident then was
   * loaded outside the manager, so the load changed nothing, and it stays
   * untracked. The reducer stores a fresh copy of every load's bytes, so no
   * other load can bring back the bytes recorded here.
   */
  function adoptLoaded(chunkIndex: number, before: ReadonlyMap<number, ReadonlyUint8Array>): void {
    if (before.has(chunkIndex)) return;
    const bytes = store.getSnapshot().pieceTable.chunkMap.get(chunkIndex);
    if (bytes !== undefined) adopt(chunkIndex, bytes);
  }

  /**
   * Whether the store has a transaction open. If one is, an eviction pass
   * waits until it closes, and a rollback could still restore chunks that
   * have left memory. Returns `"unknown"` for a store with transaction
   * controls but no `isInTransaction`, such as a wrapper written before it.
   *
   * Every check treats `"unknown"` as no transaction open, because waiting
   * for one to close could put eviction off for as long as the store stays
   * idle. A rollback on such a store can still restore chunks, so passes on
   * it look for them every time (see `reconcileOwnership`).
   */
  function transactionState(): "open" | "closed" | "unknown" {
    return transactionStateOf(store);
  }

  /**
   * Drop `lru` entries for chunks no longer resident with bytes this manager
   * owns. O(L), amortized O(1) per load.
   */
  function sweepIfNeeded(chunkMap: ReadonlyMap<number, ReadonlyUint8Array>): void {
    if (lru.size <= lruSweepAt) return;
    for (const chunkIndex of lru) {
      if (!isOwnedIn(chunkMap, chunkIndex)) lru.delete(chunkIndex);
    }
    lruSweepAt = Math.max(16, 2 * maxLoadedChunks, 2 * lru.size);
  }

  /** Mark `chunkIndex` most recently used when it is resident and owned. */
  function touchIfOwned(
    chunkMap: ReadonlyMap<number, ReadonlyUint8Array>,
    chunkIndex: number,
  ): void {
    if (isOwnedIn(chunkMap, chunkIndex)) lruTouch(chunkIndex);
  }

  /** Offer eligible resident chunks in LRU order, dropping stale entries along the way. */
  function candidates(resident: ChunkMap, mayGo: (chunkIndex: number) => boolean): number[] {
    reconcileOwnership(resident);
    const candidates: number[] = [];
    // Chunks a rollback restored are still in `lru`, in the place they had
    // when they went. Forget chunks that left memory, or came back with
    // bytes loaded outside the manager: with no transaction open, no
    // rollback can restore them (see `lru`).
    for (const chunkIndex of lru) {
      if (isOwnedIn(resident, chunkIndex)) {
        if (mayGo(chunkIndex)) candidates.push(chunkIndex);
      } else lru.delete(chunkIndex);
    }
    return candidates;
  }

  /**
   * Mark the live managers that may now find chunks this one owned to scan
   * for them on their next pass: those whose stores hold a chunk it owns.
   * With a transaction open, or one the store cannot rule out, a rollback
   * could still restore chunks it owned that have left memory, so every live
   * manager scans. Call before `lru` is cleared.
   *
   * Never throws, so a dispose always finishes: a store, this one or
   * another manager's, whose `getSnapshot` throws, such as a wrapper that
   * throws once disposed, is taken as possibly holding the orphans.
   */
  function markOrphanScans(): void {
    let ours: ChunkMap | null = null;
    try {
      if (transactionState() === "closed") ours = store.getSnapshot().pieceTable.chunkMap;
    } catch {
      // A store that cannot answer is treated as having a transaction open.
    }
    if (ours === null) {
      markOrphanHolders(store, null, false);
      return;
    }
    const orphans: Array<readonly [number, ReadonlyUint8Array]> = [];
    for (const chunkIndex of lru) {
      const bytes = ours.get(chunkIndex);
      if (bytes !== undefined && ownerOf(bytes) === self) orphans.push([chunkIndex, bytes]);
    }
    if (orphans.length === 0) return;
    markOrphanHolders(store, holdsAnyOf(ours, orphans), false);
  }

  function dispose(): void {
    // Another manager on the store may take over the chunks this one owned.
    self.disposed = true;
    liveOwners.delete(selfRef);
    droppedOwners.unregister(selfRef);
    markOrphanScans();
    lru.clear();
  }

  return { adoptLoaded, touchIfOwned, isOwnedIn, candidates, sweepIfNeeded, dispose };
}
