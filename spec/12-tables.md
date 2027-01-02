# Tables

## 1. Status

Reed can convert CSV and TSV files into a form where each line is a row, load them as chunks that hold whole rows, read and edit their cells, rows and columns, and write the table as a file again.

| Concern                       | Location                                                                                                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical form and cell codec | `src/store/core/cell-format.ts`                                                                                                                                                                                 |
| CSV and TSV conversion        | `src/store/features/row-converter.ts`                                                                                                                                                                           |
| Row-aligned chunks            | `src/store/features/row-plan.ts`                                                                                                                                                                                |
| Cell reads                    | `src/store/core/cell-index.ts`                                                                                                                                                                                  |
| Table record in the state     | `src/types/table.ts`, `src/store/core/table-state.ts`                                                                                                                                                           |
| Checks on edits and chunks    | `src/store/features/table-rules.ts`                                                                                                                                                                             |
| Structural edits              | `src/store/features/table-changes.ts` dispatches operations to `table-rows.ts` and `table-columns.ts`. Both use `table-operation.ts` and `table-hidden.ts`                                                      |
| Table edits and undo          | `src/store/features/table-api.ts`, `table-edits.ts`, `table-cells.ts`, `table-text.ts` and `table-history.ts`                                                                                                   |
| Columns of loaded chunks      | `src/store/core/row-rebuild.ts`                                                                                                                                                                                 |
| Names of rows and columns     | `src/store/core/table-query.ts`                                                                                                                                                                                 |
| Events                        | `src/store/features/table-events.ts`                                                                                                                                                                            |
| Writing a file                | `src/store/features/table-export.ts`                                                                                                                                                                            |
| Checkpoints                   | `src/store/features/checkpoint-table.ts`, `src/store/features/table-restore.ts`                                                                                                                                 |
| Selections in history         | `src/store/features/table-selection.ts`                                                                                                                                                                         |
| Tests                         | `cell-format.test.ts`, `row-plan.test.ts`, `cell-index.test.ts`, `table-rules.test.ts`, `table-changes.test.ts`, `table-events.test.ts`, `table-export.test.ts` and `table-checkpoint.test.ts` beside the files |

## 2. Canonical form

A table document holds text in this form.

- Every line is a row and ends with LF, the last one included
- US (`0x1F`, `CELL_DELIMITER`) separates the cells of a row
- Every row has the same number of cells
- The text is valid UTF-8
- Empty text is a table with no rows

A value that holds one of these characters has it escaped with DLE (`0x10`, `CELL_ESCAPE`). Every other character is written as it is.

| In the value | In the text |
| ------------ | ----------- |
| LF           | DLE `n`     |
| CR           | DLE `r`     |
| US           | DLE `s`     |
| DLE          | DLE DLE     |

`encodeCell(value)` returns the text for a value, and `decodeCell(text)` returns the value. `encodeCell` replaces a surrogate without its pair with U+FFFD, because UTF-8 cannot hold it. `decodeCell` throws `TableFormatError` for text that `encodeCell` cannot return.

## 3. Loading a file

`planRowAlignedChunks(source, targetChunkSize, { from })` reads the file once. `source` is a `Uint8Array`, or an iterable or async iterable of them.

- `metadata` — byte length and line count of every chunk, for `DECLARE_CHUNK_METADATA` or `createStreamingDocumentLoader`
- `totalFileSize` — size of the converted chunks together, for the store option of the same name. It differs from the size of the file
- `columns` — the most cells any row has
- `sourceRanges` — where each chunk lies in the file
- `transform(chunkIndex, bytes)` — checks a rolling fingerprint of the source bytes before converting the range. A mismatch throws `TableFormatError`. The fingerprint detects accidental changes and offers no authentication guarantee
- `invalidSequences` — number of invalid UTF-8 sequences replaced with U+FFFD
- `unclosedQuote` — whether the file ends inside quotes. The rest of the file is then one cell

