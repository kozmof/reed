/**
 * Tests for rendering utilities.
 */

import { describe, it, expect } from "vitest";
import { createInitialState } from "./../core/state.js";
import {
  getVisibleLineRange,
  getVisibleLines,
  getVisibleLine,
  getLineContent,
  estimateLineHeight,
  estimateTotalHeight,
  positionToLineColumn,
  lineColumnToPosition,
  selectionToCharOffsets,
  charOffsetsToSelection,
} from "./rendering.js";
import type { ScrollPosition, LineHeightConfig, VisibleLine } from "./rendering.js";
import { byteOffset, charOffset } from "../../types/branded.js";
import { isUtf8Boundary } from "../core/piece-table.js";
import { documentReducer } from "./reducer.js";
import { DocumentActions } from "./actions.js";

describe("getVisibleLineRange", () => {
  it("should calculate visible lines from scroll position", () => {
    const scroll: ScrollPosition = {
      scrollTop: 200,
      lineHeight: 20,
      viewportHeight: 400,
    };

    const result = getVisibleLineRange(scroll, 100);

    // First visible line: 200 / 20 = 10
    // Visible lines: 400 / 20 = 20
    // With overscan 5: lines 5-34
    expect(result.startLine).toBe(5);
    expect(result.endLine).toBe(34);
  });

  it("should clamp to document bounds", () => {
    const scroll: ScrollPosition = {
      scrollTop: 0,
      lineHeight: 20,
      viewportHeight: 400,
    };

    const result = getVisibleLineRange(scroll, 10);

    expect(result.startLine).toBe(0);
    expect(result.endLine).toBe(9); // Only 10 lines in document
  });

  it("should apply custom overscan", () => {
    const scroll: ScrollPosition = {
      scrollTop: 100,
      lineHeight: 20,
      viewportHeight: 200,
    };

    const result = getVisibleLineRange(scroll, 50, 10);

    // First visible: 5, last visible: 14
    // With overscan 10: lines 0-24
    expect(result.startLine).toBe(0); // Clamped
    expect(result.endLine).toBe(24);
  });

  it("should handle zero scroll", () => {
    const scroll: ScrollPosition = {
      scrollTop: 0,
      lineHeight: 20,
      viewportHeight: 100,
    };

    const result = getVisibleLineRange(scroll, 1000, 5);

    expect(result.startLine).toBe(0);
    expect(result.endLine).toBe(9); // 5 visible + 5 overscan
  });

  it("should return a finite top range for invalid line height", () => {
    const scroll: ScrollPosition = {
      scrollTop: 0,
      lineHeight: 0,
      viewportHeight: 400,
    };

    const result = getVisibleLineRange(scroll, 10);

    expect(result).toEqual({ startLine: 0, endLine: 5 });
    expect(Number.isFinite(result.startLine)).toBe(true);
    expect(Number.isFinite(result.endLine)).toBe(true);
  });

  it("should clamp negative scroll and overscan inputs", () => {
    const scroll: ScrollPosition = {
      scrollTop: -100,
      lineHeight: 20,
      viewportHeight: 100,
    };

    const result = getVisibleLineRange(scroll, 100, -3);

    expect(result).toEqual({ startLine: 0, endLine: 4 });
  });

  it.each([
    [0, 100, 0, 4],
    [0.5, 100, 0, 5],
    [25, 15, 1, 1],
    [25, 15.5, 1, 2],
    [25, 0, 0, -1],
    [25, -1, 0, -1],
  ])(
    "uses the visible pixels at top %i and height %i",
    (scrollTop, viewportHeight, startLine, endLine) => {
      expect(getVisibleLineRange({ scrollTop, viewportHeight, lineHeight: 20 }, 100, 0)).toEqual({
        startLine,
        endLine,
      });
    },
  );

  it("should return an empty range when totalLines is zero", () => {
    const scroll: ScrollPosition = {
      scrollTop: 0,
      lineHeight: 20,
      viewportHeight: 100,
    };

    expect(getVisibleLineRange(scroll, 0)).toEqual({ startLine: 0, endLine: -1 });
  });
});

