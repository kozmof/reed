/**
 * A model of the undo rules for tables (§A.11.7 of the cell editing plan).
 *
 * It keeps the same records as the store in plain arrays: the text as characters
 * that know which chunk they came from, the order of rows and columns with the
 * operations that hide them, and history positions counted from chunk lengths.
 * Every character is one byte. Leave a rule out with `omit` to see what it is for.
 */

import { makeDeterministicRng } from "./large-content.js";
import type { Cells, TableSubject } from "./table-fuzz.js";

export type Rule =
  /** Count history positions from the lengths unedited chunks would have now. */
  | "base-length"
  /** Text typed at the very start of a chunk belongs to the chunk. */
  | "chunk-start"
  /** Table operations move the positions that the eviction check follows. */
  | "key-deltas"
  /** A replaced cell keeps the chunk of its row. */
  | "cell-pins"
  /** A row inserted between the rows of a chunk keeps the chunk, even while hidden. */
  | "row-pins"
  /** An edited value in a hidden row or column keeps the chunk of its row. */
  | "hidden-pins"
  /** Undo leaves a cell alone when its value is no longer the one it set. */
  | "changed-cells";

export interface ModelOptions {
  readonly omit?: Rule;
  readonly historyLimit?: number;
  /** How often a column operation rebuilds a chunk that it could also edit. */
  readonly rebuildShare?: number;
  readonly seed?: number;
}

/** A character of the text. `chunk` is -1 when it was typed. */
interface Char {
  readonly text: string;
  readonly key: number;
  readonly chunk: number;
  readonly at: number;
}

interface Column {
  readonly id: string;
  /** Column number in the file, or -1 for an inserted column. */
  readonly original: number;
  readonly value: string;
  readonly hiddenBy: string[];
}

interface Row {
  readonly id: string;
  /** Chunk of the row in the file, or -1 for an inserted row. */
  readonly chunk: number;
  readonly original: number;
  readonly hiddenBy: string[];
}

/** Bytes a table operation added per placement key, besides changes in base lengths. */
type KeyDeltas = ReadonlyMap<number, number>;

type Change =
  | { type: "text"; key: number; position: number; removed: string; inserted: string }
  | { type: "operation"; id: string; deltas: KeyDeltas }
  | {
      type: "cell";
      row: string;
      column: string;
      before: string;
      after: string;
      deltas: KeyDeltas;
    };

/** A resident row and where its text starts. */
interface Line {
  readonly row: Row;
  readonly key: number;
  readonly start: number;
  readonly cells: readonly string[];
}

export class TableModel implements TableSubject {
  readonly chunkCount: number;
  readonly #file: readonly Cells[];
  readonly #omit: Rule | undefined;
  readonly #limit: number;
  readonly #rebuildShare: number;
  readonly #rng: () => number;
  /** Text length of each loaded chunk as it was last built. */
  readonly #built = new Map<number, number>();
  #text: Char[] = [];
  readonly #columns: Column[];
  /**
   * Rows by placement key + 1. Block b holds what follows chunk b - 1, up to the
   * last row of chunk b.
   */
  readonly #blocks: Row[][];
  /** Operations that are undone. An insert that is undone hides its rows and columns. */
  readonly #undone = new Set<string>();
  /** Edited values of hidden cells. */
  readonly #hidden = new Map<string, string>();
  #undo: Change[][] = [];
  #redo: Change[][] = [];
  #group: Change[] | null = null;
  #nextId = 0;
  /** Values discarded because no undo or redo can show them again. */
  discarded = 0;

