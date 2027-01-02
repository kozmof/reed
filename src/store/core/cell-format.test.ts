/** Test how cell values are written in a table document and read back. */

import { describe, expect, it } from "vitest";
import {
  CELL_DELIMITER,
  CELL_ESCAPE,
  decodeCell,
  encodeCell,
  isCellText,
  TableFormatError,
} from "./cell-format.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";

describe("encodeCell and decodeCell", () => {
  it("validates long runs of escapes and rejects unknown or incomplete pairs", () => {
    const run = CELL_ESCAPE.repeat(8192);
    expect(isCellText(run)).toBe(true);
    expect(isCellText(run + CELL_ESCAPE)).toBe(false);
    expect(isCellText(CELL_ESCAPE + "x" + run)).toBe(false);
  });

  it.each([
    ["LF", "a\nb", "a\u0010nb"],
    ["CR", "\r", "\u0010r"],
    ["US", "a\u001f", "a\u0010s"],
    ["DLE", "\u0010n", "\u0010\u0010n"],
    ["two DLEs", "\u0010\u0010", "\u0010\u0010\u0010\u0010"],
    [
      "an ordinary value",
      'a\tb,"c"\\\0\uFEFF漢😀\u2028\u0085',
      'a\tb,"c"\\\0\uFEFF漢😀\u2028\u0085',
    ],
    ["an empty value", "", ""],
  ])("writes %s", (_, value, text) => {
    expect(encodeCell(value)).toBe(text);
    expect(decodeCell(text)).toBe(value);
  });

  it("replaces surrogates without a pair, and keeps pairs", () => {
    expect(encodeCell("\uD83Da\uDE00😀\uDE00\uD83D")).toBe("\uFFFDa\uFFFD😀\uFFFD\uFFFD");
  });

  it("returns any value after a round trip, without a byte that ends a cell or a row", () => {
    const rng = makeDeterministicRng(7);
    const parts = ["\n", "\r", "\u001f", "\u0010", "n", "s", "r", "é", "😀", "\t", ","];
    for (let round = 0; round < 2_000; round++) {
      const value = Array.from(
        { length: randomInt(rng, 0, 9) },
        () => parts[randomInt(rng, 0, parts.length - 1)],
      ).join("");
      const text = encodeCell(value);
      expect(["\n", "\r", CELL_DELIMITER].some((byte) => text.includes(byte))).toBe(false);
      expect(decodeCell(text)).toBe(value);
    }
  });

  it.each([
    ["an unpaired high surrogate", "\ud800"],
    ["an unpaired low surrogate after an escape", `${CELL_ESCAPE}n\udfff`],
    ["an unknown escape", `${CELL_ESCAPE}x`],
    ["an escape cut short", `a${CELL_ESCAPE}`],
    ["an escaped DLE and then one cut short", CELL_ESCAPE.repeat(3)],
    ["a line break", "a\nb"],
    ["a CR", "a\r"],
    ["a delimiter", `a${CELL_DELIMITER}b`],
  ])("rejects text with %s", (_, text) => {
    expect(() => decodeCell(text)).toThrow(TableFormatError);
  });
});
