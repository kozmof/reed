# reed cell editing tasks

Use this list to track the work in [reed-cell-editing-plan.md](reed-cell-editing-plan.md).
Section numbers refer to that document. Finish 6.0.1 first. 6.1.0, 6.2.0, and 6.3.0 each depend only on 6.0.1, and 7.0.0 depends on all of them.

## Decisions

- [ ] D1 — Choose how attention endpoints inside typed text behave after pieces are extended, and whether the change is minor (§5 item 24). Blocks 6.1.0
- [ ] D2 — Choose whether collaboration ships in 7.0.0 or in a later minor release (§5 item 25). Blocks the first 7.0.0 prerelease
- [ ] D3 — Choose whether CSV and TSV normalization belongs in reed or in a separate package (§5 item 4). Blocks 7.0.0 conversion
- [ ] D4 — Confirm that users accept converting TSV files before opening them in cell mode (§5 item 11). Blocks 7.0.0

## 6.0.1 (patch) Groundwork

Evidence

- [x] Move the plan and this list out of `tmp/` into a tracked directory
- [ ] Recover or rewrite the models for §A.10.5, §A.11.7, and §A.11.8, rerun them, and commit them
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

Needs D1.

- [ ] Apply the Appendix B patch
- [ ] Fix add-buffer compaction so that `incremental-maintenance.test.ts` "reuses partially copied spans…" passes
- [ ] Bring non-adjacent inserts within +5% of 6.0.0
- [ ] Add the randomized comparison with attention ranges, using the result D1 defines
- [ ] Describe the endpoint behavior in `spec/10-attention.md`
- [ ] Note the changes to `scan.collectPieces` results and attention ranges in the release notes

Done when all tests pass, typing 20,000 characters leaves only a few pieces, and no workload reports `SLOWER`.

## 6.2.0 (minor) History grouping, bulk edits, history byte limit

`groupHistory` (F3)

- [ ] Keep the open group in the document state, with its changes in a `PStack`
- [ ] Add the option to `withTransaction` and `beginTransaction`, in stores with and without events
- [ ] Open the group at the outermost transaction that asks for it, and let nested transactions join
- [ ] Close the group on undo, redo, `APPLY_REMOTE`, and `HISTORY_CLEAR`
- [ ] Stop typing from coalescing across the start or end of a group
- [ ] Test inner rollback, snapshots taken along the way, and more edits than `historyLimit`

`store.applyEdits` (simple F4)

- [ ] Implement it with existing actions, applied from the last edit backward
- [ ] Reject overlapping edits with `RangeError`
- [ ] Test that it makes one undo entry on its own and inside a plain transaction, and joins an open group

History limits (F7, interim F13)

- [ ] Accept `historyLimit: 0` in the options and in checkpoint restore
- [ ] Add `historyMaxBytes` to the store options and to the restore options
- [ ] Carry `historyMaxBytes` through `HISTORY_CLEAR`
- [ ] Discard a group that exceeds the limit partway, and record nothing more until it closes
- [ ] Apply the same rule when an eviction discards the entry of an open group
- [ ] Measure the heap to set the fixed amount per change

`history-drop`

- [ ] Add the grouped flag, the size, and the reason to the event
- [ ] Fire it for `historyMaxBytes`, and for grouped entries discarded by the entry limit
- [ ] Test that it does not fire for the entry limit when no new option is used

Release

- [ ] Note that 6.1.0 and earlier cannot restore a checkpoint made with `historyLimit: 0`

Done when the 6.2.0 tests in §A.9 pass, and no workload reports `SLOWER` with the new options unused.

## 6.3.0 (minor) Declared layout, file-wide lines, `chunkSize` deprecation

Declared layout (F5)

- [ ] Accept a declaration for every chunk before the first load, and check its total against `totalFileSize`
- [ ] Check the declared lengths at the five validation sites (§A.8.5)
- [ ] Add `chunked: true` and a chunked-mode flag in `PieceTableState`
- [ ] Replace every check that detects chunked mode by whether `chunkSize` is 0 (§A.8.5)
- [ ] Define and test what a load does when `chunkSize` is omitted and nothing has been declared yet
- [ ] Compute the lower bound for selection positions from prefix sums