A chunk holds as many rows as fit in `targetChunkSize` converted bytes, after UTF-8 repair and before padding. A longer row gets a chunk of its own.

For a file with uneven rows, a wide row can increase the size of every chunk.
Set limits in the third argument to reject a plan before loading its chunks.

```ts
const plan = await planRowAlignedChunks(source, 65_536, {
  from: "csv",
  maxRows: 1_000_000,
  maxColumns: 256,
  maxChunkBytes: 1_048_576,
  maxTotalBytes: 500_000_000,
});
```

Each limit is optional and accepts a positive safe integer. Both byte limits count UTF-8 repair,
padding and the final LF of each row. `maxChunkBytes` also applies to a single long row.
The planner checks unfinished rows after each input block of up to 64 KiB.
It counts the final LF and padding to the widest row seen so far. It checks completed
rows after UTF-8 repair and checks all chunk sizes again once it knows the final width.
These limits measure converted data. The converter also uses scratch space for the current block.
An invalid or exceeded limit raises `RangeError`. Limits leave the chunk boundaries unchanged.

### 3.1 Formats

`"csv"` and `"tsv"` differ only in the delimiter.

- LF, CRLF and a lone CR end a row
- A cell that starts with `"` runs to the closing quote. `""` stands for a quote inside it. Text after the closing quote stays in the cell
- A quote elsewhere in a cell is an ordinary character
- Rows with fewer cells than `columns` are padded with empty cells. An empty line is a row
- A byte order mark at the start of the file is left out

`"canonical"` checks text that is already in the canonical form and throws `TableFormatError` when it is not. It does not repair the text.

## 4. Reading cells

These functions read any state whose text is in the canonical form. They need no store.

- `query.getRowCount(state)` — `{ resident, total }`, without the empty line after the last LF
- `query.getColumnCount(state)` — cells of the first row, or 0 without rows
- `query.getCellCount(state, row)` — `{ count, complete }`, or `null` when there is no such row
- `query.getCellRange(state, row, col)` — `{ start, end, complete }` in bytes, or `null` when there is no such cell
- `query.findCellAtPosition(state, position)` — `{ row, col, offsetInCell }`. A position right after the last byte of a cell belongs to that cell. `null` on the empty line after the last LF, and outside the document
- `query.getCellText(state, row, col, { decode })` — the text of the cell, or its value with `decode: true`. `null` when there is no such row, and an empty string when the row has no such column
- `rendering.getVisibleCells(state, { startLine, visibleLineCount, startCol, colCount, decode })` — the cells of a viewport, row by row

Row numbers are resident line numbers. Use `query.toFileLine` and `query.toResidentLine` to convert them to rows of the whole file.

`complete` says whether the row is known to be a whole line of the file. It is always `true` when every chunk holds whole rows and its neighbors are loaded.

### 4.1 Cell index

The first read of a row scans it for delimiters. The result is kept in a `WeakMap` keyed by the line node. Editing a line replaces its node (see [invariant 2.7](../docs/invariants.md)), so nothing has to be invalidated. The index is not part of the state, and documents whose cells are never read do not pay for it.

## 5. Table stores

Pass `table: {}` to a function that creates a store to edit the document as a table. The option is off by default, and stores without it work as before.

`table.maxColumns` limits the number of column records the store retains. It defaults to 65,536 and accepts an integer from 1 through 4,294,967,295. Deleting a column or undoing its insertion hides it and keeps its reference. Both visible and hidden columns count. Undo and redo reuse existing records.

The store checks the initial width and each insertion before allocating column records. Excess width raises `RangeError` for initial content and edits, rejects the whole edit action, and follows the normal warning path for a refused chunk declaration. To check the input while planning a file, set the planner's separate `maxColumns` option too.

