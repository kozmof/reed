# Implementation status

This document summarizes the subsystems implemented in the current codebase.

## 1. Implemented Subsystems

### 1.1 Core state, types, and API namespaces

Implemented in:

- `src/types/*`
- `src/store/core/state.ts`
- `src/api/*`

Includes immutable state factories, branded offset types, action/store contracts, cost-typing utilities, and namespaced runtime API modules.

### 1.2 Text storage and indexing

Implemented in:

- `src/store/core/piece-table.ts`
- `src/store/core/line-index.ts`
- `src/store/core/rb-tree.ts`

Includes piece-table edits, line-index maintenance, lazy/eager reconciliation paths, streaming reads, and CR/LF/CRLF-aware boundary handling.

### 1.3 Reducer/store runtime

Implemented in:

- `src/store/features/reducer.ts`
- `src/store/features/store.ts`
- `src/store/features/store-listeners.ts`
- `src/store/features/transaction.ts`
- `src/store/features/history.ts`
- `src/store/features/history-coalesce.ts`
- `src/store/features/store-maintenance.ts`
- `src/store/features/reconciliation-scheduler.ts`

Includes immutable reducer transitions, undo/redo, nested transactions, batching, snapshot-gated reconciliation, `whenReconciled`, background maintenance scheduling, and emergency reset paths.

Local and remote text changes share one untracked structural edit path for piece-table mutation, attention migration, CRLF handling, and lazy line-index maintenance. Observer delivery is iterative and bounded so a self-triggering callback cannot recurse or monopolize the call stack indefinitely.

### 1.4 Checkpoint capture and restore

Implemented in:

- `src/store/features/checkpoint.ts`
- `src/store/features/checkpoint-lines.ts`
- `src/types/checkpoint.ts`
- `src/api/checkpoint.ts`
- `src/store/core/base64.ts`

Serializes a `DocumentState<'eager'>` to JSON-safe data and rebuilds it, with balanced
bulk-loading of both trees (`buildPieceTree`, `buildLineIndexTree`) and fail-closed
validation on restore. Store entry points are `createDocumentStoreFromCheckpoint` and
`createDocumentStoreWithEventsFromCheckpoint`.

See [11-checkpoint.md](11-checkpoint.md).

### 1.5 Diff, events, rendering selectors

Implemented in:

- `src/store/features/diff.ts`
- `src/store/features/events.ts`
- `src/store/features/rendering.ts`

Provides diff and `setValue` helpers, a typed event emitter, an event-store wrapper, and viewport selectors.

### 1.6 Public query/scan/history/diff layers

Implemented in:

- `src/api/query.ts`
- `src/api/scan.ts`
- `src/api/history.ts`
- `src/api/diff.ts`

Separates query-style lookups from scan-style traversals and exposes dedicated history/diff namespaces.

## 2. Subsystem Notes

### 2.1 Collaboration primitives

Implemented:

- `RemoteChange` and `APPLY_REMOTE` reducer path
- event-store `content-change` emission for remote edits

### 2.2 Chunk management

Fully implemented:

- Action types and creators: `LOAD_CHUNK`, `EVICT_CHUNK`, `DECLARE_CHUNK_METADATA`
- Reducer handles both load and evict paths (byte decode, piece-table updates, line-index update)
- `createChunkManager` validates configuration and commits fetched bytes. In `src/store/features/`, `chunk-requests.ts` deduplicates requests and coordinates cancellation, and `chunk-fetcher.ts` schedules the underlying I/O. `chunk-ownership.ts` tracks chunk identities and recency across managers. `chunk-eviction.ts` handles pinning, cache limits and deferred eviction.
- `createStreamingDocumentLoader` runtime: metadata declaration, viewport loading, pinned/prefetched windows
- `chunked` and `totalFileSize` in config, and `planFixedChunks` for chunks of one size

### 2.3 Attention layer

Implemented in `src/store/core/attention.ts` and tested in `src/store/core/attention.test.ts`. The layer provides piece-anchored boundary references that survive red-black tree rebalancing and migrate across edits. Available through the `attention` namespace (`src/api/attention.ts`).

See [10-attention.md](10-attention.md) for the full design, API, and migration semantics.
