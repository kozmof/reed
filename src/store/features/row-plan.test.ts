/**
 * Test planning row-aligned chunks and converting them, against a reader that
 * works on the whole text at once.
 */

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { CELL_DELIMITER, decodeCell, encodeCell, TableFormatError } from "../core/cell-format.js";
import { getValue } from "../core/piece-table.js";
import { DocumentActions } from "./actions.js";
import { planRowAlignedChunks, type RowAlignedPlan, type TableSource } from "./row-plan.js";
import { createDocumentStore } from "./store.js";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";

const encode = (text: string) => new TextEncoder().encode(text);
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Every chunk of `file` converted on its own, as a loader would. */
function convert(plan: RowAlignedPlan, file: Uint8Array): string[] {
  return plan.sourceRanges.map(({ start, end }, i) => {
    const bytes = plan.transform(i, file.slice(start, end));
    expect(bytes.length).toBe(plan.metadata[i]!.byteLength);
    const text = decoder.decode(bytes);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n").length - 1).toBe(plan.metadata[i]!.lineCount);
    return text;
  });
}

const tableOf = (text: string): string[][] =>
  text
    .split("\n")
    .slice(0, -1)
    .map((row) => row.split(CELL_DELIMITER).map(decodeCell));

async function read(text: string | Uint8Array, from: "csv" | "tsv" | "canonical", target = 1e6) {
  const file = typeof text === "string" ? encode(text) : text;
  const plan = await planRowAlignedChunks(file, target, { from });
  return { plan, table: tableOf(convert(plan, file).join("")) };
}

/** The cells of `text`, padded to the same width. Finds each cell with one pattern. */
function naiveRead(text: string, delimiter: string): string[][] {
  text = text.replace(/^\uFEFF/, "");
  const cell = new RegExp(
    `(?:"((?:[^"]|"")*)(?:"|$))?([^${delimiter}\r\n]*)(${delimiter}|\r\n|\r|\n|$)`,
    "y",
  );
  const rows: string[][] = [];
  let row: string[] = [];
  while (cell.lastIndex < text.length || row.length > 0) {
    const [, quoted = "", rest, end] = cell.exec(text)!;
    row.push(quoted.replaceAll('""', '"') + rest);
    if (end === delimiter) continue;
    rows.push(row);
    row = [];
  }
  const columns = Math.max(0, ...rows.map((cells) => cells.length));
  return rows.map((cells) => [...cells, ...Array<string>(columns - cells.length).fill("")]);
}