Checkpoints

- [ ] Make loading and checkpoint restore agree on short chunks with no declared metadata, and update the test in `chunk-load-rejection.test.ts`
- [ ] Infer a declared layout on restore, and accept `chunkSize: 0` for it
- [ ] Refuse capture when `chunkSize` is omitted and nothing has been declared
- [ ] Note that 6.2.0 and earlier cannot restore these checkpoints

File-wide lines (F6)

- [ ] Add subtree sums to the ordered map of unloaded line counts
- [ ] Add `query.toFileLine` and `query.toResidentLine` with the return shapes in 6.3.0
- [ ] Test lines joined across an unloaded gap, and unknown line counts

Byte budget (R5)

- [ ] Add `maxLoadedBytes` to `ChunkManager` and as an optional field of `EVICT_CHUNKS`
- [ ] Update `validateAction` and the eviction warning text, which names only the chunk limit

Deprecation

- [ ] Mark `chunkSize` as `@deprecated`, warn through the `logger` when it is passed, and announce the removal in the README and release notes
- [ ] Add `bufferSize` to `getValueStream`, and mark its `chunkSize` as `@deprecated`

Done when the 6.3.0 tests in §A.9 pass, and stores with fixed-size chunks report no `SLOWER` workload for loading or eviction.

## 7.0.0 (major) Cell mode and logical history

Needs D2, D3, and D4. Release in stages as prereleases. Break each group into smaller tasks when it starts.

Core changes

- [ ] Add `APPLY_EDITS`, and check edits that span chunk boundaries (§5 item 3)
- [ ] Reimplement `store.applyEdits` on `APPLY_EDITS`
- [ ] Remove `chunkSize`, make `ChunkMetadata.lineCount` optional, and add `planFixedChunks` (§A.8.9)
- [ ] Remove `chunkSize` from `getValueStream`

Canonical form and conversion

- [ ] Add the delimiter constants and the encode and decode functions (§A.2.2)
- [ ] Add `planRowAlignedChunks` (§A.2.4)
- [ ] Add `exportTable` (§A.2.4)

Cell index and reads

- [ ] Add the `WeakMap` cell index and lazy validation (§A.3)
- [ ] Add the `query` and `rendering` read functions (§A.4)

Cell mode

- [ ] Add the `table` option, its types, and the table record in the state (§A.1.1)
- [ ] Enforce the canonical form at every entry point (§A.5.4)
- [ ] Enforce chunk rules R2, R3, and R4 (§A.8.1)
- [ ] Keep text inserted at an unloaded gap with the following row (§A.8.10)

Table operations and history

- [ ] Add row and column references and the row table (§A.11.3, §A.11.6)
- [ ] Add `APPLY_TABLE_CHANGES` and the `doc.table.*` operations (§A.5.3, §A.11.5)
- [ ] Record logical history entries and follow the five consistency rules (§A.11.7)
- [ ] Apply recorded column operations on load, and rebuild unedited chunks (§A.11.6)
- [ ] Extend the line-node invariant test to rebuilt chunks
- [ ] Add the `table-change` event (§A.11.8)

Checkpoints

- [ ] Save the new state, and convert old checkpoints (§A.8.9, §A.11.6)
- [ ] Reject restoring recorded operations or logical entries into a store without `table`

Collaboration (moves to a later release if D2 says so)

- [ ] Add `doc.table.applyRemote` with its checks and the sequence number (§A.11.8)
- [ ] Add `transform`, and test convergence in the implementation (§A.11.8)

Release

- [ ] Run the §A.9 tests, including the committed models, against the implementation
- [ ] Measure the five configurations listed under the 7.0.0 acceptance criteria
- [ ] Write `docs/breaking-changes/7.0.0.md`

Done when the §A.9 tests pass, and stores without `table` stay within +5% of 6.3.0.

## After 7.0.0

- [ ] Build the reference layer outside reed (§A.10)
- [ ] Decide whether to reduce the attention migration cost in reed (§A.12 item 12)