Column metadata takes O(C) space for C retained columns. Inserting K columns into R resident rows can add O(R × K × (B + 1)) bytes of text for a default value of B encoded bytes. The column limit alone cannot bound that cost. Choose the limit with the row count and default values in mind.

- `content` must end with LF, or be empty. It cannot hold a CR. The first row sets the number of columns
- With `chunked: true`, pass `totalFileSize`. Declare every chunk with its line count, and the number of columns, in one `DECLARE_CHUNK_METADATA` before the first load. Each chunk needs at least `lineCount × columns` bytes for its delimiters and line endings, even if every cell is empty. The same check applies when restoring a checkpoint. `createStreamingDocumentLoader` does this when its config has `columns`
- With `chunked: true` and a `totalFileSize` of 0, the table is an empty file. It has no chunks and no columns, and needs no declaration. `setViewport` of a loader still throws a `RangeError`, since there is no chunk to show
- `normalizeInsertedLineEndings: true` is rejected
- `table.validateOnLoad` defaults to `"lazy"`. Reading or setting a cell or deleting a row checks the row and throws `TableFormatError` if it is malformed. Column operations check edited rows too. When they rebuild an unedited chunk, they check only the number of cells in each row. Invalid UTF-8 or escapes can survive the rebuild, even in hidden columns. Use `"eager"` to check every row on load for input that did not come from `planRowAlignedChunks`

`query.getColumnCount` reads the number of columns from the state, so it is known before any row loads.

### 5.1 Checkpoints

The option is not saved. Pass `table` again to `createDocumentStoreFromCheckpoint` to go on editing a table. With `validateOnLoad: "eager"`, the restore checks the text, the loaded chunks and the values in hidden columns.

The new store's `maxColumns` applies even when opening plain text as a table. Excess width raises `CheckpointError` with code `RESOURCE_LIMIT`. Standalone `checkpoint.restore` and `checkpoint.decode` can still read wider saved tables under their existing restore limits.

Leave the option out to open the document as plain text. That works while the document has no row or column operations and history has no table changes. Otherwise the restore throws a `CheckpointError` with the code `TABLE_REQUIRED`. Write the table with `exportTable` and open the file to get rid of them.

A checkpoint of a store without `table` opens as a table when its text allows it.

- The text as it is becomes the file, so rows and columns are named by their place in it
- Undo works for text typed inside cells. A change that added or joined rows, or that put text between two chunks, is dropped as stale history
- With chunks, every chunk has to be declared with its line count, one chunk has to be loaded, and nobody may have edited them. A document that never loaded a chunk can also open before its chunks are declared

### 5.2 Text edits

`INSERT`, `DELETE`, `REPLACE` and `APPLY_EDITS` have to stay inside one cell. The store throws a `RangeError` and changes nothing when an edit

- inserts a line break, US or DLE
- removes US or LF
- goes after the last row
- starts or ends inside an escape

`APPLY_REMOTE` follows the same rules, except that its text can hold whole escapes. One bad change rejects the whole action.

The reducer applies these checks whenever the state holds a table record (`state.table`).

### 5.3 Chunks

Every chunk holds whole rows. A load is rejected, with a warning through the `logger`, when the bytes do not end with LF, hold a CR, or do not hold the declared number of rows. In a batch from `ensureLoadedMany`, only the chunks that are rejected fail.

Text typed where chunks are missing goes into the row that follows the gap, whatever side the caret was on. It stays in that row when the missing chunks load.

A chunk stays in memory while edits change one of its rows. Edits in the rows next to it do not keep it. A chunk whose first row is joined to the text before it is never evicted. No accepted edit joins rows, so this only guards states made with `documentReducer` directly.

## 6. Table operations

A store created with `table` has these functions in `store.table`. Each call is one revision and one undo entry. A call inside a transaction with `groupHistory` joins the entry of the group.

