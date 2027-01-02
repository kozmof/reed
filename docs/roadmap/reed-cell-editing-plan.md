# reed Cell Editing Roadmap (6.0.0 → 7.0.0)

- Baseline: `@kozmof/reed` 6.0.0 (commit `d3a4547`)
- Goal: add piece-tree optimization, history grouping, bulk edits, a cell index (Option A), row-aligned chunks, and a canonical form in stages, without slowing down existing paths
- This document is self-contained. It includes the cell index spec draft (Appendix A), the piece-tree prototype patch (Appendix B), and the benchmark conditions (Appendix C)
- Track the work in [reed-cell-editing-tasks.md](reed-cell-editing-tasks.md). Open decisions are items 24 and 25 in §5

## Contents

1. Current state (verified on 6.0.0)
2. Versioning rules
3. Release order (6.0.1 → 6.1.0 → 6.2.0 → 6.3.0 → 7.0.0)
4. Dependencies
5. Risks and open questions
6. Fit with the existing architecture (pros/cons)

- Appendix A: Cell index spec draft (implemented in 7.0.0; includes the canonical form, row-aligned chunks, and logical history)
- Appendix B: Piece-tree optimization prototype patch (6.1.0)
- Appendix C: Benchmark conditions

## 1. Current state (verified on 6.0.0)

| #   | Item                                                                                                                                      | Status             | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Undo/redo edits the wrong position after a chunk load or eviction                                                                         | **Fixed in 5.0.0** | All 3 repro tests pass. 0 failures in 10,000 randomized runs (5,000 ASCII, 5,000 multibyte). The regression tests are already in reed (`src/store/features/chunk-history-offset.test.ts`)                                                                                                                                                                                                                                                                      |
| F2  | Sequential typing creates a new piece per keystroke                                                                                       | Open               | Typing 20,000 characters leaves 20,002 pieces                                                                                                                                                                                                                                                                                                                                                                                                                  |
| F3  | Several edits cannot be grouped into one undo entry                                                                                       | Open               | Three inserts give three undo entries with both `batch` and `withTransaction`                                                                                                                                                                                                                                                                                                                                                                                  |
| F4  | No bulk-edit API                                                                                                                          | Open               | Inserting a column into 100k rows takes about 3.3 s and leaves 100,000 undo entries                                                                                                                                                                                                                                                                                                                                                                            |
| F5  | Chunks are assumed to be fixed-size; row-aligned chunks are not officially supported (and the spec and implementation disagree)           | Open               | Five validation sites compute the expected length from `chunkIndex × chunkSize`. The comment says only the final chunk may be shorter, but other chunks can be shorter too. With the real file size as `totalFileSize`, a directly dispatched load is rejected silently (through `ChunkManager` it throws)                                                                                                                                                     |
| F6  | No API for file-wide line coordinates                                                                                                     | Open               | Line numbers are compact coordinates over the resident lines only                                                                                                                                                                                                                                                                                                                                                                                              |
| F7  | History cannot be disabled                                                                                                                | Open               | `historyLimit: 0` throws                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| F8  | `APPLY_REMOTE` clears history                                                                                                             | By design          | spec/04                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| F9  | No cell index                                                                                                                             | Open               | Spec draft in Appendix A                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| F10 | A neighboring chunk can be evicted while a row spans a chunk boundary                                                                     | Open               | With row-aligned chunks 0 and 1 loaded, deleting the newline at the end of chunk 0 makes the row `"c\tde\tf"` span both chunks. Evicting chunk 1 then succeeds and leaves `"c\td"`, which looks like a complete row (steps in Appendix C)                                                                                                                                                                                                                      |
| F11 | Attaching an attention to every cell slows edits down                                                                                     | Design limitation  | With 0, 10,000, and 40,000 attentions, random inserts cost 33 µs, 61 µs, and 180 µs per character (Appendix C). The cause is that every split of a piece moves all attentions anchored to that piece (`migrateSplits`). A freshly loaded document or chunk is one large piece, so many attentions move (Appendix A §A.10.1)                                                                                                                                    |
| F12 | A lone CR is treated as a line break                                                                                                      | By design          | U+2028, NEL, and VT are not line breaks. The cell-mode canonical form escapes CR (Appendix A §A.2.3)                                                                                                                                                                                                                                                                                                                                                           |
| F13 | When a bulk column operation exceeds the history limit (1,000 entries by default), neither that operation nor earlier edits can be undone | Open               | Adding a column to 3,000 rows with `batch` left only 1,000 undo entries; after undoing everything, 2,000 rows still had the new column, and the 5 edits made before the column insert could not be reached (Appendix A §A.11.1)                                                                                                                                                                                                                                |
| F14 | `chunkSize` is not used to speed up computation                                                                                           | Verified           | Its only uses are switching chunked mode on (`content` empty and `chunkSize > 0`), validating file geometry (chunk count `ceil(totalFileSize / chunkSize)`, expected lengths, the limit `byteLength ≤ chunkSize`), and a lower bound for selection positions in checkpoints. It does not appear in the piece tree, line index, history, attention, or rendering. `createStreamingDocumentLoader` already requires metadata for every chunk (Appendix A §A.8.9) |

## 2. Versioning rules

These follow the repository's past decisions.

| Kind of change                                                                                        | Version bump | Basis                                                                                                                |
| ----------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------- |
| Add an action to the `DocumentAction` union                                                           | **major**    | The 5.0.0 breaking-changes guide lists the new `EVICT_CHUNKS` action ("handle it in exhaustive action switches")     |
| Change event semantics or the number of events per dispatch                                           | **major**    | 6.0.0 (event origin)                                                                                                 |
| Change the checkpoint format                                                                          | **major**    | 5.0.0 (version 2)                                                                                                    |
| Add options, functions, or namespaces (existing behavior unchanged)                                   | minor        | —                                                                                                                    |
| Change an option's default (for example, enable the table feature by default)                         | **major**    | Behavior changes for users who did not change their configuration                                                    |
| Add a constraint to an existing option later (for example, chunk requirements when `table` is set)    | **major**    | Usage that used to work starts being rejected. Constraints are decided in the release that introduces the option     |
| Relax an option's constraints (for example, accept formats other than the canonical form)             | minor        | It is an additive change. Tightening is major and relaxing is minor, so cell mode starts on the strict side in 7.0.0 |
| Deprecate an option (still accepted, marked `@deprecated`)                                            | minor        | Behavior does not change                                                                                             |
| Remove an option (for example, `chunkSize`)                                                           | **major**    | Code that passes the option stops working. A deprecation period comes first                                          |
| Internal structure changes that alter results of public low-level APIs (such as `scan.collectPieces`) | minor        | Contracts hold; only observable results change                                                                       |
| Documentation fixes, new diagnostics, new tests or CI                                                 | patch        | —                                                                                                                    |

## 3. Release order

```
6.0.1  Groundwork (regression detection, pinned invariants)
  │
6.1.0  Piece-tree optimization (F2)
  │
6.2.0  History grouping, a simple bulk-edit helper, a byte limit for history (F3, simple F4, F7, interim F13)
  │
6.3.0  Declared layout, file-wide coordinates, `chunkSize` deprecation (F5, F6)
  │
7.0.0  Cell mode (canonical form, cell index, row-aligned chunks), logical history for `doc.table.*` operations,
       column operations on unloaded chunks (applied on load), APPLY_EDITS, `chunkSize` removal
       (fast F4, F9, F10, F13; F8 for `doc.table.*` operations only; F12 avoided by the canonical form)
  └─> Reference layer (outside reed; the fix for F11; Appendix A §A.10)
```

**Why cell mode ships in 7.0.0**: `insertColumn` / `deleteColumn` on unloaded chunks are applied when those chunks load (Appendix A §A.11.6). Undoing one column operation must revert both the resident rows (applied by rebuild or as text edits) and the unloaded rows (recorded as operations to apply on load), which requires logical history (§A.11). The recorded operations must also be saved in checkpoints. Both add a kind of history entry and change the checkpoint shape, so both are major. Shipping cell mode first in a minor release would mean shipping column operations on unloaded rows as "rejected" and later switching them to "accepted", which would also be major. To ship the final behavior from the start, cell mode and logical history ship together in 7.0.0, and 6.x adds only the groundwork, in minor releases.

This argument does not cover collaboration (`doc.table.applyRemote`, `transform`, `localSequence`). Whether to move it to a later minor release is open (§5 item 25).

### 6.0.1 (patch) Groundwork

Set up measurement first, so later changes can show in numbers that nothing got slower.

1. **Add regression workloads to `pnpm bench:compare`** (called the 6.0.1 performance tests below)
   - Workloads: load (20 columns × 100k rows), sequential typing, random inserts, full reconciliation, viewport reads, document heap size, edits with many attentions (F11)
   - Build 6.0.0 and the candidate, then compare both on the same machine in the same run. The harness alternates the two builds and reports `SLOWER` only when the 95% confidence interval lies entirely above +5%. That is the threshold used throughout this document
   - Reuse the existing workloads where they fit (`load`, `insert-random`, `reconcile`, `viewport-render`, `attention-edit`). Add sequential typing, the 20-column table load, and attention counts of 10,000 and 40,000. The "retained" column covers heap size
   - Add an option that makes the command exit non-zero on `SLOWER`. Today it fails only when the two builds return different output
   - Do not compare against stored 6.0.0 timings. They vary by more than 5% between runs (load took 124–132 ms) and do not carry over to other machines. Keep `pnpm test:perf` as the coarse check for severe slowdowns in CI
   - 6.0.0 values for orientation only (conditions in Appendix C): load 124–132 ms, sequential typing 17–18 µs/char, random inserts 32–33 µs/char, reconciliation 31–32 ms, viewport 21 µs, heap 10.5 MB
2. **Pin the invariant "when a line's content changes, its line node is recreated" with tests**
   - Verified on 6.0.0 for every path: same-length replacements, undo/redo, `APPLY_REMOTE`, chunk loads and evictions, and reconciliation. 1,500 randomized runs checked 662,918 reused line nodes and found 0 violations (Appendix C)
   - Add the same test as a regression test, so that later changes that break the invariant are caught
   - The 7.0.0 cell index relies on this invariant. Document it in `docs/invariants.md`
   - In 7.0.0, add the chunk piece replacement introduced then (the rebuild in Appendix A §A.11.6) to the same test. If a replaced chunk's line nodes were not recreated, the cell index would return cached entries of stale line nodes
3. **Interim fix for F5**
   - Report a rejected directly dispatched `LOAD_CHUNK` or `LOAD_CHUNKS` through the store's `logger` (the rejection itself stays)
   - The reducer returns the same state for a rejected load and for a chunk that is already loaded. Add the rejection reason to the internal `DocumentTransition`, next to `historyDropped`, so the store can tell them apart
   - A store without a `logger` stays silent, as documented for `logger` today. Document that callers can detect a rejected load by checking `chunkMap` for the chunk
   - A short chunk with no declared metadata loads anywhere in the file, but checkpoint restore requires the exact length once `totalFileSize` is known. reed therefore cannot restore its own checkpoint of such a document (confirmed on 6.0.0). Document this in 6.0.1 and resolve it in 6.3.0, when the validation sites change
   - Document the current behavior to resolve the mismatch between the comment and the implementation of `isChunkByteLengthValid`
4. **Commit the evidence**
   - Add the models behind §A.10.5, §A.11.7, and §A.11.8 to the repository. Their code is not there today, and this waits until 7.0.0, the first release that needs them
   - The randomized history test of Appendix C already has a counterpart in `src/store/features/chunk-history-offset.test.ts` ("randomized edits, loads, evictions, undo and redo")
   - The 7.0.0 tests (§A.9) repeat the same random operations against the implementation, so they need the models. Rewrite any model that cannot be recovered, and rerun it before relying on its results

### 6.1.0 (minor) Piece-tree optimization

Status: implemented. It differs from the prototype patch in Appendix B in two ways, which settle items 1 and 2 under "Required before merging".

- A piece grows only within one add-buffer segment. Compaction then reuses copied spans as before and needs no change
- The check for an extension runs only when an insert lands between two pieces. Random inserts measure within 2% of 6.0.0, and sequential typing is about 2.1 times as fast

Item 3 is described in `spec/10-attention.md` §5.1.1.

- **What it does**: when the piece just before the insert position is an add piece, ends at the end of the add buffer, and has the same placement key (`afterChunk`), extend that piece instead of creating a new one. The piece lookup is done once, at the position one byte before the insert
- **Prototype measurements** (200k lines; conditions in Appendix C):

  | Measurement                                    | 6.0.0   | Prototype                     |
  | ---------------------------------------------- | ------- | ----------------------------- |
  | Sequential typing (dispatch, per char)         | 17.7 µs | 9.4 µs                        |
  | Sequential typing (piece table only, per char) | 8.4 µs  | 1.4 µs                        |
  | Pieces after typing 20,000 chars               | 20,002  | 3                             |
  | Random reads after typing                      | 5.2 µs  | 0.58 µs                       |
  | Undo (per step)                                | 43.7 µs | 21.2 µs                       |
  | Non-adjacent random inserts                    | 31.9 µs | 33.9 µs (**about 6% slower**) |

- **Required before merging**
  1. Fix incremental add-buffer compaction, which no longer reuses already copied spans. `incremental-maintenance.test.ts` "reuses partially copied spans…" fails: the compacted buffer is 150,007 bytes instead of the expected 100,006 (the text itself is correct)
  2. Remove the slowdown on non-adjacent inserts by cutting the cost of the extend check and of rebuilding the lookup result. Keep it within +5% in the 6.0.1 performance tests
  3. Document the new behavior of attention endpoints inside typed text (decided in §5 item 24). The prototype changes the result. In `hello world`, insert `x` at 5 and at 6, create an attention over `[0, 6)`, and insert `x` at 6. On 6.0.0 the range becomes `[0, 7)`, and with the prototype it stays `[0, 6)`
     - The cause is that 6.0.0 has a piece boundary after every keystroke. A point there belongs to the start of the next piece and moves with it. After the merge, the same point lies inside one piece and stays before the inserted text
     - On 6.0.0, text typed at a range's end extends the range when the end is a boundary between two pieces. It stays outside when the end is inside a piece or at the end of the document
     - In randomized comparisons with 6.0.0, 3,446 of 27,401 runs (12.6%) ended with different ranges. Text, selection, and undo count showed no difference in a separate 23,187 runs (Appendix C)
     - Add this comparison to the tests, with the expected result set by the decision
- **Why minor**: actions, events, and the checkpoint format do not change. Only the number of pieces and the piece IDs allocated change. Attention ranges can also change, which is accepted as minor (§5 item 24). Mention in the release notes that `scan.collectPieces` results change

### 6.2.0 (minor) History grouping, a simple bulk-edit helper, a byte limit for history

1. **F3: Group a transaction's history**
   - API: `withTransaction(doc, fn, { groupHistory: true })` and `beginTransaction({ groupHistory: true })`
   - Create one `HistoryEntry` at the first edit and append later edits to its `changes`, a list of positions expressed as anchor pairs
   - Merging on commit does not work. The history limit is applied on every change (`historyPush`), so earlier changes of the same transaction, and the history before it, would be pushed out before the commit
   - Copying the whole `changes` array for every append would make k edits cost O(k²). While a group is open, hold the changes in the existing persistent stack (`PStack`), and turn them into an array when it closes. Do not append to a mutable array: it would be shared with earlier states, so changes would remain after an inner transaction is rolled back, and the history in snapshots taken along the way would change too
   - A group opens at the outermost transaction that asks for `groupHistory`, and closes when that transaction ends. Nested transactions inside an open group join it, whether or not they ask. A transaction that asks for `groupHistory` inside a plain transaction opens its own group. If the outermost transaction alone decided, `applyEdits` inside a plain `withTransaction` would leave one entry per edit and run into F13
   - Keep the open group in the document state. The reducer then needs nothing but the state and the action, and rolling back a transaction restores the group as it was
   - If undo/redo, `APPLY_REMOTE`, or `HISTORY_CLEAR` arrives inside a group, close the group there and put the following edits into a new entry
   - Do not coalesce typing across the start or end of a group. The current check (`canCoalesce`) looks only at the last change of the previous entry, so a character typed right after the last insert of a group would join the group and be undone with it
   - Checkpoint version 2 already allows several changes per entry, so the format does not change
2. **Simple F4: `store.applyEdits(doc, edits)`**
   - No new action. It is a helper that dispatches the existing `INSERT`/`DELETE`/`REPLACE` actions inside a transaction with `groupHistory`, so it can ship in a minor release. It makes one undo entry even when called inside a plain transaction, and joins the group when called inside an open one
   - Every position in `edits` refers to the document before any edit is applied, and edits are passed in ascending order (Appendix A §A.5.2). Applying them front to back would shift later positions after every length-changing edit, so they are dispatched from the last edit backward (in descending order)
   - A column insert becomes one undo entry. Speed stays as in 6.0.0, O(n) with a large constant (about 3 s for 100k rows). Speeding it up is for 7.0.0
3. **F7: Option to disable history**
   - Accept `historyLimit: 0`. It currently throws, so accepting it is an additive change
   - Checkpoint restore currently rejects a `history.limit` below 1, so make it accept 0 as well. The format does not change, but a checkpoint made with `historyLimit: 0` cannot be restored by 6.1.0 or earlier (say so in the release notes)
   - Needed for setups that keep one store per cell and manage history centrally outside reed
4. **Interim fix for F13: a byte limit for history, `historyMaxBytes`**
   - Can be set alongside the entry limit (`historyLimit`). When exceeded, the oldest entries are discarded whole, so a state where only some rows are reverted never occurs. If the newest entry alone exceeds the limit, discard it too. `history-drop` reports what this limit discards
   - The limit is applied on every change, so a group can exceed it before it closes. In that case discard the group and everything older, and record nothing more until the group closes. Without this rule, the remaining edits would start a new entry, and undoing it would revert only the last rows. Apply the same rule when a chunk eviction discards the entry of an open group
   - Hold the value in `HistoryState` next to `limit`. `HISTORY_CLEAR` rebuilds that object from a fixed list of fields, so add the new field there too. Otherwise clearing history silently removes the limit
   - The size is an estimate: the UTF-8 bytes of the text in each change plus a fixed amount per change. Counting only the text would not bound memory. Even a 1-byte insert makes a change object of about 72 B (73 B measured in 6.2.0), so inserting an empty column into 100k rows would count as 0.1 MB when it takes about 7 MB (Appendix C). 6.2.0 counts 72 B per change and another 570 B per entry. An entry with a single 1-byte insert was measured at about 645 B, so counting changes alone would miss most of the memory of ordinary editing
   - With `groupHistory`, a bulk edit becomes one entry and the entry limit stops being a problem, but that one entry holds changes for every row, so memory has no upper bound. This option sets one
   - `historyMaxBytes` is not saved in checkpoints (saving it would change the format). So that a restored store does not lose its limit, let callers pass it again in the options of `createDocumentStoreFromCheckpoint`. It joins the saved fields when 7.0.0 changes the format
5. **Report discarded history**
   - Today `history-drop` fires for evictions, entries that cannot be replayed, `APPLY_REMOTE`, and `HISTORY_CLEAR`, but not when the entry limit (`historyLimit`) discards an entry (confirmed on 6.0.0). Firing it for the entry limit too would add an event for every new entry once the limit is reached, which would be major (§2)
   - So it newly fires only when `historyMaxBytes` is exceeded, and when the entry limit discards an entry grouped with `groupHistory`. Both happen only when a new option is used. Applications can then warn that an operation can no longer be undone
   - Add to the event whether the discarded entry was grouped with `groupHistory`, its size (counted as for `historyMaxBytes`), and why it was discarded
   - It only adds fields, and events that fire only when a new option is used, so it is an additive (minor) change

- **Acceptance**: no difference in the 6.0.1 performance tests when `groupHistory` and `historyMaxBytes` are not used (the only added work should be one flag check)

### 6.3.0 (minor) Declared layout, file-wide coordinates, `chunkSize` deprecation

