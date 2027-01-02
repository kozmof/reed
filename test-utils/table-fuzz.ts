/**
 * Random table editing, checked against a naive table that is always fully loaded.
 *
 * The driver runs any `TableSubject`: the model of the undo rules in
 * `table-model.ts`, and a store with the `table` option.
 */

import { makeDeterministicRng, randomInt } from "./large-content.js";

/** Rows of cells. */
export type Cells = readonly (readonly string[])[];

/** A table that loads its rows in chunks. Row numbers count resident rows. */
export interface TableSubject {
  readonly chunkCount: number;
  isLoaded(chunk: number): boolean;
  load(chunk: number): void;
  /** Returns whether the chunk was evicted. */
  evict(chunk: number): boolean;
  rowCount(): number;
  columnCount(): number;
  /** The row number in the whole file. */
  fileRow(row: number): number;
  /** Type `text` over the characters from `start` to `end` of a cell. */
  type(row: number, col: number, start: number, end: number, text: string): void;
  /** The same edit, made by another user. */
  typeRemote(row: number, col: number, start: number, end: number, text: string): void;
  setCells(row: number, col: number, cells: Cells): void;
  insertRows(row: number, rows: Cells, side: "before" | "after"): void;
  deleteRows(row: number, count: number): void;
  insertColumns(col: number, count: number, value: string): void;
  deleteColumns(col: number, count: number): void;
  group(edit: () => void): void;
  undo(): void;
  redo(): void;
  undoCount(): number;
  redoCount(): number;
  /** The whole file, with the chunks that are not loaded. Changes nothing. */
  contents(): Cells;
}

/** The edits of a table, on rows of the whole file. */
class NaiveTable {
  cells: string[][];

  constructor(cells: Cells) {
    this.cells = cells.map((row) => [...row]);
  }

  type(row: number, col: number, start: number, end: number, text: string): void {
    const cell = this.cells[row]![col]!;
    this.cells[row]![col] = cell.slice(0, start) + text + cell.slice(end);
  }

  setCell(row: number, col: number, value: string): void {
    this.cells[row]![col] = value;
  }

  insertRows(at: number, rows: Cells): void {
    this.cells.splice(at, 0, ...rows.map((row) => [...row]));
  }

  insertColumns(col: number, count: number, value: string): void {
    for (const row of this.cells) row.splice(col, 0, ...Array<string>(count).fill(value));
  }

  deleteColumns(col: number, count: number): void {
    for (const row of this.cells) row.splice(col, count);
  }

  copy(): string[][] {
    return this.cells.map((row) => [...row]);
  }
}

export interface FuzzOptions {
  readonly seed: number;
  readonly steps: number;
  /** Undo entries the subject keeps. Unlimited by default. */
  readonly historyLimit?: number;
  /** Mix in edits by another user. Undo is then only compared with a loaded twin. */
  readonly remote?: boolean;
  /** Text to type and paste. Must hold no delimiter, line break or escape. */
  readonly texts?: readonly string[];
}

/** Every value of a table that differs, or null when the tables are equal. */
function difference(expected: Cells, actual: Cells): string | null {
  const show = (cells: Cells) => cells.map((row) => row.join("|")).join("\n");
  return show(expected) === show(actual)
    ? null
    : `expected\n${show(expected)}\nbut got\n${show(actual)}`;
}

/**
 * Run random operations on `subject`, whose file holds `file`. Returns a
 * description of the first wrong result, or null. With `remote`, `twin` is
 * another subject for the same file. It stays fully loaded and gets the same edits.
 */
