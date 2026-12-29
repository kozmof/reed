# Reed document store invariants

These invariants keep the piece table, line index, and reconciliation lifecycle
consistent. A violation can corrupt data, break line-number lookups, or trigger
an assertion at a mode boundary such as `asEagerLineIndex`.

---

## 1. Piece Table Invariants

The piece table is an immutable red-black tree. Each `PieceNode` references a
contiguous byte range in `originalBuffer`, `addBuffer`, or a chunk map entry.

### 1.1 Subtree Aggregate Fields

Every `PieceNode` must satisfy:

```
node.subtreeLength === node.length
                     + (node.left?.subtreeLength  ?? 0)
                     + (node.right?.subtreeLength ?? 0)

node.subtreeAddLength === (node.bufferType === 'add' ? node.length : 0)
                        + (node.left?.subtreeAddLength  ?? 0)
                        + (node.right?.subtreeAddLength ?? 0)
```

These fields are recomputed automatically by `withPieceNode` whenever `left`,
`right`, or `length` changes. Never mutate them directly.

### 1.2 Red-Black Invariants

Standard RB-tree invariants hold after every structural operation:

- The root is always black.
- No red node has a red parent.
- Every path from root to null has the same number of black nodes
  (the black-height invariant).

Each structural operation has its own repair path:

| Operation                         | Repair                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------- |
| Insertion                         | `fixInsertWithPath` — rotations plus the red-uncle colour flip, propagating up the insertion path |
| Right-spine graft (chunk loading) | `fixRedViolations` — rotation only; valid because the uncle is known black                        |
| Deletion                          | `removeMinimum` / `repairLeftBlackDeficit` / `repairRightBlackDeficit`                            |
| Split and concatenation           | `joinBalanced` / `joinTrees`                                                                      |

Deletion reports a black deficit explicitly, as
`{ node, blackHeightDecreased }`, and each level either absorbs it or passes it
upward. `joinTrees` discharges the deficit from removing its join key before
either subtree's rank is read, and `joinBalanced` grafts at a node of matching
black height. Only the final root is normalised to black.

Use `fixRedViolations` only for its supported graft shape. It cannot repair a black deficit or a red uncle. Before v3.2.0 the deletion path used it alone and
recoloured the root to finish, which left the tree with red-red edges and
uneven black height after ordinary interior, prefix and suffix deletes. Document
text and the `subtreeLength` / `subtreeAddLength` aggregates stayed correct
throughout. Tree-shape assertions detected the failure when measured height reached
roughly twice the red-black bound under delete-heavy fragmentation.
`src/store/core/piece-table-rb.test.ts` pins the contract, and
`assertPieceTableInvariants(..., strictRedBlack = true)` additionally checks
`height <= 2*log2(n + 1)`.

### 1.3 Immutability

All `PieceNode` values are frozen (`Object.freeze`). Tree operations return new
nodes with structural sharing and never mutate existing nodes.

### 1.4 Chunk Piece Ordering

An in-order traversal visits chunk pieces in `chunkIndex` order.

Every piece has a placement key. Chunks with an index at or below the key lie
wholly before the piece, and higher chunks lie after it.

- chunk piece of chunk `i` — `i - 1`
- add piece — its stored `afterChunk`
- original piece — `-1`

Keys never decrease in document order. Loading places a chunk `c` at
`keySpan(root, c).start`, before the first piece whose key is at least `c`.
`pieceTableInsert` throws a `RangeError` if the caller supplies a key that
violates this order at the insertion point (see `keyFitsAt`). Undo and redo
check each change before applying it with `changeReplayFailure` (see
`src/store/features/history-anchor.ts`). A change whose range or key does not
fit throws `StaleHistoryChangeError`, and the entry is dropped with
`history-drop`. Checkpoint restore simulates replay of each stack to check the same rule.
Use `pieceTableInsertFitted` when the caller has already derived a fitting key
from the same document. An add piece key is always below
`nextExpectedChunk`, so a sequential first load can append at the end. See
`src/store/core/chunk-anchor.ts`.