1. **Full fix for F5: make the declared layout (R1) available in every mode** (details in Appendix A §A.8.1, §A.8.5, §A.8.6)
   - Allow declaring metadata (`byteLength`, `lineCount`) for every chunk at once before the first load. Chunk positions come from prefix sums of `byteLength`
   - When declared, the five validation sites that compute the expected length as `min(chunkSize, totalFileSize − i × chunkSize)` check against the declaration instead
   - Add an explicit option to enable chunked mode, `chunked: true`. Today chunked mode is on only when `content` is empty and `chunkSize > 0`, and both metadata declaration and checkpoint restore reject `chunkSize === 0`, so omitting `chunkSize` would make chunked mode unreachable. `chunkSize` may be omitted only when `chunked: true` is given together with a declaration
   - Keep a chunked-mode flag in the state (`PieceTableState`) too, and replace every place that decides by whether `chunkSize` is 0. Besides declaration and restore, `LOAD_CHUNK(S)` silently does nothing, and `ChunkManager` and `createStreamingDocumentLoader` fail (listed in Appendix A §A.8.5)
   - No field is added to checkpoints; on restore, whether the layout is declared is inferred from the metadata. A store that omits `chunkSize` is saved with `chunkSize: 0`, and restore validation (which today rejects `chunkSize === 0` when chunks exist) is changed to accept it for a declared layout. The format does not change. This format cannot express that a store is in chunked mode before the declaration, so a store that omits `chunkSize` cannot make a checkpoint until it has declared its layout (it fails)
   - 6.2.0 and earlier cannot restore a checkpoint that holds a variable-length layout or `chunkSize: 0` with chunks. They reject it as malformed. Say so in the release notes, as for `historyLimit: 0` in 6.2.0
   - Without a declaration, the existing fixed-size layout keeps working, so this is an additive change
   - The cell-mode-only rules (R2, R4) ship with cell mode in 7.0.0
2. **F6: Add file-wide coordinate APIs**
   - `query.toFileLine(state, residentLine)` returns `{ startLine, endLine, complete } | null`, and `query.toResidentLine(state, fileLine)` returns `{ line, complete } | null`
   - One number is not enough for `toFileLine`. With fixed-size chunks, a resident line can join the start of one file line to the end of a later one across an unloaded gap. For `"aaaa\nbbbb\ncccc\ndddd\n"` in 7-byte chunks with only chunks 0 and 2 loaded, the second resident line is `"bb\n"`. It starts in file line 1 and ends in file line 2 (confirmed on 6.0.0)
   - `complete` is `true` only when the whole file line is known to be resident. Metadata does not say whether an unloaded chunk ends with a line break, so a line that starts at an unloaded gap reports `false`. A line that ends at one reports `false` unless it ends with LF. In cell mode every chunk ends with LF (R2), so `complete` is always `true` and `startLine` equals `endLine`
   - Return `null` when the line does not exist, when an unloaded chunk before it has no known `lineCount`, or, for `toResidentLine`, when no part of the line is resident
   - Use the line index's actual line count for the resident part and `lineCount` for unloaded chunks (the declared value with a declared layout), and convert in O(log n) for `toFileLine` and O(log K × log n) for `toResidentLine`, with K unloaded chunks. This needs a new sum over the unloaded chunks before a given chunk. Today the state holds only a count per chunk (`unloadedLineCountsByChunk`) and one total (`unloadedLineCount`). A tree with subtree sums, built from the counts on first use and then updated by each load and eviction, provides it without changing the state. Prefix sums of the declared `lineCount` alone drift once rows are inserted or deleted after loading (Appendix A §A.8.2)
3. **Deprecate `chunkSize`**
   - Mark the option `@deprecated` so editors and linters show it, and name the removal in the release notes and README. Behavior does not change
   - Also warn through the store's `logger` when `chunkSize` is passed. A store without a `logger` gives no such warning, as documented today, so the logger cannot be the only notice
   - Reading a file of unknown size without a declaration still needs `chunkSize` in 6.3.0. In 7.0.0, `chunked: true` alone is enough (Appendix A §A.8.9). Say so in the `@deprecated` text and the warning
   - `getValueStream` has an unrelated argument also named `chunkSize` (the output buffer size). Add a new name, `bufferSize`, and mark the old one `@deprecated`. The function takes only a piece table and has no logger, so it cannot warn at run time
4. **Add the byte budget (R5)**
   - Once chunk lengths vary, "`maxLoadedChunks` × `chunkSize`" no longer bounds worst-case memory. Add a resident-byte limit, `maxLoadedBytes`, to the `ChunkManager` options
   - The reducer picks which chunks to evict, weighing the effect on history (`EVICT_CHUNKS`). That action takes only the number of chunks to keep (`maxLoaded`), so add the number of bytes to keep (`maxLoadedBytes`) as an optional field. It evicts until every limit given is met. Count each loaded chunk at the length it was loaded with. Typed text does not count, because eviction cannot free it, and counting it would discard history without getting under the limit. Adding an optional field to an existing action is treated as minor

- **Acceptance**: no difference in the 6.0.1 performance tests for stores that declare no metadata, and no difference in loading and eviction for fixed-size stores after adding the declared-layout validation branches

### 7.0.0 (major) Cell mode, logical history, `chunkSize` removal

Implement the spec in Appendix A. Cell mode is a new feature and does not change the behavior of stores without `table`. But logical history and the checkpoint shape change ship in the same release, so the release as a whole is major.

#### Cell mode in 7.0.0 (Appendix A)

- **The table feature is opt-in** (details in Appendix A §A.1.1)
  - Disabled by default. Cell editing is available only on stores created with the `table` option
  - On stores without `table`, apart from the other 7.0.0 changes, state, events, and the dispatch path are all unchanged from 6.3.0
  - Read functions (`query` and `rendering`) are pure functions of the state. They work without the store option and cost nothing unless called
- **The canonical form is mandatory** (details in Appendix A §A.2, §A.5.4)
  - The delimiter is US (0x1F), the escape character is DLE (0x10), and LF is the only line terminator. Every row, including the last, ends with LF. Every row has the same column count C
  - CSV and TSV are converted to the canonical form with `planRowAlignedChunks` before loading, and converted back with `exportTable` when written out. reed itself does not interpret quotes
  - Canonical-form enforcement is always on; there is no option to disable it. Ordinary text edits are limited to the inside of one cell, and only `doc.table.*` changes the row and column structure
  - Loaded text is, by default, checked row by row when the cell index is built (`validateOnLoad: "lazy"`). For untrusted input, `"eager"` validates everything up front
  - Why start strict: relaxing constraints later is minor, while tightening them is major (§2)
- **Additions**
  - Store option: `table?: TableConfig` (`validateOnLoad`, `collaboration`)
  - Reads: `query.getRowCount`, `getColumnCount`, `getCellCount`, `getCellRange`, `findCellAtPosition`, `getCellText`, `rendering.getVisibleCells`. For converting between row/column references and numbers: `query.getRowRef`, `getRowRefAtFileRow`, `getColumnRef`, `findRow`, `findColumn`, `getOperationTargets`
  - Writes: `doc.table.setCell`, `insertColumn`, `deleteColumn`, `insertRow`, `insertRows`, `deleteRow`, `pasteCells`. These exist only on stores created with `table`
  - Notification: the `table-change` event, which reports every edit, ordinary typing included, in terms of rows, columns, and cells. It also shows changes in the column count. It fires in stores with events (`createDocumentStoreWithEvents`) created with `table`
  - Collaboration: `doc.table.applyRemote`, which takes remote operations. It is available only in stores with events whose `table` option sets `collaboration: true` (Appendix A §A.11.8)
  - Canonical form: constants `CELL_DELIMITER` and `CELL_ESCAPE`, plus encode and decode functions
  - Conversion: `planRowAlignedChunks` (row-aligned chunk planning and normalization), `exportTable` (writing CSV or TSV; unloaded chunks are read through a loader passed to it)
- **Chunk loading in cell mode (row-aligned chunks)** (details in Appendix A §A.8)
  - R1: use the 6.3.0 declared layout (mandatory in cell mode)
  - R2: every chunk ends at a line terminator (LF), including the last
  - R3: a line longer than the target size gets a chunk of its own. `chunkSize` is gone in 7.0.0, so there is no limit check. The largest chunk size before loading is known up front as the largest `byteLength` in the metadata; growth from `insertColumn` applied on load is counted by `maxLoadedBytes`, and growth from edits is not
  - R4: while a row spans a chunk boundary, eviction of those chunks is refused (the fix for F10)
  - Resident rows are always complete
  - Text or rows inserted at a gap left by an unloaded chunk stay with the row that follows. reed currently keeps them with the text before the gap, so loading the missing chunk moves the typed text into another row (Appendix A §A.8.10)
- **Column operations on unloaded chunks are applied on load** (details in Appendix A §A.11.6)
  - `insertColumn` / `deleteColumn` are recorded as "operations to apply on load" for unloaded chunks. Resident chunks that have never been edited get them by rebuilding the chunk (and stay evictable); other resident chunks get them as text edits
  - The reducer applies recorded operations inside `LOAD_CHUNK`. It checks the length of the given bytes against the declared `byteLength` and then applies a transform combining the recorded operations in a single pass. Loaders only pass canonical bytes
  - Row and column operations have IDs, and undo cancels the operation with that ID
  - The values of deleted rows and columns are kept with the document rather than in history: values from the original file are attached to the chunk, and edited values go into the document state. History for a row or column operation is just an ID, and loading chunks never grows it
- **Design that keeps existing paths fast** (verified by measurement)
  - The cell index lives in a `WeakMap<LineIndexNode, …>` outside `DocumentState`. Without the cell feature, the existing code paths are completely unchanged
  - Rejected alternative: adding a `cells` field to line nodes. Even unused, it made loading 8–13% slower, full reconciliation 5–8% slower, and the heap 8% larger (8 bytes per line). Frozen line nodes also cannot have a cache filled in later
  - Cost when enabled: rendering 40 rows × 20 columns adds about 40 µs per frame (31 µs → 71 µs, scanning without a cache). Canonical-form enforcement makes sequential typing about 6% slower per character (20.5 µs → 21.7 µs)
- **Limitation**: attention is not used for per-cell references (such as formulas), because it does not scale to tens of thousands and replacing a value collapses the reference (F11). References use the row and column references that never change (`RowRef`, `ColumnRef`; Appendix A §A.10)

#### Breaking changes in 7.0.0

| Change                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Why it is breaking                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Logical history for `doc.table.*` operations | Record row and column inserts/deletes and cell replacements (`setCell`, `pasteCells`) in history as operations on rows, columns, and cells rather than byte changes (Appendix A §A.11). Rows and columns are both named by references that never change. An entry for a row or column operation only holds the operation's ID; deleted values are kept with the document. It holds no byte positions, so it never pins every chunk (resolving F13). At undo/redo time, an `APPLY_EDITS` is built from the current state and applied. Operations recorded for unloaded chunks are reverted by the same entry | Adds a new kind of history entry and changes the history shape saved in checkpoints |
| Saving the record of row/column operations   | Save the record of column operations (IDs and whether each is canceled), the original column count, each chunk's column lengths, the row table, and the values of deleted rows and columns in checkpoints (Appendix A §A.11.6)                                                                                                                                                                                                                                                                                                                                                                              | The checkpoint format changes                                                       |
| `APPLY_EDITS` action                         | Apply k sorted edits in one pass over the piece tree, using the existing `joinTrees` plus splitting, in O(k log(m/k + 1)) (m = number of pieces). In the line index, update line lengths and treat line start offsets as lazy. One history entry and one `content-change` whose `affectedRanges` holds k ranges                                                                                                                                                                                                                                                                                             | Adds to the action union and changes the number of events per dispatch              |
| Collaborative `doc.table.*` operations       | Send operations in logical form and `transform` concurrent operations against each other. Rows and columns are named by references that never change, and undo of a row or column operation is sent as a cancellation that names the operation's ID (Appendix A §A.11.8). Remote changes keep logical entries and clear only text entries (today the whole stack is cleared). For `doc.table.*` operations, F8 (`APPLY_REMOTE` clears history) goes away                                                                                                                                                    | Changes what `APPLY_REMOTE` can carry and what history survives it                  |
| An action for table operations               | Dispatch every `doc.table.*` operation through one dedicated action (`APPLY_TABLE_CHANGES`). The record, the row table, the text, and history must change in a single dispatch; a combination of existing actions would expose intermediate states. Remote operations are applied with the same action and marked with `remote`. `dispatchValidated` can handle it too                                                                                                                                                                                                                                      | Adds to the action union, and `table-change` adds to the event union                |
| Reimplement `store.applyEdits`               | Change the 6.2.0 helper to dispatch one `APPLY_EDITS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Changes the number and kind of events emitted                                       |
| Remove `chunkSize`                           | Remove `chunkSize` from the options; chunk geometry comes only from declared metadata (Appendix A §A.8.9). Chunked mode is enabled only by `chunked: true`, added in 6.3.0. Every validation that assumes fixed-size chunks goes away, and F5 disappears along with the mechanism. Outside cell mode, declaring stays optional, and files of unknown size can still be read                                                                                                                                                                                                                                 | An option disappears, and the way to enable chunked mode changes                    |
| Make `ChunkMetadata.lineCount` optional      | Allow metadata whose line count is unknown. Provide a helper, `planFixedChunks(totalFileSize, size)`, that builds fixed-size metadata holding only `byteLength`. Cell mode requires `lineCount`, because file-wide row numbers depend on it (Appendix A §A.8.1)                                                                                                                                                                                                                                                                                                                                             | The type of metadata read from state changes (`lineCount` may be `undefined`)       |
| Change the checkpoint format                 | Stop saving `chunkSize`, and explicitly save whether the store is in chunked mode, and `historyMaxBytes`. Whether the layout is declared follows from the metadata and is not saved. Old checkpoints are converted by building fixed-size metadata from `chunkSize` and `totalFileSize`. The lower bound for selection positions comes from prefix sums. A checkpoint holding recorded row or column operations or logical entries can be restored only into a store with `table` (Appendix A §A.1.1)                                                                                                       | The checkpoint format changes                                                       |
| Remove `chunkSize` from `getValueStream`     | Only `bufferSize`, added in 6.3.0, is accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The argument name changes                                                           |

- **Target**: bring a column insert into 100k rows from 3.3 s down to tens of milliseconds (unverified; the gain comes from removing the near per-edit constant). The lower bound is Ω(n), which row-major text cannot avoid
- **Approach**: the release is large, so try it in stages through 7.0.0 prereleases (alpha, beta)
- **Acceptance**: measure these configurations with the 6.0.1 performance tests
  1. No `table`: within the threshold (+5%) of 6.3.0
  2. `table` with `validateOnLoad: "lazy"`: no difference in loading. Measure the added typing cost (about +6% in the prototype) and state it in the release notes
  3. `table` with `validateOnLoad: "eager"`: measure the added load cost (about +46% with a naive implementation) and state it in the release notes
  4. Measure the load time of chunks with column operations to apply on load, and state it in the release notes. Also measure the time the first column operation takes to count the column lengths of the chunks already loaded
  5. Measure the added cost of sustained typing when a `table-change` handler is registered, and state it in the release notes
- **Results** (7.0.0 against the internal 6.3.0 build, on one machine, 20 columns)
  1. No workload of `bench/compare` was `SLOWER` once `scanLines` had a function of its own. Before that, loading 10,000 lines was 1.5 times slower, because V8 kept replacing the code of the loop. The runs were not pinned to a core, so the intervals of some workloads are wider than 5%
  2. Lazy: loading a chunk of 72 KB takes 14% to 22% longer (0.05 to 0.1 ms), so the target of no difference is missed. The row count that rule R2 needs is the main part. Typing costs about 20% more (2 to 3 µs a character), with wide variation between runs
  3. Eager: loading takes 42% to 59% longer
  4. Loading a chunk with column operations to apply takes 63% to 85% longer. The first column operation costs the same as later ones (65 ms with 40,000 rows loaded)
  5. A `table-change` handler adds about 8 to 9 µs a character
  - Inserting a column into 100,000 rows takes about 0.5 s. That is faster than the 3.3 s above, but the target of tens of milliseconds is missed
- Write the breaking-changes guide `docs/breaking-changes/7.0.0.md`

### After 7.0.0 (outside reed): the reference layer

Features that reference many cells, such as formulas, are built outside reed, in a separate package or the app (Appendix A §A.10). The APIs they need are all in 7.0.0, so no new reed release is needed for the reference layer.

- **Used from reed**: the functions that convert between references and numbers (such as `query.findRow`), the `table-change` event, and `formatCell` of `exportTable`
- **Built in the reference layer**: the dependency graph and its reverse lookup. Parsing formulas and recalculating stay in the app
- **Not adopted**: `idColumn`, which puts row and column IDs into the text, had been planned as 7.1.0. `RowRef` and `ColumnRef` in 7.0.0 cover it, so it is left out (reasons in Appendix A §A.10.4)
- **Checked**: a reference layer using only these APIs was tried on a model. Both in one document and between three documents and a server, there were 0 failures in 6,000 runs each (Appendix A §A.10.5)

## 4. Dependencies

```
6.0.1 perf tests, line-node invariant, interim F5 fix
  ├──> 6.1.0 piece-tree optimization ─────────────────────────────┐
  ├──> 6.2.0 groupHistory, applyEdits (simple), historyMaxBytes ───┤
  └──> 6.3.0 declared layout (R1), file-wide coordinates,          │
             chunkSize deprecation, maxLoadedBytes ────────────────┤
                                                                   v
       7.0.0 cell mode (canonical form, cell index, row-aligned chunks R2–R4),
             logical history, column operations applied on load, APPLY_EDITS, chunkSize removal
                                                                   │
                                                                   v
       Reference layer (outside reed; uses only the 7.0.0 reference APIs)