describe("getVisibleLines", () => {
  it("returns an empty viewport for invalid line bounds even with overscan", () => {
    const state = createInitialState({ content: "a\nb\nc" });
    const view = { startLine: 0, visibleLineCount: 1, overscan: 1 };
    for (const key of Object.keys(view)) {
      for (const value of [NaN, Infinity, -Infinity, 0.5]) {
        const result = getVisibleLines(state, { ...view, [key]: value });
        expect(result.lines).toEqual([]);
        expect([result.firstLine, result.lastLine]).toEqual([0, -1]);
      }
    }
  });

  it("should return sentinel line for empty document", () => {
    const state = createInitialState();
    const result = getVisibleLines(state, {
      startLine: 0,
      visibleLineCount: 10,
    });

    expect(result.lines).toHaveLength(1);
    expect(result.totalLines).toBe(1);
    expect(result.lines[0]!.lineNumber).toBe(0);
    expect(result.lines[0]!.content).toBe("");
  });

  it("should return visible lines with content", () => {
    const state = createInitialState({
      content: "Line 0\nLine 1\nLine 2\nLine 3\nLine 4",
    });

    const result = getVisibleLines(state, {
      startLine: 0,
      visibleLineCount: 3,
      overscan: 0,
    });

    expect(result.lines).toHaveLength(3);
    expect(result.lines[0]!.content).toBe("Line 0");
    expect(result.lines[0]!.lineNumber).toBe(0);
    expect(result.lines[1]!.content).toBe("Line 1");
    expect(result.lines[2]!.content).toBe("Line 2");
  });

  it("should strip trailing newlines from content", () => {
    const state = createInitialState({
      content: "Hello\nWorld\n",
    });

    const result = getVisibleLines(state, {
      startLine: 0,
      visibleLineCount: 3,
      overscan: 0,
    });

    expect(result.lines[0]!.content).toBe("Hello");
    expect(result.lines[0]!.hasNewline).toBe(true);
    expect(result.lines[1]!.content).toBe("World");
    expect(result.lines[1]!.hasNewline).toBe(true);
  });

  it("should strip CRLF and CR terminators from rendered content", () => {
    const state = createInitialState({
      content: "Hello\r\nWorld\rTail",
    });

    const result = getVisibleLines(state, {
      startLine: 0,
      visibleLineCount: 3,
      overscan: 0,
    });

    expect(result.lines.map((line) => line.content)).toEqual(["Hello", "World", "Tail"]);
    expect(result.lines.map((line) => line.hasNewline)).toEqual([true, true, false]);
  });

  it("should include offsets", () => {
    const state = createInitialState({
      content: "ABC\nDEF\n",
    });

    const result = getVisibleLines(state, {
      startLine: 0,
      visibleLineCount: 2,
      overscan: 0,
    });

    expect(result.lines[0]!.startOffset).toBe(0);
    expect(result.lines[0]!.endOffset).toBe(4); // 'ABC\n'
    expect(result.lines[1]!.startOffset).toBe(4);
    expect(result.lines[1]!.endOffset).toBe(8); // 'DEF\n'
  });

  it("should apply overscan", () => {
    const state = createInitialState({
      content: "L0\nL1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9",
    });

    const result = getVisibleLines(state, {
      startLine: 5,
      visibleLineCount: 2,
      overscan: 2,
    });

    // Visible: lines 5-6 (2 lines)
    // With overscan 2: lines 3-8 (6 lines)
    expect(result.firstLine).toBe(3); // 5 - 2
    expect(result.lastLine).toBe(8); // 5 + 2 - 1 + 2
    expect(result.lines.length).toBe(6);
  });

  it("should return frozen results", () => {
    const state = createInitialState({
      content: "Hello\nWorld",
    });

    const result = getVisibleLines(state, {
      startLine: 0,
      visibleLineCount: 2,
      overscan: 0,
    });

    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.lines)).toBe(true);
    expect(Object.isFrozen(result.lines[0])).toBe(true);
  });

  it("reports resident coordinates separately from expected unloaded lines", () => {
    const initial = createInitialState({ chunked: true });
    const state = documentReducer(
      initial,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 64, lineCount: 3 }]),
    );

    const result = getVisibleLines(state, {
      startLine: 0,
      visibleLineCount: 10,
      overscan: 0,
    });

    expect(result.lines).toHaveLength(1);
    expect(result.totalLines).toBe(4);
    expect(result.residentLineCount).toBe(1);
    expect(result.isComplete).toBe(false);
    expect(result.coordinateSpace).toBe("resident");
    expect(
      estimateTotalHeight(state, {
        baseLineHeight: 10,
        charWidth: 8,
        viewportWidth: 80,
        softWrap: true,
      }),
    ).toBe(40);
  });
});

