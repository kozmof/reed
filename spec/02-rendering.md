# Rendering and viewport status

## 1. Scope of Current Rendering Layer

Reed provides rendering selectors and utilities through `rendering.*`. Their implementation is in `src/store/features/rendering.ts`.

Implemented utilities:

- `getVisibleLineRange(scroll, totalLines, overscan?)`
- `getVisibleLines(state, config)`
- `getVisibleLine(state, lineNumber)`
- `getLineContent(state, lineNumber)`
- `estimateLineHeight(line, config)`
- `estimateTotalHeight(state, config)`
- `positionToLineColumn(state, byteOffset)`
- `lineColumnToPosition(state, line, column)`
- `selectionToCharOffsets` / `charOffsetsToSelection`

## 2. Current Behavior

### 2.1 Viewport range

- `getVisibleLineRange` returns inclusive line numbers. It includes partially visible lines and excludes a line that starts exactly at the bottom of the viewport. An empty or nonfinite viewport height gives `[0, -1]` before any overscan.
- Default overscan is `5` lines.

### 2.2 Visible lines

- By default, `getVisibleLines` resolves resident line ranges, then reads the contiguous viewport text once.
- `getVisibleLines` and `getVisibleCells` require safe integers for the starting line and visible line count. Invalid bounds or a nonpositive count return no lines, even with overscan. A negative starting line clips the window at line zero.
- `getVisibleLines` requires a nonnegative safe integer for overscan. `getVisibleCells` requires a safe integer for the starting column and a nonnegative safe integer for the column count. Invalid values return an empty viewport.
- Optional `startColumn` and `maxColumns` select a horizontal window in UTF-16 units. Both boundaries snap forward past a split surrogate pair. Returned lines keep full-line offsets and newline metadata, with `contentStartColumn` and `isTruncated` describing the selected content.
- Long-line conversions decode at most 4096 bytes per read and cache sparse byte/character checkpoints per immutable piece-table snapshot. A first lookup far into a line scans its prefix. Later nearby lookups reuse that work.
- Returned lines include offsets and `hasNewline` metadata.
- `totalLines` is the expected count including unloaded chunk metadata.
- `residentLineCount`, `isComplete`, and `coordinateSpace: "resident"` distinguish renderable resident lines from the expected count.
- Results are immutable and frozen.

### 2.3 Height estimation

- Supports fixed-height mode and estimated wrapped-height mode.
- Wrapped mode scans small documents and estimates large documents from sampled lines.
- Unloaded lines contribute one base-height row because their wrap length is unknown.

### 2.4 Position conversion

- Byte offset and line/column conversions use the resident line tree and bounded piece-table reads.
- A byte position inside a UTF-8 sequence returns `null` for position lookup or throws `RangeError` for selection conversion.
- In the other direction, a column inside a code point resolves to the end of that character, so `lineColumnToPosition` always returns a code-point boundary. Apply a separate backward snap if the caret should sit before that character.
- Character and byte selection conversion handles UTF-8 and UTF-16 differences through helper conversions.
- Chunked reads count a replacement character by the original bytes the decoder consumed. A horizontal window can display individual replacement characters within a malformed run. Caret and selection offsets advance past stray continuation bytes so edits can use the returned positions.
- A cached block ends at a safe decoder split, including inside long malformed runs. An edit preserves the cached prefix up to the edit. Chunk loads and evictions start a fresh cache for the new piece table. Undo and redo use the same boundary rules when they restore a selection.

## 3. Complexity Model in Code

- Query namespace (`src/api/query.ts`) exposes selector-style functions with documented complexity labels.
- Scan namespace (`src/api/scan.ts`) exposes full traversal operations.