### 1.5 Declared Chunk Layout

`chunkOffsets` is `null` or a complete layout. A complete layout has metadata for every chunk
from 0. `chunkOffsets[i + 1] - chunkOffsets[i]` equals the declared `byteLength` of chunk `i`,
and the last offset equals `totalFileSize`. It is set by the declaration that
completes it, and does not change after that. No chunk past its end has ever loaded, so
`nextExpectedChunk` is at most the number of chunks.

A chunked table with a `totalFileSize` of 0 is an empty file. Its layout is `[0]` from the start.

The length of a loaded chunk equals its declared `byteLength`, if it has one. Declared lengths
never add up to more than a known `totalFileSize`.

### 1.6 UTF-8 boundaries

Every edit range, stored selection, and store-managed attention endpoint must fall on a UTF-8 code-point boundary. The reducer checks these positions before changing state. `query.getText` applies the same rule to bounded public reads.

Use `query.isUtf8Boundary` when a byte position comes from an external source. Rendering conversions return `null` or throw `RangeError` when a byte position splits an encoded code point.

Low-level piece-table and caller-owned attention helpers operate on trusted positions. Validate their offsets at the public boundary before calling them.

---

## 2. Line Index Invariants

The line index is an immutable Red-Black tree of `LineIndexNode` values.  
It can be in one of two evaluation modes:

| Mode      | `documentOffset`                        | `dirtyRanges`                            | `rebuildPending` |
| --------- | --------------------------------------- | ---------------------------------------- | ---------------- |
| `'eager'` | Always `number` (accurate byte offset)  | Empty array `[]`                         | `false`          |
| `'lazy'`  | May be `null` (offset not yet computed) | Non-empty; describes pending corrections | `true`           |

### 2.1 `subtreeByteLength` Is Always Accurate

`node.subtreeByteLength` is the sum of `lineLength` for all nodes in the
subtree. It is updated by `withLineIndexNode` on every structural change and
is never marked dirty. Callers may rely on it for O(log n) byte-offset
arithmetic even in lazy mode.

### 2.2 `subtreeLineCount` Is Always Accurate

`node.subtreeLineCount` equals `1 + left.subtreeLineCount + right.subtreeLineCount`.
It is accurate in both modes and is used for O(log n) line-number lookups.

#### Tree height

Small multiline deletions use persistent red-black deletion, while large range
removals rebuild the retained lines once. Both paths preserve red-black
invariants. Insertion does the same, so line-index navigation is O(log n).

#### Unloaded line-count cache

`lineIndex.unloadedLineCount` equals the sum of
`unloadedLineCountsByChunk.values()`. Only `withLineIndexState` may replace the
per-chunk map, and it recomputes this aggregate so `getLineCountFromIndex`
remains O(1).

### 2.3 `documentOffset` in Eager Mode

In eager mode every node's `documentOffset` equals the byte offset of the
first byte of that line in the document. Specifically:

```
node.documentOffset === sum of lineLength for all lines before this line
```

`asEagerLineIndex` throws if `dirtyRanges.length !== 0 || rebuildPending`.
Call it only after reconciliation is complete.

`documentOffset` is a cache, not the source of truth. Reads derive offsets from
`subtreeByteLength` through `getLineStartOffset`, which is exact in both modes
(2.1). Reconciliation maintains the cache by deriving each repaired line's offset
from the same aggregates, so a repair does not depend on the recorded delta being
right, and a line inserted with a null offset gets a real one.

Maintaining the cache requires that every edit which moves later lines either
updates their offsets or records a dirty range describing the move. An edit that
does neither strands them, because reconciliation only visits lines a dirty range
covers.

#### Eager offset maintenance

`eagerStrategy` updates cached offsets synchronously. Newline-free changes update the edited line and shift every later cached offset. This costs O(n) in downstream lines. Store edits, undo, and redo use the lazy pipeline instead.

### 2.4 `documentOffset` in Lazy Mode

After an insert or delete, lines downstream of the edit have stale
`documentOffset` values, and a dirty range records the move. This holds for
newline-free edits too, which change no line count and so are easy to mistake for
pure length updates. The correct offset for line `L` is:

