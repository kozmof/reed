# Public API Status

## 1. Entry Points

The public runtime API is exported from `src/index.ts` through these namespaces.

- `store`
- `query`
- `scan`
- `events`
- `rendering`
- `history`
- `diff`
- `position`
- `attention`
- `checkpoint`

Types are exported flat from the same entry file.

Additional flat runtime exports:

- `createChunkManager`
- `createStreamingDocumentLoader`
- `planFixedChunks`
- `planRowAlignedChunks`, `exportTable`, `encodeCell`, `decodeCell`, `CELL_DELIMITER`, `CELL_ESCAPE`, and `TableFormatError` (see [tables](12-tables.md))
- `createReconciliationScheduler`

A store created with the `table` option also has a `table` property, whose functions edit rows, columns and cells (see [tables](12-tables.md#6-table-operations)).

Table and chunk APIs accept plain numbers. Use `position.tableRowIndex`, `position.tableFileRowIndex`, `position.tableColumnIndex` and `position.chunkIndex` to validate nonnegative safe integers and let TypeScript catch swapped indices. Chunk indices must be less than `Number.MAX_SAFE_INTEGER` so the next chunk number also fits in a safe integer. `TableRowIndex` counts resident rows. `TableFileRowIndex` also counts unloaded rows. Table lookups and viewport results preserve these index types.

Not present in current codebase:

- `reed/read` subpath
- `reed/write` subpath
- `reed/view` subpath

## 2. Store API (`store` namespace)

### 2.1 `store.createDocumentStore(config?)`

Returns `ReconcilableDocumentStore` with:

- `subscribe(listener)`
- `getSnapshot()`
- `getServerSnapshot()`
- `isCurrentSnapshot(snapshot)`
- `dispatch(action)`
- `batch(actions)`
- `beginTransaction(options?)` — `{ groupHistory: true }` records the transaction's edits as one undo entry (see [history groups](03-loading-and-history.md#31-history-groups))
- `commitTransaction()`
- `rollbackTransaction()`
- `isInTransaction()` — whether a transaction is open
- `scheduleReconciliation()`
- `reconcileNow()` — reconcile and return `DocumentState<'eager'>`
- `reconcileIfCurrent(snapshot)` — reconcile only if `snapshot` is still current, returning `DocumentState<'eager'> | null`
- `getEagerSnapshot()` — return current state with eager line-index without incrementing revision
- `whenReconciled()` — resolve with an eager snapshot once the outermost transaction has closed and reconciliation is complete
- `setViewport(startLine, endLine)`
- `emergencyReset()`
- `dispose()`

Each `subscribe` call has its own place in notification order. Its unsubscribe function
removes only that registration, even when several calls use the same listener.

Close any open transaction before awaiting `whenReconciled()`. For synchronous reads
of provisional edits, use `getEagerSnapshot()`. Disposal rejects pending requests.

For JavaScript callers, passing `undefined` for an optional configuration field has the
same effect as omitting it.

Supported config fields (`DocumentStoreConfig`):

- `content`
- `table` — enables [table editing](12-tables.md#5-table-stores) with optional `maxColumns` and `validateOnLoad`
- `logger` — optional diagnostics sink. Without a store logger, callback failures are reported through `console.error`. The store warns through it when `EVICT_CHUNKS`, which ChunkManager sends, discards undo or redo history, after the eviction commits. Outside a transaction it warns immediately. Inside a transaction it waits for the outermost commit. Rollback discards the warning. It also warns when it refuses a `LOAD_CHUNK`, `LOAD_CHUNKS` or `DECLARE_CHUNK_METADATA`, at once even inside a transaction. Without it, a refused action gives no warning, and the store gives the warning for an eviction a ChunkManager dispatched to that manager's `logger`, if it has one
- `historyLimit` — maximum undo entries (default 1000). `0` records no history
- `historyMaxBytes` — maximum estimated size of the undo history in bytes, none by default (see [history limits](03-loading-and-history.md#32-history-limits))
- `chunked` — load the content as chunks, default `false`. Requires empty `content` (see [chunk lengths](03-loading-and-history.md#13-chunk-lengths)). Passing `chunkSize`, which it replaces, throws a `TypeError`
- `encoding` — currently only `'utf-8'` is supported
- `lineEnding`
- `undoGroupTimeout`
- `historyEvictionPolicy` — `'pin'` refuses to evict a chunk that history points inside, `'drop'` evicts it and discards those entries, and `'pin-bounded'` (default) refuses unless `EVICT_CHUNK` has `overLimit: true`, or `EVICT_CHUNKS` (which ChunkManager sends) finds nothing else brings it within its limit
- `normalizeInsertedLineEndings` — coerce line endings on `INSERT`/`REPLACE` to match `lineEnding`
- `totalFileSize` — pre-declared file size in bytes, and must be a non-negative safe integer. The lengths of a declared layout must add up to it. 0 means that the size is not known, except with `table`, where it is an empty file
- `maxDirtyRanges` — dirty-range count threshold before a full line-index rebuild is triggered
- `reconcileMode` — `'idle'` (default, uses `requestIdleCallback`) | `'sync'` (same-tick) | `'none'` (manual)
- `scheduler` — custom `ReconciliationSchedulerFactory` (preferred) or pre-built
  `ReconciliationScheduler` (backward compatibility), and mutually exclusive with `reconcileMode`

### 2.2 `store.createDocumentStoreWithEvents(config?)`

Wraps the base store and adds:

- `addEventListener(type, handler)`
- `removeEventListener(type, handler)`
- `events` emitter handle, a `StoreEventEmitter` (see [3.2](#32-event-origin))

Registering the same handler for the same event type twice gives one delivery.
Either unsubscribe function removes that registration. After removal, registering
the handler again gives it a new lifetime. Earlier unsubscribe functions have no effect.

### 2.3 `store.createDocumentStoreFromCheckpoint(checkpoint, config?, restoreOptions?)`

Returns a `ReconcilableDocumentStore` whose state comes from a checkpoint. Throws
`CheckpointError` before creating anything when the payload is not restorable.

`store.createDocumentStoreWithEventsFromCheckpoint(checkpoint, config?, restoreOptions?)` is the event-store
counterpart. Restoring emits no events.

Config is `DocumentStoreRestoreConfig`, which accepts `logger`, either `reconcileMode` or
`scheduler`, `historyEvictionPolicy`, `historyMaxBytes` and `table`. The two history settings override those of the checkpoint. Pass `table` to edit the document [as a table](12-tables.md#51-checkpoints). Version 1 checkpoints
default to `'pin-bounded'`. Restore reads other state settings from the checkpoint
and throws if you pass them in the config.

### 2.4 Flat `createChunkManager(store, loader, config?)`

Returns a `ChunkManager` with:

- `ensureLoaded(chunkIndex)` — load a chunk if not already in memory
- `prefetch(chunkIndex)` — speculatively load one chunk
- `setActiveChunks(chunkIndices)` — pin chunks to prevent LRU eviction
- `cancelPendingOutside(chunkIndices)` — abort pending loads outside the current working set
- `dispose()` — cancel in-flight loads and release resources

Requires a user-supplied `ChunkLoader` with
`loadChunk(chunkIndex, signal?): Promise<Uint8Array>`. The optional abort signal is canceled when
the manager drops a pending load or is disposed.

The manager can evict chunks it loads and any resident chunks it adopts at
creation. It adopts chunks with no live owner, including chunks from a
checkpoint restore, an earlier manager, or the app. If the app dispatches
`LOAD_CHUNK` after creating the manager, the app retains control of that chunk's
eviction. Use `setActiveChunks` to keep a chunk loaded during a manager eviction pass.

`ChunkManagerConfig` accepts `maxLoadedChunks`, `maxLoadedBytes`, `fetchStrategy`, and `logger`. The manager’s `logger` warns when the loaded chunks stay above a limit. The store reports history discarded by eviction through its `logger` and the `history-drop` event. If the store has no logger, the manager supplies its own for evictions it dispatches, including through wrappers that forward `dispatch` synchronously. If the manager’s `warn` throws, its `error` receives the failure when available.

### 2.5 Flat `createStreamingDocumentLoader(store, loader, metadata, config?)`

Returns a `StreamingDocumentLoader` with:

- `setViewport(startChunkIndex, endChunkIndex)` — load visible chunks and prefetch the surrounding window. Cancellation also resolves the promise with no value
- `setViewportWithStatus(startChunkIndex, endChunkIndex)` — same operation, returning a `Promise<ViewportLoadStatus>`. A visible load failure rejects. The result is `"loaded"` when the visible chunks are resident at completion, `"superseded"` when a newer request took over, or `"disposed"` when the loader was disposed
- `dispose()` — release loader resources

`StreamingDocumentLoaderConfig` accepts `prefetchWindowSize`, `chunkManagerConfig` and `columns`.
Construction throws `RangeError` before starting the manager if byte lengths, line counts or
the table's column count conflict with an existing declaration.

### 2.6 Flat `createReconciliationScheduler(mode, options)`

Creates a scheduler for background line-index reconciliation and add-buffer compaction.

Modes: `'idle'`, `'sync'`, `'none'`.

### 2.7 Additional store namespace exports

- `store.withTransaction(store, fn, options?)` — takes the options of `beginTransaction`
- `store.applyEdits(store, edits)` — apply `{ start, end, text }` edits with one `APPLY_EDITS` action, as one undo entry, and return the new state. Offsets refer to the document before any edit. Throws `RangeError` and changes nothing when edits overlap, are out of order, or reach outside the document
- `store.isDocumentStore(value)`
- `store.dispatchValidated(store, value)` — validate external actions and dispatch an immutable copy so subsequent changes to the input cannot affect events
- `store.setValue(store, newContent, options?)`
- [`store.saveText(store, write)`](#31-save-lifecycle) — write a complete plain-text snapshot and report whether the store is clean
- `store.DocumentActions`
- `store.serializeAction` / `store.deserializeAction` — preserve explicit and omitted edit timestamps. For an omitted timestamp, history uses the revision before the edit
- `store.unsafe.documentReducer`
- `store.didEvict(prevState, nextState, chunkIndex)`
- `store.unsafe.*` state factories, builders, and core mutation helpers
- `store.unsafe.*` reconciliation helpers (`reconcileRange`, `reconcileFull`, `reconcileViewport`)
- action validators/guards (`isDocumentAction`, `validateAction`, etc.)

Import `createChunkManager`, `createStreamingDocumentLoader`, `planFixedChunks`, and `createReconciliationScheduler` directly from the package. These functions are flat runtime exports.

## 3. Event Semantics

Supported event types:

- `content-change`
- `table-change`
- `selection-change`
- `history-change`
- `history-drop`
- `attention-change`
- `save`
- `dirty-change`

Auto-emitted by `store.createDocumentStoreWithEvents`:

- `content-change` (`INSERT/DELETE/REPLACE/APPLY_EDITS/APPLY_TABLE_CHANGES/APPLY_REMOTE`).
  `APPLY_EDITS` fires one event, whose `affectedRanges` holds the range of each
  edit's text after the change. An edit that only deletes has an empty range.
- `table-change` fires in a store with `table` when an action changes the table (see
  [tables](12-tables.md#64-events)).
- `selection-change` fires when an action replaces the selection. This includes
  explicit selection changes and changes caused by edits, undo or redo, chunk
  loads, and chunk evictions. The event's `origin` names the action (see
  [3.2](#32-event-origin)).
- `history-change` (`UNDO/REDO`)
- `history-drop` reports discarded entries in `undoDropped` and `redoDropped`.
  - Eviction emits it when the history policy discards entries.
  - `UNDO` and `REDO` emit it when the next entry fails to resolve. They discard that entry and the rest of its stack.
  - In a store with `table`, `UNDO` and `REDO` also emit it for entries that have nothing left to revert. They discard those and apply the next one.
  - `APPLY_REMOTE` and `HISTORY_CLEAR` emit it when they clear a non-empty history.
  - An edit emits it when it takes history past `historyMaxBytes`. The counts then include the edit's own entry if that was discarded too.
  - An edit emits it when `historyLimit` discards a grouped entry. Other entries `historyLimit` discards are not reported.
  - `reason` is `'eviction'`, `'stale'`, `'remote'`, `'clear'`, `'byte-limit'`, or `'entry-limit'`.
  - `grouped` tells whether any discarded entry was grouped by a transaction with `groupHistory`, `APPLY_EDITS` or `APPLY_TABLE_CHANGES`. A single `table.setCell` counts as grouped. Restored entries lose this flag. `bytesDropped` estimates the size of all discarded entries.
- `attention-change` (create, delete, or content edits that rewrite stored points)
- `save` (`MARK_SAVED`)
- `dirty-change` (when dirty flag changes)

### 3.1 Save lifecycle

Use `store.saveText` for asynchronous plain-text saves. The writer must resolve only after persistence succeeds.

```ts
import { store } from "@kozmof/reed";

const clean = await store.saveText(doc, (text) => writeFile(path, text));
if (!clean) showUnsavedChanges();
```

`saveText` captures the piece table and writes its UTF-8 text, including any leading byte order mark.
It rejects before writing if a chunked document has no complete declared layout or lacks any chunk.
Line counts alone cannot establish completeness. `scan.getValue` and `scan.getValueStream` read only resident text.
The helper also rejects malformed UTF-8, table stores, open transactions and overlapping saves on the same store.
Use `exportTable` with a chunk loader for partially loaded CSV or TSV files.

A writer failure rejects without changing save metadata. If the piece table changed or a transaction
is open when the write finishes, the helper returns `false` without reporting a save.
This includes changes in chunk residency or compaction. Selection and line index updates alone
do not invalidate the write. Otherwise it dispatches `MARK_SAVED` and returns whether the store is clean.

Low-level callers of `MARK_SAVED` must ensure the saved content is still current before dispatch.
`MARK_SAVED` clears `metadata.isDirty` and stamps `metadata.lastSaved`.
`DocumentActions.markSaved()` captures the current time when it creates the
action.
An event store then emits `save`, followed by `dirty-change` when the document had
been dirty. It emits `save` first, so a `dirty-change` listener sees the save.

Semantics:

- `save` is emitted only for an explicit `MARK_SAVED`. It is never inferred
  from the document becoming clean by other means. It reports caller success but
  does not confirm that bytes reached durable storage.
- Saving an already-clean document still emits `save`. There is no dirty
  transition to report. Re-saving at the same timestamp is a no-op that does
  not advance the revision.
- Inside a transaction the event is buffered until commit. A rollback discards
  both the event and the clean state, so a failed write leaves the document
  dirty.
- Later edits, remote changes, and successful undo or redo re-dirty the document
  but preserve `lastSaved`. Undo and redo use conservative dirty tracking, so
  returning to saved content does not automatically mark the document clean.

Before v3.2.0 the `save` event type and `createSaveEvent` factory existed with
no transition that could emit them, and `isDirty` was only ever set to `true`.

### 3.2 Event origin

Every event an event store emits carries `origin`, an `EventOrigin`. All events
from one action share the same frozen origin object.

- `id` — identifies the action within its store. An action delivered later has
  a larger id. An action that emits no events still uses one, so ids skip
  values. Use them to correlate events, not to count actions.
- `action` — the action whose commit produced the event, payload included. Event stores snapshot caller-owned text, remote and table edits before committing them. Actions from Reed's edit factories are already immutable and keep their identity.
- `types` — every event type the action emits, in delivery order.
- `transactionId` — the id of the outermost transaction open when the action
  was dispatched, or `null` when none was open. Nested transactions share the
  outermost id. A later transaction has a larger id.

An action delivers its events in this order. Each fires only when the action
causes it.

1. `content-change`
2. `table-change`
3. `selection-change`
4. `history-drop`
5. `history-change`
6. `attention-change`
7. `save`
8. `dirty-change`

The store fixes `types` before it delivers the first event. A handler can
therefore check for events that arrive after its own, such as the
`history-change` that follows a `selection-change` on undo.

Check `origin.action` to find out why the selection moved.

```ts
doc.addEventListener("selection-change", (e) => {
  switch (e.origin.action.type) {
    case "SET_SELECTION":
      return showExplicitSelection(e);
    case "UNDO":
    case "REDO":
      return showRestoredSelection(e);
    case "INSERT":
    case "DELETE":
    case "REPLACE":
    case "APPLY_EDITS":
    case "APPLY_REMOTE":
      return followEdit(e);
    default:
      // LOAD_CHUNK, LOAD_CHUNKS, EVICT_CHUNK, or EVICT_CHUNKS shifted it.
      return shiftSelection(e);
  }
});
```

Check `origin.types` for what else the action did. `INSERT`, `DELETE`,
`REPLACE`, `APPLY_EDITS`, and `APPLY_REMOTE` list `content-change`, as does
`APPLY_TABLE_CHANGES` when it changes loaded text. An `UNDO` or `REDO` that
applies an entry changes the text but lists `history-change` instead. One whose
entry no longer replays lists `history-drop`. In a store with `table`, one that
passes over entries on the way to the one it applies lists both.

Semantics:

- Each action in a `batch` or transaction gets its own origin. They all share
  one `transactionId`.
- Rolling back the outermost transaction discards all of its events, so its
  `transactionId` never appears. Rolling back a nested transaction discards
  only that transaction's events. The outer transaction's events still carry
  the id when it commits.
- An action that an event handler or store listener dispatches gets a later
  `id`. Its `transactionId` is that of any transaction open at that moment.
  That includes a transaction another handler began and has not yet
  committed. The action then joins that transaction, and its events wait for
  that transaction's commit.
  When a store listener dispatches during an outermost commit, the committing
  transaction is already closed, so the action gets `null`.
- `types` lists the events the store prepared. A handler that disposes the
  store stops the rest of the action's events, so those never arrive.
- An event keeps its action alive. An event from `LOAD_CHUNK` or `LOAD_CHUNKS`
  holds the caller's chunk bytes, and the document stores its own copy. An
  event from `APPLY_REMOTE` holds the change set. When you keep events for a
  long time, copy out what you need, such as `origin.action.type`.
- For actions other than text, table and remote edits, direct `dispatch` retains
  the submitted object as `origin.action`. Keep these actions and their payloads
  immutable or use `store.dispatchValidated` to validate and freeze a copy.
- A `DocumentStoreWithEvents` types each event as `StoreEvent`, so `origin`
  is required. This applies to `addEventListener` and to the store's `events`
  emitter. That emitter is a `StoreEventEmitter`, and its `emit` takes only
  events with an `origin`.
- Code that widens `events` to a `DocumentEventEmitter` can still pass an
  event without an origin. `emit` reports it through the store's logger and
  drops it, so no handler receives it.
- `origin` stays optional on `DocumentEvent` and on emitters from
  `events.createEventEmitter`. A store wrapper or test double that implements
  `DocumentStoreWithEvents` itself can create its `events` with
  `events.createStoreEventEmitter`.
- Events created by a factory such as `events.createSelectionChangeEvent` have
  no `origin` unless you pass one as the last argument. A factory given an
  origin returns a `StoreEvent`, which the store's `events.emit` accepts.

## 4. Read APIs

### 4.1 Query namespace (`query`)

Primary selector namespace for O(1)/O(log n)/bounded operations:

- `getText`, which rejects ranges that split UTF-8 code points and reads the document as `getValue` does: a byte order mark at the start of the file is stripped, so `getText(state, 0, length)` equals `getValue(state)`, and a U+FEFF anywhere else is kept. In chunk mode, a U+FEFF that starts the resident text is stripped only when it starts the file: when every chunk up to and including the one holding it is loaded and every byte before it was deleted. While any chunk before it is not loaded, it belongs to a later chunk and is kept
- `getContentText`, which accepts the same ranges as `getText` and keeps a leading byte order mark as a character. Use it when mapping char positions from `getCharStartOffset`, `findLineAtCharPosition` or `rendering` onto text, since line 0 columns include the byte order mark
- `getLength`, `isUtf8Boundary`, `getBufferStats`
- `findPieceAtPosition`
- `isReconciledState`
- line lookups and offsets:
  - `findLineAtPosition`, `findLineByNumber`, `getLineStartOffset`
  - `getLineRange` (requires eager state)
  - `getLineRangeChecked` (runtime eager assertion)
  - `getLineRangePrecise` (safe on eager/lazy states)
  - `getResidentLineCount`, `getLineCountInfo`, `getLineCount`, `getCharStartOffset`, `findLineAtCharPosition`
  - `toFileLine`, `toResidentLine` (see [lines of the whole file](03-loading-and-history.md#14-lines-of-the-whole-file))
- low-level `query.lineIndex.*` selectors

### 4.2 Scan namespace (`scan`)

Traversal namespace for O(n) operations:

- `getValue`, `getValueStream`. Both decode U+FEFF as `query.getText` does: a byte order mark is stripped only when the text starts at offset 0 and that offset is the start of the file. A stream that starts past offset 0 keeps a U+FEFF at its start, so its joined content equals `getText` over the same range
- `collectPieces`, `collectLines`
- `rebuildLineIndex`

### 4.3 Rendering/history/diff namespaces

- `rendering.*`: viewport, visible lines, line/column and selection conversions
  - public results use plain values rather than internal cost brands
  - byte-bearing positions remain `ByteOffset` values
  - viewport line numbers use resident coordinates and expose expected and resident counts separately
- `history.*`: `canUndo`, `canRedo`, `getUndoCount`, `getRedoCount`, `isHistoryEmpty`
- `diff.*`: diff and setValue action synthesis/application helpers

### 4.4 Attention namespace (`attention`)

The `attention` namespace manages piece-anchored references with immutable, caller-owned state. Store actions also maintain `DocumentState.attention` automatically.

- `attention.emptyState`: initial `AttentionLayerState`
- points: `createPoint`, `resolvePoint`
- attentions: `createAttention`, `getAttention`, `deleteAttention`
- resolution/text: `resolveAttention`, `getTextForAttention`
- queries: `findAttentionsAt`, `findAttentionsOverlapping`
- edit support: `insertWithAttention`, `deleteWithAttention`, `migrateSplits`, `migrateDelete`

See [10-attention.md](10-attention.md) for the full design and migration semantics.

### 4.5 Checkpoint namespace (`checkpoint`)

Capture a `DocumentState<'eager'>` as JSON-safe data and load it back:

- `checkpoint.create(state, options?)`: state to `DocumentCheckpoint`
- `checkpoint.restore(checkpoint, restoreOptions?)`: `DocumentCheckpoint` to `DocumentState<'eager'>`
- `checkpoint.encode(state, options?)` / `checkpoint.decode(json, restoreOptions?)`: the same round trip through a string
- `checkpoint.isCheckpoint(value)`: envelope guard for the current version, not full validation
- `checkpoint.isRestorableCheckpoint(value)`: the same guard, also accepting older versions `restore` migrates

Options (`CheckpointOptions`): `mode` (`'exact'` default, `'normalized'`), `compact` (default true).

Restore is fail-closed and raises `CheckpointError` with a stable `code`.

See [11-checkpoint.md](11-checkpoint.md) for the wire format and validation contract.

## 5. Write APIs

- `store.unsafe.documentReducer(state, action)` is pure and immutable.
- `diff.setValue(state, newContent, options?)` returns a new `DocumentState`.
- `diff.computeSetValueActions*` helpers return action lists/diff metadata.

Choose the helper for the state you own.

- `store.setValue(doc, newContent, options?)` updates a live store with notifications, events, and transaction rollback.
- `diff.setValue(state, newContent, options?)` returns a detached state.
- Both helpers default to one changed range. Pass `{ strategy: "diff" }` for finer edit ranges.
- `diff.setValueAuto` is an alias of `diff.setValue`.
- Both strategies preserve a leading file byte order mark when replacing the decoded value.
  A U+FEFF at the start of a later chunk remains ordinary text when earlier chunks are missing.
- The diff strategy accounts for the byte lengths of normalized inserts.
  On malformed UTF-8 it computes one replacement against the original bytes.
- When the store normalizes inserted line endings, both strategies keep CRLF pairs together in
  replacement text. Pass a full `DocumentState` to `diff.computeSetValueActionsFromState` or
  `diff.computeSetValueActionsFromStateWithDiff` to enable this behavior. Passing a
  `PieceTableState` assumes the store keeps inserted line endings unchanged.

## 6. Breaking Changes

- 7.0.0: see the [7.0.0 upgrade guide](../docs/breaking-changes/7.0.0.md).
- 6.0.0: see the [6.0.0 upgrade guide](../docs/breaking-changes/6.0.0.md).
- 5.0.0: see the [5.0.0 upgrade guide](../docs/breaking-changes/5.0.0.md).