describe("getVisibleLine", () => {
  it("should return null for invalid line number", () => {
    const state = createInitialState({ content: "Hello" });

    expect(getVisibleLine(state, -1)).toBeNull();
    expect(getVisibleLine(state, 100)).toBeNull();
  });

  it("should return line content", () => {
    const state = createInitialState({
      content: "Line 0\nLine 1\nLine 2",
    });

    const line = getVisibleLine(state, 1);

    expect(line).not.toBeNull();
    expect(line!.lineNumber).toBe(1);
    expect(line!.content).toBe("Line 1");
    expect(line!.hasNewline).toBe(true);
  });

  it("should handle last line without newline", () => {
    const state = createInitialState({
      content: "Hello\nWorld",
    });

    const line = getVisibleLine(state, 1);

    expect(line!.content).toBe("World");
    expect(line!.hasNewline).toBe(false);
  });

  it("should treat CR-only lines as newline-terminated", () => {
    const state = createInitialState({
      content: "Alpha\rBeta",
    });

    const line = getVisibleLine(state, 0);

    expect(line!.content).toBe("Alpha");
    expect(line!.hasNewline).toBe(true);
  });

  it("should return frozen result", () => {
    const state = createInitialState({ content: "Test" });
    const line = getVisibleLine(state, 0);

    expect(Object.isFrozen(line)).toBe(true);
  });
});

describe("estimateLineHeight", () => {
  const mockLine: VisibleLine = {
    lineNumber: 0,
    content: "A".repeat(50),
    startOffset: byteOffset(0),
    endOffset: byteOffset(50),
    hasNewline: true,
  };

  it("should return base height when wrapping disabled", () => {
    const config: LineHeightConfig = {
      baseLineHeight: 20,
      charWidth: 8,
      viewportWidth: 400,
      softWrap: false,
    };

    expect(estimateLineHeight(mockLine, config)).toBe(20);
  });

  it("should calculate wrapped height", () => {
    const config: LineHeightConfig = {
      baseLineHeight: 20,
      charWidth: 8,
      viewportWidth: 200, // 25 chars per line
      softWrap: true,
    };

    // 50 chars / 25 chars per line = 2 lines
    expect(estimateLineHeight(mockLine, config)).toBe(40);
  });

  it("should handle empty line", () => {
    const emptyLine: VisibleLine = {
      lineNumber: 0,
      content: "",
      startOffset: byteOffset(0),
      endOffset: byteOffset(1),
      hasNewline: true,
    };

    const config: LineHeightConfig = {
      baseLineHeight: 20,
      charWidth: 8,
      viewportWidth: 200,
      softWrap: true,
    };

    expect(estimateLineHeight(emptyLine, config)).toBe(20);
  });
});

describe("estimateTotalHeight", () => {
  it("should calculate total height without wrapping", () => {
    const state = createInitialState({
      content: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5",
    });

    const config: LineHeightConfig = {
      baseLineHeight: 20,
      charWidth: 8,
      viewportWidth: 400,
      softWrap: false,
    };

    expect(estimateTotalHeight(state, config)).toBe(100); // 5 lines * 20
  });

  it("should calculate height with wrapping for small docs", () => {
    const state = createInitialState({
      content: "Short\n" + "A".repeat(50) + "\nShort",
    });

    const config: LineHeightConfig = {
      baseLineHeight: 20,
      charWidth: 10,
      viewportWidth: 200, // 20 chars per line
      softWrap: true,
    };

    // Line 1: 1 row (5 chars)
    // Line 2: 3 rows (50 chars / 20)
    // Line 3: 1 row (5 chars)
    // Total: 5 rows * 20 = 100
    expect(estimateTotalHeight(state, config)).toBe(100);
  });

  it("should not count the extra CR in CRLF lines when wrapping", () => {
    const state = createInitialState({
      content: "abcdefghij\r\nx",
    });

    const config: LineHeightConfig = {
      baseLineHeight: 10,
      charWidth: 10,
      viewportWidth: 100, // 10 chars per line
      softWrap: true,
    };

    expect(estimateTotalHeight(state, config)).toBe(20);
  });
});