```
correct_offset(L) = node.documentOffset + sum of offsetDelta for all dirty
                    ranges that contain line L
```

`getOffsetDeltaForLine` computes this delta in O(K) time (K = number of dirty
ranges, ≤ 32 by default).

### 2.5 `lineLength` Is Always Accurate

`node.lineLength` is the byte length of the line, including its trailing
newline (if any). It is updated eagerly by `lineIndexInsert` / `lineIndexDelete`
and never requires reconciliation.

### 2.6 `lineCount` Is Always Accurate

`state.lineCount` equals the number of logical lines in the document (always
≥ 1, since an empty document has one empty line). Updated eagerly on every
insert/delete.

### 2.7 A Line's Content Never Changes Under the Same Node

A `LineIndexNode` that is still in the tree after an action stands for a line with
the same bytes as before. Every action that changes a line's bytes gives the line a
new node, even when its length stays the same. This holds for edits, `UNDO`,
`REDO`, `APPLY_REMOTE`, chunk loads, and evictions. Reconciliation can replace
nodes but never changes text.

The reverse does not hold. A rotation, an offset update, or a new child also
creates a new node for a line whose content is unchanged.

Data derived from a line's bytes can therefore be cached in a `WeakMap` keyed by
its node, without explicit invalidation. Do not cache the line's number or offset
this way, since both can change while the node stays. The randomized test in
`src/store/core/line-node-identity.test.ts` checks this rule.

---

## 3. Reconciliation Lifecycle Invariants

### 3.1 `rebuildPending` → Dirty Ranges Exist

`rebuildPending === true` if and only if `dirtyRanges` is
`"full-rebuild-needed"` or is a non-empty array. Both are reset to `false` /
`[]` together by `toEagerLineIndexState`.

### 3.2 `lastReconciledRevision` Monotonicity

`state.lineIndex.lastReconciledRevision` is set to `state.revision` at the time of
reconciliation. It never decreases during forward edits and reconciliation. Rollback can restore an earlier snapshot. A later document revision can reflect selection or metadata changes without making the line index dirty.

### 3.3 Dirty Range Merge Rules

`mergeDirtyRanges` maintains the following post-conditions:

- Result contains no overlapping ranges.
- Ranges are sorted by `startLine` ascending.
- If the number of merged ranges exceeds `maxDirtyRanges` (default 32), the
  entire result is collapsed to the list-level sentinel
  `"full-rebuild-needed"`.
- A sentinel input propagates to a sentinel output (no partial merging).

### 3.4 Sentinel Means Full Rebuild Required

When `dirtyRanges === "full-rebuild-needed"`, the individual `offsetDelta`
values have been discarded. Use `reconcileFull` to repair the whole index. The store calls it through `reconcileInPlace`. Incremental range reconciliation leaves the sentinel unchanged.

### 3.5 `reconcileRange` Is Idempotent on Non-Overlapping Windows

Calling `reconcileRange(state, a, b)` twice on the same state is equivalent to
calling it once, because the second call finds no dirty ranges in `[a, b]`.

### 3.6 `reconcileFull` Always Produces Eager State

`reconcileFull` always returns a `LineIndexState<'eager'>` regardless of its
input mode. After the call `dirtyRanges === []` and `rebuildPending === false`.

### 3.7 `rebuildLineIndex` Preserves `maxDirtyRanges`

`rebuildLineIndex(content)` creates a fresh state with default
`maxDirtyRanges: 32`. Any caller that rebuilds the tree must restore the
configured value from the previous state:

```ts
const rebuiltWithConfig = withLineIndexState(rebuilt, {
  maxDirtyRanges: state.lineIndex.maxDirtyRanges,
});
```

See `rebuildLineIndexFromPieceTableState` in `edit.ts`.

---

## 4. HistoryChange Byte-Length Invariant

Every `HistoryInsertChange`, `HistoryDeleteChange`, and `HistoryReplaceChange`
must satisfy:

```
change.byteLength === textEncoder.encode(change.text).byteLength
change.oldByteLength === textEncoder.encode(change.oldText).byteLength  // replace only
```

This invariant is enforced at construction time by `makeInsertChange`,
`makeDeleteChange`, and `makeReplaceChange` in `edit.ts`. Do not construct
`HistoryChange` objects with inline object literals.

---

## 5. Revision Semantics

This section is the single source of truth for the three monotonic counters on
`DocumentState`. Other docs and JSDoc point here rather than restating the rules.

### 5.1 `revision` — global state revision

`state.revision` is a global state revision, not a content version. It
increments by exactly 1 for the following actions when they change state.

- content edits — `INSERT`, `DELETE`, `REPLACE`, `APPLY_EDITS`, `APPLY_REMOTE`
- `SET_SELECTION`
- `HISTORY_CLEAR`, `UNDO`, `REDO` (including the drop described below)
- `MARK_SAVED`
- `LOAD_CHUNK`, `EVICT_CHUNK`

`LOAD_CHUNKS` and `EVICT_CHUNKS` increment it by 1 for each chunk they load
or evict, so one dispatch can raise it by more than 1, as dispatching the
single-chunk actions one by one would. Check for a newer revision with `next.revision > prev.revision`.

An `UNDO` or `REDO` whose entry no longer resolves against the current chunk
layout drops that entry and returns a new state with changed `history` and the next
`revision`, leaving the document unchanged. The event store reports it as a `history-drop` rather than a
`history-change`, reading the outcome the step recorded for the state it ran
on, so a listener that dispatches during notification does not change it. To
catch every history change, compare `state.history !== prev.history`.

Because it moves on selection and history actions too, `revision` alone cannot
tell you that content changed. To detect a content change, compare piece-table
reference identity in O(1). An unchanged piece-table reference means the text is unchanged. A changed reference can also reflect maintenance such as compaction.

### 5.2 Content-neutral operations MUST NOT increment `revision`

The following operations can produce a new immutable state reference and notify subscribers without incrementing `revision`.

- reconciliation (`reconcileNow` / `getEagerSnapshot`) — resolves line offsets
  in place, leaving the visible text unchanged
- `CREATE_ATTENTION` / `DELETE_ATTENTION` — mutate the piece-anchored reference
  layer only
- opening and closing a history group (`groupHistory`) — changes `state.history`
  only. A group that recorded nothing gives back the state it opened on
- `DECLARE_CHUNK_METADATA` — registers line counts for unloaded chunks

Describe these operations as producing a new immutable state reference without incrementing `revision`.

### 5.3 `selectionRevision`

Increments only on a `SET_SELECTION` that changes the selection. One with the
current ranges returns the same state, so neither `revision` nor
`selectionRevision` moves and no `selection-change` event fires. Inline
selections carried by a content edit do not move it.

The selection itself also moves on edits, `UNDO`/`REDO`, and chunk loads and
evictions, none of which move `selectionRevision`. Use
`state.selection !== prev.selection` to detect any selection change. Actions that leave the selection in
place keep the same object. To learn which action moved the selection, read
`origin.action` on the `selection-change` event.

### 5.4 `lineIndex.lastReconciledRevision`

Set to `state.revision` at reconciliation time, the revision before reconcile
rather than after, because reconciliation does not increment `revision`. It never
decreases during forward edits and reconciliation. Rollback can restore an earlier snapshot.
A lower `lastReconciledRevision` means the document revision has advanced. Check `query.isReconciledState(state)` to determine whether line-index work remains.

---

## 6. Checkpoint Restore Invariants

A checkpoint is untrusted input. `restoreCheckpoint` assembles no state until the payload has
been shown to satisfy the invariants above, and raises `CheckpointError` otherwise.

### 6.1 Aggregates and Offsets Are Rebuilt, Not Read

Restore stores no subtree aggregate and no line byte offset. Both trees are bulk-loaded through
`createPieceNode`, `createChunkPieceNode`, and `createLineIndexNode`, which recompute every
aggregate from the children, and line offsets are recomputed as prefix sums of the line
lengths. Invariants 1.1, 2.1, 2.2, and 2.3 therefore hold by construction on a restored state.

