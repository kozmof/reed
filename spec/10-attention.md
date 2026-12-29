# Attention Layer

## 1. Current status

The attention layer keeps references attached to text as the document changes. It works alongside the piece table for content and the line index for navigation.

| Layer      | Responsibility | Module                          |
| ---------- | -------------- | ------------------------------- |
| Piece Tree | content        | `src/store/core/piece-table.ts` |
| Line Index | navigation     | `src/store/core/line-index.ts`  |
| Attention  | references     | `src/store/core/attention.ts`   |

A piece-anchored reference survives tree rotations, rebalancing, inserts, and deletes. The caller does not need to track its offset again after each edit.

The module is fully implemented and covered by `src/store/core/attention.test.ts`.

It is public via the `attention` namespace on `src/index.ts` (`import { attention } from "@kozmof/reed"`). Attention layer types (`AttentionPoint`, `Attention`, `AttentionLayerState`, `ResolvedRange`, `InsertWithAttentionResult`, `DeleteWithAttentionResult`, `PieceID`, `AttentionID`) are exported flat. The function names in §4 are members of the `attention` namespace, and `emptyAttentionLayerState` is exposed as `attention.emptyState`.

Store actions migrate the `DocumentState.attention` field automatically. Use `CREATE_ATTENTION` and `DELETE_ATTENTION` actions to manage references and `attention-change` to observe changes (see §8).

## 2. Core Idea

An offset into a document is invalidated by every edit before it. An attention point identifies a boundary within a piece.

- `AttentionPoint = { pieceID, boundary }`
- `boundary` is the byte count from the piece's start to the point, the gap before byte `boundary` and after byte `boundary - 1`. Valid range: `0` (before the first byte) to `piece.length` (after the last byte).

Because a piece's ID is stable across tree rotations and rebalancing, the point keeps tracking the same character gap even as the piece's absolute document position shifts.

An `Attention` is a half-open span of two such points:

- `Attention = { id, start, end }` — covers all bytes whose piece-relative position falls in `[start, end)`.

Reed stores only the two boundary points. Higher-level structure (groups, trees, ASTs) is the caller's responsibility.

## 3. State

`AttentionLayerState` is immutable and lives beside the piece table and line index:

- `attentions: ReadonlyMap<AttentionID, Attention>`
- `nextID: number` — monotonic counter for minting `AttentionID`s, scoped to the layer's history (not the process), so IDs stay deterministic across runs and stable for serialization. Carried forward by every state-returning op.

`emptyAttentionLayerState` is the frozen initial value. Changed states use persistent ordered maps that copy only search paths and preserve insertion order. A piece-to-annotation index is maintained across snapshots. External maps, including restored checkpoints, need one `O(A log A)` indexing pass on their first update.

## 4. API Surface

### 4.1 Points

- `createPoint(root, offset): AttentionPoint | null` — anchor a point to the piece containing `offset`. Clamps to document end and returns `null` for an empty tree or negative offset. `O(log n)`.
- `resolvePoint(root, point): ByteOffset | null` — current document offset of a point, or `null` if dangling. Expected `O(P)` on the first lookup and `O(log P)` with a cached identity index, where `P` is the piece count.

### 4.2 Attentions

- `createAttention(state, start, end): [state, id]` — store a new span and mint its ID. Boundaries must be non-negative safe integers. Invalid boundaries throw `RangeError`. The caller owns the `start <= end` invariant, and an inverted or zero-width span resolves to an empty range. `O(log A)` time and additional space for an already indexed layer of `A` attentions.
- `getAttention(state, id): Attention | null` — `O(log A)`.
- `deleteAttention(state, id): state` — no-op for an unknown ID. `O(log A)` time and additional space for an already indexed layer.

### 4.3 Resolution and text

