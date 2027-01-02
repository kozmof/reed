# Loading and history status

## 1. Loading and large-document support

### 1.1 Implemented

- Streaming full text via generator:
  - `scan.getValueStream(state.pieceTable, options)`
  - supports `bufferSize`, `start`, and `end`
- Add-buffer usage introspection:
  - `query.getBufferStats`
- Core piece-table compaction:
  - `compactAddBuffer` in `src/store/core/piece-table.ts`
  - store-level idle/sync maintenance can compact the add buffer automatically when waste is high

### 1.2 Chunk Loading Runtime

Fully implemented:

- Action types and creators: `LOAD_CHUNK`, `LOAD_CHUNKS`, `EVICT_CHUNK`, `EVICT_CHUNKS`, `DECLARE_CHUNK_METADATA`
- Reducer handles `LOAD_CHUNK` (byte decode, first-load vs re-load, piece-table insertion, line-index update) and `EVICT_CHUNK` (range finding, add-piece overlap detection, tree pruning, line-index cleanup). `EVICT_CHUNKS` evicts among candidates until a loaded-chunk limit is met, choosing them by history cost in the same transition
- `createChunkManager(store, loader, config)` runtime sits above the store and coordinates:
  - Async chunk loading via user-supplied `ChunkLoader`
  - Checks each request against both the loader's `totalChunkCount` and the declared layout when available. If either excludes a chunk, the manager rejects the request before fetching. Prefetch silently skips that chunk
  - Concurrent requests for the same chunk share one fetch. With parallel fetching, a direct `ensureLoaded` call can start a chunk queued behind a busy batch worker. The `"queue"` strategy still serializes loader calls
  - LRU eviction (`maxLoadedChunks` cap, and an optional `maxLoadedBytes` cap)
  - Chunk pinning via `setActiveChunks` to prevent hot-chunk eviction
  - Cooperative cancellation via `cancelPendingOutside` and the loader abort signal, including individual retries after a rejected batch
- `DECLARE_CHUNK_METADATA` pre-declares per-chunk byte lengths and line counts so `query.getLineCount` reports the expected count across unloaded ranges
- `LOAD_CHUNKS` skips resident chunks and considers only the first occurrence of each missing chunk index. Eager table validation follows the same rule.
- A direct `LOAD_CHUNK` or `LOAD_CHUNKS` is refused as a whole when a chunk to load is empty, contradicts the declared file geometry, or the store is not in chunked mode. The state stays the same and the store's `logger` receives a warning. Check `pieceTable.chunkMap` to detect a refused load without a logger. `ChunkManager` checks bytes before dispatch and rejects the load instead
- A refused `DECLARE_CHUNK_METADATA` also leaves the state the same and warns through the store's `logger`
- `query.getResidentLineCount` reports the lines represented by the current line tree
- `query.getLineCountInfo` returns resident, unloaded, expected, and completion fields together
- `createStreamingDocumentLoader(store, loader, metadata, config)` wraps the common lifecycle:
  - declares all chunk metadata on construction. Create the loader outside a transaction so a rollback cannot remove the declaration. Construction throws before subscribing or declaring metadata if the store reports an open transaction
  - loads visible viewport chunks
  - pins and prefetches a surrounding chunk window
  - honors the latest viewport even when an eviction listener or an abort handler calls `setViewport` during a viewport change
  - shares request order across `setViewport` and `setViewportWithStatus`. Both settle on cancellation. Use the latter to distinguish `"superseded"` and `"disposed"` from `"loaded"`

### 1.3 Chunk lengths

Create the store with `chunked: true` to load chunks. Declaring their lengths is optional, and lengths can vary.

- Declared chunk — only the declared length loads. `lineCount` is optional, and a later declaration can add a missing one. No other value changes once declared
- Undeclared chunk — any length loads, up to `totalFileSize` when that is known. Declaring the chunk while it is loaded requires its actual length
- Declared layout — set once every chunk from 0 is declared and the lengths add up to a known `totalFileSize`, in one `DECLARE_CHUNK_METADATA` or several. The store then knows the chunk count and rejects any other chunk. `pieceTable.chunkOffsets` holds the start of each chunk followed by the file size, and is `null` without a layout

When the file size is known, the declared lengths must leave at least one byte for every missing chunk below the highest declared index. The store refuses a declaration when the lengths exceed `totalFileSize` or make up the file with fewer chunks than have already loaded.

The total line count must remain a safe integer, including the final line. The store checks the current resident and unloaded counts together and also checks the total with all declared chunks unloaded.

`planFixedChunks(totalFileSize, chunkSize)` returns the metadata for a file cut into chunks of one size. It holds no line counts.

`createStreamingDocumentLoader` requires metadata for every chunk. The lengths must add up to `totalFileSize` when that is known.

### 1.4 Lines of the whole file

The line index numbers only resident lines. `query.toFileLine` and `query.toResidentLine` convert between those and lines of the whole file.

