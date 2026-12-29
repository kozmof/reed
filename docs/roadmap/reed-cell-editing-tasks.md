# reed cell editing tasks

Use this list to track the work in [reed-cell-editing-plan.md](reed-cell-editing-plan.md).
Section numbers refer to that document. Finish 6.0.1 first. 6.1.0, 6.2.0, and 6.3.0 each depend only on 6.0.1, and 7.0.0 depends on all of them.

## Decisions

- [x] D1 — Accept the new attention endpoints inside typed text, document them, and ship the change as minor (§5 item 24, option A)
- [x] D2 — Ship collaboration for table operations in a minor release after 7.0.0 (§5 item 25)
- [x] D3 — Keep CSV and TSV conversion inside reed (§5 item 4)
- [x] D4 — Accept converting CSV and TSV files before opening them in cell mode (§5 item 11)

## 6.0.1 (patch) Groundwork

Evidence

- [x] Move the plan and this list out of `tmp/` into a tracked directory
- [x] Cover the randomized history test of Appendix C (already in `chunk-history-offset.test.ts`)

Performance tests

- [x] Add workloads to `bench/compare/workloads.ts` for sequential typing and the 20-column × 100k-row load
- [x] Add attention counts of 10,000 and 40,000
- [x] Add an option to `bench:compare` that exits non-zero on `SLOWER`
- [x] Compare a 6.0.0 build with itself and confirm that no workload reports `SLOWER`

Line-node invariant

- [x] Add the randomized test that a changed line always gets a new line node
- [x] Document the invariant in `docs/invariants.md`

Rejected chunk loads (interim F5)

- [x] Add the rejection reason to `DocumentTransition`
- [x] Report rejected `LOAD_CHUNK` and `LOAD_CHUNKS` through the store's `logger`, and test that loading a resident chunk again reports nothing
- [x] Correct the comment on `isChunkByteLengthValid`, and document how to detect a rejected load without a `logger`

## 6.1.0 (minor) Piece-tree optimization

Uses the behavior D1 accepted.

- [x] Apply the Appendix B patch
- [x] Fix add-buffer compaction so that `incremental-maintenance.test.ts` "reuses partially copied spans…" passes
- [x] Bring non-adjacent inserts within +5% of 6.0.0
- [x] Add the randomized comparison with attention ranges, using the result D1 defines
- [x] Describe the endpoint behavior in `spec/10-attention.md`
- [ ] Note the changes to `scan.collectPieces` results and attention ranges in the release notes

Done when all tests pass, typing 20,000 characters leaves only a few pieces, and no workload reports `SLOWER`.

## 6.2.0 (minor) History grouping, bulk edits, history byte limit

`groupHistory` (F3)

- [x] Keep the open group in the document state, with its changes in a `PStack`
- [x] Add the option to `withTransaction` and `beginTransaction`, in stores with and without events
- [x] Open the group at the outermost transaction that asks for it, and let nested transactions join
- [x] Close the group on undo, redo, `APPLY_REMOTE`, and `HISTORY_CLEAR`
- [x] Stop typing from coalescing across the start or end of a group
- [x] Test inner rollback, snapshots taken along the way, and more edits than `historyLimit`

`store.applyEdits` (simple F4)

- [x] Implement it with existing actions, applied from the last edit backward
- [x] Reject overlapping edits with `RangeError`
- [x] Test that it makes one undo entry on its own and inside a plain transaction, and joins an open group

History limits (F7, interim F13)

- [x] Accept `historyLimit: 0` in the options and in checkpoint restore
- [x] Add `historyMaxBytes` to the store options and to the restore options
- [x] Carry `historyMaxBytes` through `HISTORY_CLEAR`
- [x] Discard a group that exceeds the limit partway, and record nothing more until it closes
- [x] Apply the same rule when an eviction discards the entry of an open group
- [x] Measure the heap to set the fixed amount per change

`history-drop`

- [x] Add the grouped flag, the size, and the reason to the event
- [x] Fire it for `historyMaxBytes`, and for grouped entries discarded by the entry limit
- [x] Test that it does not fire for the entry limit when no new option is used

Release

- [x] Note that 6.1.0 and earlier cannot restore a checkpoint made with `historyLimit: 0`

Done when the 6.2.0 tests in §A.9 pass, and no workload reports `SLOWER` with the new options unused.

## 6.3.0 (minor) Declared layout, file-wide lines, `chunkSize` deprecation

Declared layout (F5)

- [x] Accept a declaration for every chunk before the first load, and check its total against `totalFileSize`
- [x] Check the declared lengths at the five validation sites (§A.8.5)
- [x] Add `chunked: true` and a chunked-mode flag in `PieceTableState`
- [x] Replace every check that detects chunked mode by whether `chunkSize` is 0 (§A.8.5)
- [x] Define and test what a load does when `chunkSize` is omitted and nothing has been declared yet
- [x] Compute the lower bound for selection positions from prefix sums

Checkpoints

- [x] Make loading and checkpoint restore agree on short chunks with no declared metadata, and update the test in `chunk-load-rejection.test.ts`
- [x] Infer a declared layout on restore, and accept `chunkSize: 0` for it
- [x] Refuse capture when `chunkSize` is omitted and nothing has been declared
- [x] Note in the specs that 6.2.0 and earlier cannot restore these checkpoints

File-wide lines (F6)

- [x] Add subtree sums to the ordered map of unloaded line counts
- [x] Add `query.toFileLine` and `query.toResidentLine` with the return shapes in 6.3.0
- [x] Test lines joined across an unloaded gap, and unknown line counts