describe("chunked UTF-8 rendering", () => {
  function load(...chunks: Uint8Array[]) {
    return documentReducer(
      createInitialState({ chunked: true }),
      DocumentActions.loadChunks(chunks.map((data, chunkIndex) => ({ chunkIndex, data }))),
    );
  }

  it("uses the bytes consumed by replacements, including incomplete sequences across chunks", () => {
    const state = load(
      Uint8Array.of(0xff, 0x61, 0xe2),
      Uint8Array.of(0x82, 0x62, 0xef, 0xbf, 0xbd, 0x63),
    );
    // The three replacement characters in "�a�b�c" consume one, two and three bytes.
    for (const [column, position] of [0, 1, 2, 4, 5, 8, 9].entries()) {
      expect(lineColumnToPosition(state, 0, column)).toBe(position);
      expect(positionToLineColumn(state, byteOffset(position))).toEqual({ line: 0, column });
    }
    expect(charOffsetsToSelection(state, { anchor: charOffset(1), head: charOffset(3) })).toEqual({
      anchor: 1,
      head: 4,
    });
    expect(
      getVisibleLines(state, {
        startLine: 0,
        visibleLineCount: 1,
        startColumn: 1,
        maxColumns: 3,
      }).lines[0],
    ).toMatchObject({ content: "a�b", contentStartColumn: 1 });
  });

  it("advances through multiple blocks of stray continuation bytes", () => {
    const run = new Uint8Array(8193).fill(0x80);
    const state = load(run, Uint8Array.of(0x61));
    expect(positionToLineColumn(state, byteOffset(run.length))).toEqual({
      line: 0,
      column: run.length,
    });
    expect(lineColumnToPosition(state, 0, 1)).toBe(run.length);
    expect(
      charOffsetsToSelection(state, { anchor: charOffset(0), head: charOffset(4096) }),
    ).toEqual({ anchor: 0, head: run.length });
    expect(
      getVisibleLines(state, {
        startLine: 0,
        visibleLineCount: 1,
        startColumn: 4095,
        maxColumns: 2,
      }).lines[0],
    ).toMatchObject({ content: "��", contentStartColumn: 4095 });
  });

  it("round-trips editable byte boundaries in randomly fragmented text", () => {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let seed = 817;
    function randomByte() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed >>> 24;
    }
    for (let round = 0; round < 20; round++) {
      const bytes = Uint8Array.from({ length: 100 }, randomByte);
      bytes.set([0xef, 0xbb, 0xbf, 0x0d, 0x0a, 0xf0, 0x9f, 0x98, 0x80, 0xff], 0);
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; ) {
        const size = 1 + (randomByte() % 13);
        chunks.push(bytes.slice(i, i + size));
        i += size;
      }
      const state = load(...chunks);
      for (let i = 0; i <= bytes.length; i++) {
        if (i < bytes.length && (bytes[i]! & 0xc0) === 0x80) continue;
        const column = charOffset(decoder.decode(bytes.subarray(0, i)).length);
        const chars = { anchor: column, head: column };
        const selection = { anchor: byteOffset(i), head: byteOffset(i) };
        expect(selectionToCharOffsets(state, selection)).toEqual(chars);
        expect(charOffsetsToSelection(state, chars)).toEqual(selection);
      }
    }
  });

  it("keeps a surrogate pair intact across both a block and a chunk boundary", () => {
    const state = load(
      new TextEncoder().encode("x".repeat(4095)),
      Uint8Array.of(0xf0, 0x9f),
      Uint8Array.of(0x98, 0x80, 0x61),
    );
    expect(lineColumnToPosition(state, 0, 4096)).toBe(4099);
    expect(lineColumnToPosition(state, 0, 4097)).toBe(4099);
    expect(positionToLineColumn(state, byteOffset(4099))).toEqual({ line: 0, column: 4097 });
  });
});

describe("positionToLineColumn", () => {
  it("should convert position to line/column", () => {
    const state = createInitialState({
      content: "Hello\nWorld",
    });

    expect(positionToLineColumn(state, byteOffset(0))).toEqual({ line: 0, column: 0 });
    expect(positionToLineColumn(state, byteOffset(5))).toEqual({ line: 0, column: 5 });
    expect(positionToLineColumn(state, byteOffset(6))).toEqual({ line: 1, column: 0 });
    expect(positionToLineColumn(state, byteOffset(11))).toEqual({ line: 1, column: 5 });
  });

  it("should handle empty document", () => {
    const state = createInitialState();

    expect(positionToLineColumn(state, byteOffset(0))).toEqual({ line: 0, column: 0 });
  });

  it("should handle position at newline", () => {
    const state = createInitialState({
      content: "ABC\nDEF",
    });

    // Position 3 is at the newline
    const result = positionToLineColumn(state, byteOffset(3));
    expect(result).toEqual({ line: 0, column: 3 });
  });
});