- `resolveAttention(root, state, id): ResolvedRange | null` — both points to a `{ startOffset, endOffset }` half-open range, returning `null` if the ID is unknown or a point dangles. Expected `O(P + log A)` on the first lookup and `O(log P + log A)` with a cached identity index.
- `getTextForAttention(pieceTableState, attentionState, id): string | null` — the covered text, `""` for an empty/inverted span, `null` if unresolvable. Resolution cost plus the bytes read.

Insert and delete operations carry an existing identity index across tree versions by updating changed paths. The first lookup after a tree replacement, chunk load, or compaction rebuilds it. Old snapshots keep their own index.

The identity index uses a persistent hash trie. Expected bounds assume bounded-length IDs with well-distributed hashes. Hashing takes time proportional to the ID length. Equal hashes share an AVL bucket whose operations cost `O(log C)` for `C` colliding IDs.

### 4.4 Queries

- `findAttentionsAt(state, root, offset): AttentionID[]` — attentions whose resolved range contains `offset`.
- `findAttentionsOverlapping(state, root, start, end): AttentionID[]` — attentions overlapping `[start, end)`.

Both share a cached interval index for each attention state and piece-tree root.
The first query builds it in O(P + A log A) time for P pieces and A attentions.
Queries on that snapshot then visit matching intervals and boundary paths. For
valid spans, returning K matches in map insertion order costs O(log A + K log K),
with O(log A) work when there are no matches. Changing either snapshot component
builds a fresh index on the next query. Edits do not build the index themselves.

### 4.5 Edit support

- `insertWithAttention(pieceTableState, attentionState, position, text): InsertWithAttentionResult` — insert and migrate both layers in one step.
- `deleteWithAttention(pieceTableState, attentionState, start, end): DeleteWithAttentionResult` — delete and re-anchor both layers in one step.
- `migrateSplits(state, splits): state` — lower-level hook that migrates points after a raw `pieceTableInsert` (see §5.1).

For direct use of these helpers, pass the current `attentionState` and keep the returned state.

## 5. Migration Across Edits

Edits change the piece tree, so points must be healed. Insert and delete need different strategies.

### 5.1 Insert (ID rewriting)

When `pieceTableInsert` splits a piece, the left half keeps the original ID and the right half gets a fresh ID, recorded in a `SplitRecord { originalID, rightID, splitOffset }`.

`migrateSplits` uses the reverse index to visit annotations attached to split pieces. For each point on a split piece, it applies these rules.

- `boundary <= splitOffset` → stays on the left half (ID already correct).
- `boundary > splitOffset` → rewritten to `{ pieceID: rightID, boundary: boundary - splitOffset }`.

`pieceTableInsert` followed by `migrateSplits` is a two-step protocol. A forgotten `migrateSplits` silently corrupts any point that fell on the right half. `insertWithAttention` couples the two so the layers cannot desync.

After indexing, migration costs `O((S + C) log A)` for `S` splits and `C` candidate annotations. The cost depends on annotations attached to the split pieces, including points whose boundaries do not move.

### 5.1.1 Text inserted at a point

Whether a point moves with text inserted at its own offset depends on where pieces meet.

- A point at the start of a piece moves with the text. A range that ends there grows to include it, and a range that starts there does not include it.
- A point inside a piece, or at the end of the document, stays before the text. A range that ends there does not include it, and a range that starts there does.