- `setCell(row, col, value)`
- `pasteCells(row, col, cells)` — set the cells of a rectangle, or of rows with different lengths. Every cell has to exist
- `insertRow(row, values?, { side })` and `insertRows(row, rows, { side })` — insert before `row`, or after it with `side: "after"`. Missing values are empty. Pass 0 as `row` for a table without rows. If it has zero columns, call `insertColumn(0)` first
- `deleteRow(row, count = 1)`
- `insertColumn(col, { count, value, values })` — insert before column `col`, or at the end when `col` is the number of columns. `value` fills every new cell. `values` holds an array for each row, and needs every row loaded
- `deleteColumn(col, count = 1)` — a table keeps at least one column

Values are plain text, and the functions encode them. Row numbers are resident line numbers. The two sides of a gap where a chunk is missing are different places, so choose `side` to say whether a new row stays with the row above or below it.

A `RangeError` means that a row, column or cell does not exist. A `TableFormatError` means that a loaded row is not in the canonical form. Nothing changes in either case. Setting a cell to the text it holds is not an edit.

The functions dispatch `APPLY_TABLE_CHANGES`, which names rows and columns by reference. An ordinary `cell-set` replaces the cell regardless of its previous value. Only undo and redo check the previous value. The action is JSON-serializable like every other action. Its text has to be what `encodeCell` returns, and every operation in it needs a name of its own.

In a `row-insert` change, each row supplies one cell per entry in `columns`. Other columns use their initial values. With `columns: []`, pass an empty string for each row. Nonempty text then raises `RangeError` and the entire action fails.

### 6.1 Chunks that are not loaded

Column operations apply to the whole file. A chunk gets the current columns when it loads, and a chunk that nobody edited can still be evicted afterwards. The cells of its deleted columns stay in memory beside it, so `maxLoadedBytes` counts them. A `ChunkManager` evicts chunks in a later task when a column operation takes them over that limit.

A chunk stays in memory while a row that was inserted between its rows is recorded, or an edited value of one of its cells is hidden. This holds for a row whose insert was undone too, and with every `historyEvictionPolicy`. A chunk also stays while history holds a `setCell` in it, unless the policy lets eviction discard that history.

### 6.2 Undo

History names the operation or the cell instead of the text it changed.

- Undo leaves a cell alone when it no longer holds what the entry put there. An entry with nothing left to undo is dropped, and the next one is undone. `history-drop` reports it before `history-change`
- With `validateOnLoad: "lazy"`, a chunk can load with a row that is not valid. An undo or redo that has to read or change that row drops its entry and those that depend on it, and `history-drop` reports them with the reason `"stale"`. The text stays as it is
- `APPLY_REMOTE` discards the text changes in history and keeps the operations and replaced cells
- Edited values of a deleted row or column stay in memory while history can bring them back. `historyMaxBytes` counts them. It counts the values of an inserted row from the start, as undo keeps them for redo
- Each column insertion or deletion counts the UTF-8 size of each shared default once per insertion that supplied it, regardless of how many rows or columns use it. A deletion can keep the default available for undo after the original insertion leaves history
- When history can no longer bring back an inserted column, Reed clears its default value but keeps its reference. An edited chunk can still need the default to reconstruct its backing bytes on restore. Reed retains those defaults.
- The selection in history names cells. When its cell is gone, a caret goes to the next column or row that is there. The ends of a range move to the nearest cells inside it that stay, and a range that has none left becomes a caret. A selection where a chunk is missing is recorded as the start of that chunk, so it is still there when the chunk loads

### 6.3 Names of rows and columns

A `RowRef` or `ColumnRef` names a row or column for as long as the document lives, however much is inserted or deleted around it. References are plain values that can be written as JSON.

- `query.getRowRef(state, row)` and `query.getColumnRef(state, col)`
- `query.getRowRefAtFileRow(state, fileRow)` — also for rows that are not loaded
- `query.findRow(state, ref)` — `{ status, fileRow }` with `row` for a `"visible"` row and `chunkIndex` for an `"unloaded"` one. For a `"deleted"` row, `fileRow` is the row that follows
- `query.findColumn(state, ref)` — `{ status, column }`
- `query.getOperationTargets(state, id)` — the rows and columns that an operation inserted or deleted