- `toFileLine(state, residentLine)` returns `{ startLine, endLine, complete }`. `endLine` is above `startLine` when an unloaded chunk with line breaks lies inside the resident line. That happens when the gap joins the start of one file line to the end of a later one
- `toResidentLine(state, fileLine)` returns `{ line, complete }` for the first resident line that holds part of the file line
- `complete` is true only when the resident line is known to be the whole file line. A missing chunk just before the line makes it false, because that chunk may end without a line break. A missing chunk after it does so unless the line ends with LF
- Both return `null` when the line does not exist, or when an unloaded chunk before it has no declared line count. `toResidentLine` also returns `null` when no part of the file line is resident
- The numbers are only as good as the declared line counts. Reed does not compare a declared `lineCount` with the chunk that loads. Avoid splitting a CRLF pair between two chunks, because each half counts as a line break while the other is not loaded

### 1.5 Limits on loaded chunks

`EVICT_CHUNKS` takes `maxLoaded`, a number of chunks, and an optional `maxLoadedBytes`. It evicts until both are met. `ChunkManager` sends its `maxLoadedChunks` and `maxLoadedBytes`.

`maxLoadedBytes` counts each loaded chunk at the length it was loaded with. Text typed or pasted does not count. Eviction cannot free that text, so counting it would evict chunks and discard history without getting under the limit.

A column operation of a table changes the length of the loaded chunks. When that takes them over `maxLoadedBytes`, `ChunkManager` evicts in a later task.

## 2. History Model

History is immutable and stored in `DocumentState.history`.

`HistoryState`:

- `undoStack`
- `redoStack`
- `limit`
- `coalesceTimeout`
- `evictionPolicy` — `'pin'`, `'drop'` or `'pin-bounded'` (default), from the `historyEvictionPolicy` config

`HistoryEntry` stores:

- `changes`
- `selectionBefore`
- `selectionAfter`
- `timestamp`

`HistoryChange` variants:

- `insert`
- `delete`
- `replace`

### 2.1 Positions across chunk loads

Loading or evicting a chunk shifts the resident offset of everything after it. History
therefore stores each position as an anchor pair (`HistoryAnchor`).

- `afterChunk` — chunks with an index at or below this value lie wholly before the position
- `position` — the resident offset minus the original lengths of the loaded chunks at or below `afterChunk`

Loads and evictions leave both values valid. Undo and redo convert them back to resident
offsets. Without chunking, `afterChunk` is `-1` and `position` is the plain byte offset.
History selections use the same pairs.

A delete that spans text with different placement keys, such as text from two chunks, is
recorded as several changes in one entry, one for each key. Undo then puts each part back with
its own key, on the correct side of every chunk. For the same reason, consecutive edits merge
into one change only when they have the same key.

History stores deleted text as decoded strings. If encoding a string would produce
different bytes, the change also stores the original bytes. This can happen when
an unloaded chunk splits a UTF-8 character. Undo reinserts the original bytes and
preserves positions in older entries. Changes that carry original bytes stay
separate from neighboring edits.

The live selection moves the same way on loads and evictions. A cursor inside an evicted chunk
moves to where the chunk was, and it stays on that side of the chunk when the chunk loads
again. If the evicted chunk cut a character in two, the cursor moves past the bytes of that
character left in the next chunk, so it always sits on a UTF-8 code-point boundary. Undo and
redo place a restored selection the same way.

At an unloaded chunk, both sides of the gap share a byte offset. A selection range then stores the placement key of that endpoint
(`SelectionRange.anchorAfterChunk` and `headAfterChunk`). The key is present only when the
document cannot supply it, and it is kept by undo, redo, checkpoints, and a `SET_SELECTION`
or edit selection with matching offsets. The range can appear anywhere in the list.
Swapping its anchor and head also swaps the keys. Text inserted at that endpoint,
by a local edit or `APPLY_REMOTE`, takes the key, so it stays where the cursor was in the
file, even when every chunk has been evicted. A key is dropped when it no longer fits its
offset after other edits, or when the document now supplies it. A key that would put a loaded
chunk after an endpoint that lies past that chunk's last loaded byte does not fit.

### 2.2 Eviction and history

A position strictly inside an evicted chunk cannot be resolved after eviction. This happens
when an edit inside a chunk is undone, or when inserted text is deleted again, which leaves the
chunk unedited. `historyEvictionPolicy` decides what `EVICT_CHUNK` does then.

The eviction check uses the document layout in which each history entry applies.
An edit before a chunk can move its current span away from offsets recorded in an
older entry.

- `'pin'` — refuse the eviction. The chunk stays loaded until those entries leave history. Only the history limit bounds how many chunks this keeps loaded, whatever `maxLoadedChunks` a ChunkManager has.
- `'drop'` — evict and discard those entries, along with every entry that can only be undone or redone after them. `EVICT_CHUNKS`, which ChunkManager sends, first evicts every candidate it can without discarding history, then the others in the order given (least recently used first).
- `'pin-bounded'` (default) — as `'pin'`, except that `EVICT_CHUNK` with `overLimit: true` evicts as `'drop'` does. ChunkManager sends `EVICT_CHUNKS` with its unpinned chunks, least recently used first, and `maxLoadedChunks`. It sends them in one action per eviction pass. The reducer first evicts every candidate it can without discarding history. Only if it is still above the limit does it evict, one at a time, the candidate whose eviction discards the fewest undo and redo entries, the earlier candidate on a tie.