Bulk loading uses median-split recursion with the deepest real nodes colored red, so invariant
1.2 holds as well. Tree topology is not preserved across a round trip, and nothing depends on
it, since attention anchors to `PieceID` rather than to tree shape.

### 6.2 Checked Before Assembly

- every piece range lies inside the buffer it names, and chunk pieces name a chunk present in the payload
- chunk pieces appear in ascending `chunkIndex` order, as invariant 1.4 requires
- piece lengths sum to `totalLength`, and line lengths cover the same span
- no duplicate piece id and no duplicate attention id
- every attention point names a piece in the payload with a boundary inside that piece

### 6.3 Allocator Cursors Stay Ahead of Live Identities

`pieceTable.nextPieceID` exceeds every `p<n>` identity in the payload, and
`attention.nextID` exceeds every `a<n>` identity. Without this, the first edit after restore
would mint an id that is already anchored. Identities that do not match those patterns are
opaque and place no constraint on the allocator.

### 6.4 History Byte Lengths Are Derived

Restore derives `byteLength` and `oldByteLength` rather than reading them, so invariant 4
cannot be violated by an edited payload. A change that carries raw `bytes` or `oldBytes` is
measured by those bytes, since they are what undo and redo insert. Otherwise the length is the
UTF-8 length of its string.

### 6.5 History Anchors Are Checked, and Stacks Replay

Every anchored history position is checked against its placement key (`readAnchor`). The key
must be `-1` or name a chunk that has loaded at least once. A change position must resolve to a non-negative offset
in the restored chunk layout. A selection position is clamped into the document when it is
restored, so it only needs a bound that holds whichever chunks are loaded. That is minus the
file offset where chunk `key + 1` starts. Without a declared layout it is minus `totalFileSize`,
or no bound when the file size is not known.
History offsets can exceed the current document length because an undo entry
describes an older revision.

Each stack must also replay from its newest entry (`findStackReplayFailure`). Every change has
to fit inside the document the newer changes left, and its placement key has to keep keys in
document order. A current-version checkpoint whose stack does not replay is rejected with
`HISTORY_INVALID`. A migrated payload keeps the newer entries that replay and drops the first
failing entry and everything older, since older versions could save offsets that had already
gone stale.

Column operations change how long the chunks of a table are, so `findTableReplayFailure` checks
the stacks of a table instead. It follows the columns and the bytes under each placement key
through the stack, and every text change has to lie in the text of its key. A table has no lower
bound in `readAnchor` for the same reason.

### 6.6 Table Records Match the Text

`TableReader` rebuilds the rewritten chunks from the bytes of the file. The restored text then has
exactly one line for each row that is loaded and not hidden, and each block starts at the line its
placement key gives. An operation is applied when it is on the undo stack, and reverted when it is
on the redo stack.

---

## 7. Add-Buffer Writable-Tail Ownership

`GrowableBuffer` shares sealed byte segments across snapshots. Sequential
appends reuse spare capacity in the current tail. Only the version recorded in
`tailOwners`, a module-level `WeakMap` in `growable-buffer.ts`, may append in
place. Writes begin after that version's visible bytes.

Appending from an older version seals its visible tail as a shared segment and
allocates a new tail. It does not copy the existing prefix. A persistent AVL tree
stores sealed segments and preserves each branch's logical byte offsets.

Small tails grow geometrically up to 64 KiB. An append that exceeds both the
available capacity and that limit seals the current tail and starts a new one.
The constructor registers ownership of its backing array, including when
checkpoint restore constructs a buffer from decoded bytes.

Read views retain their snapshot's length. `subarray` shares storage for a range
within one segment and copies a range that crosses segments. The `bytes` accessor
caches a contiguous view and can allocate for a segmented buffer.

See [the buffer layout](../spec/09-piece-table-internals.md#2-addbuffer-layout)
for growth and read costs. `src/store/core/growable-buffer.test.ts` covers
sequential reuse, branch isolation, growth, restored buffers, and stable views.