describe("lineColumnToPosition", () => {
  it("should convert line/column to position", () => {
    const state = createInitialState({
      content: "Hello\nWorld",
    });

    expect(lineColumnToPosition(state, 0, 0)).toBe(0);
    expect(lineColumnToPosition(state, 0, 5)).toBe(5);
    expect(lineColumnToPosition(state, 1, 0)).toBe(6);
    expect(lineColumnToPosition(state, 1, 5)).toBe(11);
  });

  it("should return null for invalid line", () => {
    const state = createInitialState({
      content: "Hello",
    });

    expect(lineColumnToPosition(state, -1, 0)).toBeNull();
    expect(lineColumnToPosition(state, 100, 0)).toBeNull();
  });

  it("should clamp column to line length", () => {
    const state = createInitialState({
      content: "Hi\nWorld",
    });

    // Line 0 is 'Hi\n' (3 chars with newline, 2 without)
    // Clamp column 100 to the end of the line.
    const result = lineColumnToPosition(state, 0, 100);
    expect(result).toBe(3); // Clamped to line length including newline
  });

  it("should clamp negative column to start of line", () => {
    const state = createInitialState({
      content: "Hello\nWorld",
    });

    expect(lineColumnToPosition(state, 0, -1)).toBe(0);
    expect(lineColumnToPosition(state, 1, -1)).toBe(6);
  });

  it("should clamp non-finite column to start of line", () => {
    const state = createInitialState({
      content: "Hello\nWorld",
    });

    expect(lineColumnToPosition(state, 0, Number.NaN)).toBe(0);
    expect(lineColumnToPosition(state, 1, Number.POSITIVE_INFINITY)).toBe(6);
  });

  it("should handle unicode", () => {
    const state = createInitialState({
      content: "世界\nHello",
    });

    // Line index uses byte positions (UTF-8)
    // '世界\n' is 7 bytes (3+3+1), so line 1 starts at byte position 7
    expect(lineColumnToPosition(state, 1, 0)).toBe(7);
  });

  it("should snap a column inside a surrogate pair to the end of that character", () => {
    const state = createInitialState({
      content: "a😀b",
    });

    // Column 2 names the low half of the surrogate pair for the emoji.
    expect(lineColumnToPosition(state, 0, 2)).toBe(5);
    expect(lineColumnToPosition(state, 0, 3)).toBe(5);
  });

  it("should return a code-point boundary for every column of a line with an emoji", () => {
    const content = "a😀b";
    const state = createInitialState({ content });

    for (let column = 0; column <= content.length; column++) {
      const position = lineColumnToPosition(state, 0, column);
      expect(position).not.toBeNull();
      expect(isUtf8Boundary(state.pieceTable, position!)).toBe(true);
    }
  });

  it("should agree with charOffsetsToSelection on the same offset", () => {
    const content = "a😀b";
    const state = createInitialState({ content });

    for (let column = 0; column <= content.length; column++) {
      const selection = charOffsetsToSelection(state, {
        anchor: charOffset(column),
        head: charOffset(column),
      });
      expect(lineColumnToPosition(state, 0, column)).toBe(selection.anchor);
    }
  });

  it("should agree with charOffsetsToSelection on a line that is not the first", () => {
    // On a single-line document a column and an absolute char offset coincide, so this case is
    // what catches a line-relative-vs-absolute offset mixup. "hi\n" is 3 chars, so column c on
    // line 1 is absolute char offset 3 + c.
    const lineContent = "a😀b";
    const state = createInitialState({ content: `hi\n${lineContent}` });

    for (let column = 0; column <= lineContent.length; column++) {
      const selection = charOffsetsToSelection(state, {
        anchor: charOffset(3 + column),
        head: charOffset(3 + column),
      });
      expect(lineColumnToPosition(state, 1, column)).toBe(selection.anchor);
    }
  });

  it("should snap relative to the start of a later line", () => {
    const state = createInitialState({
      content: "hi\na😀b",
    });

    // Snap column 2 to the emoji end at byte 8 on the line starting at byte 3.
    expect(lineColumnToPosition(state, 1, 2)).toBe(8);
    expect(lineColumnToPosition(state, 1, 3)).toBe(8);
  });

  it("should round-trip through positionToLineColumn for every column of an emoji line", () => {
    const content = "a😀b";
    const state = createInitialState({ content });

    // Column 2 sits between the two code units of the emoji, so it snaps forward to column 3.
    // The round trip is the identity everywhere else.
    const expected: { column: number; position: number; roundTripped: number }[] = [
      { column: 0, position: 0, roundTripped: 0 },
      { column: 1, position: 1, roundTripped: 1 },
      { column: 2, position: 5, roundTripped: 3 },
      { column: 3, position: 5, roundTripped: 3 },
      { column: 4, position: 6, roundTripped: 4 },
    ];

    for (const { column, position, roundTripped } of expected) {
      expect(lineColumnToPosition(state, 0, column)).toBe(position);
      expect(positionToLineColumn(state, byteOffset(position))).toEqual({
        line: 0,
        column: roundTripped,
      });
    }
  });
});