```

- Why cell mode ships in 7.0.0: as explained at the top of §3, column operations applied on load only work together with logical history and a checkpoint shape change (both major), and the final behavior should ship from the start
- Why 6.1.0 comes before 7.0.0: the `APPLY_EDITS` pass depends on the shape of pieces, so designing it after the piece-extension behavior is settled avoids rework
- Why 6.2.0 comes before 7.0.0: `groupHistory` is what turns several `doc.table.*` operations, or operations mixed with typing, into one undo. `pasteCells` uses the same mechanism. `historyMaxBytes` should also be usable before cell mode exists
- Why 6.3.0 comes before 7.0.0: cell mode's R1 uses the 6.3.0 declared layout as is. It also gives users a deprecation period to migrate before `chunkSize` is removed in 7.0.0
- Why the reference layer lives outside reed: formula syntax and recalculation policy differ between apps. All reed has to do is name rows and columns by references that never change and report changes, and 7.0.0 adds both for history and collaboration (Appendix A §A.10)

## 5. Risks and open questions

1. After the compaction fix in 6.1.0, can the slowdown on non-adjacent inserts (about 6%) be brought within +5%?
2. The `WeakMap` approach in 7.0.0 relies on the line-node invariant. Randomized runs on 6.0.0 found 0 violations (item 2 of 6.0.1). What remains unchecked is the chunk rebuild added in 7.0.0. If the invariant does not hold there, switch to caching the line length and a content hash and checking them on lookup
3. ~~Can 7.0.0's `APPLY_EDITS` correctly handle, within a single pass, edits that span chunk boundaries and must be recorded per placement key (the 5.0.0 rule)?~~ → Yes, when no two edits touch. The result matches separate edits in random tests over loaded and unloaded chunks. Batches that touch, that change line breaks, or that run with attention are applied one by one
4. ~~Whether the normalization (such as interpreting CSV quotes) belongs in reed itself or in a separate package~~ → Decided: in reed, so it always matches the canonical form
5. Collaborative undo of ordinary typing (text edits inside cells) (F8) is out of scope for this roadmap. Undo of `doc.table.*` operations (row/column operations, `setCell`, `pasteCells`) survives remote changes starting in 7.0.0 (Appendix A §A.11.8). In an app that commits each cell edit with `setCell`, every committed edit can be undone
6. R1 requires scanning the whole file once before the first load. For 14.8 MB this took 26 ms for planning and about 90 ms including normalization (Appendix A §A.2.4), but the time to first display for GB-scale files is not measured
7. Whether the checkpoint-restore check that infers fixed vs. declared layout from the metadata has gaps
8. ~~Whether to allow R3 (a line longer than `chunkSize`)~~ → Decided: cell mode ships in 7.0.0, which removes `chunkSize`, so there is no limit check. A line longer than the target size gets a chunk of its own (Appendix A §A.8.1)
9. ~~How to resolve references to rows that are not loaded yet~~ → Decided: `RowRef` holds the chunk number and the row number within it, so a row can be identified before it is loaded. `query.findRow` returns deleted rows and rows not loaded as different results (Appendix A §A.4, §A.10)
10. Whether the `validateOnLoad: "eager"` load cost (+46% with a naive implementation) can be reduced by folding the check into the scan that builds the line index (Appendix A §A.12, item 9)
11. ~~With a mandatory canonical form, a plain TSV cannot be opened directly in cell mode. Whether users accept the conversion step~~ → Decided: accepted
12. ~~Whether to generalize the ID-to-position index~~ → Decided: no. References and numbers are converted with the row table (Appendix A §A.11.6), and the piece table's index is left alone (Appendix A §A.10.6)
13. Whether to improve the attention migration cost (F11) in reed itself. It would also speed up cursor and comment anchors outside cell mode, but it changes attention internals, so it is verified as an item separate from the cell features (Appendix A §A.12, item 12)
14. ~~Consistency when logical history and text history are mixed in one undo stack~~ → Decided: kept by five rules and pinned by randomized tests. 20,000 randomized runs on a model gave 0 failures (Appendix A §A.11.7, Appendix C)
15. ~~Scope of `transform` between concurrent row/column operations~~ → Decided: rows and columns are both named by references that never change, so only inserts at the same position and edits to the same cell need transforming. Moving and merging are out of scope. A central server orders operations, so only TP1 is required. Convergence was checked on a model (Appendix A §A.11.8)
16. Removing `chunkSize` also makes users outside cell mode whose loaders simply read fixed-size ranges change their options. Declaring is optional, so switching to `chunked: true` works, but without a declaration there is no length validation and no file-wide line numbers. Whether `planFixedChunks` and the deprecation period starting in 6.3.0 lower the migration burden enough
17. Whether the 7.0.0 checkpoint conversion handles every old checkpoint (those whose geometry is described only by `chunkSize` and `totalFileSize`)
18. 7.0.0 gathers cell mode, logical history, column operations applied on load, and the removal of `chunkSize`, which lengthens the time to release. Try it in stages through prereleases (alpha, beta) and settle the 6.x groundwork (6.1.0–6.3.0) first
19. ~~Cost when many column operations to apply on load accumulate~~ → Measured: building the column map from 1,000 operations takes at most 0.2 ms, and applying it to a 64 KB chunk takes 0.3–0.5 ms, including summing column lengths and extracting deleted values. No automatic folding process is added (Appendix A §A.11.6)
20. Convergence of `transform` for concurrent operations (TP1) has been checked on a model: 0 failures in 6,000 runs between three documents and a server (Appendix A §A.11.8, Appendix C). Operations not in the model (moving the selection when a chunk is rebuilt) and the implementation in reed itself are to be checked with the same tests before the 7.0.0 prereleases
21. Whether the column lengths kept per chunk (column count × 4 B; 4 KB per 64 KB chunk at 1,000 columns) become a problem for very wide tables
22. When, in collaboration, the edited values of deleted rows and columns may be discarded. Until then, deleting rows or columns leaves state proportional to the edited cells (Appendix A §A.12, item 23)
23. In collaboration, every participant has to load and keep every chunk that anyone has edited (Appendix A §A.11.8). When edits are spread over the whole document, `maxLoadedBytes` cannot be honored
24. **Decided: option A, as a minor change.** How attention endpoints inside typed text behave once pieces are extended (6.1.0, item 3 under "Required before merging")
    - Option A (chosen): accept the new results and describe them in `spec/10-attention.md`. The documented rule for points when a piece splits (§5.1 of that spec) does not change. As today, the result depends on where piece boundaries fall, and there are fewer of them. The change to observable ranges ships in a minor release and goes in the release notes
    - Option B: define a rule that does not depend on pieces, for example that text typed at the end of a range always stays outside. This changes more existing results than A and is likely major
    - Option C: keep the 6.0.0 results exactly. Refusing to extend a piece at an attention point is not enough, because the attention can be created after the typed text was merged. It would mean remembering every keystroke boundary, which gives up much of the gain
25. **Decided: yes, to a minor release after 7.0.0.** Whether to move collaboration out of 7.0.0. Wherever this plan places `applyRemote`, `transform`, and `collaboration: true` in 7.0.0, read that later release
    - It is an opt-in setting with its own functions, so adding it later is minor under §2. It carries the open items 22 and 23 above and item 25 of §A.12
    - 7.0.0 would still ship what cannot be added later without a format change: operation IDs, row and column references, deletion marks that are never discarded, and a `table-change` event whose shape already fits collaboration
    - Values that a store with `collaboration: false` has already discarded cannot be recovered, so a document would have to start with the setting on
    - The cost of splitting is that F8 stays open for `doc.table.*` operations until the later release

## 6. Fit with the existing architecture (pros/cons)

How well each reed 6.0.0 component fits cell mode with a mandatory canonical form. Measurements are in Appendix C.

| Component                                   | Fits well (pros)                                                                                                                                                       | Fits poorly (cons)                                                                                                                                                                            |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Piece tree (immutable, path copying)        | Edits inside a cell are small O(log m) edits. Snapshots are O(1). Control characters need no special handling (verified with US and NUL)                               | Sequential typing adds a piece per keystroke (F2; addressed in 6.1.0). Bulk edits such as column inserts carry a large per-edit cost (3.3 s for 100k rows, F4)                                |
| Line index (lazy)                           | One line is one row, so row access is O(log n). About 40 B per row (about 40 MB for 1M rows). Lazy line start offsets suit bulk edits that only change line lengths    | A lone CR is a line break, so CR must be escaped (F12). Reconciliation recreates the nodes of rows below an edit, so cell-index cache entries miss (+40 µs for a viewport)                    |
| Chunks + anchors (`afterChunk`, `position`) | Placement and history are based on chunk indices, so supporting variable-length chunks only touches validation. F1 is fixed, with 0 failures in 10,000 randomized runs | Five validation sites assume fixed-size chunks (removed along with `chunkSize` in 7.0.0). R4 must be added as a new rule. Edited ranges stay pinned and resident while history refers to them |
| History                                     | Undo/redo only applies inverses of validated edits, so no revalidation is needed. History can be saved in checkpoints                                                  | Edits cannot be grouped (F3). History cannot be disabled (F7). `APPLY_REMOTE` clears it (F8)                                                                                                  |
| `batch` and events                          | The 6.0.0 event origin distinguishes edits from `doc.table.*` from ordinary edits. `affectedRanges` is available                                                       | `batch` does not group history. Column operations emit one event per action (until `APPLY_EDITS` in 7.0.0)                                                                                    |
| Attention                                   | A small number of stable references (such as selections) survive edits                                                                                                 | Attaching it to tens of thousands of cells makes edits 5× slower (F11). Per-cell references need row and column IDs in a separate layer                                                       |
| Checkpoints                                 | The canonical form round-trips without format changes (verified with US and NUL)                                                                                       | Restore validation assumes fixed-size chunks. The `table` option is not saved                                                                                                                 |
| Dispatch and reducer                        | The reducer is pure and wrapped by the store. Validation inside the store leaves stores not in cell mode unaffected                                                    | There is no hook (middleware) for validation before dispatch. Calling the reducer directly bypasses validation                                                                                |
| Rendering (`getVisibleLines`)               | Works while offsets are still lazy. Values without escapes can be shown as is                                                                                          | Column coordinates are UTF-16 character counts. Control characters are visible in the raw text. `getVisibleCells` is needed                                                                   |
| Coordinate systems (UTF-8 bytes and UTF-16) | US and DLE are one byte, so byte and character counts match                                                                                                            | In-cell offsets must be handled in both bytes and UTF-16                                                                                                                                      |

Main strengths:

1. **The canonical form matches the "text is the source of truth, indexes are derived" design**: cell boundaries come from a stateless scan of one line, which fits a lazy cell index kept outside the state
2. **Anchors based on chunk indices**: row-aligned chunks (R1–R4) can be added while reusing the mechanisms for history, attention, and consistency across chunk loads almost as is. Only two things change: which side an insert at a gap stays with (Appendix A §A.8.10), and the base for positions when there are logical operations (Appendix A §A.11.7)
3. **Immutable data and a pure reducer**: undo/redo is safe because it only applies inverses of validated edits, and snapshots make it easy to move work to a worker

Main weaknesses and how this roadmap handles them:

1. **Bulk structural changes**: column inserts/deletes become n independent edits, with one history entry and one event each. Exceeding the history limit makes both that operation and earlier edits impossible to undo (F13) → 6.2.0 (simple P1 and P2, `historyMaxBytes`), 7.0.0 (`APPLY_EDITS`, logical history, column operations applied on load)
2. **Large numbers of references**: per-cell attention makes edits 5× slower at 40,000 → 7.0.0 states this as a limitation. A reference layer that uses the unchanging row and column references lives outside reed (Appendix A §A.10)
3. **Reconciliation, caching, and pinned chunks**: edits above a row make its cache entry miss, and edited ranges stay pinned in memory → accepted as the price of correctness. For large sheets, budget memory with R5 (byte limit)

---

## Appendix A: Cell index spec draft

> Status: proposal (not implemented)
> Target: `@kozmof/reed` 6.0.0 (commit `d3a4547`) and later
> Related existing specs: spec/01-core-architecture.md, spec/03-loading-and-history.md, spec/10-attention.md (all in the reed repository)

### A.1. Purpose and principles

Add cell-level read and edit APIs for editing delimiter-separated tables (CSV or TSV) as a grid.

The existing principles carry over unchanged.

- The piece-table text is the only source of truth. Cell structure is derived data, like the line index.
- Cell operations split into ordinary typing (text edits inside cells) and `doc.table.*` operations. Ordinary typing stays a text edit, so undo/redo, chunk-aware history positions, attention, checkpoints, and `APPLY_REMOTE` work for it without extra support. `doc.table.*` operations (`setCell`, `pasteCells`, row and column inserts and deletes) are applied as text edits but recorded in history as logical entries and transformed in collaboration (§A.11).
- Costs are deferred, as in the existing line index. Edits only invalidate; the index is built when it is read.

In addition, cell mode accepts only text in the **canonical form** (§A.2). CSV and TSV are converted to the canonical form before loading (§A.2.4) and converted back when written out.

| Layer          | Responsibility                    | Part of the state?             |
| -------------- | --------------------------------- | ------------------------------ |
| Piece tree     | content                           | Yes (source of truth)          |
| Line index     | lines (= records)                 | Yes (derived)                  |
| **Cell index** | **cell boundaries within a line** | **No (cache of derived data)** |
| Attention      | references                        | Yes                            |

Out of scope:

- Formulas, computed values, formatting, column widths and types
- Preserving the original file byte for byte (quoting style, line endings, and so on). Open such files as plain text, without cell mode
- The reference layer (dependency graph) and recalculation. They live outside reed (§A.10)

#### A.1.1 Enabling the feature (opt-in)

The table feature is disabled by default. Users choose whether to use it through a store option. Because the format is fixed (§A.2), the option only holds when loaded text is validated and whether the store is used for collaboration.

```ts
interface TableConfig {
  /** When to validate that loaded text is in the canonical form (default "lazy") */
  readonly validateOnLoad?: "lazy" | "eager";
  /** Whether the store is used for collaboration (default false) */
  readonly collaboration?: boolean;
}

const doc = store.createDocumentStore({
  content, // text in the canonical form (§A.2)
  table: { validateOnLoad: "lazy" }, // omit to keep the table feature disabled
});

doc.table.setCell(3, 2, "value"); // doc.table exists only on stores created with `table`
```

| Configuration                          | Cell reads (`query` / `rendering`)                   | Cell edits (`doc.table.*`)        | Canonical-form enforcement (§A.5.4)                                                                         | Impact on existing paths                                                       |
| -------------------------------------- | ---------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| No `table` (default)                   | Available (meaningful only if the text is canonical) | None (`doc.table` is `undefined`) | None                                                                                                        | None                                                                           |
| `table` with `validateOnLoad: "lazy"`  | Available                                            | Available                         | Edits and `APPLY_REMOTE` are always checked. Loaded text is checked row by row when the cell index is built | Load: none. Typing: about +6% per character                                    |
| `table` with `validateOnLoad: "eager"` | Available                                            | Available                         | As above, plus a full check on load                                                                         | Load: about +46% with a naive implementation (§A.12 item 9). Typing: about +6% |

Principles:

- **Types**: overloads of the four functions that create a store (`createDocumentStore`, `createDocumentStoreWithEvents`, and the `FromCheckpoint` version of each) include `table: TableApi` in the return type only when `table` is given. Using `doc.table` on a store without it is a type error. From JavaScript, it is `undefined`
- **Events**: like other events, `table-change` fires only in the two kinds of store with events (`createDocumentStoreWithEvents` and its `FromCheckpoint` version). In collaboration, an app receives its own operations through this event and sends them, so `collaboration: true` is accepted only by those two and rejected at configuration time by the others
- **Where the option lives**: the `table` option is runtime store configuration and is not stored in `DocumentState` or `metadata`. Instead, the state of a store with `table` always holds a **table record**, even when no operation has been made. It contains the original column count, the record of row and column operations and the row table (§A.11.6), the sequence number of local operations (§A.11.8), and the value of `collaboration`. Logical history (§A.11) is added to the state too. The value of `collaboration` and the sequence number are not saved in checkpoints; they are set again from the options given on restore. In a store without `table`, neither the state shape nor the checkpoint contents change
- **How the reducer decides**: which side an insert at a gap stays with (§A.8.10), R2 and R4 (§A.8.1), pinning chunks (rule 5 in §A.11.7), and discarding values (§A.11.6) are decided inside the reducer. The exposed `store.unsafe.documentReducer(state, action)` receives only the state and the action. So the reducer decides whether it is in cell mode by whether the state holds a table record. It does not rely on the option or on anything registered at runtime
- **Why reads are decoupled from the option**: `query` and `rendering` functions are pure functions of the state (a snapshot), usable where there is no store (workers, tests). No cell-index cache is created unless they are called, so this is also part of the opt-in
- **Why `"lazy"` is the default**: canonical text is normally produced by the `planRowAlignedChunks` normalization (§A.2.4), so checking everything on every load would check twice. Use `"eager"` only for untrusted input
- **`collaboration`**: only stores with `true` can use `doc.table.applyRemote`. They do not accept `APPLY_REMOTE` (§A.11.8). In stores with `false`, no other participant can cancel an operation, so the values of rows and columns that can no longer be undone or redone can be discarded (§A.11.6)
- **Switching on or off**: there is no API to toggle `table` at runtime. To switch, recreate the store from a checkpoint (§A.7). A checkpoint with at least one recorded row or column operation, or with logical entries, cannot be restored into a store without `table` (restore fails), because the recorded operations could not be interpreted and unloaded chunks would load with their original columns. A checkpoint with neither is restored with its table record removed. To turn the feature off, reopen a file written by `exportTable`
- **Default**: changing the default away from "disabled" is a breaking (major) change (main text §2)
- **Incompatible combination**: `normalizeInsertedLineEndings: true` cannot be combined with cell mode and is rejected at configuration time (§A.5.4)

### A.2. Canonical form

#### A.2.1 Definitions

- **Row**: one line of the line index is one row (one record). LF (0x0A) is the only line terminator. Every row, including the last, ends with LF.
- **Trailing empty line**: reed's line index also counts an empty line after the final LF of the text (`"a\nb\n"` has three lines). That empty line is not a row in cell mode. Empty text is canonical with zero rows. Use `query.getRowCount` for the number of rows (§A.4).
- **Cell**: each segment of a line's content (excluding the LF) split at the delimiter byte US (0x1F).
- **Encoding**: valid UTF-8 only. With invalid bytes, history that holds values as strings (§A.11.3) cannot restore the original bytes. On 6.0.0, writing back a value containing one invalid byte from a string changed the document's length from 6 to 8 bytes. When the length changes, undo of earlier typing hits the wrong position too.
- **Column count**: every row has the same number of cells, C. Text being opened has C ≥ 1. C = 0 can occur only as the result of concurrent column deletes in collaboration (§A.11.6). C is not stored in the configuration. It is the original column count (the declared count in chunked mode; otherwise the count taken from the first row when the text is opened) with the record of column operations applied (§A.4). When `insertColumn` changes C, undo restores it naturally.
- An empty line is allowed only when C = 1 (one empty cell) or C = 0 (every row is empty).
- **Why the last row also ends with LF**: if the last row had no LF, `deleteRow` on the last row would have to delete the previous row's LF. If that LF sat at a chunk boundary, a row would span the neighboring chunk (R4 in §A.8.3). When every row owns its LF, `deleteRow` always removes just "the row and its LF".

#### A.2.2 Encoding

Cell values are encoded before they become text. The escape character is DLE (0x10).

| Character in the value | Representation in the text |
| ---------------------- | -------------------------- |
| LF (0x0A)              | DLE + `n`                  |
| CR (0x0D)              | DLE + `r`                  |
| US (0x1F)              | DLE + `s`                  |
| DLE (0x10)             | DLE + DLE                  |

- All other characters (including tab, comma, backslash, quotes, and NUL) are stored as is. Ordinary values are unchanged by encoding.
- A lone surrogate cannot be represented in UTF-8, so replace it with U+FFFD before writing. reed also replaces it when it puts text into the document, so history and `table-change` use the replaced value too. If the value before replacement were kept, undo would treat the cell as one whose value has changed (§A.11.7) and could not revert it.
- A U+FEFF at the start of a value is kept as part of the value. Decode with `contentDecoder` (`ignoreBOM: true`), which does not strip it.
- Export the constants `CELL_DELIMITER = "\u001f"` and `CELL_ESCAPE = "\u0010"`.

#### A.2.3 Why this format

1. **Cell boundaries come from a stateless byte scan of one line.** US and DLE never appear inside a UTF-8 multibyte character (continuation bytes are 0x80 or above).
2. **Even when only one chunk is loaded, the cell boundaries of its lines do not depend on earlier chunks.**
3. **Escaping is almost never needed.** Real data rarely contains US or DLE, so ordinary values match their text representation, and cursor positions within a cell need almost no conversion.
4. **Ordinary edits rarely break boundaries.** US cannot be typed on a keyboard, and pasted tabs and commas are just characters.
5. **Why CR is escaped**: reed treats a lone CR as a line break (verified on 6.0.0; U+2028, NEL, and VT are not line breaks). A raw CR in a value would split the row.
6. **Why US rather than NUL (0x00)**: both work the same in reed (edits, row splitting, rendering, checkpoint round trips, and undo verified). But NUL is treated as a C-string terminator and can be truncated by clipboards and native integrations, and tools such as grep and git treat files containing NUL as binary. US is a control character defined for separating fields, so these problems are unlikely.

#### A.2.4 Normalization before loading, and export

```ts
const plan = await planRowAlignedChunks(source, targetChunkSize, { from: "csv" }); // "csv" | "tsv" | "canonical"
// plan.metadata  : chunk metadata satisfying R1–R3 (normalized byte lengths and line counts)
// plan.columns   : column count C (the largest cell count of any row)
// plan.transform : (chunkIndex, bytes) => canonical bytes
// plan.sourceRanges : where each chunk sits in the original file (start and end bytes)
// plan.invalidSequences : number of invalid UTF-8 sequences replaced with U+FFFD
// plan.unclosedQuote : whether the file ends inside quotes
// plan.totalFileSize : bytes in all the converted chunks together
```

- One pass over the file plans row-aligned chunks (§A.8), computes the column count, and computes normalized byte lengths.
- The conversion unquotes CSV, escapes LF, CR, US, and DLE inside values, turns CRLF and lone CR line terminators into LF, adds an LF to a last row that lacks one, and pads rows with fewer than C cells with empty cells. It removes a BOM at the start of the file (Excel adds one to CSV) and replaces invalid UTF-8 sequences with U+FFFD.
- TSV uses the same quoting as CSV, as Excel writes it. Without quotes, `exportTable` could not write a value that holds a tab or a line break. `"canonical"` text is checked and never repaired.
- The target size counts converted bytes before padding, because the column count is known only at the end of the file.
- The input is UTF-8. The app converts files in other encodings, such as Shift_JIS, to UTF-8 before passing them in. If `plan.invalidSequences` is not 0, the encoding may be wrong, so the app can warn before opening the file.
- With row-aligned chunks and C known, the conversion is self-contained per chunk. No normalized copy of the whole file is needed; each chunk can be converted when `loadChunk` is called.
- **Three length layers**: do not confuse these.
  1. Positions in the original file (CSV or TSV): held only by the loader and `plan`, never passed to reed. The loader reads the range in `plan.sourceRanges` from the original file and passes it to `plan.transform`.
  2. The declared `byteLength`: the length of the canonical bytes returned by `plan.transform` (the values in `plan.metadata`). R1's `totalFileSize` is their sum, not the size of the original file. Chunk positions (`fileOffset` in §A.8.2) come from prefix sums of this length. These are also the bytes the loader passes to `LOAD_CHUNK`, and their length is checked at load time (§A.11.5).
  3. The length after column operations: the result of the reducer applying the recorded column operations (§A.11.6) to the layer 2 bytes while handling `LOAD_CHUNK`. `maxLoadedBytes` counts this length plus the deleted values kept with the chunk. This length is also the base for history positions, and editing the chunk does not change that base (rule 4 in §A.11.7).
  - Stores outside cell mode have no transformation, so layers 1 to 3 have the same length.
- Export with `exportTable(state, "csv" | "tsv", { loadChunk?, formatCell? })`, which returns the result piece by piece (asynchronously). The internal text must never be saved as is.
  - Unloaded chunks are read one at a time with the `loadChunk` passed in (a function that returns canonical bytes, the same as the loader) and written with the recorded column operations applied. They are not loaded into the state, so memory does not grow. If there are unloaded chunks and no `loadChunk`, it fails with an error.
  - Passing `formatCell(value, { row, column })` converts each decoded value just before it is written. `row` is a `RowRef` and `column` a `ColumnRef`. Use it, for example, to turn references in formulas back into notation (§A.10.3).
- The original file is not preserved byte for byte (quoting style, line endings).
- Measured (14.8 MB, 100k rows, 12–20 columns per row, TSV, a simple JavaScript loop): chunk planning 26 ms, cell counting +20 ms, padding to 20 columns +45 ms (size +2.7%).

### A.3. Cell index

#### A.3.1 Structure

A line's cell boundaries are stored as an array of byte offsets relative to the start of the line.

```ts
/** Positions of delimiter bytes from the line start (ascending). Length is cell count - 1 */
type CellBoundaries = Uint32Array;
```

- Looking up a cell's range by column is O(1); finding the column for a byte offset within the line is O(log C).
- If very wide rows become a problem, the array may be split into fixed-size blocks (open question in §A.12).

#### A.3.2 Caching and invalidation

The cell index is kept in a `WeakMap<LineIndexNode, CellBoundaries>` outside `DocumentState`.

- `LineIndexNode` is immutable, so a changed line gets a new node. The old node's cache entry is no longer reached, so **no explicit invalidation code is needed**. GC collects stale entries.
- When a node is recreated with identical content (for example, by a rotation), the cache also misses. Rebuilding costs O(line length) and does not affect correctness.
- Because it is not part of the state, the checkpoint format, the reducer, and the line-index edit code need no changes.
- Even while line start offsets are still lazy, `getLineRangePrecise` gives the line's range, so the index can be built.
- With `validateOnLoad: "lazy"`, the scan that builds the index also checks that the line is canonical (valid UTF-8, valid escapes, C cells). On a violation, the read API throws `TableFormatError` and reports it to diagnostics.

#### A.3.3 Lines cut at a chunk boundary

When a store in cell mode (created with `table`) loads chunks, the rules in §A.8 guarantee that every resident line is complete.

Read functions, however, are pure functions of the state (§A.1.1), so they can also be used on snapshots of stores that are not in cell mode. With fixed-size chunks, a line at the edge of the loaded range may be only partly loaded, and its cell index is incomplete.

- APIs report this as `complete: false`. For stores in cell mode it is always `true`.
- Column numbers can be trusted as file-wide column numbers only for lines with `complete: true`.

### A.4. Read APIs

Add the following functions to `query` and `rendering`.

| API                                                                                     | Returns                                                                                                                            | Complexity                                                                                                                                       |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `query.getCellCount(state, row)`                                                        | `{ count, complete }`                                                                                                              | O(log n) + O(L) if not indexed                                                                                                                   |
| `query.getRowCount(state)`                                                              | `{ resident, total }` (row counts without the trailing empty line; `total` is file-wide)                                           | O(1)                                                                                                                                             |
| `query.getColumnCount(state)`                                                           | `number` (C)                                                                                                                       | O(1) in a store with `table` (kept in the column map built from the original column count and the record). Otherwise O(log n) + O(L) for one row |
| `query.getCellRange(state, row, col)`                                                   | `{ start, end, complete } \| null`                                                                                                 | O(log n) + O(1) + O(L) if not indexed                                                                                                            |
| `query.findCellAtPosition(state, offset)`                                               | `{ row, col, offsetInCell } \| null`                                                                                               | O(log n + log C) + O(L) if not indexed                                                                                                           |
| `query.getCellText(state, row, col, { decode? })`                                       | `string \| null`                                                                                                                   | the above + O(cell length)                                                                                                                       |
| `rendering.getVisibleCells(state, { startLine, visibleLineCount, startCol, colCount })` | cell text and ranges for each visible row                                                                                          | O(log n + visible cells) + O(L) per unindexed row                                                                                                |
| `query.getRowRef(state, row)` / `getColumnRef(state, col)`                              | `RowRef \| null` / `ColumnRef \| null` (§A.11.3)                                                                                   | O(log n) / O(1)                                                                                                                                  |
| `query.getRowRefAtFileRow(state, fileRow)`                                              | `RowRef \| null`; works for rows not loaded too                                                                                    | O(log n)                                                                                                                                         |
| `query.findRow(state, ref)` / `findColumn(state, ref)`                                  | `RowLocation \| null` / `ColumnLocation \| null` (below)                                                                           | O(log n) / O(1)                                                                                                                                  |
| `query.getOperationTargets(state, opId)`                                                | `{ rows: RowRange[], columns: ColumnRef[] } \| null`: the rows and columns the operation inserted or deleted, hidden ones included | O(number of ranges)                                                                                                                              |

```ts
/** Where a row reference points. fileRow is the file-wide row number (deleted rows are not counted) */
type RowLocation =
  | { readonly status: "visible"; readonly row: number; readonly fileRow: number }
  | { readonly status: "unloaded"; readonly chunkIndex: number; readonly fileRow: number }
  /** fileRow is the number of the row that follows */
  | { readonly status: "deleted"; readonly fileRow: number };