describe("reading CSV and TSV", () => {
  it.each([
    [
      "rows",
      "a,b\nc,d\n",
      [
        ["a", "b"],
        ["c", "d"],
      ],
    ],
    ["a last row without a line break", "a\nb", [["a"], ["b"]]],
    ["CRLF and a lone CR", "a\r\nb\rc\r", [["a"], ["b"], ["c"]]],
    [
      "short rows",
      "a\nb,c,d\n\n",
      [
        ["a", "", ""],
        ["b", "c", "d"],
        ["", "", ""],
      ],
    ],
    ["quotes", '"a,""b""\r\nc",d\n', [['a,"b"\r\nc', "d"]]],
    ["quotes inside a cell", 'a"b,"c"d\n', [['a"b', "cd"]]],
    ["an empty quoted last row", '""', [[""]]],
    ["bytes the canonical form escapes", "\u001f,\u0010n\n", [["\u001f", "\u0010n"]]],
    [
      "a byte order mark",
      '\uFEFF"a",\uFEFFb\n\uFEFFc,d',
      [
        ["a", "\uFEFFb"],
        ["\uFEFFc", "d"],
      ],
    ],
    ["nothing", "", []],
    ["only a byte order mark", "\uFEFF", []],
  ])("reads %s", async (_, text, expected) => {
    expect((await read(text, "csv")).table).toEqual(expected);
    // A tab in place of each comma that is not part of a quoted cell.
    const tsv = text.replace(/,(?!"")/g, "\t");
    expect((await read(tsv, "tsv")).table).toEqual(expected);
  });

  it("reports the width, the size and the ranges of the source", async () => {
    const { plan } = await read("\uFEFFa,b\r\nc\r\n", "csv", 1);
    expect(plan).toMatchObject({
      columns: 2,
      totalFileSize: 7,
      metadata: [
        { chunkIndex: 0, byteLength: 4, lineCount: 1 },
        { chunkIndex: 1, byteLength: 3, lineCount: 1 },
      ],
      sourceRanges: [
        { start: 3, end: 8 },
        { start: 8, end: 11 },
      ],
      invalidSequences: 0,
      unclosedQuote: false,
    });
  });

  it("replaces invalid UTF-8 and counts it, but not U+FFFD in the file", async () => {
    // A cut character, a stray byte, and one byte of Shift_JIS before a comma.
    const file = Uint8Array.from([0xe3, 0x81, 0x2c, 0xff, 0x0a, 0x83, 0x2c, ...encode("\uFFFD\n")]);
    const { plan, table } = await read(file, "csv", 1);
    expect(table).toEqual([
      ["\uFFFD", "\uFFFD"],
      ["\uFFFD", "\uFFFD"],
    ]);
    expect(plan.invalidSequences).toBe(3);
  });

  it.each([
    ["\uFEFE,b", "one byte of the mark differs"],
    ["\uF8FF,b", "two bytes of the mark differ"],
    ["\uFEFF\uFEFF,b", "a second mark follows"],
  ])("keeps a first character that only starts like a byte order mark: %s", async (text) => {
    const pieces = Array.from(encode(text), (byte) => Uint8Array.of(byte));
    for (const source of [encode(text), pieces]) {
      const plan = await planRowAlignedChunks(source, 100, { from: "csv" });
      expect(tableOf(convert(plan, encode(text)).join(""))).toEqual(naiveRead(text, ","));
    }
  });

  it("converts rows that grow far past the size of the source", async () => {
    const wide = ",".repeat(3_000);
    const escaped = "\u0010".repeat(5_000);
    const text = `${wide}\n${"a\n".repeat(50)}${escaped}\n"${"\n".repeat(5_000)}"`;
    for (const target of [1, 20_000, 1e6]) {
      const { plan, table } = await read(text, "csv", target);
      expect(table).toEqual(naiveRead(text, ","));
      expect(plan.columns).toBe(3_001);
    }
  });

  it("reports a quote that is never closed", async () => {
    const { plan, table } = await read('a,"b\nc,d\n', "csv");
    expect(plan.unclosedQuote).toBe(true);
    expect(table).toEqual([["a", "b\nc,d\n"]]);
  });

  it("matches the naive reader for any text, cut anywhere", async () => {
    const rng = makeDeterministicRng(11);
    const pick = <T>(items: readonly T[]) => items[randomInt(rng, 0, items.length - 1)]!;
    for (let round = 0; round < 1_500; round++) {
      const from = pick(["csv", "tsv"] as const);
      const delimiter = from === "csv" ? "," : "\t";
      const parts = [
        delimiter,
        delimiter,
        "\n",
        "\r",
        "\r\n",
        '"',
        '""',
        "a",
        "漢",
        "\u001f",
        "\u0010",
        "\uFEFF",
      ];
      const text = Array.from({ length: randomInt(rng, 0, 30) }, () => pick(parts)).join("");
      const file = encode(text);
      const pieces: Uint8Array[] = [];
      for (let i = 0; i < file.length; ) {
        const length = randomInt(rng, 0, 7);
        pieces.push(file.slice(i, i + length));
        i += length;
      }
      const source: TableSource = pick([
        file,
        pieces,
        (async function* () {
          yield* pieces;
        })(),
      ]);
      const target = randomInt(rng, 1, 20);
      const plan = await planRowAlignedChunks(source, target, { from });
      const chunks = convert(plan, file);
      const expected = naiveRead(text, delimiter);
      expect(tableOf(chunks.join("")), JSON.stringify(text)).toEqual(expected);
      expect(plan.columns).toBe(expected[0]?.length ?? 0);
    }
  });
});

describe("reading canonical text", () => {
  it("fills each chunk with as many whole rows as fit", async () => {
    const rng = makeDeterministicRng(5);
    for (let round = 0; round < 300; round++) {
      const columns = randomInt(rng, 1, 3);
      const rows = Array.from({ length: randomInt(rng, 1, 12) }, () =>
        Array.from({ length: columns }, () => encodeCell("a\n漢".slice(randomInt(rng, 0, 3)))),
      ).map((cells) => cells.join(CELL_DELIMITER) + "\n");
      const target = randomInt(rng, 1, 30);
      const expected: string[] = [];
      for (const row of rows) {
        const last = expected.at(-1);
        if (last !== undefined && encode(last + row).length <= target) {
          expected[expected.length - 1] = last + row;
        } else expected.push(row);
      }
      const file = encode(rows.join(""));
      const plan = await planRowAlignedChunks(file, target, { from: "canonical" });
      expect(convert(plan, file)).toEqual(expected);
      expect(plan.columns).toBe(columns);
    }
  });

  it("keeps a U+FEFF at the start, which is part of the first value", async () => {
    expect((await read("\uFEFFa\n", "canonical")).table).toEqual([["\uFEFFa"]]);
  });

  it.each([
    ["a last row without LF", "a\nb", "the row at byte 2 does not end with LF"],
    ["a CR", "a\nb\r\n", "the row at byte 2 holds a CR"],
    ["rows of different widths", "a\u001fb\nc\n", "the row at byte 4 has 1 cells; expected 2"],
    ["an unknown escape", "\u0010x\n", "the row at byte 0 holds DLE outside an escape"],
    ["DLE at the end of a row", "a\u0010\n", "the row at byte 0 holds DLE outside an escape"],
    ["invalid UTF-8", Uint8Array.from([0xff, 0x0a]), "holds invalid UTF-8"],
  ])("rejects %s", async (_, text, message) => {
    const result = read(text, "canonical");
    await expect(result).rejects.toThrow(TableFormatError);
    await expect(result).rejects.toThrow(message);
  });
});

