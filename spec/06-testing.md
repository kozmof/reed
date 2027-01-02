# Testing Status

## 1. Latest Verified Run

Generate the latest verification report.

```sh
bash scripts/verification-summary.sh
```

It writes `report/verification-summary.md` with the commit SHA, Node version,
platform, and the test counts read from vitest's JSON reporter. CI uploads the
same file as a build artifact.

Read test counts from the generated summary or the CI run. Keep counts out of
this document so they do not become stale.

## 2. Current Test Suites

Functional suites (`pnpm test`):

- `src/types/branded.test.ts`: branded position types and cost combinators
- `src/store/features/actions.test.ts`: action creators and (de)serialization
- `src/store/core/streaming.test.ts`: `getValueStream` behavior
- `src/store/core/rb-tree.test.ts`: shared Red-Black tree invariants
- `src/store/core/attention.test.ts`: attention layer (piece-anchored boundary references) operations
- `src/store/features/checkpoint-migrate.test.ts`: migration routing and unsupported-version handling
- `src/store/core/growable-buffer.test.ts`: segmented buffer growth and snapshot isolation
- `src/store/core/encoding.test.ts`: UTF-8 byte-length and surrogate-pair helpers
- `src/store/core/runtime-readonly.test.ts`: readonly wrapper helpers for buffers/maps
- `src/store/features/transaction.test.ts`: transaction manager behavior
- `src/api/query.test.ts`: query namespace smoke/contract coverage
- `src/store/features/diff.test.ts`: diff and `setValue`
- `src/store/features/rendering.test.ts`: rendering selectors and conversions
- `src/store/features/history.test.ts`: undo/redo/history helpers and coalescing
- `src/store/features/events.test.ts`: event emitter and event-store behavior
- `src/store/features/attention-store.test.ts`: attention-layer integration through the document store
- `src/store/core/piece-table.test.ts`: piece-table operations and buffer behavior
- `src/store/core/line-index.test.ts`: line-index operations and lookups
- `src/store/features/reconciliation-scheduler.test.ts`: scheduler mode, cancel, and idle reschedule behavior
- `src/store/features/maintenance-slices.test.ts`: idle work, transaction boundaries, rollback, and disposal of pending reconciliation requests
- `src/store/features/store.logic.test.ts`: reducer invariants, action validation, store logic
- `src/store/features/store.usecase.test.ts`: end-to-end workflows and randomized reconciliation checks
- `src/store/features/chunk-manager.test.ts`: ChunkManager load/evict/LRU/pin behavior
- `src/store/features/chunk-metadata.test.ts`: DECLARE_CHUNK_METADATA and pre-declared line-count queries
- `src/store/features/streaming-loader.test.ts`: `createStreamingDocumentLoader` viewport/prefetch lifecycle
- `src/store/features/declared-layout.test.ts`: declared chunk layouts, their checkpoints, `planFixedChunks`, and the byte limit on loaded chunks
- `src/store/core/cell-format.test.ts`: how cell values are written and read back
- `src/store/core/cell-index.test.ts`: reading rows and cells, checked against splitting the text
- `src/store/features/table-changes.test.ts`: row, column and cell operations with undo, compared at random with a table that is always loaded. Set `TABLE_FUZZ_RUNS` to run more seeds
- `src/store/features/table-events.test.ts`: the events of a table store, and that a layer of values that refer to cells stays right when it follows them
- `src/store/features/table-checkpoint.test.ts`: checkpoints of tables, opening them with and without `table`, and payloads changed by hand or at random
- `src/store/features/table-export.test.ts`: CSV and TSV output, compared at random with what `planRowAlignedChunks` reads back
- `src/store/features/table-rules.test.ts`: which edits and chunks a table store accepts, and typing next to missing chunks
- `src/store/features/table-model.test.ts`: the undo rules for tables, on a model with random edits, loads and evictions. Set `TABLE_FUZZ_RUNS` to run more
- `src/store/features/row-plan.test.ts`: reading CSV and TSV into row-aligned chunks, checked against a naive reader
- `src/store/core/file-lines.test.ts`: conversion between resident and file lines, checked against the rebuilt file
- `src/store/features/chunk-stress.test.ts`: seeded randomized high-scale streaming stress (load/evict/reload consistency)
- `src/store/features/chunk-history-offset.test.ts`: undo and redo, selection, and text placement across chunk loads and evictions. Also covers eviction policies, version 1 checkpoint migration, and seeded checks that loads and evictions preserve the full text.
- `src/store/features/checkpoint.test.ts`: checkpoint capture/restore round trips, store entry points, and the payload rejection matrix
- `src/store/features/model-based.test.ts`: seeded edit sequences checked against a string model, including mid-sequence checkpoint restore
- `src/store/core/piece-table-rb.test.ts`: red-black contract of the persistent piece tree — minimal deletion reproducers, deletion shapes, and the height bound
- `src/store/features/complexity.test.ts`: deterministic complexity gates asserting piece-tree and line-index height against `2*log2(n+1)`
- `src/index.test.ts`: public entry point namespace wiring and line-ending normalization for both replacement strategies