They return `null` for something that never existed, and in a state without a table record.

### 6.4 Events

A store created with `createDocumentStoreWithEvents` emits `table-change` when an action changes rows, columns or cells. That includes typing, `APPLY_REMOTE`, undo and redo. Loading or evicting a chunk does not fire it. Watch `chunkMap` through `subscribe` for that.

`changes` lists what changed by the names of rows and columns. Each change applies to the table that the ones before it left. An assignment that leaves a cell unchanged is omitted from both `changes` and `affectedRanges`, even in a paste that changes other cells. The event origin retains the complete submitted edit. Event stores copy caller-owned edits before dispatch so later mutations cannot change buffered events or lazy reads.

- `row-insert`, `row-delete`, `column-insert`, `column-delete` — an operation. Pass its `id` to `query.getOperationTargets` for the rows and columns
- `revert` — undo of the operation `target`, or redo when `reverted` is false
- `cell-set` — a cell has a new text
- `cell-edit` — the bytes from `start` to `end` of a cell were replaced with `text`

`remote` says whether `APPLY_REMOTE` made the change. `changes` is worked out when a listener first reads it, so a listener that does not need it costs nothing.

`content-change` fires as well when a table operation changes loaded text. Its `affectedRanges` holds the cells and rows that changed. A column operation gives one range for the whole text.

### 6.5 Attentions

Each end of an [attention](10-attention.md) stays with the cell it is in when a table operation, its undo or its redo changes the text. Rows and columns that come next to an attention do not become part of it. Those that come between its two ends do.

- The start goes with the text after it, and the end with the text before it. An attention on whole rows, with their last LF, does not take in a row that is inserted below them
- An attention on a whole cell covers the new text after `setCell`. One on a part of the cell becomes empty
- An end in a deleted row or column moves to the nearest cell inside the attention that stays. This can be the first cell of a later row or the last cell of an earlier one. Undo brings the cells back but does not move the end back. An attention on `b` and `c` is only on `b` after `c` was deleted and restored
- An attention whose rows or columns are all deleted becomes empty and stays empty after undo
- Text typed where an attention became empty does not become part of it
- Rows of a missing chunk between the two ends become part of the attention when they load, also after the rows next to them were deleted. An end needs loaded text on its own side of the missing chunk to stay there. When all of that text is deleted, or a chunk is missing on both sides of a deleted row, the rows of a missing chunk can end up on the wrong side

Typing follows the [rules for text](10-attention.md#5-migration-across-edits).

## 7. Writing a file

`exportTable(state, "csv" | "tsv", { loadChunk, formatCell })` returns an async iterable of UTF-8 pieces that together are the file. Do not save the text of the document itself, which is in the canonical form.

- `loadChunk(chunkIndex)` returns the bytes of a chunk that is not loaded, as a loader for `createStreamingDocumentLoader` does. Chunks are read one at a time, get the current columns and are not kept. Without it, a missing chunk is an error
- `formatCell(value, { row, column })` returns what to write for a value

Each piece holds whole rows and at most 64 KiB of UTF-8 after formatting and quoting. A larger row gets a piece of its own.

Export checks the canonical form of each row after applying the current columns, including rows from `loadChunk`. Invalid UTF-8 or a broken escape in a visible cell raises `TableFormatError` regardless of `validateOnLoad`. If the only invalid bytes are in a deleted column, the remaining cells can be exported. The source row must still have the expected number of cells so Reed can identify those columns.

Rows end with LF. A cell is quoted when it holds the delimiter, a quote or a line break, or starts with a byte order mark. In a table of one column, an empty cell or one of only white space is quoted too, because many readers skip blank lines. The export writes the given state, so later edits do not affect it.