type ColumnLocation =
  | { readonly status: "visible"; readonly column: number }
  /** column is the number of the visible column that follows */
  | { readonly status: "deleted"; readonly column: number };
```

n is the number of rows, C the column count, and L the row's byte length.

- Read functions assume the text is in the canonical form. They can be used on snapshots of stores not in cell mode, but the results are meaningful only when the text is canonical.
- With `decode: true`, the encoding in §A.2.2 is reversed. The default is `false`, which returns the text representation as is. For ordinary values the two are identical.
- When `col` is C or greater, `getCellRange` returns `null` and `getCellText` returns an empty string.
- `row` is a row number counted over resident rows only (the same as the line number in the line index). Convert to and from file-wide row numbers with `query.toFileLine` / `toResidentLine` from 6.3.0. In cell mode `startLine` equals `endLine`, so use `startLine`. The `row` arguments of `doc.table.*` work the same way. History and collaboration use row references that never change (`RowRef`; §A.11.3).
- The trailing empty line counts as out of range (reads return `null` or an empty string). `getVisibleCells` does not return it either.
- In a store with `table`, `getColumnCount` returns the original column count with the recorded column operations (§A.11.6) applied. The original count is the declared one in chunked mode (`plan.columns`, passed with R1 in §A.8.1); otherwise it is counted once from the first row when the text is opened. It is kept in the state with the record, so it is defined even when no row is resident. When empty text is opened it is 0: create columns with `insertColumn` first, then add rows with `insertRow`.
- The functions that handle references use the table record in the state (§A.1.1). For a snapshot without a record, and for a reference that does not exist, they return `null`. To turn the references reported by a `table-change` event (§A.11.8) into row numbers, pass `nextState` for numbers after the change and `prevState` for the previous numbers of deleted rows. The rows and columns changed by a cancellation (`revert`) come from `getOperationTargets`.

### A.5. Edit APIs

#### A.5.1 Prerequisite: history grouping (P1; main text 6.2.0)

Allow a series of edits to be recorded as one undo entry.

```ts
store.withTransaction(doc, fn, { groupHistory: true });
// or
doc.beginTransaction({ groupHistory: true });
```

- Create one entry at the first edit and append later changes to its `changes` (for the reason, and for nesting and interruptions, see 6.2.0 in the main text).
- In 7.0.0, when `doc.table.*` operations and ordinary typing are mixed, they are also listed in one entry's `changes` in the order they were made. Undo reverts them from last to first. The exceptions when reverting a group are in §A.11.7.
- Record the position of a text change with the existing anchor pair (`afterChunk` and `position`).
- Record the selection at the start of the transaction as `selectionBefore`.

#### A.5.2 Prerequisite: bulk edits (P2; simple version in main text 6.2.0, fast version in 7.0.0)

```ts
DocumentActions.applyEdits(edits: readonly { start: ByteOffset; end: ByteOffset; text: string }[])
```

- Every `start` and `end` in `edits` refers to the document before any edit is applied (not to the state after the previous change, as with `APPLY_REMOTE`'s `changes`).
- `edits` are in ascending order and must not overlap. Overlaps throw `RangeError`.
- One dispatch produces one history entry and one `content-change`, whose `affectedRanges` are each edit's range in the document after the edits (the range of the inserted text).
- The initial implementation may apply edits one by one. If so, apply them from the last edit backward (in descending order). Applying them front to back would shift later positions after every length-changing edit. As an optimization, applying them in one pass over the piece tree with split and join brings this to O(k log(m/k + 1)) (k = number of edits, m = number of pieces), using the existing `joinTrees`. In the line index, update each line's length and treat line start offsets as lazy.

#### A.5.3 Cell operations

| Operation                                                                                                      | Description                                                                                                                                                                                           | Resulting edits                                                                  |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `doc.table.setCell(row, col, value)`                                                                           | Set a cell's value, encoded per §A.2.2                                                                                                                                                                | one `REPLACE`. Recorded in history as a logical entry (§A.11.3)                  |
| `doc.table.insertColumn(col, { count?, value?, values? })`                                                     | Insert `count` columns (1 by default) holding `value` (empty by default) before column `col` in every row. C increases by `count`                                                                     | `applyEdits` with one edit per row. Recorded in history as a logical entry       |
| `doc.table.deleteColumn(col, count?)`                                                                          | Remove `count` columns (1 by default) starting at `col`, with their delimiters, from every row. Rejected when no visible column would be left                                                         | `applyEdits` with one edit per row. Recorded in history as a logical entry       |
| `doc.table.insertRow(row, values?, { side? })` / `insertRows(row, rows, { side? })` / `deleteRow(row, count?)` | Insert or delete rows. Fewer than C values are padded with empty cells; more than C are rejected. `deleteRow` deletes `count` rows (1 by default) starting at `row`, with the LFs that terminate them | `INSERT` / `DELETE` or `applyEdits`. Recorded in history as a logical entry      |
| `doc.table.pasteCells(row, col, cells)`                                                                        | Paste a 2D array starting at the given cell. Parts outside the table are rejected (add rows or columns first with `insertRow` / `insertColumn`)                                                       | `applyEdits`. Recorded in history as one entry holding a logical change per cell |

These exist only on stores created with `table` (§A.1.1).

- `setCell` with `col` of C or greater throws `RangeError`. If the target row is not canonical, it throws `TableFormatError` without changing anything.
- `insertColumn`'s `value` is a single value for every row of the new column. The record needs only this one value to cover unloaded chunks too. Different values per row (`values`) can be given only when the document is fully loaded; if any row is unloaded, it throws `RangeError`. It is treated as inserting an empty column and writing the values, grouped into one history entry.
- `insertRow` inserts just before row `row` by default (`side: "before"`) and just after it with `side: "after"`. When an unloaded chunk precedes `row`, "just after the previous row" and "just before `row`" are different places in the file, so the two must be distinguished (§A.8.10). When no row is visible, only 0 can be passed as `row`; if unloaded chunks remain, the position is undetermined, so a `RangeError` is thrown.
- Only `doc.table.*` changes the row and column structure. Ordinary text edits are limited to the inside of one cell (§A.5.4).
- **While the document is not fully loaded, `insertColumn` / `deleteColumn` are recorded as operations to apply on load for unloaded chunks and applied to resident rows by rebuild or as text edits (§A.11.6).** Resident rows always have the same column count C, so the guarantee that every row has the same column count holds.
- Splitting externally pasted text (such as TSV) into cells is the application's responsibility. Pass the result to `pasteCells`.
- Search is done per cell, so matches never cross a delimiter.

#### A.5.4 Keeping the canonical form (boundary protection)

In cell mode the text is always kept in the canonical form. Enforcement is always on; there is no option to disable it.

| Entry point                                                                    | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary `INSERT` / `REPLACE`                                                  | The inserted text contains no LF, CR, US, or DLE. The insert position is inside a cell (inserts on the empty line after the final LF, or into empty text, are rejected because they would create a row without an LF). The insert position is not inside an escape pair (a DLE and the byte after it)                                                                                                                                                                       |
| Ordinary `DELETE` / `REPLACE`                                                  | The deleted range contains no US or LF, and its ends do not split an escape pair                                                                                                                                                                                                                                                                                                                                                                                            |
| `doc.table.*` (except `applyRemote`)                                           | Not checked (these operations insert delimiters and newlines correctly)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `doc.table.applyRemote`                                                        | The contents come from other participants, so check everything before applying: value encoding (§A.2.2; no lone surrogates), positions in the cell (in range, and not inside a UTF-8 character or an escape pair), that row and column references exist, the number of values, that operation IDs are not duplicated, and the range of placement keys. On any violation, reject the whole call without changing the state                                                   |
| `APPLY_REMOTE`                                                                 | In stores with `collaboration: false`, accept only edits inside cells; reject changes that insert or delete LF or US. After applying, check that the changed rows are canonical (escape pairs and so on), and on a violation reject the whole action. In stores with `collaboration: true`, reject `APPLY_REMOTE` itself, because edits given by byte position cannot be transformed against operations given by row, column, and cell. Use `doc.table.applyRemote` instead |
| `UNDO` / `REDO`                                                                | Not checked (they only apply inverses of checked edits)                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Loading (`content`, `LOAD_CHUNK(S)`, the streaming loader, checkpoint restore) | With `validateOnLoad: "eager"`, check everything. With `"lazy"`, check each row when its cell index is built (§A.3.2)                                                                                                                                                                                                                                                                                                                                                       |

- Violating edits are rejected with `RangeError` without changing the state.
- To decide whether a DLE starts an escape pair, count the parity of the consecutive DLEs before it.
- `normalizeInsertedLineEndings: true` rewrites CRs in inserted text, so it cannot be combined with cell mode and is rejected at configuration time.
- reed has no hook (middleware) for validation before dispatch, so the checks run inside the dispatch of stores created with `table`. Calling the reducer directly is outside the scope of these checks.
- Measured (a prototype adding the checks outside 6.0.0): sequential typing went from 20.5 µs to 21.7 µs per character (+6%). Loading a 19 MB, 100k-row × 20-column document took 203 ms in reed, and a naive second validation pass added 94 ms (+46%), or about 0.3 ms per 64 KB chunk. These numbers do not include checking that the text is valid UTF-8.

### A.6. Complexity summary

Measured values are from v6.0.0, a 20-column × 100k-row TSV, with column inserts applied through `batch`.

| Operation                            | Current                                 | This spec (with optimized P1/P2)                 |
| ------------------------------------ | --------------------------------------- | ------------------------------------------------ |
| Cell lookup                          | O(log n + L) (scans the row every time) | O(log n) (when cached)                           |
| Column count                         | —                                       | O(1) (kept with the record of column operations) |
| Cell edit                            | O(log m)                                | O(log m)                                         |
| Column insert/delete                 | about 3.3 s, 100,000 undo entries       | O(n) with a small constant, 1 undo entry         |
| Rendering after a column insert      | —                                       | O(visible rows × L) (index rebuild)              |
| Lower bound for column insert/delete | —                                       | Ω(n) (unavoidable for row-major text)            |

### A.7. Interaction with other features

- **Chunk loading**: the cell index is tied to line nodes, so rows of a newly loaded chunk start with an empty cache. In cell mode, chunks are row-aligned as described in §A.8.
- **History**: ordinary typing is a text edit, so undo/redo works through the existing mechanism. `doc.table.*` operations are recorded as logical entries (§A.11). Grouping follows P1.
- **Collaboration**: in a store with `collaboration: true`, every edit is received through `doc.table.applyRemote`, and the contents of `table-change` events are what to send. Concurrent operations are transformed with `transform` (§A.11.8). Applying remote changes clears text entries, as currently specified, but logical entries stay as they are.
- **Attention**: attention works for a small number of stable references (such as selections), but not per cell. With 0, 10,000, and 40,000 attentions, random inserts cost 33 µs, 61 µs, and 180 µs per character (main text F11). For uses that reference many cells, such as formulas, use a reference layer outside reed (§A.10).
- **Checkpoints**: canonical text saves and restores without format changes (verified with US and NUL). Neither the cell index nor the `table` option is saved. The record of row and column operations and logical history are saved (§A.11.6), and a checkpoint holding them can be restored only into a store with `table` (§A.1.1). The index is rebuilt when read after restore. Add `table` to the options accepted by `createDocumentStoreFromCheckpoint` so callers can choose whether a restored store uses the table feature (it currently accepts only `logger`, `reconcileMode`/`scheduler`, and `historyEvictionPolicy`, and 6.2.0 adds `historyMaxBytes`, so this is an additive change).

### A.8. Chunk loading in cell mode (row-aligned chunks)

When a store in cell mode (created with `table`) loads chunks, chunks must be aligned to line boundaries. Aligning them at load time is not enough: each row must also stay within one chunk after edits (main text F10).

Of the rules below, R1 (declared layout) and R5 ship in 6.3.0 for every mode. R2–R4 ship with cell mode in 7.0.0 and apply only to chunked stores created with `table`. Outside cell mode, using a declared layout is optional (see §A.8.9 for stores that do not declare one).

#### A.8.1 Rules

| Rule                                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1 Declared layout                      | Before the first `LOAD_CHUNK`, declare metadata (`byteLength`, `lineCount`) for chunks 0 to K−1 in a single `declareChunkMetadata`. No gaps are allowed, and `Σ byteLength = totalFileSize` is checked. `totalFileSize` is required; 0 (unknown) is not allowed. The layout cannot change after it is declared. `byteLength` is the length of the bytes the loader passes (layer 2 of the length layers in §A.2.4). In cell mode, `lineCount` is required for every chunk, and the column count `columns` (`plan.columns`) is declared too (§A.4). `lineCount` is checked against the actual number of rows at load time, and a mismatch is rejected: otherwise file-wide row numbers would shift with every chunk load (6.0.0 loads a chunk with a wrong `lineCount` without complaint) |
| R2 End at a line terminator             | Every chunk ends at a line terminator (LF), including the last (§A.2.1 makes the last row end with LF too). The last byte is checked in O(1) at load time. The canonical form contains no CR, so a CRLF pair cannot be split                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| R3 Long lines                           | A line longer than the target size gets a chunk of its own. `chunkSize` is removed in 7.0.0 (§A.8.9), so there is no limit check. The largest chunk size before loading is known up front as the largest `byteLength` in the metadata; growth from `insertColumn` applied on load is counted by R5's `maxLoadedBytes`, and growth from edits is not. How many bytes go into each chunk is decided by the target size of `planRowAlignedChunks`                                                                                                                                                                                                                                                                                                                                           |
| R4 No eviction while a row spans chunks | Chunk k can be evicted only if the line breaks at both of its boundaries are still present. While a deleted break joins a row with a neighboring chunk, eviction of both chunks is refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| R5 Byte budget (optional)               | Chunk lengths vary, so "`maxLoadedChunks` × `chunkSize`" cannot bound worst-case memory. Allow a limit on resident bytes (`maxLoadedBytes`; ships in 6.3.0 for every mode)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

On violation, `ChunkManager` throws. A direct dispatch is rejected without changing the state, and the reason is reported to the logger and diagnostics.

#### A.8.2 Positions and line numbers

- File position of chunk i: `fileOffset(i) = Σ_{j<i} byteLength_j`
- File-wide line number of the first line of chunk i: `fileLine(i) = Σ_{j<i} lineCount_j`
- The prefix-sum array is built once, in O(K), when the layout is declared; lookups are O(1). K is about 287 for an 18 MB file split into 64 KB chunks.
- `fileOffset` is a position over the declared `byteLength` (the length before column operations), not a position in the original file (the length layers in §A.2.4).
- The `fileLine` prefix sums can be used as is only while no rows have been inserted or deleted in loaded chunks. Conversion between resident and file-wide line numbers (F6 for cell mode) uses the line index's actual line count for the resident part and the declared `lineCount` for unloaded chunks, in O(log n) through the sum over unloaded chunks that 6.3.0 adds.

#### A.8.3 Checking R4

Before evicting chunk k, check that, in the resident text, the byte just before chunk k's range is a line break. Skip the check when k = 0 or when chunk k−1 is not loaded.

- A chunk's range (its chunk piece plus the add pieces placed after it) can be found in O(log n) from the piece tree.
- The end of chunk k need not be checked. reed does not evict a chunk that edits have touched, including one whose rows have all been deleted (confirmed on 6.0.0). A chunk that can be evicted is as it was loaded, so by R2 it always ends with LF.
- The check uses the same "refuse eviction" mechanism as the existing `pin-bounded` policy. R4 violations are refused even for `overLimit` evictions that drop history, so rows are never broken.
- In cell mode with a mandatory canonical form, an edit that joins rows (deleting a boundary newline) is rejected by §A.5.4 because the column count would no longer be C. `deleteRow` removes a row together with the LF that terminates it. Because §A.2.1 makes the last row end with LF too, it never deletes the previous row's LF (which may sit at a chunk boundary), so the boundary newline stays. Ordinary operation therefore never reaches R4. R4 stays as a safety net for paths that bypass the checks, such as calling the reducer directly.

#### A.8.4 What does not change

- Where a loaded chunk is placed (`findReloadInsertionPos`) is decided by chunk index order, not by file position.
- History and attention anchors (`afterChunk`, `position`) are also based on chunk indices.
- So history, attention, and consistency across chunk loads and evictions (main text F1) keep working even when chunk lengths vary.
- Two things do change: which side text inserted at an unloaded gap stays with (§A.8.10), and the base for history positions when there are logical operations (rule 4 in §A.11.7).

#### A.8.5 Implementation changes

- Add a branch that validates against the declared layout, when there is one, at the five sites that compute the expected length as `min(chunkSize, totalFileSize − i × chunkSize)` (6.3.0):
  - load validation in the reducer (`isChunkByteLengthValid`)
  - `declareChunkMetadata`
  - the streaming loader
  - checkpoint restore (two sites: chunk bodies and metadata)
- Add the `chunked: true` option that enables chunked mode, keep a flag in the state too, and replace the following places that detect chunked mode by whether `chunkSize` is 0 (6.3.0).
  - `DECLARE_CHUNK_METADATA` and `LOAD_CHUNK(S)` (both currently return the state unchanged)
  - `ChunkManager` and `createStreamingDocumentLoader` (both currently fail)
  - Checkpoint capture and restore
- The limit check (`byteLength ≤ chunkSize` in `declareChunkMetadata`, checkpoint restore, and the streaming loader) disappears with `chunkSize` in 7.0.0. With a declared layout, only equality with the declared `byteLength` is checked.
- In checkpoint restore, compute the lower bound for selection positions, currently `−(key + 1) × chunkSize`, from the prefix sums instead (6.3.0).
- Add the R4 check to the eviction decision (7.0.0).
- Provide a helper `planRowAlignedChunks(source, targetChunkSize, { from })` that scans the file once, produces metadata satisfying R1–R3, and performs normalization (§A.2.4) in the same pass.

#### A.8.6 Checkpoints

- In 6.3.0, no flag for the declared layout is saved, because saving one would change the checkpoint format and make this a major change. When 7.0.0 changes the checkpoint format, the declared layout is saved explicitly.
- On restore, if the metadata covers chunks 0 to K−1 and the sum of `byteLength` equals `totalFileSize`, treat it as a declared layout and accept variable lengths. Otherwise, validate with the existing fixed-size rules.
- A store with `chunked: true` that omits `chunkSize` is saved with `chunkSize: 0`. On restore, it is treated as chunked mode when the declared-layout check passes. Before the declaration this cannot be determined, so capture is refused. The 7.0.0 format also saves whether the store is in chunked mode.
- 6.2.0 and earlier reject checkpoints that hold a variable-length layout or `chunkSize: 0` with chunks.
- The `table` option is not saved (§A.7), so callers choose whether a restored store is in cell mode. When it is, check R1–R4 on restore. A checkpoint holding recorded row or column operations or logical entries (7.0.0), however, can be restored only in cell mode (§A.1.1).

#### A.8.7 Costs and constraints

- The loader must scan the whole file once before the first load to collect line-break positions. A `memchr`-style scan should finish within a second even for hundreds of megabytes (not measured).
- Loaders that simply read fixed-size ranges at `i × chunkSize` cannot be used.
- A stream of unknown size cannot be opened directly in cell mode.

#### A.8.8 Alternative considered

Declaring `byteOffset` per chunk, incrementally, would let loading start without scanning the whole file first. File-wide line numbers still need the `lineCount` of every earlier chunk, though, so the benefit is small in cell mode, and this approach is not taken. Making the declared layout available in every mode is covered in 6.3.0 of the main text.

#### A.8.9 Removing `chunkSize` (7.0.0)

A review of every use in the source shows that `chunkSize` is not used to speed up computation (main text F14). Positions in the resident text come from the piece tree, and chunk placement follows chunk index order, so there is no "chunk index from offset in O(1)" use either. With declared metadata, `chunkSize` is unnecessary.

| Current role                                                                         | Replacement                                                                                                 |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Whether chunked mode is on (`content` empty and `chunkSize > 0`)                     | The explicit option `chunked: true`, added in 6.3.0, and a flag in the state                                |
| Chunk count (`ceil(totalFileSize / chunkSize)`)                                      | The number of declared metadata entries, or the loader's `totalChunkCount` (already exists)                 |
| Expected lengths, limits, positions (`i × chunkSize`)                                | Declared `byteLength` values and their prefix sums. Chunks without a declaration are not validated          |
| Lower bound for selection positions in checkpoints (`−(afterChunk + 1) × chunkSize`) | Prefix sums, or a bound derived from `totalFileSize`. With neither, only check that the value is an integer |

- **Already close**: `createStreamingDocumentLoader` already requires contiguous metadata (`byteLength` and `lineCount`) for chunks 0 to K−1. `ChunkManager` also uses the loader's `totalChunkCount` when present. `chunkSize` is the only source of truth only when `ChunkManager` is used, or actions are dispatched directly, without declared metadata.
- **Improvements**: the five or six validations that assume fixed-size chunks collapse into one check against the declared layout. F5 disappears along with the mechanism. Chunk handling becomes the same in and out of cell mode (what differs is R2–R4, declaring `lineCount` and the column count (§A.8.1), column operations applied on load (§A.11.6), and which side an insert at a gap stays with (§A.8.10)). For R3, the length of a row no longer has to be checked against a limit: the largest chunk size before loading is known up front as the largest `byteLength` in the metadata.
- **Without a declaration (outside cell mode)**: reed can currently read files of unknown size (`totalFileSize` of 0). Declaring stays optional in 7.0.0. Declaring everything in one call creates an R1 declared layout. Otherwise, only a match with the length declared for each chunk is checked, and chunks without a declaration are not length-checked.
- **Costs**: loaders that simply read fixed-size ranges work with `chunked: true` and no declaration, but length validation and file-wide line numbers need metadata. Knowing `lineCount` requires a scan, so provide a helper (`planFixedChunks`) that builds fixed-size metadata holding only `byteLength`, and make `lineCount` optional (it stays required in cell mode, §A.8.1). Remove `chunkSize` from the checkpoint format and convert old checkpoints.
- **Stages**: 6.3.0 brings the declared layout to every mode, adds `chunked: true`, and deprecates `chunkSize`. 7.0.0 removes it. Cell mode also ships in 7.0.0, so cell mode never uses `chunkSize`.

#### A.8.10 Inserting at an unloaded gap (7.0.0)

When an unloaded chunk lies between loaded chunks, an insert at that boundary can mean two things: just after the text before it, or just before the text after it. reed keeps it with the text before (`"before"` in `gapKey`). That is natural for plain text, but in cell mode it breaks rows.

Reproduced on 6.0.0: load only chunk 0 (`a0|b0`) and chunk 2 (`a2|b2`), and type `X` into the first cell of chunk 2. At that point it reads `Xa2|b2`, but after chunk 1 loads the rows read `Xa1|b1` and `a2|b2`: the `X` has moved to another row. An inserted row also moves, to just before chunk 1.

- **Rule**: a canonical chunk always ends with LF (R2), so text inserted at a boundary is always typed into the first cell of the row that follows. In cell mode, keep it with the following row (`"after"` in `gapKey`).
- **Scope**: ordinary `INSERT` / `REPLACE`, `setCell`, `pasteCells`, `APPLY_REMOTE`, and internal `APPLY_EDITS`. A caret without a selected range is recorded on the same side (today the side recorded on the caret decides where inserted text goes).
- **Inserting rows**: chosen by `insertRow`'s `side` (§A.5.3). `"before"` stays with the following row and `"after"` with the preceding row. How the new row's placement key is chosen is in §A.11.3.
- Only the placement key passed with the insert changes; how pieces are placed does not. Passing the following row's key kept the text in the right row for the steps above on 6.0.0.

### A.9. Tests

- **Model-based tests**: compare random cell operations and ordinary edits inside one cell against a naive implementation based on `split("\u001f")`.
- **Encoding**: check `decode(encode(v)) === v` for values containing LF, CR, US, DLE, consecutive DLEs, NUL, tabs, commas, multibyte characters, and surrogate pairs. Check that a lone surrogate passed to `setCell` becomes U+FFFD and that undo restores the original value.
- **Normalization and export**: normalize and load CSV (quotes, newlines and commas inside quotes, CRLF) and TSV, export with `exportTable`, and check that the result is the same table of values (byte-for-byte equality is not required). Check that a BOM at the start does not stay in the first cell, and that invalid UTF-8 is replaced with U+FFFD and counted in `plan.invalidSequences`. In a document with unloaded chunks, check that the result with `loadChunk` matches a fully loaded document, that omitting it fails with an error, and that exporting does not change which chunks are loaded.
- **Trailing LF (§A.2.1)**: check that `deleteRow` on the last row leaves the previous row's LF in place; that the empty line after the final LF is not counted as a row (`getRowCount`); that ordinary inserts on that empty line and into empty text are rejected; and that normalization adds an LF to a last row that lacks one.
- **Batch edits (§A.5.2)**: check that in an `applyEdits` with several length-changing edits, every position is interpreted as a position before the edits, and that `affectedRanges` are positions after the edits.
- **Chunks**: with only one middle chunk loaded, check that `complete` is set correctly and that boundaries of complete rows match those from a fully loaded document. Check that `getColumnCount` with no resident row equals the declared column count with the recorded column operations applied.
- **Inserting at a gap (§A.8.10)**: load only chunks 0 and 2, type into the first cell of chunk 2, run `setCell`, and run `insertRow` (both values of `side`), then load chunk 1 and check that the text and rows stay in the right place. Check that placing the caret before typing gives the same result.
- **History**: check that one undo reverts `insertColumn`, including with chunk loads and evictions in between, using the existing fuzzing approach. Check that editing a cell, running `insertColumn(0)`, and undoing twice restores the original document (rule 4 in §A.11.7). Check that a checkpoint of a store with `historyLimit: 0` can be restored (6.2.0). Check that after more edits than `historyLimit` inside `groupHistory`, one undo reverts them all and earlier history is not pushed out (6.2.0). Check that typing right before or right after a group becomes a separate entry (6.2.0). Check that rolling back an inner transaction inside a group removes only its changes from the group, and that the history in snapshots taken along the way does not change (6.2.0). Check that the size of an entry holding 100k inserts of 1 byte each (the estimate used by `historyMaxBytes`) is not far from the heap it actually adds (6.2.0). Check that without `groupHistory` and `historyMaxBytes`, `history-drop` does not fire when the entry limit discards an entry (6.2.0). Check that `history-drop` fires when the newest entry alone exceeds `historyMaxBytes` (6.2.0). Check that `applyEdits` inside a plain transaction makes one entry, and inside an open group joins it (6.2.0). Check that when a group exceeds `historyMaxBytes` partway, no later edit of that group is recorded and undo never reverts only some of its rows, and that rolling back the transaction restores the history from before it (6.2.0). Check that `historyMaxBytes` still applies after `HISTORY_CLEAR` (6.2.0).
- **Column operations applied on load**: with only a middle chunk loaded, run `insertColumn` / `deleteColumn`, load the remaining chunks, and check that the result matches running the same operations on a fully loaded document; that evicting and reloading a chunk gives the same result; that one undo reverts both resident rows and unloaded chunks; that recorded operations survive a checkpoint restore; that undo still restores the values when a checkpoint is restored after `deleteColumn`; that restoring a checkpoint with recorded operations into a store without `table` is rejected; that a chunk still being fetched when a column operation runs arrives with the new columns; that `insertColumn` with per-row `values` is rejected while any row is unloaded; that `exportTable` output reflects them; that a resident chunk that has never been edited stays evictable after a column operation is applied to it; that undoing `deleteColumn` while resident chunks are scattered restores the right value in every row, including edited cells; and that neither the chunk of a row holding an edited value in a hidden column nor a chunk with inserted rows inside it (hidden ones included) is evicted.
- **History as one bulk operation**: after `insertColumn` / `deleteColumn` in chunked mode, check that exactly one entry is added to the undo stack (no separate text entry); that several column operations inside `groupHistory` also make one entry; that undoing after loading more chunks still reverts every row in one undo; that loading chunks does not change the size of history entries; that a chunk transformed on load can be evicted after being reverted by undo; and that chunks with edits or attention are reverted with text edits rather than rebuilt.
- **Stack consistency (§A.11.7)**: run the same random operations as the Appendix C model against the implementation. Mix chunk loads and evictions, edits inside cells, typing followed at once by deleting it, row and column inserts and deletes, `setCell`, `pasteCells`, operations grouped with `groupHistory`, and undo/redo at random, and send column operations through both the rebuild and the `APPLY_EDITS` paths. After every step, check that the fully loaded state matches the result of the same operations on a fully loaded document, that undoing everything restores the original file, and that each operation always adds exactly one entry.
- **Convergence in collaboration (§A.11.8)**: generate two random operations and check that applying `a` then the transformed `b` equals applying `b` then the transformed `a` (TP1). Between a server and three or more documents with different chunks loaded, exchange operations at random while each document still holds unconfirmed operations, and check that the contents match once everything has arrived, including the values of hidden rows and columns and the placement keys. Check that typed text stays in the row and column where it was typed.
- **Undo in collaboration (§A.11.8)**: check that receiving remote changes keeps logical entries and clears only text entries. Check that undo after `setCell` reverts only that cell, even when other participants have changed other cells and rows since. Check that when another participant has changed the same cell, undo leaves their value. Check that two documents restored from one checkpoint, history included, end up with the same contents when both undo and redo the same operations. Check that when two participants delete the same row or column and both undo it, the values and the number of rows return to what they were. Check that text another participant typed into a deleted row is there after the row delete is undone.
- **Checking remote operations**: check that an operation pointing at an unloaded row is rejected with the chunk numbers needed and without changing the state. Check that operations violating any item in §A.5.4 are rejected as a whole. Check that `APPLY_REMOTE` is rejected in a store with `collaboration: true`. Check that `applyRemote` with an outdated sequence number, and `applyRemote` in the middle of a transaction, are rejected without changing the state, also when called from a `subscribe` listener or an event handler. Check that after a transaction is rolled back, the number from before it is accepted.
- **Events**: for ordinary typing, `doc.table.*` operations, undo/redo, and remote operations, check that `table-change` fires once each and that applying its `changes` to another document gives the same contents. Check that the numbers obtained from the reported references with `findRow` / `findColumn` match the rows and columns that changed, and that for `revert` those from `getOperationTargets` match. Check that `table-change` fires for a column operation that does not change the text.
- **Cache**: check that no stale index is used after an edit, including when only the content of a row changes at the same row number.
- **Opt-in**: for stores without `table`, check that `doc.table` is `undefined`; that dispatching the same action sequence gives the same state and event sequence as 6.3.0 (apart from differences due to the other 7.0.0 breaking changes); and that no cell-index cache is created. Check, for stores with `table` as well, that passing the same state and action to `store.unsafe.documentReducer` gives the same result as dispatching in the store.
- **Canonical-form enforcement**: check that violating edits are rejected at each entry point in §A.5.4, including inserts and deletes that split an escape pair (with consecutive DLEs); that edits from `doc.table.*` and valid `APPLY_REMOTE` pass; and that an `APPLY_REMOTE` containing a violation, or one that inserts or deletes LF or US, is rejected as a whole.
- **Load validation**: with `"eager"`, check that non-canonical input is rejected. With `"lazy"`, check that reading a violating row throws `TableFormatError`.
- **Row-aligned chunks (R1)**: check that declarations with gaps, declarations whose total differs from `totalFileSize`, declarations after a load, and `totalFileSize: 0` are rejected. In cell mode, check that loading a chunk whose `lineCount` differs from its actual number of rows is rejected. Outside cell mode, check that a store with `chunked: true` and no declaration can read a file of unknown size (7.0.0).
- **Row-aligned chunks (R2, R3)**: check that chunks not ending at a line break (including the last chunk) are rejected, and that a line longer than the target size gets a chunk of its own.
- **Row-aligned chunks (R4)**: check that the F10 steps (delete the newline at the end of a chunk, then evict the neighboring chunk) are refused; that restoring the newline or undoing makes eviction possible again; and that `overLimit` is refused too. Check that a chunk whose rows have all been deleted is not evicted. In cell mode, edits that join rows are rejected by §A.5.4, so ordinary operation never reaches R4 (§A.8.3). This test builds the state through a path that bypasses the checks, such as calling the reducer directly.
- **Checkpoints**: check that a variable-length declared layout round-trips through save and restore and is never mistaken for a fixed-size layout, that a store with `chunked: true` and no `chunkSize` round-trips too, and that capture before the declaration is refused (6.3.0).
- **File-wide lines (6.3.0)**: with fixed-size and declared layouts and random chunks loaded, compare `toFileLine` and `toResidentLine` with a fully loaded document. Check that a line joined across an unloaded gap reports different `startLine` and `endLine` with `complete: false`, that `complete` is never `true` for a line that is only partly resident, and that an unknown `lineCount` gives `null`.
- **Randomized**: run the Appendix C randomized tests with row-aligned chunks, checking after every step that all resident rows are complete.
- **Performance**: add edit cost with varying numbers of attentions (§A.7) to the performance tests, so regressions are detected.
- **References (§A.10)**: with different chunks loaded, check that the `fileRow` returned by `findRow` matches a fully loaded document; that `getRowRefAtFileRow` and `findRow` round-trip; that a row not loaded is never `"deleted"`; that rows and columns whose values were discarded after leaving history still return `"deleted"` and the right number; and that `formatCell` of `exportTable` receives the right references, for cells in unloaded chunks too. Build the same reference layer as the Appendix C model on top of the implementation, and check that results recalculated from the notifications match recalculating everything.

### A.10. Large numbers of references (the reference layer)

A design for uses that reference many cells, such as formula references. The reference layer lives outside reed and uses only the 7.0.0 APIs.

#### A.10.1 Why not attention

1. **Performance**: with 0, 10,000, and 40,000 attentions, random inserts cost 33 µs, 61 µs, and 180 µs per character. Profiling 3,000 inserts with 40,000 attentions showed `migrateSplits` 17%, `updateAttentionState` 13%, persistent AVL trees 25%, and GC 24%.
   - Every split of a piece moves all attentions anchored to that piece to the new pieces.
   - A freshly loaded document or chunk (64 KB as one piece) is a large piece, so the first split in a chunk moves almost every attention in it.
   - The reverse index from pieces to attentions is updated incrementally, so it is not the cause.
2. **Semantics**: attention follows bytes. A formula `=B5` should keep pointing at B5 when B5's value is rewritten, but `setCell` replaces the whole value (`REPLACE`), so the pieces an attention was anchored to disappear and its range collapses. Even a faster attention would have the wrong meaning for references.

#### A.10.2 Where the line is drawn

reed only names rows and columns by references that never change, and reports changes. Both arrive in 7.0.0 for history and collaboration.

| Layer                 | What it holds                                                                            | Where it lives |
| --------------------- | ---------------------------------------------------------------------------------------- | -------------- |
| Text and table record | Cell values, the row table, the record of column operations (§A.11.6)                    | reed           |
| Reference layer       | The dependency graph (keyed by pairs of `RowRef` and `ColumnRef`) and its reverse lookup | Outside reed   |
| Calculation           | Parsing formulas, recalculation order, cached results                                    | The app        |

The boundary consists of these five APIs.

1. Converting between references and numbers: `query.getRowRef`, `getRowRefAtFileRow`, `getColumnRef`, `findRow`, `findColumn` (§A.4)
2. Change notification: the `table-change` event (§A.11.8), and `query.getOperationTargets`, which returns the rows and columns changed by a cancellation
3. Chunk loads and evictions: no event fires, so use `subscribe` and watch for changes to `chunkMap` in the state
4. Reading cell values: `query.getCellText`
5. Export: `formatCell` of `exportTable` (§A.2.4)

#### A.10.3 Handling references

- **Cell references**: held as a pair of `RowRef` and `ColumnRef`. They do not change when rows and columns come and go, so formulas need no rewriting on structural operations. Notation such as "B5" is produced for display from the `fileRow` of `findRow` and the `column` of `findColumn`.
- **Range references (A1:B100)**: held as the references of both ends and turned into numbers when evaluated. If an end row has been deleted, its `fileRow` is the number of the row that follows, so a start includes that row and an end stops just before it. Deleting an end row shrinks the range, and undo restores it. Columns work the same way. If no row or column is left, the result is `#REF!`.
- **`#REF!` and loading**: when `status` is `"deleted"`, the result is `#REF!`. `"unloaded"` is not `#REF!`; treat it as loading. If the value is needed, load the chunk in `chunkIndex`.
- **What to recalculate**: as in the table below. Ranges may be narrowed to those that overlap the rows or columns that changed.

  | Trigger                                 | What to recalculate                                            |
  | --------------------------------------- | -------------------------------------------------------------- |
  | `cell-edit`, `cell-set`                 | References to that cell and ranges containing it               |
  | `row-insert`, `column-insert`           | Ranges                                                         |
  | `row-delete`, `column-delete`, `revert` | References to the affected rows and columns, and ranges        |
  | A change to `chunkMap`                  | References to rows of the chunks loaded or evicted, and ranges |