Positions on a chunk boundary do not block eviction.

### 2.3 Text next to chunks that are not loaded

Text typed after a chunk stays next to that chunk as later chunks load. Text
typed at the end of the resident document stays before chunks that stream in
after it. At the start of the resident document, new text stays next to the
visible content that follows it when an earlier chunk loads.

A cursor follows the same rule as text typed there. A selection's start stays with the content that follows it. Its end stays with
the content that precedes it. A chunk that loads at either edge stays outside
the selection.

## 3. Undo/Redo and Grouping

Implemented:

- `UNDO`, `REDO`, `HISTORY_CLEAR`
- timeout-based coalescing for consecutive edits. An edit with an earlier timestamp starts a new undo entry, including when the revision replaces a missing timestamp
- selection restoration on undo and redo
- the optional edit selection records the pre-edit caret restored by undo
- an edit moves the selection it receives according to the [selection rules](../docs/breaking-changes/5.0.0.md#selection-after-edits)
- redo restores the selection recorded after the edit

Transaction behavior:

- store-level transaction manager tracks depth/snapshots
- `batch()` executes actions inside transaction and notifies listeners once
- rollback restores snapshot
- `withTransaction(store, fn, options?)` wraps begin/commit/rollback for synchronous callbacks
- async callbacks are rejected before invocation, and Promise or thenable results trigger rollback
- complete asynchronous work before calling `withTransaction` because work already started by a callback cannot be cancelled
- event-store transactions buffer events by nesting depth and flush on outermost commit

History boundaries:

- `batch()` is a notification boundary, not a history-collapsing boundary.
- Each action still contributes history unless coalesced or recorded in a [history group](#31-history-groups).
- Undo and redo use the same lazy line-index updates as local edits. Aggregate-based public queries remain accurate immediately. Use `getEagerSnapshot()`, `reconcileNow()`, or `whenReconciled()` when exact cached node offsets are needed.

### 3.1 History groups

A transaction begun with `{ groupHistory: true }` records its edits as one undo entry.

- `beginTransaction` and `withTransaction` take the option. An `APPLY_EDITS` or `APPLY_TABLE_CHANGES` action creates its own group or joins the open one. This includes a single `table.setCell` edit.
- The group opens with the outermost transaction that asks for it and closes when that transaction ends. Nested transactions join it. Rolling one back removes only its edits from the group.
- A grouped transaction inside a plain one opens its own group.
- Undo restores the selection from when the group opened. If the first edit carries a selection, undo restores that one.
- `UNDO`, `REDO`, `APPLY_REMOTE`, and `HISTORY_CLEAR` end the entry when they change something. Later edits in the group go into a new entry.
- Typing before or after a group never coalesces with it. Checkpoints do not record that an entry was grouped, so typing within `undoGroupTimeout` of the group's last edit can still join it in a restored store.
- If a history limit or an eviction discards the entry of an open group, the group records nothing more. Undo therefore never reverts only part of a group for this reason.

### 3.2 History limits

- `historyLimit` counts entries. `0` records no history.
- `historyMaxBytes` counts the estimated size of all entries. It adds the UTF-8 bytes of the text in each change, both texts for a replacement, and fixed amounts for each change and each entry. Row and column operations also count [retained values and shared column defaults](12-tables.md#62-undo) and 64 bytes per placement key and byte delta pair.
- Both discard whole entries, oldest first. An entry larger than `historyMaxBytes` is discarded at once.
- Undo and redo move entries between the stacks and do not change the total size. The one exception is a [table](12-tables.md#62-undo) where another user changed cells that the undo or redo takes out of the text. Their text counts from then on, and the next edit applies the limit.
- Checkpoints store `historyMaxBytes`. Pass another value on restore to replace it.

## 4. Related Events

`store.createDocumentStoreWithEvents` emits:

- `content-change` for local text edits and `APPLY_REMOTE`
- `selection-change` whenever an action moves the selection, including an edit, undo, redo, and a chunk load or eviction
- `history-change` for undo and redo
- `history-drop` reports discarded entries in `undoDropped` and `redoDropped`.
  Eviction can discard entries under `'drop'` or under `'pin-bounded'` with
  `overLimit` or `EVICT_CHUNKS`. If an undo or redo entry fails to resolve,
  Reed drops it and the rest of its stack while preserving the document.
  `APPLY_REMOTE` and `HISTORY_CLEAR` emit this event when they clear a
  non-empty history. An edit emits it when `historyMaxBytes` discards entries,
  or when `historyLimit` discards a grouped one.
- `attention-change` when attention records are created, deleted, or migrated
- `dirty-change`

`MARK_SAVED` emits `save` after the caller reports a successful save. See [the save lifecycle](05-public-api.md#31-save-lifecycle) for ordering and transaction behavior.
