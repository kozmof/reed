/**
 * Test writing a table as CSV and TSV.
 */

import { describe, expect, it, vi } from "vitest";
import { makeDeterministicRng, randomInt } from "../../../test-utils/large-content.js";
import type { DocumentState } from "../../types/state.js";
import { encodeCell, TableFormatError } from "../core/cell-format.js";
import { PersistentMap } from "../core/persistent-map.js";
import { unwrapReadonlyMap } from "../core/runtime-readonly.js";
import { DocumentActions } from "./actions.js";
import { planRowAlignedChunks } from "./row-plan.js";
import { createDocumentStore } from "./store.js";
import { exportTable, type ExportTableOptions } from "./table-export.js";

const encode = (text: string) => new TextEncoder().encode(text);
type Cells = readonly (readonly string[])[];

async function write(state: DocumentState, format: "csv" | "tsv", options?: ExportTableOptions) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  let text = "";
  for await (const piece of exportTable(state, format, options)) {
    text += decoder.decode(piece);
  }
  return text;
}

const open = (cells: Cells) =>
  createDocumentStore({
    content: cells.map((row) => `${row.map(encodeCell).join("\u001f")}\n`).join(""),
    table: {},
  });

/** Open a CSV file in chunks, none of them loaded. */
async function openFile(csv: string, chunkSize = 8) {
  const file = encode(csv);
  const plan = await planRowAlignedChunks(file, chunkSize, { from: "csv" });
  const store = createDocumentStore({
    chunked: true,
    table: {},
    totalFileSize: plan.totalFileSize,
    historyEvictionPolicy: "drop",
  });
  store.dispatch(DocumentActions.declareChunkMetadata(plan.metadata, plan.columns));
  const loadChunk = vi.fn((chunk: number) => {
    const { start, end } = plan.sourceRanges[chunk]!;
    return plan.transform(chunk, file.slice(start, end));
  });
  const load = (chunk: number) =>
    void store.dispatch(DocumentActions.loadChunk(chunk, loadChunk(chunk)));
  return { store, loadChunk, load, chunkCount: plan.metadata.length };
}