- **Storing formulas**: a formula goes into the text as the cell's value. Its references are written not in "B5" notation but as `RowRef` and `ColumnRef` turned into strings. Undo/redo, checkpoints, and collaboration then carry the formulas along, so the dependency graph, like the cell index, is derived data that can be rebuilt from the text. The app decides the string form and the formula syntax.
- **Formulas in the original file**: "B5" in the original file means the row and column in the original file. The `ColumnRef` of an original column is its original number, and the `RowRef` of an original row follows from the prefix sums of `lineCount` in `plan.metadata`. So formulas in a chunk loaded after rows or columns were added or removed can still be turned into the right rows and columns.
- **Export**: the reference layer turns references back into "B5" notation inside `formatCell`.
- **Where references are valid**: within the same document, including one restored from a checkpoint and every participant in collaboration. They change when an exported file is reopened.

#### A.10.4 Why `idColumn` and the axis layer are not adopted

An earlier plan put row IDs in a hidden column and column IDs in a header row (`idColumn`) and held their order in a separate "axis layer". In 7.0.0, rows and columns are named by references that never change, and the row table converts between references and numbers, so the roles overlap. `idColumn` also has these costs.

- A few bytes per row: about 6–8 MB for 1M rows (not measured)
- The hidden column and the header row have to be protected from typing and excluded from column and row numbers
- IDs of rows not loaded are unknown, so it needs each chunk's ID range and a map for rows inserted later