Byte budget (R5)

- [x] Add `maxLoadedBytes` to `ChunkManager` and as an optional field of `EVICT_CHUNKS`
- [x] Update `validateAction` and the eviction warning text, which names only the chunk limit

Deprecation

- [x] Mark `chunkSize` as `@deprecated`, warn through the `logger` when it is passed, and announce the removal in the README
- [x] Add `bufferSize` to `getValueStream`, and mark its `chunkSize` as `@deprecated`

Done when the 6.3.0 tests in §A.9 pass, and stores with fixed-size chunks report no `SLOWER` workload for loading or eviction.

## 7.0.0 (major) Cell mode and logical history

Release in stages as prereleases. Break each group into smaller tasks when it starts.

Core changes

- [x] Rewrite the model for §A.11.7 from the rules in the plan, run it, and commit it (`test-utils/table-model.ts`). The original code is lost
- [x] Test the reference layer of §A.10.5 against the implementation instead of a model
- [x] Add `APPLY_EDITS`, and check edits that span chunk boundaries (§5 item 3)
- [x] Reimplement `store.applyEdits` on `APPLY_EDITS`
- [x] Remove `chunkSize`, make `ChunkMetadata.lineCount` optional, and add `planFixedChunks` (§A.8.9)
- [x] Remove `chunkSize` from `getValueStream`
- [x] Move checkpoints to version 3, with `chunked` in place of `chunkSize`

Canonical form and conversion

- [x] Add the delimiter constants and the encode and decode functions (§A.2.2)
- [x] Add `planRowAlignedChunks` (§A.2.4)
- [x] Add `exportTable` (§A.2.4)

Cell index and reads

- [x] Add the `WeakMap` cell index (§A.3)
- [x] Check loaded rows when their cell index is built (§A.3.2), in stores with `table`
- [x] Add the `query` and `rendering` read functions for rows and cells (§A.4)
- [x] Add the read functions for row and column references, and take the column count from the table record (§A.4)

Cell mode

- [x] Add the `table` option, its types, and the table record in the state (§A.1.1). `collaboration` comes with collaboration, after 7.0.0
- [x] Enforce the canonical form at every entry point (§A.5.4). Changes of `APPLY_REMOTE` are checked one by one, not as a whole
- [x] Enforce chunk rules R2, R3, and R4 (§A.8.1)
- [x] Keep text inserted at an unloaded gap with the following row (§A.8.10)
- [x] Check the text of a restored checkpoint with `validateOnLoad: "eager"`

Table operations and history

- [x] Add row and column references and the row table (§A.11.3, §A.11.6)
- [x] Add `APPLY_TABLE_CHANGES` and the `doc.table.*` operations (§A.5.3, §A.11.5)
- [x] Record logical history entries and follow the five consistency rules (§A.11.7)
- [x] Apply recorded column operations on load, and rebuild unedited chunks (§A.11.6)
- [x] Extend the line-node invariant test to rebuilt chunks
- [x] Add the `table-change` event (§A.11.8)

Checkpoints

- [x] Save the new state, and convert old checkpoints (§A.8.9, §A.11.6)
- [x] Reject restoring recorded operations or logical entries into a store without `table`

Collaboration (in a minor release after 7.0.0, by D2)

- [ ] Rewrite the model for §A.11.8, run it, and commit it
- [ ] Add `doc.table.applyRemote` with its checks and the sequence number (§A.11.8)
- [ ] Add `transform`, and test convergence in the implementation (§A.11.8)

Release

- [ ] Run the §A.9 tests, including the committed models, against the implementation
- [ ] Measure the five configurations listed under the 7.0.0 acceptance criteria
- [ ] Write `docs/breaking-changes/7.0.0.md`. The 6.x minors are internal, so cover every change since 6.0.0. Besides the 7.0.0 changes, include these
  - 7.0.0: `HistoryChange` includes the changes of a table, and the selections of a history entry can name cells. `HistoryTextChange` is the old type
  - 6.1.0: `scan.collectPieces` returns fewer pieces, and attention ranges follow D1
  - 7.0.0: `isTextEditAction` and `ContentChangeAction` include `APPLY_EDITS`, which has no `start` property
  - 7.0.0: `chunkSize` is gone from the store config, `PieceTableState` and `getValueStream`. Chunks load without a declaration and are only checked against one, so a `chunkSize` with a `totalFileSize` becomes `planFixedChunks`
  - 7.0.0: `ChunkMetadata.lineCount` is optional, and `isComplete` is false for a declared layout with missing chunks
  - 7.0.0: checkpoints use version 3, which older versions of Reed cannot restore. They also store `historyMaxBytes`
  - 7.0.0: `CheckpointHistoryEntry` can hold table changes and cell selections, and `CheckpointErrorCode` gained `TABLE_NORMALIZE` and `TABLE_REQUIRED`
  - 6.2.0: a store wrapper must pass on the `beginTransaction` argument, and Reed 6.0 cannot restore a checkpoint with `historyLimit: 0`
  - 6.3.0: Reed 6.0 cannot restore a checkpoint with varying chunk lengths or without `chunkSize`, and `PieceTableState` gained `chunked` and `chunkOffsets`

Done when the §A.9 tests pass, and stores without `table` stay within +5% of 6.3.0.

## After 7.0.0

- [ ] Build the reference layer outside reed (§A.10)
- [ ] Decide whether to reduce the attention migration cost in reed (§A.12 item 12)
