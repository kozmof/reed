# Core Architecture

## 1. Current Document Model

Reed is an immutable text engine built from state snapshots, a reducer, and a store.

- Text storage: piece table (`src/store/core/piece-table.ts`)
- Line model: separate line-index tree (`src/store/core/line-index.ts`)
- State transition: pure reducer (`src/store/features/reducer.ts`)
- Runtime orchestration: store factory + transaction manager (`src/store/features/store.ts`)
- Background maintenance: reconciliation scheduler + add-buffer compaction (`src/store/features/reconciliation-scheduler.ts` and `src/store/features/store-maintenance.ts`)
- Public runtime access: `store/query/scan/events/rendering/history/diff/position/attention/checkpoint` namespaces (`src/api/*`)

The piece table and line index remain independent structures. Piece nodes do not store line metadata. Initial loading encodes the content once and shares those UTF-8 bytes while building both structures.

The attention layer (`src/store/core/attention.ts`) provides piece-anchored boundary references that survive tree rebalancing. It is available through the public `attention` namespace. See [10-attention.md](10-attention.md).

The dependency-light attention initializer lives in `src/store/core/attention-state.ts`. Core state imports it directly, which keeps state construction out of the attention and piece-table runtime cycle.

## 2. Core Data Structures

### 2.1 Piece Table

`PieceTableState` contains:

- `root: PieceNode | null`
- `originalBuffer: Uint8Array` (immutable)
- `addBuffer: GrowableBuffer` (append-only, structural sharing)
- `totalLength: number`
- chunk-streaming fields (`chunked`, `chunkMap`, `chunkOffsets`, `loadedChunks`, `chunkMetadata`, `totalFileSize`). `chunked` says whether the document loads chunks. `chunkOffsets` holds the declared layout, or `null`

`PieceNode` is immutable and stores:

- `bufferType`, `start`, `length`
- `left`, `right`, `color`
- cached subtree metadata (`subtreeLength`, `subtreeAddLength`)

Notes:

- Parent pointers are intentionally not used.
- Updates are path-copy operations with structural sharing.

### 2.2 Line Index

`LineIndexState<M extends 'eager' | 'lazy'>` contains:

- `root: LineIndexNode<M> | null`
- `lineCount`
- `dirtyRanges` (guaranteed empty in eager mode)
- `lastReconciledRevision`
- `rebuildPending`

`LineIndexNode` stores:

- `documentOffset` (`number` in eager mode, `number | null` in lazy mode)
- `lineLength`, `charLength`
- subtree metadata (`subtreeLineCount`, `subtreeByteLength`, `subtreeCharLength`)

## 3. Update Model

### 3.1 Local edits

`INSERT` / `DELETE` / `REPLACE` flow:

1. Clamp positions to document bounds and reject positions that split UTF-8 code points.
2. Update piece table.
3. Update line index via lazy strategy for normal editing.
4. Force line-index rebuild for CRLF boundary-sensitive delete cases.
5. Push history entry (with coalescing).
6. Increment revision and mark dirty.

`APPLY_EDITS` applies several edits as one change. Offsets refer to the document
before any of them, and an offset outside it is an error instead of being clamped.
The result is the same as applying the edits from the last to the first.

- One revision and one history entry, which no other edit coalesces with.
- With 8 or more edits, the piece tree and the line index are each updated in one
  pass, in O(k log(m/k + 1)) for k edits and m pieces. Otherwise the edits are
  applied one by one. That also happens when the document has attention, when two
  edits touch, and when an edit adds, removes, or follows a line break character
  that it could affect.

`APPLY_TABLE_CHANGES` changes the rows, columns and cells of a table store. See
[tables](12-tables.md#6-table-operations).

### 3.2 Undo/redo

`UNDO` and `REDO` replay inverse or forward changes through the lazy edit pipeline. Aggregate-based queries remain accurate. Reconcile explicitly when cached node offsets are needed.

### 3.3 Remote edits

`APPLY_REMOTE` sends insert/delete changes through the same untracked structural edit path as local edits. That path updates the piece table, lazy line index, and attention layer together. Each change moves the local selection. A caret at the insertion point stays before the inserted text. Effective remote edits mark the document dirty, increment the revision, and clear local undo and redo history because Reed does not rebase stored history positions.

## 4. Store Runtime

`store.createDocumentStore()` provides:

- `subscribe`, `getSnapshot`, `getServerSnapshot`
- `isCurrentSnapshot`
- `dispatch`, `batch`
- explicit transaction controls: `beginTransaction`, `commitTransaction`, `rollbackTransaction`, `isInTransaction`
- `scheduleReconciliation`, `reconcileNow`, `setViewport`
- `reconcileIfCurrent`, `getEagerSnapshot`, `whenReconciled`
- `emergencyReset`

`store.withTransaction(store, fn, options?)` provides scoped transaction execution with rollback safety.

Transactions use the methods on `TransactionControl`. Each level saves its starting snapshot.
An inner rollback restores that snapshot and leaves the parent transaction open.
When the outermost transaction closes, the store notifies subscribers and resumes pending
maintenance on the committed or restored snapshot.

`store.createDocumentStoreWithEvents()` wraps the base store with typed event emission.

Each idle callback has a cooperative budget of 5 ms. With at most 1 ms left,
the scheduler defers work up to three consecutive times. The next callback
starts one work unit even if the budget is exhausted. Open transactions
still defer all maintenance. A callback can run several batches
of up to 1,024 work units each while time remains. Compaction copies at most
64 KiB per copy step. Native buffer allocation and garbage collection can exceed
the time budget. The store publishes completed work only while the source index
or piece table is still current. Transactions defer maintenance. Disposal clears
unfinished jobs and saved transaction snapshots, closes any open history group
and retains the current edits without notifying subscribers.

Explicit synchronous reconciliation and custom schedulers that call `performWork()` without a yield predicate retain blocking behavior. Custom schedulers can pass a yield predicate and resume when `performWork` returns `true`.

## 5. Implemented

Implemented:

- Immutable core state factories
- Piece table insert/delete/read operations
- Separate line-index tree with lazy/eager reconciliation
- Undo/redo/history and transactions
- Chunk loading/eviction runtime and high-level streaming loader
- Typed events and query/scan API namespaces
- Snapshot-gated reconciliation (`isCurrentSnapshot` + `reconcileIfCurrent(snapshot)`)
