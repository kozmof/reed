# Tables

## 1. Status

Reed can convert CSV and TSV files into a form where each line is a row, load them as chunks that hold whole rows, and read their cells.

| Concern                       | Location                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| Canonical form and cell codec | `src/store/core/cell-format.ts`                                                     |
| CSV and TSV conversion        | `src/store/features/row-converter.ts`                                               |
| Row-aligned chunks            | `src/store/features/row-plan.ts`                                                    |
| Cell reads                    | `src/store/core/cell-index.ts`                                                      |
| Tests                         | `cell-format.test.ts`, `row-plan.test.ts` and `cell-index.test.ts` beside the files |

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
- `transform(chunkIndex, bytes)` — converts the bytes of that range to the bytes to load
- `invalidSequences` — number of invalid UTF-8 sequences replaced with U+FFFD
- `unclosedQuote` — whether the file ends inside quotes. The rest of the file is then one cell

A chunk holds as many rows as fit in `targetChunkSize` converted bytes, before padding. A longer row gets a chunk of its own.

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