`idColumn` is needed only for saving canonical text with its IDs as is and using the same IDs after opening it in another store. That use is not assumed. If it becomes necessary, it can be added later as a `table` option in a minor release.

#### A.10.5 Checked on a model

A reference layer using only the APIs above was added to the models of §A.11.7 and §A.11.8 (Appendix C). It holds cell references and range references. After every step, the results recalculated from the notifications were compared both with recalculating everything and with the results in a fully loaded document. There were 0 failures in 6,000 runs each for one document, one document with the history limit set to 4, and three documents and a server.

- **What it found**: when rows and columns no longer in history were discarded together with their marks (references and order), the result of a range ending at such a row or column changed without any notification. So only the values are discarded, and the marks stay (§A.11.6).
- **Not checked**: storing formulas, formulas in the original file, export through `formatCell`, and speed with many references.

#### A.10.6 Effect outside cell mode

- The reference APIs use only the table record in the state. In a store without `table` they just return `null`, and the history, event, and checkpoint formats do not change.
- **Do not generalize the piece table's index**: `carryPieceIdentityIndex` is on a path called for every piece-table insert. Today it returns at once if the index has never been requested, so edits without attention pay almost nothing. The row table is a separate implementation.
- **Side benefit**: improving the attention migration cost (§A.10.1) in reed itself would also speed up stores outside cell mode that use hundreds to thousands of attentions, such as cursor and comment anchors. It changes attention internals, so it ships as an item separate from the cell features and is verified on its own (§A.12 item 12).
- **Usage note**: when a document created in cell mode is opened without cell mode, US and DLE are visible as raw text. This has been true since the canonical form became mandatory.

### A.11. Logical history (7.0.0)

Record `doc.table.*` operations (row and column inserts/deletes and cell replacements) in history as operations on rows, columns, and cells, not as byte changes. The format follows Quill's Delta and Quill's table (TableEmbed).

#### A.11.1 Background: bulk column operations and the history limit

reed's history limit counts entries (1,000 by default); there is no byte limit.

Measured on 6.0.0: in a 3,000-row document, after 5 ordinary edits, a column insert (one insert per row) was applied with `batch`.

| What was checked                          | Result                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| Undo entries after the column insert      | 1,000 (only the latest 1,000 of the 3,000 per-row inserts)                               |
| After undoing everything                  | 2,000 rows still had the new column; the state before the column insert was not restored |
| The 5 edits made before the column insert | Pushed out of history; they cannot be undone                                             |

Once 6.2.0's `groupHistory` makes a column operation one entry, the entry limit stops being a problem. Two routes remain.