describe("the plan", () => {
  it("reads a byte array created in another realm, whole or as a piece", async () => {
    const file: Uint8Array = runInNewContext("Uint8Array.of(97, 44, 98, 10)");
    expect(file).not.toBeInstanceOf(Uint8Array);
    for (const source of [file, [file]]) {
      const plan = await planRowAlignedChunks(source, 4, { from: "csv" });
      expect(convert(plan, file)).toEqual(["a\u001fb\n"]);
    }
  });

  it("accepts Reed's read-only bytes as a source or a piece", async () => {
    const file = DocumentActions.loadChunk(0, encode("a,b\n")).data;
    for (const source of [file, [file]]) {
      const plan = await planRowAlignedChunks(source, 4, { from: "csv" });
      expect(plan.columns).toBe(2);
      expect(decoder.decode(plan.transform(0, file))).toBe("a\u001fb\n");
    }
  });

  it("rejects non-byte pieces instead of skipping them", async () => {
    for (const source of [[1], new Uint16Array([1]), [new DataView(new ArrayBuffer(1))]]) {
      await expect(
        planRowAlignedChunks(source as unknown as TableSource, 4, { from: "csv" }),
      ).rejects.toThrow(TypeError);
    }
  });

  it.each(["csv", "tsv"] as const)(
    "keeps malformed bytes apart across a closing %s quote",
    async (from) => {
      const file = Uint8Array.of(34, 0xc3, 34, 0xa9, 10, 34, 0xef, 0xbf, 34, 0xbd, 10);
      for (let i = 0; i <= file.length; i++) {
        const plan = await planRowAlignedChunks([file.slice(0, i), file.slice(i)], 7, { from });
        expect(plan.invalidSequences).toBe(4);
        expect(convert(plan, file)).toEqual(["��\n", "��\n"]);
      }
    },
  );

  it.each([
    ["csv", "maxChunkBytes", 4, '"abcd'],
    ["tsv", "maxTotalBytes", 6, "a\nbcde"],
    ["canonical", "maxChunkBytes", 4, "abcd"],
    ["csv", "maxColumns", 2, "a,b,"],
    ["tsv", "maxRows", 1, "a\rb"],
    ["csv", "maxTotalBytes", 6, "a\nb\nc,"],
  ] as const)(
    "stops reading %s as soon as an unfinished row exceeds %s",
    async (from, limit, value, text) => {
      async function* source() {
        for (const byte of encode(text)) yield Uint8Array.of(byte);
        throw new Error("read beyond limit");
      }
      await expect(planRowAlignedChunks(source(), 8, { from, [limit]: value })).rejects.toThrow(
        limit,
      );
    },
  );

  it("counts escaped output and the final LF without charging source quotes or CRLF twice", async () => {
    const file = encode('"a\n"\r\n');
    const plan = await planRowAlignedChunks(
      Array.from(file, (byte) => Uint8Array.of(byte)),
      4,
      {
        from: "csv",
        maxRows: 1,
        maxChunkBytes: 4,
        maxTotalBytes: 4,
      },
    );
    expect(convert(plan, file)).toEqual(["a\u0010n\n"]);
  });

  it("keeps a quoted value intact across the 64 KiB conversion boundary", async () => {
    // The two halves of a doubled quote fall in different blocks.
    const prefix = "x".repeat(65_534);
    const file = encode('"' + prefix + '""y"\r\n');
    const size = prefix.length + 3;
    const plan = await planRowAlignedChunks(file, size, {
      from: "csv",
      maxChunkBytes: size,
      maxTotalBytes: size,
    });
    expect(convert(plan, file)).toEqual([prefix + '"y\n']);
  });

  it("checks combined row sizes once their chunk boundary is known", async () => {
    async function* source() {
      yield encode("a\nb\n");
      throw new Error("read beyond limit");
    }
    await expect(
      planRowAlignedChunks(source(), 4, { from: "csv", maxChunkBytes: 3 }),
    ).rejects.toThrow("maxChunkBytes");
    const file = encode("a\nb\n");
    const plan = await planRowAlignedChunks([file.subarray(0, 3), file.subarray(3)], 3, {
      from: "csv",
      maxChunkBytes: 3,
    });
    expect(convert(plan, file)).toEqual(["a\n", "b\n"]);
  });

  it("checks the final width even when the widest row comes last", async () => {
    const file = encode("a\nb\nc,d,e\n");
    const limits = { maxRows: 3, maxColumns: 3, maxChunkBytes: 8, maxTotalBytes: 14 };
    const plan = await planRowAlignedChunks(file, 6, { from: "csv", ...limits });
    expect(convert(plan, file)).toEqual(["a\u001f\u001f\nb\u001f\u001f\n", "c\u001fd\u001fe\n"]);
    for (const [name, limit] of Object.entries(limits)) {
      for (const value of [limit - 1, 0, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        const result = planRowAlignedChunks(file, 6, { from: "csv", [name]: value });
        await expect(result).rejects.toThrow(RangeError);
        await expect(result).rejects.toThrow(name);
      }
    }
  });

  it("applies a hard chunk limit even to one oversized row after UTF-8 repair", async () => {
    const file = Uint8Array.of(0xff, 10);
    await expect(planRowAlignedChunks(file, 2, { from: "csv", maxChunkBytes: 3 })).rejects.toThrow(
      "maxChunkBytes",
    );
  });

  it("loads into a store with a declared layout, in any order", async () => {
    const file = encode('id,note\r\n1,"two\r\nlines"\r\n2\r\n3,漢字\r\n');
    const plan = await planRowAlignedChunks(file, 12, { from: "csv" });
    const store = createDocumentStore({ chunked: true, totalFileSize: plan.totalFileSize });
    store.dispatch(DocumentActions.declareChunkMetadata(plan.metadata));
    expect(store.getSnapshot().pieceTable.chunkOffsets).toHaveLength(plan.metadata.length + 1);
    for (const chunkIndex of plan.metadata.map((entry) => entry.chunkIndex).reverse()) {
      const { start, end } = plan.sourceRanges[chunkIndex]!;
      store.dispatch(
        DocumentActions.loadChunk(chunkIndex, plan.transform(chunkIndex, file.slice(start, end))),
      );
    }
    expect(plan.metadata.length).toBeGreaterThan(2);
    expect(tableOf(getValue(store.getSnapshot().pieceTable))).toEqual([
      ["id", "note"],
      ["1", "two\r\nlines"],
      ["2", ""],
      ["3", "漢字"],
    ]);
  });

  it.each(["csv", "tsv", "canonical"] as const)(
    "rejects swapped %s ranges of equal length",
    async (from) => {
      const plan = await planRowAlignedChunks(encode("aa\nbb\n"), 3, { from });
      expect(() => plan.transform(0, encode("bb\n"))).toThrow(TableFormatError);
      expect(() => plan.transform(1, encode("aa\n"))).toThrow(TableFormatError);
      expect(plan.transform(1, encode("bb\n"))).toEqual(encode("bb\n"));
    },
  );

  it("checks the source even when two inputs convert to identical rows", async () => {
    const plan = await planRowAlignedChunks(encode("a\r"), 2, { from: "csv" });
    expect(() => plan.transform(0, encode("a\n"))).toThrow(TableFormatError);
  });

  it("counts repaired UTF-8 before deciding which rows fit", async () => {
    const file = Uint8Array.of(97, 10, 0xff, 10, 98, 10);
    for (const target of [4, 5, 6]) {
      const plan = await planRowAlignedChunks([file.slice(0, 3), file.slice(3)], target, {
        from: "csv",
      });
      expect(plan.invalidSequences).toBe(1);
      expect(convert(plan, file)).toEqual(target === 6 ? ["a\n�\n", "b\n"] : ["a\n", "�\n", "b\n"]);
    }
  });

  it("refuses to convert bytes that are not the planned chunk", async () => {
    const plan = await planRowAlignedChunks(encode("a,b\nc,d\n"), 4, { from: "csv" });
    expect(() => plan.transform(2, encode(""))).toThrow("there is no chunk 2");
    expect(() => plan.transform(0, encode("a,b"))).toThrow(
      "chunk 0 has 4 bytes in the file; got 3",
    );
    expect(() => plan.transform(0, encode('""b\n'))).toThrow(TableFormatError);
  });

  it("rejects a target size or a format it cannot use", async () => {
    for (const size of [0, -1, 1.5, NaN]) {
      await expect(planRowAlignedChunks(encode("a"), size, { from: "csv" })).rejects.toThrow(
        RangeError,
      );
    }
    await expect(planRowAlignedChunks(encode("a"), 1, { from: "xls" as "csv" })).rejects.toThrow(
      'unknown format "xls"',
    );
  });
});