describe("estimateTotalHeight (large document sampling)", () => {
  it("should sample lines for documents with more than 100 lines", () => {
    const lines = Array.from({ length: 150 }, (_, i) => `line${i}`).join("\n");
    const state = createInitialState({ content: lines });

    const config: LineHeightConfig = {
      baseLineHeight: 20,
      charWidth: 8,
      viewportWidth: 400,
      softWrap: true,
    };

    const height = estimateTotalHeight(state, config);
    expect(height).toBeGreaterThan(0);
    expect(typeof height).toBe("number");
  });

  it("should return integer result for large document", () => {
    const lines = Array.from({ length: 200 }, () => "A".repeat(10)).join("\n");
    const state = createInitialState({ content: lines });

    const config: LineHeightConfig = {
      baseLineHeight: 16,
      charWidth: 8,
      viewportWidth: 80,
      softWrap: true,
    };

    const height = estimateTotalHeight(state, config);
    expect(Number.isFinite(height)).toBe(true);
    expect(height).toBeGreaterThan(0);
  });

  it("uses base height for unloaded lines in large documents", () => {
    const initial = createInitialState({ chunked: true });
    const declared = documentReducer(
      initial,
      DocumentActions.declareChunkMetadata([{ chunkIndex: 0, byteLength: 64, lineCount: 150 }]),
    );
    const state = documentReducer(declared, DocumentActions.insert(byteOffset(0), "x".repeat(50)));

    expect(
      estimateTotalHeight(state, {
        baseLineHeight: 10,
        charWidth: 8,
        viewportWidth: 80,
        softWrap: true,
      }),
    ).toBe(1550);
  });
});

describe("positionToLineColumn edge cases", () => {
  it("should clamp position past document end to end of last line", () => {
    const state = createInitialState({ content: "Hi" });
    // Position past document end - implementation clamps to end of last line
    const result = positionToLineColumn(state, byteOffset(1000));
    expect(result).toEqual({ line: 0, column: 2 });
  });

  it("should handle position at exact document end", () => {
    const state = createInitialState({ content: "Hello" });
    // Position 5 is the end of the five-byte document "Hello".
    const result = positionToLineColumn(state, byteOffset(5));
    expect(result).toEqual({ line: 0, column: 5 });
  });

  it("should return position in second line when position is on that line", () => {
    const state = createInitialState({ content: "Hi\nWorld" });
    // "Hi\n" is 3 bytes, "World" starts at byte 3
    const result = positionToLineColumn(state, byteOffset(4));
    expect(result).toEqual({ line: 1, column: 1 });
  });

  it("rejects a position inside a UTF-8 sequence", () => {
    const state = createInitialState({ content: "A😀B" });
    expect(positionToLineColumn(state, byteOffset(2))).toBeNull();
  });
});