describe("exportTable", () => {
  it("quotes only the cells that need it", async () => {
    const { getSnapshot } = open([
      ["\ufeffa", 'say "hi"', "1,5"],
      ["x\ty", "two\nlines", "cr\r"],
      ["\u001f\u0010", " space ", ""],
    ]);
    expect(await write(getSnapshot(), "csv")).toBe(
      '"\ufeffa","say ""hi""","1,5"\nx\ty,"two\nlines","cr\r"\n\u001f\u0010, space ,\n',
    );
    expect(await write(getSnapshot(), "tsv")).toBe(
      '"\ufeffa"\t"say ""hi"""\t1,5\n"x\ty"\t"two\nlines"\t"cr\r"\n\u001f\u0010\t space \t\n',
    );
    expect(await write(open([]).getSnapshot(), "csv")).toBe("");
  });

  it.each(["csv", "tsv"] as const)("writes a %s file that reads back the same", async (format) => {
    const parts = ["a", ",", "\t", '"', "\n", "\r", "é", "\ufeff", "\u001f", "\u0010", " "];
    for (let seed = 1; seed <= 100; seed++) {
      const rng = makeDeterministicRng(seed);
      const columns = randomInt(rng, 1, 4);
      const cells = Array.from({ length: randomInt(rng, 1, 6) }, () =>
        Array.from({ length: columns }, () =>
          Array.from({ length: randomInt(rng, 0, 3) }, () => {
            return parts[randomInt(rng, 0, parts.length - 1)]!;
          }).join(""),
        ),
      );
      const { getSnapshot } = open(cells);
      const file = encode(await write(getSnapshot(), format));
      const plan = await planRowAlignedChunks(file, 1000, { from: format });
      const { start, end } = plan.sourceRanges[0]!;
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        plan.transform(0, file.slice(start, end)),
      );
      const expected = cells.map((row) => `${row.map(encodeCell).join("\u001f")}\n`).join("");
      expect(text, `seed ${seed}`).toBe(expected);
    }
  });

  it("writes no blank lines for a table of one column", async () => {
    const { getSnapshot, table } = open([["a"], [""], [" "], ["b"]]);
    for (const format of ["csv", "tsv"] as const) {
      expect(await write(getSnapshot(), format)).toBe('a\n""\n" "\nb\n');
    }
    // The value that is written counts, and so do the columns there are now.
    const formatCell = (value: string) => value.replace("a", "");
    expect(await write(getSnapshot(), "csv", { formatCell })).toBe('""\n""\n" "\nb\n');
    table.insertColumn(1);
    expect(await write(getSnapshot(), "csv")).toBe("a,\n,\n ,\nb,\n");
  });

  it("reads missing chunks one at a time, with the columns of the table", async () => {
    const csv = "a0,b0\na1,b1\na2,b2\na3,b3\na4,b4\n";
    const { store, loadChunk, load, chunkCount } = await openFile(csv);
    expect(chunkCount).toBe(5);
    load(1);
    load(3);
    store.table.insertColumn(1, { value: "v" });
    store.table.deleteColumn(0);
    store.table.setCell(0, 0, "set");
    store.table.insertRow(1, ["new", "row"], { side: "after" });
    const expected = "v,b0\nset,b1\nv,b2\nv,b3\nnew,row\nv,b4\n";
    loadChunk.mockClear();
    const state = store.getSnapshot();
    expect(await write(state, "csv", { loadChunk })).toBe(expected);
    expect(loadChunk.mock.calls).toEqual([[0], [2], [4]]);
    expect(store.getSnapshot()).toBe(state);
    for (const chunk of [0, 2, 4]) load(chunk);
    expect(await write(store.getSnapshot(), "csv")).toBe(expected);
  });

  it("shares chunk layouts across export, loads and eviction after hiding a column", async () => {
    const { store, loadChunk, load } = await openFile("a0,b0\na1,b1\na2,b2\na3,b3\n");
    load(0);
    load(1);
    store.table.deleteColumn(0);
    const snapshot = store.getSnapshot();
    const before = snapshot.table!;
    expect(unwrapReadonlyMap(before.chunkColumns)).toBeInstanceOf(PersistentMap);
    expect(before.chunkColumns.size).toBe(2);
    expect(before.hiddenChunkBytes).toBe(6);
    load(2);
    store.dispatch(DocumentActions.evictChunk(1));
    const after = store.getSnapshot().table!;
    expect(after.chunkColumns.get(0)).toBe(before.chunkColumns.get(0));
    expect([...after.chunkColumns.keys()]).toEqual([0, 2]);
    expect(after.hiddenChunkBytes).toBe(6);
    expect([...before.chunkColumns.keys()]).toEqual([0, 1]);
    loadChunk.mockClear();
    expect(await write(snapshot, "csv", { loadChunk })).toBe("b0\nb1\nb2\nb3\n");
    expect(loadChunk.mock.calls).toEqual([[2], [3]]);
  });

  it("writes the table of the state it was given", async () => {
    const { store, loadChunk } = await openFile("a0,b0\na1,b1\na2,b2\n");
    let text = "";
    const loadLate = async (chunk: number) => {
      store.table.insertColumn(0);
      return loadChunk(chunk);
    };
    for await (const piece of exportTable(store.getSnapshot(), "csv", { loadChunk: loadLate })) {
      text += new TextDecoder().decode(piece);
    }
    expect(text).toBe("a0,b0\na1,b1\na2,b2\n");
  });

  it("passes each value with the names of its row and column to formatCell", async () => {
    const { store, loadChunk, load } = await openFile("a0,b0\na1,b1\n");
    load(1);
    store.table.insertColumn(1);
    store.table.setCell(0, 1, "x\ny");
    const [operation] = store.getSnapshot().table!.operations.keys();
    const seen: unknown[] = [];
    const text = await write(store.getSnapshot(), "csv", {
      loadChunk,
      formatCell: (value, { row, column }) => {
        seen.push([value, row, column]);
        return `${value},`;
      },
    });
    expect(seen).toEqual([
      ["a0", [0, 0], 0],
      ["", [0, 0], [operation, 0]],
      ["b0", [0, 0], 1],
      ["a1", [1, 0], 0],
      ["x\ny", [1, 0], [operation, 0]],
      ["b1", [1, 0], 1],
    ]);
    expect(text).toBe('"a0,",",","b0,"\n"a1,","x\ny,","b1,"\n');
  });

  it.each(["csv", "tsv"] as const)("bounds %s pieces by formatted UTF-8 bytes", async (format) => {
    const { getSnapshot } = open([["a"], ["b"], ["c"], ["d"]]);
    const expanded = "界".repeat(12_000);
    const oversized = "é".repeat(40_000);
    const pieces: string[] = [];
    for await (const piece of exportTable(getSnapshot(), format, {
      formatCell: (value) => (value === "c" ? oversized : expanded),
    })) {
      pieces.push(new TextDecoder().decode(piece));
    }
    expect(pieces).toEqual([expanded, expanded, oversized, expanded].map((v) => v + "\n"));
  });

  it("cuts a long table into pieces of whole rows", async () => {
    const long = "x".repeat(100_000);
    const { getSnapshot } = open([
      ...Array.from({ length: 20_000 }, (_, i) => [`${i}`, "value"]),
      [long, long],
      ["last", ""],
    ]);
    const pieces: string[] = [];
    // The row of a cell is the one its text is in, past the first piece as well.
    const formatCell: ExportTableOptions["formatCell"] = (value, { row }) =>
      row[1] < 20_000 && value !== "value" && value !== `${row[1]}` ? "wrong" : value;
    for await (const piece of exportTable(getSnapshot(), "csv", { formatCell })) {
      pieces.push(new TextDecoder().decode(piece));
    }
    expect(pieces.length).toBeGreaterThan(4);
    expect(pieces.every((piece) => piece.endsWith("\n"))).toBe(true);
    expect(Math.max(...pieces.slice(0, 3).map(({ length }) => length))).toBeLessThan(70_000);
    const rows = pieces.join("").split("\n");
    expect(rows).toHaveLength(20_003);
    expect(rows[19_999]).toBe("19999,value");
    expect(rows).not.toContain("wrong,value");
    expect(rows[20_000]).toBe(`${long},${long}`);
    expect(rows[20_001]).toBe("last,");
  });

  it("writes an empty file, and rows added to it", async () => {
    const { store } = await openFile("");
    expect(await write(store.getSnapshot(), "csv")).toBe("");
    store.table.insertColumn(0, { count: 2 });
    store.table.insertRow(0, ["a", "b"]);
    expect(await write(store.getSnapshot(), "csv")).toBe("a,b\n");
  });

  it("fails for bytes that are not UTF-8, loaded or not", async () => {
    const { store, loadChunk } = await openFile("a0,b0\na1,b1\n");
    // "a", a byte of Latin-1, and "b1".
    const bad = new Uint8Array([0x61, 0xe9, 0x1f, 0x62, 0x31, 0x0a]);
    const load = (chunk: number) => (chunk === 1 ? bad : loadChunk(chunk));
    const problem = "row 1,0 is not valid: it is not valid UTF-8";
    await expect(write(store.getSnapshot(), "csv", { loadChunk: load })).rejects.toThrow(problem);
    store.dispatch(DocumentActions.loadChunk(1, bad));
    await expect(write(store.getSnapshot(), "csv", { loadChunk })).rejects.toThrow(problem);
    // The cell goes with its column, and what is left can be written.
    store.table.deleteColumn(0);
    expect(await write(store.getSnapshot(), "csv", { loadChunk })).toBe("b0\nb1\n");
    store.dispatch(DocumentActions.evictChunk(1));
    expect(store.getSnapshot().pieceTable.chunkMap.has(1)).toBe(false);
    expect(await write(store.getSnapshot(), "csv", { loadChunk: load })).toBe("b0\nb1\n");
  });

  it.each([
    ["a missing cell", "a1xb1\n"],
    ["an unknown escape", "a\u0010\u001fb1\n"],
    ["a CR", "a1\u001fb\r\n"],
    ["no LF at its end", "a1\u001fb1x"],
  ])("fails the same for a row with %s, whatever the columns", async (_, row) => {
    for (const change of [false, true]) {
      const { store, loadChunk, load } = await openFile("a0,b0\na1,b1\n");
      load(0);
      if (change) store.table.insertColumn(0);
      const written = write(store.getSnapshot(), "csv", {
        loadChunk: (chunk) => (chunk === 1 ? encode(row) : loadChunk(chunk)),
      });
      await expect(written).rejects.toThrow(TableFormatError);
      await expect(written).rejects.toThrow("row 1,0 is not valid");
    }
  });

  it("fails for what it cannot write", async () => {
    const { store, loadChunk } = await openFile("a0,b0\na1,b1\n");
    const state = store.getSnapshot();
    await expect(write(state, "csv")).rejects.toThrow("chunk 0 is not loaded");
    await expect(write(state, "csv", { loadChunk: () => new Uint8Array([10]) })).rejects.toThrow(
      RangeError,
    );
    await expect(write(state, "xls" as "csv", { loadChunk })).rejects.toThrow("unknown format");
    const plain = createDocumentStore({ content: "a\n" });
    await expect(write(plain.getSnapshot(), "csv")).rejects.toThrow("table option");
    const undeclared = createDocumentStore({ chunked: true, table: {}, totalFileSize: 5 });
    await expect(write(undeclared.getSnapshot(), "csv")).rejects.toThrow("not declared");

    store.dispatch(DocumentActions.loadChunk(0, encode("a0-b0\n")));
    await expect(write(store.getSnapshot(), "csv", { loadChunk })).rejects.toThrow(
      TableFormatError,
    );
  });
});