  constructor(
    file: readonly Cells[],
    { omit, historyLimit = Infinity, rebuildShare = 0.7, seed = 1 }: ModelOptions = {},
  ) {
    this.#file = file;
    this.chunkCount = file.length;
    this.#omit = omit;
    this.#limit = historyLimit;
    this.#rebuildShare = rebuildShare;
    this.#rng = makeDeterministicRng(seed);
    this.#columns = file[0]![0]!.map((_, c) => ({
      id: `c${c}`,
      original: c,
      value: "",
      hiddenBy: [],
    }));
    this.#blocks = file.map((rows, chunk) =>
      rows.map((_, r) => ({ id: `${chunk}:${r}`, chunk, original: r, hiddenBy: [] })),
    );
    this.#blocks.push([]);
  }

  // Reading

  #visible(item: Row | Column): boolean {
    const insert = item.original < 0 ? item.id.split("#")[0]! : undefined;
    return (
      (insert === undefined || !this.#undone.has(insert)) &&
      item.hiddenBy.every((id) => this.#undone.has(id))
    );
  }

  #visibleColumns(): Column[] {
    return this.#columns.filter((column) => this.#visible(column));
  }

  /** The value of a cell nobody edited. */
  #original(row: Row, column: Column): string {
    if (column.original < 0) return column.value;
    return row.chunk < 0 ? "" : this.#file[row.chunk]![row.original]![column.original]!;
  }

  #lines(): Line[] {
    const lines: Line[] = [];
    let start = 0;
    this.#blocks.forEach((rows, block) => {
      for (const row of rows) {
        if (!this.#visible(row) || (row.chunk >= 0 && !this.isLoaded(row.chunk))) continue;
        let end = start;
        while (this.#text[end]!.text !== "\n") end++;
        const text = this.#text.slice(start, end).map((char) => char.text);
        lines.push({ row, key: block - 1, start, cells: text.join("").split("|") });
        start = end + 1;
      }
    });
    if (start !== this.#text.length) throw new Error("the text has more rows than the table");
    return lines;
  }

  isLoaded(chunk: number): boolean {
    return this.#built.has(chunk);
  }

  rowCount(): number {
    return this.#lines().length;
  }

  columnCount(): number {
    return this.#visibleColumns().length;
  }

  fileRow(row: number): number {
    const target = this.#lines()[row]!.row;
    return this.#blocks
      .flat()
      .filter((other) => this.#visible(other))
      .indexOf(target);
  }

  undoCount(): number {
    return this.#undo.length;
  }

  redoCount(): number {
    return this.#redo.length;
  }

  contents(): Cells {
    const lines = new Map(this.#lines().map((line) => [line.row, line.cells]));
    const columns = this.#visibleColumns();
    return this.#blocks
      .flat()
      .filter((row) => this.#visible(row))
      .map((row) => lines.get(row) ?? columns.map((column) => this.#original(row, column)));
  }

  // Chunks

  /** Length of a chunk nobody edited, with the columns as they are now. */
  #baseLength(chunk: number): number {
    if (this.#omit === "base-length") return this.#built.get(chunk)!;
    return this.#build(chunk).length;
  }

  #loadedLength(key: number): number {
    let sum = 0;
    for (const chunk of this.#built.keys()) if (chunk <= key) sum += this.#baseLength(chunk);
    return sum;
  }

  #build(chunk: number): Char[] {
    const columns = this.#visibleColumns();
    const rows = this.#blocks[chunk]!.filter((row) => row.chunk === chunk);
    const text = rows
      .map((row) => columns.map((column) => this.#original(row, column)).join("|") + "\n")
      .join("");
    return Array.from(text, (char, at) => ({ text: char, key: chunk - 1, chunk, at }));
  }

  load(chunk: number): void {
    if (this.isLoaded(chunk)) return;
    const text = this.#build(chunk);
    const found = this.#text.findIndex((char) => char.key >= chunk);
    this.#text.splice(found < 0 ? this.#text.length : found, 0, ...text);
    this.#built.set(chunk, text.length);
  }

  /** Where a chunk's text lies when it holds exactly what was built, else null. */
  #unedited(chunk: number): number | null {
    const length = this.#built.get(chunk);
    const start = this.#text.findIndex((char) => char.chunk === chunk);
    if (length === undefined || start < 0) return null;
    for (let i = 0; i < length; i++) {
      const char = this.#text[start + i];
      if (char?.chunk !== chunk || char.at !== i) return null;
    }
    // Text typed at the start of the chunk's first row lies before the chunk.
    if (start > 0 && this.#text[start - 1]!.text !== "\n") return null;
    const rows = this.#blocks[chunk]!;
    const first = rows.findIndex((row) => row.chunk === chunk);
    if (this.#omit !== "row-pins" && rows.some((row, i) => i > first && row.chunk < 0)) return null;
    if (this.#omit !== "hidden-pins") {
      const pinned = [...this.#hidden.keys()].some((id) => id.startsWith(`${chunk}:`));
      if (pinned) return null;
    }
    return start;
  }

  /** Whether undo or redo needs the text of a chunk that lies unedited at `start`. */
  #historyInside(chunk: number, start: number): boolean {
    const key = chunk - 1;
    const inside = (stack: Change[][], direction: 1 | -1): boolean => {
      let at = start - this.#loadedLength(key);
      const changes = stack.flat();
      while (changes.length > 0) {
        const change = changes.pop()!;
        if (change.type === "text") {
          if (change.key > key) continue;
          if (change.key === key) {
            const removed = direction < 0 ? change.inserted : change.removed;
            if (change.position > at || change.position + removed.length > at) return true;
            if (change.position === at && this.#omit !== "chunk-start") return true;
          }
          at += direction * (change.inserted.length - change.removed.length);
        } else {
          const own = change.type === "cell" && change.row.startsWith(`${chunk}:`);
          if (own && this.#omit !== "cell-pins") return true;
          if (this.#omit === "key-deltas") continue;
          for (const [k, bytes] of change.deltas) if (k <= key) at += direction * bytes;
        }
      }
      return false;
    };
    const redo = this.#redo.map((entry) => [...entry].reverse());
    return inside(this.#undo, -1) || inside(redo, 1);
  }

  evict(chunk: number): boolean {
    const start = this.#unedited(chunk);
    if (start === null || this.#historyInside(chunk, start)) return false;
    this.#text.splice(start, this.#built.get(chunk)!);
    this.#built.delete(chunk);
    return true;
  }

  // Edits

  #splice(start: number, removed: number, inserted: string, key: number): void {
    const chars = Array.from(inserted, (text) => ({ text, key, chunk: -1, at: 0 }));
    this.#text.splice(start, removed, ...chars);
  }

  #cellStart({ start, cells }: Line, col: number): number {
    return cells.slice(0, col).reduce((sum, cell) => sum + cell.length + 1, start);
  }

  #record(change: Change): void {
    this.#redo = [];
    if (this.#group !== null) this.#group.push(change);
    else this.#undo.push([change]);
    this.#trim();
  }

  #trim(): void {
    if (this.#undo.length > this.#limit) this.#undo.splice(0, this.#undo.length - this.#limit);
    this.#discard();
  }

  /** Drop the values of cells that no undo or redo can show again. */
  #discard(): void {
    const kept = new Set<string>();
    for (const change of [...this.#undo, ...this.#redo, this.#group ?? []].flat()) {
      if (change.type === "operation") kept.add(change.id);
    }
    const gone = (item: Row | Column): boolean => {
      const insert = item.original < 0 ? item.id.split("#")[0]! : undefined;
      const undone = insert !== undefined && this.#undone.has(insert) && !kept.has(insert);
      return undone || item.hiddenBy.some((id) => !this.#undone.has(id) && !kept.has(id));
    };
    const goneIds = new Set(
      [...this.#blocks.flat(), ...this.#columns].filter(gone).map((i) => i.id),
    );
    for (const id of this.#hidden.keys()) {
      if (id.split("/").some((part) => goneIds.has(part))) {
        this.#hidden.delete(id);
        this.discarded++;
      }
    }
  }

  type(row: number, col: number, start: number, end: number, text: string): void {
    const line = this.#lines()[row]!;
    const { key } = line;
    const at = this.#cellStart(line, col) + start;
    const position = at - this.#loadedLength(key);
    const removed = line.cells[col]!.slice(start, end);
    this.#splice(at, end - start, text, key);
    this.#record({ type: "text", key, position, removed, inserted: text });
  }

  typeRemote(row: number, col: number, start: number, end: number, text: string): void {
    const line = this.#lines()[row]!;
    this.#splice(this.#cellStart(line, col) + start, end - start, text, line.key);
    // The entry of an open group ends here. Later edits of the group start another.
    if (this.#group !== null) {
      if (this.#group.length > 0) this.#undo.push(this.#group);
      this.#group = [];
    }
    // Positions of typed text no longer hold. Table operations name rows and columns.
    const keep = (stack: Change[][]) =>
      stack
        .map((entry) => entry.filter((change) => change.type !== "text"))
        .filter((entry) => entry.length > 0);
    this.#undo = keep(this.#undo);
    this.#redo = keep(this.#redo);
    this.#discard();
  }

  setCells(row: number, col: number, cells: Cells): void {
    const lines = this.#lines();
    const columns = this.#visibleColumns();
    this.group(() => {
      cells.forEach((values, i) =>
        values.forEach((after, j) => {
          const { row: target, cells: old } = lines[row + i]!;
          const change = {
            type: "cell" as const,
            row: target.id,
            column: columns[col + j]!.id,
            before: old[col + j]!,
            after,
          };
          this.#record({ ...change, deltas: this.#setCell(change.row, change.column, after) });
        }),
      );
    });
  }

  /** Give a cell, hidden or not, a value. */
  #setCell(row: string, column: string, value: string): KeyDeltas {
    const line = this.#lines().find((candidate) => candidate.row.id === row);
    const col = this.#visibleColumns().findIndex(({ id }) => id === column);
    if (line === undefined || col < 0) {
      this.#hidden.set(`${row}/${column}`, value);
      return new Map();
    }
    const old = line.cells[col]!;
    this.#splice(this.#cellStart(line, col), old.length, value, line.key);
    return new Map([[line.key, value.length - old.length]]);
  }

  #cell(row: string, column: string): string {
    const line = this.#lines().find((candidate) => candidate.row.id === row);
    const col = this.#visibleColumns().findIndex(({ id }) => id === column);
    if (line !== undefined && col >= 0) return line.cells[col]!;
    const hiddenRow = this.#blocks.flat().find(({ id }) => id === row)!;
    const hiddenColumn = this.#columns.find(({ id }) => id === column)!;
    return this.#hidden.get(`${row}/${column}`) ?? this.#original(hiddenRow, hiddenColumn);
  }

  insertRows(row: number, rows: Cells, side: "before" | "after"): void {
    const id = `i${this.#nextId++}`;
    const anchor = this.#lines()[row]!;
    let block = anchor.key + 1;
    let at = this.#blocks[block]!.indexOf(anchor.row) + (side === "after" ? 1 : 0);
    // A row after the last row of a chunk belongs to what follows the chunk.
    if (anchor.row.chunk >= 0 && at === this.#blocks[block]!.length) {
      block++;
      at = 0;
    }
    const inserted = rows.map((_, i) => ({
      id: `${id}#${i}`,
      chunk: -1,
      original: -1,
      hiddenBy: [],
    }));
    const columns = this.#visibleColumns();
    inserted.forEach((target, i) =>
      columns.forEach((column, c) => {
        const value = rows[i]![c]!;
        if (value !== this.#original(target, column)) {
          this.#hidden.set(`${target.id}/${column.id}`, value);
        }
      }),
    );
    this.#undone.add(id);
    this.#blocks[block]!.splice(at, 0, ...inserted);
    this.#record({ type: "operation", id, deltas: this.#toggle(id) });
  }

  deleteRows(row: number, count: number): void {
    const id = `d${this.#nextId++}`;
    this.#undone.add(id);
    for (const line of this.#lines().slice(row, row + count)) line.row.hiddenBy.push(id);
    this.#record({ type: "operation", id, deltas: this.#toggle(id) });
  }

  insertColumns(col: number, count: number, value: string): void {
    const id = `i${this.#nextId++}`;
    const before = this.#visibleColumns()[col];
    const at = before === undefined ? this.#columns.length : this.#columns.indexOf(before);
    const inserted = Array.from({ length: count }, (_, i) => ({
      id: `${id}#${i}`,
      original: -1,
      value,
      hiddenBy: [],
    }));
    this.#undone.add(id);
    this.#columns.splice(at, 0, ...inserted);
    this.#record({ type: "operation", id, deltas: this.#toggle(id) });
  }

  deleteColumns(col: number, count: number): void {
    const id = `d${this.#nextId++}`;
    this.#undone.add(id);
    for (const column of this.#visibleColumns().slice(col, col + count)) column.hiddenBy.push(id);
    this.#record({ type: "operation", id, deltas: this.#toggle(id) });
  }

  /** Undo or redo operation `id`, and bring the text in line with what it shows. */
  #toggle(id: string): KeyDeltas {
    const lengths = this.#keyLengths();
    const lines = this.#lines();
    const columns = this.#visibleColumns();
    // Look at every chunk before changing any text.
    const rebuild = new Set<number>();
    for (const chunk of this.#built.keys()) {
      const start = this.#unedited(chunk);
      if (start === null || this.#historyInside(chunk, start)) continue;
      const pinned = [...this.#hidden.keys()].some((key) => key.startsWith(`${chunk}:`));
      if (!pinned && this.#rng() < this.#rebuildShare) rebuild.add(chunk);
    }
    if (!this.#undone.delete(id)) this.#undone.add(id);

    const nextColumns = this.#visibleColumns();
    const columnsChanged =
      columns.length !== nextColumns.length ||
      columns.some((column, i) => column !== nextColumns[i]);
    const residents = new Map(lines.map((line) => [line.row, line]));
    const text: Char[] = [];
    this.#blocks.forEach((rows, block) => {
      if (columnsChanged && rebuild.has(block)) {
        // Rows inserted before the chunk are not part of what is rebuilt.
        for (const row of rows)
          if (row.chunk < 0) this.#show(row, block - 1, residents, columns, nextColumns, text);
        const built = this.#build(block);
        text.push(...built);
        this.#built.set(block, built.length);
        return;
      }
      for (const row of rows) this.#show(row, block - 1, residents, columns, nextColumns, text);
    });
    this.#text = text;

    const deltas = new Map<number, number>();
    const after = this.#keyLengths();
    for (const [key, length] of after) {
      const change = length - (lengths.get(key) ?? 0);
      if (change !== 0) deltas.set(key, change);
    }
    for (const [key, length] of lengths) if (!after.has(key)) deltas.set(key, -length);
    return deltas;
  }

  /** Bytes under each key, besides the base length of the chunk under it. */
  #keyLengths(): Map<number, number> {
    const lengths = new Map<number, number>();
    for (const { key } of this.#text) lengths.set(key, (lengths.get(key) ?? 0) + 1);
    for (const chunk of this.#built.keys()) {
      lengths.set(chunk - 1, (lengths.get(chunk - 1) ?? 0) - this.#baseLength(chunk));
    }
    return lengths;
  }

  /**
   * Add the text of `row` as it is now to `text`, moving edited values between the
   * text and the hidden values.
   */
  #show(
    row: Row,
    key: number,
    residents: ReadonlyMap<Row, Line>,
    before: readonly Column[],
    after: readonly Column[],
    text: Char[],
  ): void {
    if (row.chunk >= 0 && !this.isLoaded(row.chunk)) return;
    const line = residents.get(row);
    const visible = this.#visible(row);
    const chars = new Map<Column, Char[]>();
    if (line !== undefined) {
      before.forEach((column, c) => {
        const start = this.#cellStart(line, c);
        const end = start + line.cells[c]!.length;
        if (visible && after.includes(column)) chars.set(column, this.#text.slice(start, end));
        else if (line.cells[c] !== this.#original(row, column)) {
          this.#hidden.set(`${row.id}/${column.id}`, line.cells[c]!);
        }
      });
    }
    if (!visible) return;
    const typed = (value: string) =>
      Array.from(value, (char) => ({ text: char, key, chunk: -1, at: 0 }));
    // Keep the characters of the row that are still there, so that a chunk whose
    // text does not change stays unedited.
    const old =
      line === undefined
        ? []
        : this.#text.slice(line.start, line.start + line.cells.join("|").length + 1);
    after.forEach((column, c) => {
      if (c > 0) {
        const index = line === undefined ? -1 : before.indexOf(column);
        const kept = index > 0 && before[index - 1] === after[c - 1];
        text.push(...(kept ? [this.#text[this.#cellStart(line!, index) - 1]!] : typed("|")));
      }
      const id = `${row.id}/${column.id}`;
      const value = this.#hidden.get(id) ?? this.#original(row, column);
      text.push(...(chars.get(column) ?? typed(value)));
      this.#hidden.delete(id);
    });
    text.push(old.at(-1) ?? typed("\n")[0]!);
  }

  // History

  group(edit: () => void): void {
    if (this.#group !== null) return edit();
    this.#group = [];
    edit();
    const changes = this.#group;
    this.#group = null;
    if (changes.length > 0) this.#undo.push(changes);
    this.#trim();
  }

  undo(): void {
    this.#step(-1);
  }

  redo(): void {
    this.#step(1);
  }

  #step(direction: 1 | -1): void {
    const [from, to] = direction < 0 ? [this.#undo, this.#redo] : [this.#redo, this.#undo];
    // An entry with nothing left to revert is dropped, and the next one is reverted.
    for (let entry = from.pop(); entry !== undefined; entry = from.pop()) {
      const reverted: Change[] = [];
      for (const change of direction < 0 ? [...entry].reverse() : entry) {
        const applied = this.#apply(change, direction);
        if (applied !== null) reverted.push(applied);
      }
      if (reverted.length > 0) {
        to.push(direction < 0 ? reverted.reverse() : reverted);
        break;
      }
    }
    this.#discard();
  }

  /** Undo or redo `change`. Returns it as the other stack keeps it, or null when skipped. */
  #apply(change: Change, direction: 1 | -1): Change | null {
    if (change.type === "text") {
      const { key, position, removed, inserted } = change;
      const [from, to] = direction < 0 ? [inserted, removed] : [removed, inserted];
      const start = position + this.#loadedLength(key);
      const found = this.#text.slice(start, start + from.length).map((char) => char.text);
      if (found.join("") !== from) throw new Error(`expected "${from}" at ${start}`);
      this.#splice(start, from.length, to, key);
      return change;
    }
    const negate = (deltas: KeyDeltas): KeyDeltas =>
      direction > 0 ? deltas : new Map([...deltas].map(([key, bytes]) => [key, -bytes]));
    if (change.type === "operation") {
      return { ...change, deltas: negate(this.#toggle(change.id)) };
    }
    const [from, to] =
      direction < 0 ? [change.after, change.before] : [change.before, change.after];
    if (this.#omit !== "changed-cells" && this.#cell(change.row, change.column) !== from) {
      return null;
    }
    return { ...change, deltas: negate(this.#setCell(change.row, change.column, to)) };
  }
}