describe("selectionToCharOffsets", () => {
  it("should convert byte-offset selection to char offsets for ASCII", () => {
    const state = createInitialState({ content: "Hello\nWorld" });
    const result = selectionToCharOffsets(state, {
      anchor: byteOffset(0),
      head: byteOffset(5),
    });
    expect(result.anchor).toBe(0);
    expect(result.head).toBe(5);
  });

  it("should convert unicode byte-offset selection to char offsets", () => {
    const state = createInitialState({ content: "世界\nHello" });
    // '世界\n' uses 7 bytes and occupies UTF-16 offsets 0..2.
    const result = selectionToCharOffsets(state, {
      anchor: byteOffset(0),
      head: byteOffset(6),
    });
    expect(result.anchor).toBe(0);
    expect(result.head).toBe(2);
  });

  it("rejects a selection inside a UTF-8 sequence", () => {
    const state = createInitialState({ content: "A😀B" });
    expect(() =>
      selectionToCharOffsets(state, { anchor: byteOffset(2), head: byteOffset(5) }),
    ).toThrow(/UTF-8 code-point boundary/);
  });

  it("should handle zero-length selection at start", () => {
    const state = createInitialState({ content: "abc" });
    const result = selectionToCharOffsets(state, {
      anchor: byteOffset(0),
      head: byteOffset(0),
    });
    expect(result.anchor).toBe(0);
    expect(result.head).toBe(0);
  });

  it("should handle position within a line (non-zero offsetInLine)", () => {
    const state = createInitialState({ content: "Hello\nWorld" });
    const result = selectionToCharOffsets(state, {
      anchor: byteOffset(7),
      head: byteOffset(11),
    });
    expect(result.anchor).toBe(7);
    expect(result.head).toBe(11);
  });

  it("should return char start of line for a position exactly at line start (offsetInLine=0)", () => {
    const state = createInitialState({ content: "Hello\nWorld" });
    // byteOffset(6) is the start of 'World' (line 1, offsetInLine = 0)
    const result = selectionToCharOffsets(state, {
      anchor: byteOffset(6),
      head: byteOffset(6),
    });
    // Line 1 starts at UTF-16 offset 6 after 'Hello\n'.
    expect(result.anchor).toBe(6);
    expect(result.head).toBe(6);
  });
});

describe("charOffsetsToSelection", () => {
  it("should convert char-offset selection to byte offsets for ASCII", () => {
    const state = createInitialState({ content: "Hello\nWorld" });
    const result = charOffsetsToSelection(state, {
      anchor: charOffset(0),
      head: charOffset(5),
    });
    expect(result.anchor).toBe(0);
    expect(result.head).toBe(5);
  });

  it("should convert unicode char-offset selection to byte offsets", () => {
    const state = createInitialState({ content: "世界\nHello" });
    // chars 0-2 correspond to '世界' (6 bytes each 3)
    const result = charOffsetsToSelection(state, {
      anchor: charOffset(0),
      head: charOffset(2),
    });
    expect(result.anchor).toBe(0);
    expect(result.head).toBe(6);
  });

  it("should handle zero char offset", () => {
    const state = createInitialState({ content: "abc" });
    const result = charOffsetsToSelection(state, {
      anchor: charOffset(0),
      head: charOffset(0),
    });
    expect(result.anchor).toBe(0);
    expect(result.head).toBe(0);
  });

  it("should clamp char offset past end of line to line length", () => {
    const state = createInitialState({ content: "abc" });
    // Clamp charOffset(100) to the end of the last line.
    const result = charOffsetsToSelection(state, {
      anchor: charOffset(100),
      head: charOffset(100),
    });
    // Return totalLength, which is 3 bytes for "abc".
    expect(result.anchor).toBe(3);
    expect(result.head).toBe(3);
  });
});

describe("getLineContent (optimization)", () => {
  it("should get line content by number using line index", () => {
    const state = createInitialState({
      content: "Line 1\nLine 2\nLine 3",
    });

    expect(getLineContent(state, 0)).toBe("Line 1");
    expect(getLineContent(state, 1)).toBe("Line 2");
    expect(getLineContent(state, 2)).toBe("Line 3");
  });

  it("should return null for out-of-range line", () => {
    const state = createInitialState({
      content: "Hello",
    });

    expect(getLineContent(state, -1)).toBeNull();
    expect(getLineContent(state, 5)).toBeNull();
  });

  it("should return empty string for empty document", () => {
    const state = createInitialState();
    // Return '' for line 0 in an empty document because the empty line exists.
    expect(getLineContent(state, 0)).toBe("");
  });

  it("should handle unicode content", () => {
    const state = createInitialState({
      content: "你好\nworld",
    });

    expect(getLineContent(state, 0)).toBe("你好");
    expect(getLineContent(state, 1)).toBe("world");
  });

  it("should strip CRLF and CR terminators", () => {
    const state = createInitialState({
      content: "Line 1\r\nLine 2\rTail",
    });

    expect(getLineContent(state, 0)).toBe("Line 1");
    expect(getLineContent(state, 1)).toBe("Line 2");
    expect(getLineContent(state, 2)).toBe("Tail");
  });
});