export function fuzzTable(
  subject: TableSubject,
  file: Cells,
  { seed, steps, historyLimit = Infinity, remote = false, texts = ["x", "yz"] }: FuzzOptions,
  twin?: TableSubject,
): string | null {
  const rng = makeDeterministicRng(seed);
  const pick = (low: number, high: number) => randomInt(rng, low, high);
  const text = () => (rng() < 0.2 ? "" : texts[pick(0, texts.length - 1)]!);
  const naive = new NaiveTable(file);
  let undos: string[][][] = [];
  let redos: string[][][] = [];
  const log: string[] = [];
  const failure = (what: string) => `seed ${seed}: ${what}\nafter\n${log.join("\n")}`;
  if (twin !== undefined) for (let k = 0; k < twin.chunkCount; k++) twin.load(k);

  /** Make one edit in both tables. Returns false when there is nothing to edit. */
  const edit = (): boolean => {
    const rows = subject.rowCount();
    if (rows === 0) return false;
    const columns = subject.columnCount();
    const row = pick(0, rows - 1);
    const col = pick(0, columns - 1);
    const fileRow = subject.fileRow(row);
    const at = twin === undefined ? row : fileRow;
    const value = () => naive.cells[fileRow]![col]!;
    const both = (name: string, run: (table: TableSubject, row: number) => void) => {
      log.push(`  ${name} at row ${row} (${fileRow} in the file)`);
      run(subject, row);
      if (twin !== undefined) run(twin, at);
    };
    const kind = rng();
    if (kind < 0.3) {
      const start = pick(0, value().length);
      const end = pick(start, value().length);
      const typed = start === end ? texts[pick(0, texts.length - 1)]! : text();
      const run = (name: "type" | "typeRemote") => {
        both(`${name} ${JSON.stringify(typed)} over ${start}..${end} in column ${col}`, (t, r) =>
          t[name](r, col, start, end, typed),
        );
        naive.type(fileRow, col, start, end, typed);
      };
      run(remote && kind < 0.1 ? "typeRemote" : "type");
    } else if (kind < 0.5) {
      const height = pick(1, Math.min(2, rows - row));
      const width = pick(1, Math.min(2, columns - col));
      const cells = Array.from({ length: height }, () => Array.from({ length: width }, text));
      const fileRows = cells.map((_, i) => subject.fileRow(row + i));
      if (twin !== undefined && fileRows.some((r, i) => r !== fileRow + i)) return false;
      // Setting cells to what they hold is no edit.
      const old = fileRows.map((r) => naive.cells[r]!.slice(col, col + width));
      if (difference(old, cells) === null) return false;
      both(`setCells ${JSON.stringify(cells)} in column ${col}`, (t, r) =>
        t.setCells(r, col, cells),
      );
      cells.forEach((line, i) =>
        line.forEach((cell, j) => naive.setCell(fileRows[i]!, col + j, cell)),
      );
    } else if (kind < 0.65) {
      const side = rng() < 0.5 ? "before" : "after";
      const cells = Array.from({ length: pick(1, 3) }, () => Array.from({ length: columns }, text));
      both(`insertRows ${JSON.stringify(cells)} ${side}`, (t, r) => t.insertRows(r, cells, side));
      naive.insertRows(side === "before" ? fileRow : fileRow + 1, cells);
    } else if (kind < 0.75) {
      const count = pick(1, Math.min(3, rows - row));
      // Unloaded rows can lie between resident rows.
      const fileRows = Array.from({ length: count }, (_, i) => subject.fileRow(row + i));
      if (twin !== undefined && fileRows.some((r, i) => r !== fileRow + i)) return false;
      both(`deleteRows ${count}`, (t, r) => t.deleteRows(r, count));
      for (const r of fileRows.reverse()) naive.cells.splice(r, 1);
    } else if (kind < 0.88 || columns === 1) {
      const at = pick(0, columns);
      const count = pick(1, 2);
      const shared = text();
      both(`insertColumns ${count} of ${JSON.stringify(shared)} at column ${at}`, (t) =>
        t.insertColumns(at, count, shared),
      );
      naive.insertColumns(at, count, shared);
    } else {
      const count = pick(1, Math.min(2, columns - 1, columns - col));
      both(`deleteColumns ${count} at column ${col}`, (t) => t.deleteColumns(col, count));
      naive.deleteColumns(col, count);
    }
    return true;
  };

  /** Type and delete the same text again, as two undo steps. */
  const typeAndDelete = (): void => {
    const row = pick(0, subject.rowCount() - 1);
    const col = pick(0, subject.columnCount() - 1);
    const fileRow = subject.fileRow(row);
    const at = pick(0, naive.cells[fileRow]![col]!.length);
    log.push(`type and delete at row ${row} (${fileRow} in the file), column ${col}, ${at}`);
    for (const [end, typed] of [
      [at, "t"],
      [at + 1, ""],
    ] as const) {
      const before = naive.copy();
      subject.type(row, col, at, end, typed);
      twin?.type(fileRow, col, at, end, typed);
      naive.type(fileRow, col, at, end, typed);
      record(before);
    }
  };

  const record = (before: string[][]): void => {
    undos.push(before);
    undos = undos.slice(Math.max(0, undos.length - historyLimit));
    redos = [];
  };

  for (let step = 0; step < steps; step++) {
    const kind = rng();
    const chunk = pick(0, subject.chunkCount - 1);
    const undoCount = subject.undoCount();
    try {
      if (kind < 0.2) {
        log.push(`load ${chunk}`);
        subject.load(chunk);
      } else if (kind < 0.35) {
        log.push(`evict ${chunk}: ${subject.evict(chunk)}`);
      } else if (kind < 0.6) {
        const back = kind < 0.5;
        const [from, to] = back ? [undos, redos] : [redos, undos];
        log.push(back ? "undo" : "redo");
        if (back) subject.undo();
        else subject.redo();
        if (back) twin?.undo();
        else twin?.redo();
        if (twin === undefined && from.length > 0) {
          to.push(naive.copy());
          naive.cells = from.pop()!;
        }
      } else if (kind < 0.65) {
        if (subject.rowCount() > 0) typeAndDelete();
      } else {
        const before = naive.copy();
        let edits = 0;
        log.push("edit");
        if (kind < 0.75) {
          subject.group(() => {
            const inner = () => {
              for (let i = pick(2, 4); i > 0; i--) if (edit()) edits++;
            };
            if (twin === undefined) inner();
            else twin.group(inner);
          });
        } else if (edit()) edits = 1;
        if (edits > 0) record(before);
        if (!remote && edits > 0 && undoCount < historyLimit) {
          const added = subject.undoCount() - undoCount;
          if (added !== 1) return failure(`the edit added ${added} entries`);
        }
      }
    } catch (error) {
      return failure(error instanceof Error ? (error.stack ?? error.message) : String(error));
    }
    if (twin !== undefined) naive.cells = twin.contents().map((row) => [...row]);
    const wrong = difference(naive.cells, subject.contents());
    if (wrong !== null) return failure(wrong);
  }

  if (twin !== undefined) return null;
  log.push("undo everything");
  while (undos.length > 0) {
    try {
      subject.undo();
    } catch (error) {
      return failure(String(error));
    }
    const wrong = difference(undos.pop()!, subject.contents());
    if (wrong !== null) return failure(wrong);
  }
  if (subject.undoCount() !== 0) return failure("undo entries are left");
  return null;
}

/** The rows of each chunk of a small random file with three columns. */
export function randomTableFile(seed: number, chunks = 4): Cells[] {
  const rng = makeDeterministicRng(seed);
  return Array.from({ length: chunks }, (_, k) =>
    Array.from({ length: randomInt(rng, 2, 3) }, (_, r) =>
      ["a", "b", "c"].map((c) => (rng() < 0.2 ? "" : `${c}${k}${r}`)),
    ),
  );
}