Text typed in one go is one piece (see [Typing extends a piece](09-piece-table-internals.md#33-typing-extends-a-piece)), so a point between two of its characters lies inside a piece. Before 7.0.0 each insert made its own piece, and such a point was at the start of one. A range that ended there grew when text was typed at its end. From 7.0.0 it does not.

### 5.2 Delete (re-anchoring)

The split–join delete strategy hands surviving fragments fresh piece IDs that no `SplitRecord` describes, so ID rewriting cannot heal points on a cut piece. `deleteWithAttention` migrates affected points according to their position in the deleted range.

- points strictly before `start` — unaffected.
- points at or after `end` — shift left by the deleted length.
- points inside the span, and points exactly at `start` — collapse to `start`.

Collapsing the `start`-boundary case is deliberate. A point at boundary 0 of a fully-deleted interior piece would otherwise dangle, because the piece is dropped and no fragment inherits its ID. Re-anchoring to `start` keeps it live at the same document position.

Migration visits only cut pieces and their attached annotations. Each affected point re-anchors in `O(log P)`, and annotation index updates cost `O(log A)` per candidate. Tree deletion costs `O(log P)` without an identity index. Maintaining an existing identity index adds expected `O(log P + D)` work for `D` deleted pieces under the hash assumptions above.

## 6. Fail-Closed Resolution

Resolution rejects dangling points. A point resolves to `null` in either case below.

- its `pieceID` is no longer in the tree, or
- its `boundary` is negative, non-integer, unsafe, or exceeds the piece's current length (e.g. the piece was cut by a delete).

Delete migration leaves already-dangling points unresolved.

## 7. Example

Track a span while inserting text earlier in a caller-owned piece table.

```ts
import { store, scan, position, attention } from "@kozmof/reed";

const doc = store.createDocumentStore({ content: "hello world" });
let pt = doc.getSnapshot().pieceTable;
let att = attention.emptyState;

// Anchor an attention over "world".
const start = attention.createPoint(pt.root, position.byteOffset(6))!;
const end = attention.createPoint(pt.root, position.byteOffset(11))!;
let id;
[att, id] = attention.createAttention(att, start, end);

// Insert earlier in the document while keeping the attention on "world".
const next = attention.insertWithAttention(pt, att, position.byteOffset(0), ">> ");
pt = next.pieceTableState;
att = next.attentionState;

scan.getValue(pt); // ">> hello world"
attention.getTextForAttention(pt, att, id); // "world"
```

## 8. Store Dispatch Integration

`DocumentState` carries an `attention: AttentionLayerState` (initialized to `attention.emptyState`), so the layer travels with every snapshot. Content actions migrate it automatically, so there is no longer any need to drive `insertWithAttention` / `deleteWithAttention` by hand against a bare piece table.

### 8.1 Migration on edits

All content edits re-anchor points through the two `DocumentState` edit wrappers in `edit.ts`.
Row, column and cell operations of a table then keep each end with its cell (see [Attentions in tables](12-tables.md#65-attentions)).
Chunk loads keep existing piece identities, so resolved offsets follow the tree automatically.
Chunk eviction is refused when the target chunk owns an attention endpoint. This prevents a
loaded reference from becoming dangling after eviction and reload.

### 8.2 Attention actions

- `CREATE_ATTENTION { start, end }` — anchor a span by document byte offsets (actions use offsets so callers do not need piece identities). The reducer converts offsets to points against the current tree, and an empty tree is a no-op. The minted `AttentionID` is deterministic (`a{attention.nextID}` of the pre-dispatch state), so read it from the post-dispatch snapshot's `attention` layer.
- `DELETE_ATTENTION { id }` — remove an attention, treating unknown IDs as a no-op.

Both are content-neutral. They produce a new immutable state reference (so subscribers fire) but MUST NOT increment `revision`, so they are never misread as content edits, mirroring reconciliation. (See the "Revision semantics" contract in [docs/invariants.md](../docs/invariants.md).) Create them with `store.DocumentActions.createAttention(start, end)` and `store.DocumentActions.deleteAttention(id)`. Both round-trip through `store.serializeAction` and `store.deserializeAction`.

### 8.3 Event emission

`createDocumentStoreWithEvents` emits an `attention-change` event whenever the stored layer changes. The event fires on create/delete, and on a content edit that rewrites a stored point (a split during an insert, or a re-anchor during a delete). The payload carries `{ prevState, nextState, changedIds }`, where `changedIds` lists every created, deleted, or migrated attention. An insert or delete before a tracked span does not fire the event. Piece-anchoring means the stored point is unchanged and its resolved offset shifts for free. Subscribe to `content-change` if you need to recompute resolved positions on every edit. Events respect transaction buffering (flushed on outermost commit, discarded on rollback).