Performance suite (`pnpm test:perf`):

- `src/store/features/perf.test.ts`: large-document load/query/edit/reconcile benchmarks

## 3. Coverage Shape (What Is Actually Tested)

Implemented coverage is strongest in:

- immutable state transitions and structural sharing expectations
- reducer behavior for local edits, remote edits, history, selection, and transactions
- line-index and piece-table correctness across multiline/mixed-line-ending workloads
- store semantics (`batch`, nested transactions, rollback, snapshot gating)
- event semantics including `APPLY_REMOTE` `content-change` emission and `affectedRanges` correctness for multi-change batches
- bounded, non-recursive delivery for store listeners and typed events that dispatch during callbacks
- selector-level rendering and byte/char conversion logic
- checkpoint round trips for text, line offsets, history, attention, and chunked documents, with a rejection test per validation code
- line-index offset-cache maintenance, covering newline-free lazy edits, lines inserted with a null offset, and viewport repair after dirty ranges collapse to the full-rebuild sentinel
- runtime rejection of invalid store, scheduler, and chunk-manager configuration from JavaScript callers
- seeded Unicode edit sequences, including emoji, combining marks, CRLF boundaries, and malformed UTF-16 input normalized through UTF-8

The checkpoint suite pairs example-based tests with a model-based one. The model test swaps a
restored store in mid-sequence every 40 steps and keeps editing, so drift in piece identities
or in an allocator cursor shows up in later steps rather than at the moment of restore. It also
asserts strict red-black balance on the bulk-loaded piece tree.

## 4. Coverage Boundaries

Streaming coverage and its limits:

- `createStreamingDocumentLoader` directly covers viewport validation, stale-request cache trimming, multi-chunk viewport transitions, and boundary eviction/reload
- the performance suite enforces a 500 ms local-processing budget for a 100-chunk viewport, while end-to-end I/O latency remains loader- and product-specific

The randomized streaming stress suite (`chunk-stress.test.ts`) drives long seeded sequences of viewport-driven
load/evict/reload through `createStreamingDocumentLoader` over ASCII LF and CRLF
content (chunk boundaries deliberately split `\r\n` pairs) and, after every step,
reads the actual resident chunk set and asserts the assembled text, total byte
length, line count, and per-line byte/char offsets all match a from-scratch rebuild
of exactly those chunks, plus subtree-aggregate exactness on the reconciled line
index. Building it surfaced and fixed two real correctness defects:

- `LOAD_CHUNK` did not pass `readText` to the lazy line-index insert, so per-line
  char offsets drifted for any line spanning a chunk boundary.
- `EVICT_CHUNK` did not supply delete-boundary context (and never rebuilt for the
  cases that require it), so evicting a chunk whose boundary split a `\r\n` pair left
  the line index reporting the wrong line count until reload.

The randomized streaming stress suite asserts ordering, subtree aggregates, and
strict red-black balance after every reconciled step. Dedicated deletion tests
cover both persistent deletion and the large-range rebuild path. Line-index
lookups remain O(log n).

Strict red-black validation now also runs on live edit sequences, not only
on checkpoint-restored trees. Until v3.2.0 the model-based suite checked tree
shape strictly only against a bulk-built restored
tree, so a piece tree that lost its balance guarantee through ordinary deletes
passed despite incorrect balance because text and aggregates stayed correct. Every live model
loop now passes `strictRedBlack = true`, and `assertPieceTableInvariants`
additionally checks `height <= 2*log2(n + 1)`.

Timing and complexity are gated separately. `perf.test.ts` holds
timing ceilings with roughly an order of magnitude of headroom.
`complexity.test.ts` checks deterministic structural bounds and runs in the
ordinary functional suite.

## 5. Guidance for Spec-Driven Testing

Cover new capabilities at both levels.

1. Pure function/reducer tests for determinism.
2. Store workflow tests for batching, rollback, snapshot gating, and event semantics.