1. **No memory bound**: one entry holds changes for every row; a column delete holds every deleted cell value. Up to 1,000 such entries can accumulate (6.2.0's `historyMaxBytes` sets a bound).
2. **Chunk eviction discards history wholesale**: a column operation's entry points at every chunk, so it pins every chunk. When eviction is needed to stay within `maxLoadedChunks`, the default `pin-bounded` policy picks the eviction that discards the fewest entries and discards this one. According to reed's comments, it also discards every entry that can only be undone after it, that is, **all older history**.

Logical entries hold no byte positions, so a column operation never pins every chunk. Its entry holds only the operation's ID and the byte delta of each chunk that has edits (§A.11.5). Both routes go away.

#### A.11.2 Study of Delta and Quill TableEmbed

quill-delta 5.1.0 (MIT) and Quill 2's `modules/tableEmbed.js` and `modules/history.js` were checked through the README and the source.

- **Delta**: represents a document and its changes as a list of three kinds of operations: insert, delete, and retain. Lengths count UTF-16 code units, and an embed counts as 1.
  - `compose`: builds one change equivalent to applying two changes in a row
  - `transform`: transforms a change against a concurrent change; `priority` decides which one is treated as happening first
  - `invert(base)`: builds a change that undoes a change; it requires the document before the change (base)
  - `registerEmbed` in 5.x: registers compose, invert, and transform rules per embed type
- **Quill TableEmbed**: holds a whole table as one embed. It contains a Delta over the row-ID sequence (`rows`), a Delta over the column-ID sequence (`columns`), and per-cell Deltas keyed by `"row:col"` (`cells`). Adding a column is "retain k, insert one ID" in `columns`. The rules are registered with `registerEmbed`.
- **Quill's history module**: changes within one second are merged with `compose`, and the stack holds up to 100 entries (by default). When a remote change arrives, the undo/redo stacks are transformed against it (`transformStack`), keeping local undo.

Column insert (20 columns), measured:

| Approach                                   | Size of the change | Applying to the document | Building the undo change (invert) | Transform against a concurrent one-cell edit |
| ------------------------------------------ | ------------------ | ------------------------ | --------------------------------- | -------------------------------------------- |
| A. The whole text as one Delta (100k rows) | 200k ops, 3.1 MB   | 180 ms                   | 118 ms (2.8 MB)                   | 96 ms                                        |
| B. Quill TableEmbed (10k rows)             | 50 B               | 356 ms                   | 190 ms                            | 0.04 ms                                      |
| B. Quill TableEmbed (40k rows)             | 50 B               | 1,549 ms                 | 627 ms                            | 0.01 ms                                      |

- A is essentially the same as reed's `applyEdits`: its size is proportional to the number of rows, so it is not a logical history.
- B's change is small and its transform is nearly instant. But applying it and inverting it are proportional to the number of cells, because cells are keyed by position (`"row:col"`) and every key is rewritten whenever a column is added.
- Inverting a column delete holds the deleted column's values (0.44 MB for 10k rows). No approach avoids this, but the size is proportional only to the number of rows, not to the whole document. reed keeps these values with the document rather than in history (§A.11.6).

References: [slab/delta (the quill-delta repository)](https://github.com/slab/delta), [quill-delta (npm)](https://www.npmjs.com/package/quill-delta)

#### A.11.3 Format and operations

As in TableEmbed, operations are split into those on rows and those on columns. Both rows and columns are named by references that never change, not by position. Undo of a row or column operation is not the inverse operation but a cancellation that names the operation's ID.

```ts
/** A column: its number in the original file, or the inserting operation's ID and an index within it */
type ColumnRef = number | readonly [opId: string, index: number];

/** A row: its original chunk and row within it, or the inserting operation's ID and an index within it */
type RowRef = readonly [chunkIndex: number, row: number] | readonly [opId: string, index: number];

/** count rows numbered consecutively from first */
interface RowRange {
  readonly first: RowRef;
  readonly count: number;
}

/** Inserts rows */
interface RowInsertChange {
  readonly type: "row-insert";
  /** Operation ID. A string unique across participants, assigned when the action is created */
  readonly id: string;
  /** The anchor row and the side to insert on. null when no row is visible (insert at the end) */
  readonly anchor: RowRef | null;
  readonly side: "before" | "after";
  /** Placement key of the new rows */
  readonly afterChunk: number;
  /** Columns that have values */
  readonly columns: readonly ColumnRef[];
  /** Values of each row, joined with US in the order of columns */
  readonly rows: readonly string[];
}

/** Deletes rows */
interface RowDeleteChange {
  readonly type: "row-delete";
  readonly id: string;
  readonly rows: readonly RowRange[];
}

/** Inserts columns */
interface ColumnInsertChange {
  readonly type: "column-insert";
  readonly id: string;
  /** Insert just before this column; null means at the end */
  readonly before: ColumnRef | null;
  readonly count: number;
  /** One value for every row (empty by default) */
  readonly value?: string;
}

/** Deletes columns */
interface ColumnDeleteChange {
  readonly type: "column-delete";
  readonly id: string;
  readonly columns: readonly ColumnRef[];
}

/** Cancels a row or column operation (undo) or withdraws the cancellation (redo) */
interface RevertChange {
  readonly type: "revert";
  /** ID of the operation */
  readonly target: string;
  /** true cancels it; false withdraws the cancellation */
  readonly reverted: boolean;
}

/** Replaces a whole cell (setCell and pasteCells, and their undo and redo) */
interface CellSetChange {
  readonly type: "cell-set";
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly value: string;
}

type TableChange =
  | RowInsertChange
  | RowDeleteChange
  | ColumnInsertChange
  | ColumnDeleteChange
  | RevertChange
  | CellSetChange;

/** Byte delta per placement key (§A.11.5) */
type KeyDeltas = readonly (readonly [afterChunk: number, bytes: number])[];

/** A logical change held in the changes of a history entry */
type LogicalHistoryChange =
  | { readonly type: "operation"; readonly id: string; readonly keyDeltas: KeyDeltas }
  | {
      readonly type: "cell-set";
      readonly row: RowRef;
      readonly column: ColumnRef;
      readonly before: string;
      readonly after: string;
      readonly keyDeltas: KeyDeltas;
    };
```

- **Named by reference**: row and column numbers passed to `doc.table.*` are converted to references when the operation is recorded. A reference stays the same when other rows and columns come and go, and even while its own row or column is hidden.
- **Deleting only marks**: deleted rows and columns are not removed from the records; they stay, marked with the ID of the operation that deleted them (§A.11.6). Undo only has to cancel the operation with that ID.
- **Why rows are not named by position**: with row numbers, every remote row insert or delete would require shifting the positions of every entry on the undo stack, and that means guessing where a deleted row will come back. On the model, the guess was wrong when another participant inserted a row at the same position, and undo sometimes hit a different row (3 to 7 times in 4,000 runs). With references, the stacks never need rewriting.
- **Placement key (`afterChunk`)**: says after which chunk the text of a new row is placed. With `side: "before"`, it is the key of the anchor row. With `"after"`, it is the key of the row that follows the anchor row in the whole file, hidden rows included. If an unloaded chunk k follows, it is k−1; at the end of the document, it is the number of the last chunk. A row keeps the same key when it disappears and comes back.
- **Entries for row and column operations**: hold only the operation's ID, no values. Deleted values are kept with the document (§A.11.6).
- **Entries for cell replacements**: hold the row and column references, the value before, and the value after. Undo replaces the cell with the value before, and redo with the value after.
- **Selections**: in an entry that contains a logical change, `selectionBefore` / `selectionAfter` are held as a row reference, a column reference, and a byte position in the cell, not as byte positions in the text. If the column is hidden when the selection is restored, it moves to the start of the cell in the next visible column (or the previous one if there is none); if the row is hidden, it moves to the next visible row (or the previous one).
- **How values are held**: values that come in bulk are joined into one string. For 100k cells, an object keyed by `(rowId, colId)` took 119 B per cell, a `Map` 114 B, an array 32 B, and a joined string about 8 B (close to the 6.9-character payload) (Appendix C).
- **What `historyMaxBytes` counts**: as in 6.2.0, a fixed amount per change (about 256 B for a cell replacement; Appendix C). On top of that, for a cell replacement, the UTF-8 byte length of the values before and after. For a row or column operation in a store with `collaboration` set to `false`, the bytes of the values that are discarded together with the entry (§A.11.6). In a store with `true`, the values stay when the entry is discarded, so they are not counted.
- **Grouped operations**: several operations inside a `groupHistory` transaction (for example, "add two columns and delete one") are not composed; they are listed in order in one entry's `changes`, so that each operation can be canceled by its ID. `pasteCells`, and `insertColumn` with per-row `values`, become one entry in the same form.
- **Applying**: both for the operation itself and for undo/redo, positions are computed from the current state (row table, line index, and cell index), and an `APPLY_EDITS` is built and applied. For column operations, chunks that meet the rebuild conditions are rebuilt instead (§A.11.6).
- **Internal edits are not recorded**: the `APPLY_EDITS` and chunk rebuilds that the table layer issues internally to apply a logical operation are not recorded in text history. Recording them would split one operation's undo into two entries, a logical one and a text one. The `APPLY_EDITS` built at undo/redo time is treated the same way.
- **Ordinary typing**: recorded in reed's text history as before. One undo stack mixes text entries and logical entries. The consistency rules are in §A.11.7.
- **transform**: transforming concurrent operations against each other. The scope is in §A.11.8.
- **Lifetime of references**: row and column references are used by history, collaboration, and the reference layer (§A.10). They survive a restore from a checkpoint but change when an exported file is reopened.

#### A.11.4 Why not use Delta as is

1. **Different position units**: Delta lengths are UTF-16 code units (embeds count as 1); reed uses UTF-8 bytes.
2. **Absolute positions**: Delta positions are not relative to chunks. Using Delta's absolute positions for reed history would bring back F1 (positions shift when chunks load), which 5.0.0 fixed. Logical history names rows and columns by references that never change and holds no positions, so it does not have this problem.
3. **Per-cell keys**: TableEmbed keys every cell by position (`"row:col"`), so every structural change rewrites every cell key (O(cells)). Logical history never names cells by position. Only edited values in hidden rows and columns have keys, and those keys are references that never change, so no rewriting is needed.
4. **Dependencies**: reed has zero runtime dependencies; quill-delta depends on fast-diff and two lodash functions.

So Delta is not used, and only applying, canceling, and transforming row, column, and cell operations are implemented, compactly, in the table layer.

#### A.11.5 Changes to reed itself (7.0.0)

- Add non-text kinds (`LogicalHistoryChange` in §A.11.3) to the `changes` of history entries. The reducer applies and reverts them by calling pure functions of the table layer. It calls them only when the state holds a table record, so stores without `table` are not affected (§A.1.1).
- While handling `LOAD_CHUNK(S)`, check the length of the bytes against the declared `byteLength` and then apply the recorded column operations (§A.11.6). The record is in the state, so the reducer stays pure, and the action shape does not change. There are two reasons not to transform in the loader.
  - Loaders are asynchronous, so a chunk being fetched when a column operation runs would arrive with the old columns.
  - A `ChunkManager` loader returns only bytes, so it cannot pass the length before the transform or the values the transform deleted.
- Base history positions (`loadedLengthAtOrBelow`) on each chunk's base length (rule 4 in §A.11.7) instead of the length of its bytes. Without column operations, the two are equal.
- Count logical entries in the eviction check and in the history validation at checkpoint restore. Both follow a stack from its newest entry and shift positions by the byte count of each change. Without byte deltas for logical entries, those positions drift. On 6.0.0, this let a chunk be evicted even though history pointed inside it.
  - Each logical change carries its byte delta per placement key (`keyDeltas`, excluding the change in base lengths), recomputed each time undo or redo applies it.
  - Validation at restore only checks ranges for text entries older than a logical entry, shifting positions by these deltas. If an entry cannot be replayed at undo time, it and everything older are dropped, as reed does today.
- Add an internal operation that replaces a chunk's piece (the rebuild in §A.11.6). The replaced chunk's line nodes are recreated (the 6.0.1 invariant).
- Expose transform for cell, row, and column operations as a pure function. It also takes lists of operations, so both participants and the server can use it (§A.11.8).
- On `APPLY_REMOTE`, clear only text entries from the undo/redo stacks and keep logical entries (today the whole stacks are cleared). When one entry mixes both, only its text changes are removed. The selections of the entries that stay are held as references and need no rewriting. Stores without `table` have no logical entries, so the result is the same as before.
- Add an action that applies a `doc.table.*` operation in one dispatch (`APPLY_TABLE_CHANGES`). Remote operations are applied with the same action and marked with `remote: true`. Operation IDs are assigned when the action is created, so the reducer stays pure.
- Add the `table-change` event (its shape is in §A.11.8). It reports the operations applied, whether they are remote, and the states before and after.
  - In stores with events created with `table`, it fires for every `doc.table.*` operation, ordinary typing, `APPLY_REMOTE`, and their undo/redo, regardless of the `collaboration` setting.
  - It fires even when no row is resident and the text does not change, so views can notice a change in the column count.
  - The position of typed text is converted to row and column references only while a `table-change` handler is registered.
- When `APPLY_TABLE_CHANGES` changes the text, it also fires `content-change` once. `affectedRanges` holds the ranges that changed. A column operation does not produce a range per row; it is merged into one range per chunk (or one for the whole document outside chunked mode). On undo/redo, as in reed today, `content-change` does not fire; `history-change` and `table-change` do.
- Add an entry point for applying remote operations (`doc.table.applyRemote`; §A.11.8). It is available only in stores with events whose `table` option sets `collaboration: true`.
- The history shape and the chunk shape saved in checkpoints change, so this is major.
- The `history-drop` event reports the kind of the discarded entry. An entry that only lost its text changes to a remote change still exists, so it is not counted as discarded.
- Stores without `table` never create the new kind of entry; history handling only gains one kind check.

#### A.11.6 Column operations on unloaded chunks (applied on load)

`insertColumn` / `deleteColumn` are accepted even when the document is not fully loaded. Unloaded chunks get them when they load.

- **Recording**: a column operation is recorded as an "operation to apply on load" for unloaded chunks. The record is not per chunk; it is a single list of column operations (`column-insert` and `column-delete` in §A.11.3) shared by all chunks. Each operation has an ID and a flag for whether it is canceled. The column count, undo, and collaboration use the record too, so stores outside chunked mode also keep it. Resident chunks get every operation within the same dispatch, so there is no need to remember how far each chunk has been brought up to date.
- **Column map**: the record is turned into a map saying which original column (or new column) each current column is. Deleted columns are not removed from it; they stay, marked with the IDs of the operations that deleted them. A column is visible only when the operation that inserted it is not canceled and no uncanceled delete covers it.
- **Canceling**: undo does not pop the end of the record; it cancels an operation by ID. Even when remote column operations have arrived since, the operation in between can be canceled on its own.
- **When no column would be visible**: a participant's own operation cannot leave zero visible columns. `deleteColumn` is rejected, and an undo or redo that would leave none is not applied and its entry is discarded (for grouped operations, see §A.11.7). Zero columns are allowed, however, as the result of two participants deleting different columns at the same time. Rejecting one of them would leave different columns for different participants depending on the order of arrival. While there are zero columns every row is empty, and `insertColumn` or undoing a column delete brings columns back.
- **Applying to resident chunks**: a chunk that meets the same three conditions as the rebuild below (never edited, no history inside, no attention) gets the operation by rebuild. The deleted values go into that chunk's store, and the chunk stays evictable (a rebuild does not count as an edit and leaves `chunkHoldReason` unchanged); evicting and reloading it applies the same operation again from the record. Chunks that do not meet the conditions get it through internal `APPLY_EDITS`; they are already pinned by edits or history. In stores outside chunked mode, the operation is always applied with `APPLY_EDITS`.
  - Evaluate the conditions for every chunk first, on the state before the operation. Applying `insertColumn(0)` with `APPLY_EDITS` puts a delimiter at the start of a chunk, and reed then treats the previous chunk as touched by an edit too. Evaluating while applying would spread unevictable chunks backward. Even when evaluated first, the one chunk just before becomes unevictable.
- **The record is document state**: the record is held as document state, not history. Discarding history does not remove it (the operation becomes a committed change that can no longer be undone).
- **Applying on load**: the reducer does this inside `LOAD_CHUNK(S)` (see §A.11.5 for why). It first checks the length of the given bytes against the declared `byteLength` (the declared `byteLength` and its prefix sums keep the length before column operations and do not change; see the length layers in §A.2.4). It then applies the column map in a single pass, and in the same pass sums the bytes of each column (used by rule 4 in §A.11.7) and extracts the values of deleted columns. If no column operation has been recorded, it neither transforms nor scans, and uses the given bytes as they are.
- **Cost (measured)**: building the column map from 1,000 operations takes 0.07 ms with 20 columns and 0.2 ms with 1,000. Applying it to a 64 KB chunk takes 0.3–0.5 ms, including summing column lengths and extracting deleted values (measured with 20 and 1,000 columns, and 1 and 1,000 operations). The record takes about 20 B per operation, not counting the ID. So no automatic process folds the record in.
- **No API clears the record**: an evicted chunk is transformed from the record every time it reloads, so the record is needed as long as the loader's bytes are not replaced. Applying it to every chunk and clearing it would require keeping every chunk resident and pinned, which conflicts with `maxLoadedBytes`. To get rid of the record, reopen a file written by `exportTable` (the new store starts with an empty record).
- **Line numbers**: column operations do not change `lineCount`, so file-wide line numbers do not shift.
- **Lengths**: `maxLoadedBytes` counts the lengths after column operations and the deleted values kept with chunks. The prefix sums of the declared `byteLength` stay positions before column operations. The loader decides where in the original file to read (the length layers in §A.2.4).
- **Eviction**: a chunk that only had recorded operations applied (on load or by rebuild), with no user edits, may be evicted. Reloading it applies the same operations again. Rule 5 in §A.11.7 says which chunks logical entries pin.
- **Values of deleted columns**: a column operation only changes which columns are visible; no values are thrown away. They are not put into history entries either, but kept with the document in two parts. The values of deleted rows are kept the same way.
  - Values from the original file: kept in a store attached to the chunk, one run of bytes per original column. They are not turned into strings, so they can be written back exactly. Their memory counts toward `maxLoadedBytes`, and they are discarded when the chunk is evicted. Reloading recovers them from the original file (reloading already assumes a loader that returns the same bytes). They can be recovered for edited chunks too, because the original bytes stay in the chunk's buffer. A store outside chunked mode treats the whole document as one chunk.
  - Edited values: only values that differ from the original file (from empty for rows inserted later, and from the shared value for inserted columns) are kept in the document state, keyed by row and column references. There is one per edited cell, so keys do not make this large. The chunk of a row holding such a value is not evicted.
- **Edits in hidden rows and columns**: another participant may be editing a cell at the moment its row or column is deleted. That edit is not discarded; it is applied to the edited values while the cell stays hidden. Undoing the delete brings back the value after the edit. Undo/redo of a cell replacement is applied the same way when the cell is hidden.
- **When values are discarded**: in a store with `collaboration` set to `false`, once no entry on either the undo or the redo stack refers to an operation, the values of the rows and columns it leaves hidden are discarded. From then on they cannot come back. The marks in the row table and in the record of column operations (references, order, operation IDs) stay after the values are discarded. If the marks were discarded too, the ends of ranges held by the reference layer, for example, could stop resolving without any notification (§A.10.5). Marks are small: one per range of consecutive numbers. In a store with `collaboration` set to `true`, the values are kept too, because another participant may still cancel the operation (when they may be discarded is open; §A.12 item 23).
- **Size of history**: entries for row and column operations hold no values, so loading chunks never grows history, and a load never causes old history to be discarded.
- **Row table**: for loaded chunks, the document state holds the order of rows, hidden rows included. Consecutively numbered rows are kept as one range (`RowRange`), and each range carries the IDs of the operations that inserted and deleted it and its placement key. A chunk with no row inserts or deletes takes a single range.
  - A row is visible under the same condition as a column: the operation that inserted it is not canceled, and there is no delete that is not canceled.
  - Row references and row numbers are converted into each other with this table and the line index. Ranges are looked up by chunk number for original rows and by operation ID for inserted rows.
  - The values of deleted columns attached to a chunk follow the row order of the original chunk. Inserting or deleting rows does not break the match, because they are looked up by the number in the reference.
  - A chunk whose original rows were deleted has edited text, so it is not evicted, and its original bytes stay in the chunk's buffer. Undoing the row delete takes the values from there and lays any edited values over them.
- **Undo / redo**: one logical entry per column operation represents both the resident rows and the recorded operation. Undo cancels the operation with that ID in the record and reverts the resident rows. Unloaded chunks are transformed by the record as it stands after the cancellation the next time they load.
- **Undo for chunks transformed on load or by rebuild (rebuild)**: a chunk that meets all of the following is reverted by rebuilding rather than by text edits. The inverse transform is applied using the deleted values kept with the chunk, and the chunk's piece is replaced.
  - It has never been edited (`chunkHoldReason` is `null`; not even split by a delete)
  - No history points inside it (under any eviction policy)
  - No attention lies inside it
  - Then the only anchors that can point inside the chunk are selections, which are mapped through cell coordinates (row, column, offset in cell).
  - Chunks that do not meet the conditions are reverted with internal `APPLY_EDITS`. A chunk reverted with text edits can never be evicted again, but such a chunk is already held by its edits or history. A column operation applied by rebuild may also be reverted with `APPLY_EDITS` (for example, when the chunk was edited later). Rule 4 in §A.11.7 keeps history positions from drifting in every combination.
- **Checkpoints**: save the following (part of the 7.0.0 format change): the record of column operations (IDs and whether each is canceled), the original column count, each chunk's column lengths (if counted), the row table, and the values of deleted rows and columns (those from the original file and the edited ones). Without the values, `deleteColumn` could not be undone after a restore. The implementation saves loaded chunks with the bytes of the file and the list of columns they were rewritten for. The values of deleted columns and the column lengths then follow from the bytes, so they are not saved, and the declared `byteLength` is checked as for any chunk.
- **Export**: `exportTable` reads every chunk in order and writes it out while applying the recorded operations. Unloaded chunks are read through the loader passed to it (§A.2.4). Hidden rows and columns are not written.

#### A.11.7 Undo stack consistency (rules)

One undo stack mixes text entries (ordinary typing) and logical entries (`doc.table.*` operations). Five rules keep them consistent.

1. **Reverting restores identical state**: undo/redo restores the bytes of the affected chunks to exactly what they were when the entry was recorded. Undo is LIFO, so the state when an entry is reverted equals the state right after it was recorded. "State" here means document content, not which chunks are loaded. After remote operations arrive, no text entries are left. Logical entries hold only references and IDs, so they can be reverted as they are (§A.11.8).
2. **Transforms are deterministic**: a load-time transform depends only on the original bytes and the list of operations applied. A chunk evicted and reloaded gets the same bytes as before.
3. **Internal edits are not recorded**: as in §A.11.3.
4. **The base for history positions does not depend on how an operation was applied**: history positions are based on the sum of loaded chunk lengths. Define that length (the base length) as "the length this chunk would have, unedited, with the current record of column operations applied". It is the same whether an operation was applied by rebuild or with `APPLY_EDITS`. It is computed from the total bytes of each original column (column count × 4 B per chunk). For chunks already loaded, the totals are counted at the first column operation, from the original bytes that remain in the chunk's buffer. For chunks loaded after that, they are counted in the same pass as the transform on load (§A.11.6). They are not counted while there are no column operations, because counting on every load would slow loading by about 10% (16 ms against 162 ms for 16 MB; Appendix C).
5. **Which chunks are pinned**: the following entries pin chunks the way text edits do.
   - A cell replacement's entry pins the original chunk of its row. Without the chunk, there is nowhere to put the value back.
   - A row operation's entry holds no position and pins no chunk. Instead, a chunk with inserted rows inside it is pinned, even while those rows are hidden. The same holds for rows whose insert was undone and has left history, because their marks stay. If it were evicted and reloaded, the inserted rows could not be put back in the middle of its original rows. A chunk whose original rows were deleted has edited text, so it is already pinned.
   - A column operation's entry pins no chunk. Separately from history, a chunk holding an edited value in a hidden row or column is pinned (§A.11.6). Reloading it would mean putting the edited value back, which breaks the premise that an unedited chunk can be restored from the record alone.
   - A text entry pointing exactly at a chunk's start counts as inside that chunk. reed's current check does not count the start as inside. In cell mode, an insert at the start edits the chunk's first row (§A.8.10), so it cannot be replayed without the chunk.
   - Even on the paths that evict by discarding history (`"drop"`, `overLimit`, `EVICT_CHUNKS`), refuse to evict a chunk with inserted rows inside it or a chunk holding an edited value in a hidden row or column, because document contents, not history, would be lost.

The implementation differs from the text above in these points.

- Every history entry of a table store names cells in its selections, text entries included
- Edited values of hidden rows and columns are kept by block, so a lookup does not scan the whole table
- Setting a cell to the text it holds records nothing
- A chunk is rebuilt when its text is unedited and no attention lies in it. History that points inside it does not prevent the rebuild. Undo reaches that entry only after the columns are back, and the bytes with them
- `table-change` works out `changes` when a listener first reads them. An event store therefore pays nothing for the positions of ordinary typing unless someone wants them
- The `affectedRanges` of a column operation is one range for the whole text, chunked or not. Every resident row changes, and the resident text is one piece
- The parts only collaboration needs come with it. These are the `collaboration` option, `applyRemote`, `transform`, the sequence number, reverting an operation by an action, and the rule for zero visible columns. Without collaboration, undo runs in order and cannot reach zero columns that way

Undo/redo has the following exceptions.

- **Cells whose value has changed**: if, when a cell replacement is undone, the cell's value differs from the entry's value after, the cell is left alone (for redo, if it differs from the value before). This keeps a participant's undo from erasing someone else's edit. The same applies when a participant types into the same cell after `setCell` and a remote change then clears the history of that typing: the value differs, so the cell is left alone.
- **Grouped operations**: when one entry holds several changes, all of them are reverted, from last to first. A cell that cannot be reverted is skipped on its own and the rest are reverted. Skipped changes are not moved to the redo stack either.
- **When no column would be visible**: judged on the result of reverting the whole group. If it would leave zero columns, nothing is reverted and the entry is discarded.
- **When there is nothing to revert**: if every change was skipped or the entry was discarded, the next older entry is reverted instead. This avoids undos that appear to do nothing.

Why rule 4 is needed: using the length of the chunk's bytes as the base breaks on the following steps (confirmed by emulating a rebuild on 6.0.0).

1. Type `E` into a cell of chunk 1. The history position is "byte 1 after the end of chunk 0"
2. Run `insertColumn(0)`. Chunk 0 gets it by rebuild, and its base length grows from 12 to 14
3. Undo the column. The delimiter inserted at the start of chunk 1 touches chunk 0, so chunk 0 is reverted with `APPLY_EDITS`. The text is back to what it was, but the length of its bytes stays at 14
4. Undo once more. The position is off by 2 bytes, so a delimiter is deleted instead of `E` (the row should return to `a1|b1` but becomes `aE1b1`)

With rule 4, the base length returns to 12 in step 3, so nothing drifts. In an edited chunk, the actual change in bytes differs from the change in base length, but undo is LIFO, so that difference is undone too.

The rules were checked with randomized runs on a model (Appendix C). With `setCell`, `pasteCells`, operations on several rows or columns, and `groupHistory` included, there were 0 failures in 20,000 runs. There were also 0 in 6,000 runs with the history limit set to 4 and the rule that discards values of rows and columns no longer in history (§A.11.6). Removing rule 4, any item of rule 5, or the byte deltas used by the eviction check (§A.11.5), one at a time, caused failures every time, so none of these can be left out. The implementation is pinned by the same tests (§A.9).

#### A.11.8 Scope of transform for collaboration

reed does not provide a complete collaboration system (spec/04). A central server is assumed to order operations, so transforms only need to satisfy TP1 (applying two operations in either order converges to the same state).

```ts
/** An edit inside a cell. start and end are byte positions in the cell */
interface CellEditChange {
  readonly type: "cell-edit";
  readonly row: RowRef;
  readonly column: ColumnRef;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

type TableRemoteChange = TableChange | CellEditChange;

/** The table-change event */
interface TableChangeEvent {
  readonly type: "table-change";
  readonly changes: readonly TableRemoteChange[];
  /** true when remote operations were applied */
  readonly remote: boolean;
  /** Sequence number of local operations. Remote operations do not advance it */
  readonly localSequence: number;
  readonly prevState: DocumentState;
  readonly nextState: DocumentState;
}

/** doc.table.applyRemote. localSequence is the last local operation the transform took into account */
declare function applyRemote(
  changes: readonly TableRemoteChange[],
  options: { readonly localSequence: number },
): void;

/** Rewrites a so it can be applied after b. priority says which of the two was confirmed first */
declare function transform(
  a: readonly TableRemoteChange[],
  b: readonly TableRemoteChange[],
  priority: "a" | "b",
): readonly TableRemoteChange[];
```

- **Where transforms run**: reed only provides the transform function and an entry point for applying transformed operations. The app keeps the list of its own unconfirmed operations, acknowledgments, and resending. The server transforms an incoming operation against the operations its sender has not seen yet, fixes the order, and sends it to everyone. A participant transforms incoming operations against its own unconfirmed operations before applying them. Both use the same `transform`. Transforming needs only the operations, so the server does not have to hold the document.
- **Precondition**: everyone opens the same file with the same split into chunks, because row references and placement keys use chunk numbers. Share `plan.metadata` and `plan.columns` between participants and check that they match on connecting; do not rely on planning again with the same target size. Give someone who joins later either the file and every operation so far, or a checkpoint. The checkpoint is made by a participant with no unconfirmed operations. The receiver clears the undo/redo history with `HISTORY_CLEAR` after restoring it; otherwise they could undo the operations of whoever made it.
- **Sending**: after every local operation (including ordinary typing, undo, and redo), the store reports what to send in the `changes` of a `table-change` event. Ordinary typing is also given by row reference, column reference, and position in the cell, because byte positions in the document do not match between participants with different chunks loaded. The event also fires when remote operations are applied, so the app sends only events whose `remote` is `false`. The origin of a reed event does not say whether it is local or remote, so this field is what tells them apart.
- **Entry point**: remote operations arrive through `doc.table.applyRemote(changes, { localSequence })`. The table layer checks the contents (§A.5.4) and then applies them with internal edits (`APPLY_EDITS` or rebuild; column operations on unloaded chunks are recorded). Remote operations are not put on the local undo stack. Text entries are cleared, as with `APPLY_REMOTE`. Logical entries hold only references and IDs, so they stay without being rewritten.
- **Sequence number (`localSequence`)**: an app learns of its own operations only through `table-change`, and events can arrive later than the operations. Inside a transaction they do not arrive until the commit, in a `subscribe` listener they have not arrived yet, and when handlers keep dispatching past the re-entrancy limit they are dropped (all confirmed on 6.0.0). Applying a remote operation in that window skips the transform against local operations the app does not know of yet, and the participants' contents diverge. So:
  - Advance the number by one for every local operation and put it in `table-change`. The app passes `applyRemote` the number of the last local operation used in the transform. If it is not the latest, the call is rejected without changing the state. The app handles the events that arrive, transforms the operation again from the form in which it was received, and passes it again.
  - Reject `applyRemote` in the middle of a transaction, because a rollback would also remove the remote operation just applied.
  - Keep the number in the document state, so that rolling back a transaction restores it. Otherwise a number the app never saw would remain and every later operation would be rejected. It is not saved in checkpoints; a restored store starts from 0.
  - A transform changes not only the other side's operation but also the list of the app's own unconfirmed operations. Update that list only after `applyRemote` succeeds.
  - A gap in the numbers means an event was dropped. Some operation was never sent, so reopen the document.
- **Operations on unloaded rows**: when a row insert or delete or a cell edit points at a row of an unloaded chunk, reject it without changing the state and throw an error naming the chunks needed, which are known from the row references. The app loads those chunks and passes it again, transforming it anew if there were local operations while the chunks were loading. Operations must be applied in order, so later ones wait until then. Column operations can be applied even with unloaded chunks.
- **Pinned chunks**: as a result, every participant loads any chunk in which someone has edited a row or cell, and can no longer evict it. Holding operations for unloaded chunks and applying them on load is not part of 7.0.0 (§A.12 item 25).
- **Undoing row and column operations**: send only a cancellation that names the operation's ID (`RevertChange`), with no values. Every participant has the same file open and applies the same edits to hidden rows and columns, so the same values come back.
- **Inserting rows**: send the values of the sender's visible columns (`columns`). Cells in columns not listed in `columns` (new columns that only the receiver has, or deleted columns) get the shared value of the column (inserted columns) or an empty value (original columns).
- **Division of work with `APPLY_REMOTE`**: a store with `collaboration: true` rejects `APPLY_REMOTE` and receives everything through `doc.table.applyRemote` (§A.5.4).
- **What is visible after an undo**: when two participants delete the same row or column and one of them undoes it, it stays hidden while the other delete remains. When both undo, exactly one copy comes back.

| Combination                                               | Rule                                                                                                                                                                  |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Row inserts (same anchor row and side)                    | Same order as applying them one by one as confirmed: the one confirmed first ends up farther from the anchor row                                                      |
| Row inserts (no anchor row)                               | The one confirmed first goes first                                                                                                                                    |
| Column inserts (same anchor column)                       | The one confirmed first goes first                                                                                                                                    |
| Edits inside the same cell                                | Transformed as text inside the cell. Replacing a range is transformed as a delete and an insert. For inserts at the same position, the one confirmed first goes first |
| Replacing a whole cell and editing inside it              | The replaced value stays, regardless of order                                                                                                                         |
| Replacing the same cell                                   | The one confirmed later stays                                                                                                                                         |
| Cancellations of the same operation (`revert`)            | The one confirmed later stays. This happens when two documents were restored from one checkpoint, history included                                                    |
| All other combinations (including row and column deletes) | Not transformed. They name their targets by reference, and edits in hidden rows and columns are applied too                                                           |

- Inserts at the same position are transformed by moving the anchor to the rows or columns the other side inserted. When the other side's insert lands inside a deletion within a cell, one operation splits into two, so the result of a transform is an array of operations.
- **Why rows and columns are not named by position**: a cancellation holds only an operation ID, so how far to shift a position cannot be decided from the two operations alone. For example, with `b` deleted from `a|b|c`, if A undoes that delete while B types into the second column (`c`), the text lands in `b` in A's document. The same happens with rows.
- **Why values are not sent with operations**: when two participants delete the same row or column at the same time and both undo, it becomes visible only when the second cancellation arrives. If values traveled with cancellations, which values came back would depend on the order of arrival and differ between participants (confirmed on the model).
- Out of scope: moving rows or columns and merging cells (7.0.0 has no such operations).
- **What has been checked**: on a model where a server and three documents with different chunks loaded exchange operations at random while still holding unconfirmed ones, the contents matched once everything had arrived, and typed text stayed in the same row and column (0 failures in 6,000 runs; Appendix C). The runs include operations on several rows or columns, `setCell`, `pasteCells`, `groupHistory`, and undo/redo of all of them. A model that adds transactions, rollbacks, and events arriving late also had 0 failures in 6,000 runs. Behavior in reed itself has not been checked yet.
- **Values that can be lost**: when two participants edit the same cell at the same time and one of them uses `setCell`, the other's typing is lost. Every participant gets the same result. Text typed into a deleted row or column is not lost; it comes back when the delete is undone.
- Text entries are still cleared by remote changes (for ordinary typing, F8 remains). In an app that commits typing with `setCell`, undo of committed edits survives.

### A.12. Open questions

1. ~~How should `insertColumn` / `deleteColumn` handle unloaded rows?~~ → **Decided**: apply them on load (§A.11.6). They ship with logical history in 7.0.0.
2. For very wide rows, should the cell index be a blocked array or a small tree?
3. ~~Should the format be a store option or an argument to each API?~~ → **Decided**: the format is fixed (§A.2). The `table` option only holds when loaded text is validated (`validateOnLoad`) and whether the store is used for collaboration (`collaboration`). Read functions stay pure functions of the state.
4. ~~Should there be helper APIs for moving a cursor within the encoded representation?~~ → **Mostly unnecessary** (§A.2.3 item 3). Only cells whose values contain LF, CR, US, or DLE have different display and text positions. Edit such cells in a separate store holding the decoded value and commit with `setCell`.
5. ~~Should quoted CSV be supported?~~ → **Decided**: convert to the canonical form before loading (§A.2.4). reed itself does not interpret quotes.
6. ~~Should R3 allow chunks holding a line longer than `chunkSize`, or reject them?~~ → **Decided**: cell mode ships in 7.0.0, which removes `chunkSize`, so there is no limit check. A line longer than the target size gets a chunk of its own, and the largest chunk size before loading is known up front as the largest `byteLength` in the metadata (§A.8.1, §A.8.9). Overall memory, including growth from `insertColumn` applied on load and from edits, is managed with `maxLoadedBytes`.
7. ~~Should R5's byte budget ship in 6.3.0 or in a later minor release?~~ → **Decided**: it ships in 6.3.0 as `maxLoadedBytes` for every mode (main text 6.3.0).
8. ~~How should per-cell references (such as formula references) be designed in a separate layer holding row and column IDs?~~ → **Decided (§A.10)**: the reference layer lives outside reed and is keyed by `RowRef` and `ColumnRef`. `idColumn`, which puts row and column IDs into the text, and the axis layer are not adopted.
9. To reduce the cost of `validateOnLoad: "eager"`, should the canonical-form check be folded into the newline scan reed performs when building the line index?
10. ~~For references to rows not loaded yet, how should the row-ID-to-chunk map be kept?~~ → **Decided**: it is not needed. `RowRef` holds the chunk number and the row number within it (§A.10).
11. When there are many range references, how should the reference layer find the ranges that contain a changed cell? This is outside reed and is decided when the reference layer is built.
12. Should reed itself improve the attention migration cost (§A.10.1)? Keeping each piece's attentions in a tree ordered by boundary and splitting that tree on a piece split could bring migration down to O(log k) (k = attentions in that piece; not verified).
13. ~~Order and position consistency when text entries and logical entries are mixed in one undo stack~~ → **Decided**: kept by the five rules in §A.11.7. The length used as the base for history positions does not depend on how a column operation was applied. Rebuilds are limited to chunks with no history inside.
14. ~~For which combinations to implement `transform` between concurrent structural operations~~ → **Decided**: as in the table in §A.11.8. Rows and columns are both named by reference, so only inserts at the same position and edits to the same cell need transforming. Moving rows/columns and merging cells are out of scope. A central server orders operations, so only TP1 is required.
15. ~~How `historyMaxBytes` counts values removed by row and column deletes~~ → **Decided**: the values of deleted rows and columns are kept with the document, not in history. In a store with `collaboration` set to `false`, only the values discarded together with an entry count toward that entry's size (§A.11.3, §A.11.6).
16. ~~The cost of compose and the size of the record when many column operations to apply on load accumulate~~ → **Decided**: no automatic folding process. Building the column map from 1,000 operations took at most 0.2 ms, applying it to a 64 KB chunk 0.3–0.5 ms, and the record about 20 B per operation (not counting the ID). No API clears the record either (it is needed every time an evicted chunk reloads). To get rid of the record, reopen a file written by `exportTable`. The record is document state and is not removed when history is discarded (§A.11.6).
17. ~~How to implement rebuilding chunks transformed on load at undo time~~ → **Decided**: add an internal operation that replaces a chunk's piece. Use it only for chunks that have never been edited (`chunkHoldReason` is `null`), have no history inside, and have no attention; map selections through cell coordinates. Other chunks are reverted with internal `APPLY_EDITS`. Applying a column operation to resident chunks uses rebuild under the same conditions, so those chunks stay evictable (§A.11.6).
18. ~~Whether to warn before a chunk load that would discard old history~~ → **Decided**: no warning mechanism is needed. Values deleted at load time are kept with the chunk rather than in history, counted toward `maxLoadedBytes`, and discarded on eviction (they can be recovered from the original file). Loading never grows history (§A.11.6).
19. ~~Whether the loader or the reducer applies column operations on load~~ → **Decided**: the reducer, inside `LOAD_CHUNK(S)`. The columns are right even when a column operation runs during a fetch, and the action shape does not change (§A.11.5).
20. ~~How to tell collaborators about undoing a column operation in a document with unloaded rows~~ → **Decided**: give row and column operations IDs, keep deleted rows and columns with a mark, and send undo as "cancel this ID". No values are sent; each participant keeps them with its document (§A.11.6, §A.11.8).
21. ~~Whether declaring is required outside cell mode after `chunkSize` is removed~~ → **Decided**: it stays optional. Files of unknown size can still be read (§A.8.9).
22. Convergence of `transform` for concurrent operations (TP1) has been checked on the model. Check it in the implementation in reed itself (§A.11.8).
23. When, in collaboration, the edited values of deleted rows and columns may be discarded (the marks are never discarded; §A.11.6). The server would have to decide, and announce, that no participant can cancel the operation any more and that no more operations naming those rows or columns will arrive. Until then they stay in the state and in checkpoints (§A.11.6).
24. ~~Should undo of `setCell` and `pasteCells` survive remote changes?~~ → **Decided**: yes. They become logical entries holding the row and column references and the values before and after. Undo leaves cells alone that another participant has changed (§A.11.3, §A.11.7).
25. Whether, in collaboration, to hold operations on rows of unloaded chunks per chunk and apply them on load. With this, participants would no longer have to load every chunk someone has edited (§A.11.8). It is not in 7.0.0 and will be considered when needed.
26. Whether to make the history of a large `pasteCells` smaller. It takes about 256 B per cell, or about 25 MB for 100k cells. Joining the values of consecutive rows and columns would make it smaller. In 7.0.0, `historyMaxBytes` only puts a limit on it.

---

## Appendix B: Piece-tree optimization prototype patch (6.1.0)

A diff against 6.0.0 (commit `d3a4547`). Only `src/store/core/piece-table.ts` changes.

- Find the piece covering the position one byte before the insert, with a single lookup
- If that piece can be extended (it ends there, is an add piece, ends at the end of the add buffer, and has the same placement key), extend its length and copy the path up to the root
- Otherwise, advance the lookup result by one byte and hand it to the existing split/boundary code

```diff
diff --git a/src/store/core/piece-table.ts b/src/store/core/piece-table.ts
index c4a618d..5436f10 100644
--- a/src/store/core/piece-table.ts
+++ b/src/store/core/piece-table.ts
@@ -688,8 +688,39 @@ function insertAddPiece(
     });
   }

-  const location: LogCost<PieceLocation | null> =
-    findPieceAtPosition(state.root, position) ?? $proveCtx($beginCost("O(log n)"), null);
+  // Prototype: one search at position - 1 serves both the extend check and
+  // the regular split/boundary paths.
+  let location: LogCost<PieceLocation | null>;
+  const prev = position > 0 ? findPieceAtPosition(state.root, byteOffset(position - 1)) : null;
+  if (prev !== null) {
+    if (
+      prev.offsetInPiece + 1 === prev.node.length &&
+      addBuffer !== state.addBuffer &&
+      prev.node.bufferType === "add" &&
+      prev.node.start + prev.node.length === newAddStart &&
+      prev.node.afterChunk === key
+    ) {
+      let n: PieceNode = withPieceNode(prev.node, { length: byteLength(prev.node.length + length) });
+      for (let i = prev.path.length - 1; i >= 0; i--) {
+        const e = prev.path[i]!;
+        n = withPieceNode(e.node, e.direction === "left" ? { left: n } : { right: n });
+      }
+      return $proveCtx($beginCost("O(n)"), {
+        state: freezePieceTableState({
+          ...state,
+          root: carryPieceIdentityIndex(state.root, n),
+          addBuffer,
+          totalLength: state.totalLength + length,
+          nextPieceID,
+        }),
+        insertedByteLength: length,
+        splits: [],
+      });
+    }
+    location = { ...prev, offsetInPiece: prev.offsetInPiece + 1 } as LogCost<PieceLocation>;
+  } else {
+    location = findPieceAtPosition(state.root, position) ?? $proveCtx($beginCost("O(log n)"), null);
+  }
   // Capture the split reported by the $andThen callback.
   let capturedSplit: SplitRecord | null = null;

```

Test results at the time of the prototype:

- Existing tests: 1,905 of 1,906 pass. The failing one is the first item under "Required before merging" in 6.1.0
- Randomized tests (Appendix C): 0 failures in 3,000 ASCII runs and 3,000 multibyte runs. These do not cover attention
- Comparison with 6.0.0 including attention (Appendix C): 3,446 of 27,401 runs ended with different attention ranges (6.1.0, item 3 under "Required before merging")

---

## Appendix C: Benchmark conditions

- Environment: Node.js on Linux in this session's cloud workspace. Values vary by environment, so compare only values measured in the same environment
- Availability: `pnpm bench:compare` covers loading, sequential typing, random inserts, reconciliation, the viewport, and attention counts. `src/store/core/line-node-identity.test.ts` covers the line-node invariant. The models and the remaining one-off scripts described here are not in the repository (item 4 of 6.0.1)
- Procedure: load the `dist/reed.js` built with `vite build` for the before and after versions in separate processes, take the median of 5–7 runs, and alternate the versions being compared
- Main workloads:

| Name                | Description                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| Load                | `createDocumentStore` on a 20-column × 100k-row TSV (about 18.8 MB)                                   |
| Sequential typing   | Insert 20,000 characters one at a time at one place in a 200k-line document (`reconcileMode: "none"`) |
| Random inserts      | Insert one character 20,000 times at non-adjacent positions                                           |
| Full reconciliation | Insert one character at the start and call `reconcileNow()`, 30 times                                 |
| Viewport            | Call `rendering.getVisibleLines` (40 lines) 5,000 times                                               |
| Render frame        | After each single-character replacement, read a 40-row × 20-column viewport                           |
| Column insert       | Build an action inserting `\t` at the 5th delimiter of each of 100k rows and apply them with `batch`  |

- Eviction across a row boundary (main text F10): with `chunkSize: 16`, declare metadata for the row-aligned chunks `"a\tb\nc\td\n"`, `"e\tf\ng\th\n"`, and `"i\tj\n"` (passing `number of chunks × chunkSize` as `totalFileSize`), and load chunks 0 and 1. Delete the newline at the end of chunk 0 (resident offset 7), then evict chunk 1
- Characters treated as line breaks: call `createDocumentStore` on short texts containing LF, CRLF, lone CR, U+2028, NEL (U+0085), and VT/FF, and count the lines
- Delimiter candidates (NUL and US): for two-line texts using each as the delimiter, check an insert in the middle of a cell, row splitting, `getVisibleLines`, a checkpoint `encode`/`decode` round trip, and undo
- Canonical-form validation: for 19 MB of canonical text (100k rows × 20 columns), compare reed's load time with a naive second validation pass (the byte after each DLE, lone CRs, cells per row). For typing, insert 20,000 characters into a 200k-line document, with and without checking the inserted text and position before dispatch
- How `chunkSize` is used: search every file under `src` for `chunkSize` and classify each use outside tests and type definitions (mode switch, geometry validation, checkpoints, an unrelated argument with the same name)
- Heap per row: measure heap growth after `reconcileNow()` for documents of 100k and 1M rows (5 cells per row)
- Attention count vs. edit cost: create 0, 1,000, 10,000, and 40,000 attentions over cell ranges in a 20k-row document, then insert at random positions 2,000 times
- Holding deleted values: hold one column's values for 100k cells (about 7 characters each) as an object keyed by `(rowId, colId)`, a `Map`, an array, an LF-joined string, and its UTF-8 bytes, and measure heap growth after GC
- Column map and applying recorded column operations: generate 1 and 1,000 random column inserts and deletes, and time building a column map that keeps deleted columns with a mark, and applying it to a 64 KB canonical chunk (20 and 1,000 columns) with a simple implementation that splits each row on US and reorders (including summing column lengths and extracting the values of deleted columns). Median of 200 runs
- History limit and column insert: in a 3,000-row document (default `historyLimit: 1000`), make 5 ordinary edits, then apply with `batch` actions that insert a delimiter at the start of every row. Then undo everything and check whether the state before the column insert and the original state are restored
- Delta and TableEmbed: install quill-delta 5.1.0 and Quill 2's `tableEmbed.js` from npm. For A, make the whole text one Delta and build a Delta inserting `\t` at the 5th delimiter of each row. For B, apply "retain 5, insert one ID" in `columns` to table data holding row/column IDs and every cell. Time compose, invert, and transform against a concurrent one-cell edit for each
- Attention profile: create 40,000 attentions, insert 3,000 times, and map per-function self time from a `node --cpu-prof` profile back to source functions with the source map
- Randomized tests: split a file of at most 64 bytes into 8-byte chunks. Run 60 random steps of chunk loads/evictions, inserts/deletes/replaces, and undo/redo. Then undo everything, with chunk loads and evictions in between, and check that the original file is restored; then redo everything and check that the result matches the state right after the steps. The multibyte variant includes characters split across chunk boundaries
- Comparing the prototype with 6.0.0 (6.1.0): send the same 60 random actions (typing, inserts, deletes, undo/redo, attention creation) to both builds on a short unchunked document. After every step compare text, attention ranges, selection, and undo count, and stop the run at the first difference. The first 23,187 runs compared everything except attention ranges and showed no difference. A further 27,401 runs included them, and 3,446 differed
- File-wide lines at a gap (6.3.0): with `chunkSize: 7` and `totalFileSize: 20`, declare metadata for all three chunks of `"aaaa\nbbbb\ncccc\ndddd\n"`, load chunks 0 and 2, and read the resident text
- Reproducing the insert at a gap (§A.8.10): load only chunks 0 and 2, insert text or a row at the start of chunk 2, and then load chunk 1. Run it both with and without placing the caret. To check the fix, repeat the steps with the following row's placement key (1) on the caret
- Reproducing undo of a column operation (§A.11.7): 6.0.0 has no rebuild, so emulate it by evicting the chunk and loading the transformed bytes. Emulate internal `APPLY_EDITS` by making ordinary edits and then putting the history back
- Reproducing the eviction check (§A.11.5): type one character into chunk 2 and delete it, insert a row into chunk 0, and evict chunk 2. With the row insert as an ordinary entry, the eviction is refused; with no trace in history, it goes through
- Round-tripping values (§A.2.1, §A.2.2): on 6.0.0, load a chunk containing one invalid UTF-8 byte. Replace that cell, write it back from the string that was read, and compare the lengths. Also insert a lone surrogate and look at the character read back
- History size (6.2.0 in the main text, §A.11.3): create 100k changes each for a 1-byte insert and for `cell-set`, and divide the heap added after GC by the count (72 B and 256 B)
- Counting column lengths (rule 4 in §A.11.7): split 100k rows × 20 columns (16 MB) into 245 chunks of about 64 KB, and time loading every chunk and counting the length of each column in every chunk (median of 9 runs)
- Evicting a chunk with deleted rows (§A.8.3): load 3 chunks and delete all rows, the first row, or the last row of the middle one. Clear the history, evict with `overLimit`, and check that every case is refused
- Checking events and transactions (§A.11.8, 6.2.0 in the main text): in a 6.0.0 store with events, look at the events fired by undo/redo, the events when `historyLimit` is exceeded, the result of `APPLY_REMOTE` in a transaction that is then rolled back, the order when `APPLY_REMOTE` is dispatched from a `subscribe` listener, and the number of events delivered when handlers dispatch more than 100 levels deep
- Line-node invariant (6.0.1 in the main text): on 6.0.0, run chunk loads and evictions, inserts, deletes, same-length replacements, undo/redo, `APPLY_REMOTE`, and reconciliation at random. Before and after every step, check that if the same line node is still in use, the contents of its line have not changed. In 1,500 runs, 0 of 662,918 reused line nodes violated it
- Model of logical history (§A.11.7): a small model of a table with 4 chunks of 2–3 rows each and 3 columns, with row and column references, delete marks, placement keys, and history positions in bytes (it does not use reed itself). Run 60 random steps of chunk loads and evictions, ordinary typing, typing followed at once by deleting it, `setCell`, 2×2 pastes, inserts and deletes of 1–3 rows and 1–2 columns, groups of 2–4 operations, and undo/redo. A fixed share of column operations goes through `APPLY_EDITS` even for chunks that meet the rebuild conditions
  - After every step, compare the fully loaded contents with contents saved step by step, and check that each operation adds exactly one entry. At the end, undo everything and check that the original file is restored. 0 failures in 20,000 runs
  - With the history limit set to 4 and the rows and columns of operations no longer on either stack discarded, also 0 failures in 6,000 runs (values of 59,257 rows and columns in total discarded)
  - Failures with one rule removed (10,000 runs each): rule 4 (base length) 5,514; treating the chunk start as inside 12; byte deltas used by the eviction check 3; pinning by cell replacements 3; pinning chunks with inserted rows inside 3. The last three rarely come up at random, so each was also confirmed to break with steps written to trigger it
- Model of concurrent operations (§A.11.8): the same model, connecting a server and three documents with different chunks loaded (4 chunks of 1–2 rows each and 3 columns). Each document keeps operating without waiting for acknowledgments. Advance operations and deliveries in random order for 45 steps, then deliver everything and compare the contents. One run repeats this 3 times. The comparison covers the order and marks of rows and columns, visible and hidden values, and placement keys. Every typed character is different, so the test also checks that each one is still in the row and column where it was typed
  - 0 failures in 6,000 runs. Counted over a separate 1,500 runs, there were 9,392 undos and redos, 4,711 of them after a remote operation. Cell replacements were reverted 4,070 times and skipped 260 times because another participant had changed the cell
  - Model with late events and transactions: randomly mix learning of local operations late, applying a transformed operation some time later, and committing or rolling back transactions. 0 failures in 6,000 runs, during which 9,748 calls were rejected by the number and 7,512 in the middle of a transaction, and 17,070 transactions were rolled back. With one rule removed (1,500 runs each): without the number check, 101 diverged; without the rejection in transactions, 121 diverged or failed to apply; without restoring the number on rollback, 581 stopped accepting operations
  - Model of two documents sharing history: give one document the other's undo/redo history as well, and undo and redo in both. 0 failures in 6,000 runs. Without the rule that the later cancellation stays, 774
- Model of the reference layer (§A.10.5): connect a reference layer holding 6–14 cell and range references to the two models above. It can use only the information that corresponds to items 1–4 of §A.10.2. After every step, compare the results of recalculating only what the notifications call for with recalculating everything, and compare row numbers and results with a fully loaded document. With three documents, also compare the results between participants once everything has arrived
  - 0 failures in 6,000 runs each for one document, one document with the history limit set to 4, and three documents and a server. In one document, about 21% of 8.44 million reference checks were recalculated (1.73 million)
  - Failures with one rule removed (1,000 runs each): watching chunk loads and evictions 935; looking up what a cancellation affects 785; recalculating ranges on row inserts 296; keeping the marks after values are discarded (history limit 4) 365
  - Failures with one rule removed (1,500 runs each): applying edits in hidden rows and columns 1,350; order of columns at the same position 543; order of rows at the same position 162; order when there is no anchor row 3; placement key for `side: "after"` 1. Pinning chunks that hold edited values in hidden rows or columns: 40 in 6,000 runs
