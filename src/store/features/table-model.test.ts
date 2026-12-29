/**
 * Test the undo rules for tables on a model, before and apart from the store.
 *
 * Set TABLE_FUZZ_RUNS to run more random tables.
 */

import { describe, expect, it } from "vitest";
import { TableModel, type ModelOptions, type Rule } from "../../../test-utils/table-model.js";
import { fuzzTable, randomTableFile } from "../../../test-utils/table-fuzz.js";

const RUNS = Number(process.env["TABLE_FUZZ_RUNS"] ?? 200);
const STEPS = 60;

/** Run random edits on many tables, and return the first failure, if any. */
function firstFailure(runs: number, options: ModelOptions, remote = false): string | null {
  for (let seed = 1; seed <= runs; seed++) {
    const file = randomTableFile(seed);
    const { historyLimit } = options;
    const failure = fuzzTable(
      new TableModel(file, { ...options, seed }),
      file.flat(),
      { seed, steps: STEPS, remote, ...(historyLimit !== undefined && { historyLimit }) },
      remote ? new TableModel(file, { seed: seed + 1 }) : undefined,
    );
    if (failure !== null) return failure;
  }
  return null;
}

describe("the undo rules for tables", () => {
  it("restore every state, whatever is loaded", () => {
    expect(firstFailure(RUNS, {})).toBeNull();
  });

  it("restore every state while old entries and their values are dropped", () => {
    expect(firstFailure(RUNS, { historyLimit: 4 })).toBeNull();
  });

  it("hold with edits by another user mixed in", () => {
    expect(firstFailure(RUNS, {}, true)).toBeNull();
  });

  it("need history positions that do not depend on how a chunk was changed", () => {
    expect(firstFailure(50, { omit: "base-length" })).not.toBeNull();
  });
});

describe("each other rule for tables", () => {
  const file = Array.from({ length: 3 }, (_, k) =>
    Array.from({ length: 2 }, (_, r) => ["a", "", "c"].map((c) => c && `${c}${k}${r}`)),
  );
  const loaded = (options: ModelOptions, ...chunks: number[]) => {
    const table = new TableModel(file, options);
    for (const chunk of chunks) table.load(chunk);
    return table;
  };

  /**
   * Run `edit`, which must leave `chunk` in memory. Without the rule the chunk
   * goes, and `after` then fails or gives other contents before or after it loads
   * again.
   */
  function expectPinned(
    omit: Rule,
    chunk: number,
    edit: (table: TableModel) => void,
    after: (table: TableModel) => void,
    options: ModelOptions = {},
  ): void {
    const table = loaded(options, 0, 1, 2);
    edit(table);
    expect(table.evict(chunk)).toBe(false);
    after(table);
    const expected = table.contents();

    const broken = loaded({ ...options, omit }, 0, 1, 2);
    edit(broken);
    expect(broken.evict(chunk)).toBe(true);
    const contents: unknown[] = [];
    try {
      after(broken);
      contents.push(broken.contents());
      broken.load(chunk);
      contents.push(broken.contents());
    } catch {
      contents.push("failed");
    }
    expect(contents).not.toEqual([expected, expected]);
  }

  it("keeps a chunk for text typed at its very start", () => {
    const edit = (table: TableModel) => {
      table.type(2, 0, 0, 0, "t");
      table.type(2, 0, 0, 1, "");
    };
    expectPinned("chunk-start", 1, edit, (table) => table.undo());
  });

  it("follows positions past table operations", () => {
    const edit = (table: TableModel) => {
      table.type(4, 2, 1, 1, "t");
      table.type(4, 2, 1, 2, "");
      table.insertRows(0, [["long value", "", ""]], "after");
    };
    const after = (table: TableModel) => {
      table.undo();
      table.undo();
    };
    expectPinned("key-deltas", 2, edit, after);
  });

  it("keeps a chunk for a replaced cell", () => {
    const edit = (table: TableModel) => {
      table.setCells(2, 1, [["value"]]);
      table.undo();
    };
    expectPinned("cell-pins", 1, edit, (table) => table.redo());
  });

  it("keeps a chunk for a hidden row between its rows", () => {
    const edit = (table: TableModel) => {
      table.insertRows(2, [["x", "y", "z"]], "after");
      table.undo();
    };
    expectPinned("row-pins", 1, edit, (table) => table.redo());
  });

  it("keeps a chunk for an edited value in a hidden column", () => {
    const edit = (table: TableModel) => {
      table.insertColumns(0, 1, "");
      table.typeRemote(2, 0, 0, 0, "r");
      table.undo();
    };
    expectPinned("hidden-pins", 1, edit, (table) => table.redo(), { rebuildShare: 0 });
  });

  it("leaves a cell alone that another user changed", () => {
    const run = (omit?: Rule) => {
      const table = loaded(omit === undefined ? {} : { omit }, 0);
      table.setCells(0, 0, [["mine"]]);
      table.typeRemote(0, 0, 4, 4, " and yours");
      table.undo();
      return table.contents()[0]![0];
    };
    expect(run()).toBe("mine and yours");
    expect(run("changed-cells")).toBe("a00");
  });
});
