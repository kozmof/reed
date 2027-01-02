import type { ColumnRef, HiddenCell, HiddenRow, RowRef, TableState } from "../../types/table.js";
import { utf8ByteLength } from "../core/encoding.js";
import { PersistentMap } from "../core/persistent-map.js";
import { asReadonlyMap } from "../core/runtime-readonly.js";
import { cellKey, NO_HIDDEN_VALUES, rowKey } from "../core/table-state.js";

/** Changes the hidden values of a table, copying the blocks it changes. */
export class HiddenEditor {
  readonly #blocks: TableState["hidden"];
  readonly #open = new Map<
    number,
    { readonly rows: Map<string, HiddenRow>; readonly cells: Map<string, HiddenCell> }
  >();
  /** Bytes of the values that were hidden, less those that came back. */
  kept = 0;
  /** How many values came back. They can be empty. */
  taken = 0;

  constructor({ hidden }: TableState) {
    this.#blocks = hidden;
  }

  #edit(block: number) {
    let open = this.#open.get(block);
    if (open === undefined) {
      const { rows, cells } = this.#blocks.get(block) ?? NO_HIDDEN_VALUES;
      open = { rows: new Map(rows), cells: new Map(cells) };
      this.#open.set(block, open);
    }
    return open;
  }

  hideRow(block: number, row: HiddenRow): void {
    this.#edit(block).rows.set(rowKey(row.row), Object.freeze(row));
    this.kept += utf8ByteLength(row.text);
  }

  hideCell(block: number, cell: HiddenCell): void {
    this.#edit(block).cells.set(cellKey(cell.row, cell.column), Object.freeze(cell));
    this.kept += utf8ByteLength(cell.text);
  }

  has(block: number): boolean {
    return this.#open.has(block) || this.#blocks.has(block);
  }

  takeRow(block: number, row: RowRef): HiddenRow | undefined {
    if (!this.has(block)) return undefined;
    const key = rowKey(row);
    const { rows } = this.#edit(block);
    const found = rows.get(key);
    if (found !== undefined) {
      rows.delete(key);
      this.taken++;
      this.kept -= utf8ByteLength(found.text);
    }
    return found;
  }

  takeCell(block: number, row: RowRef, column: ColumnRef): string | undefined {
    if (!this.has(block)) return undefined;
    const key = cellKey(row, column);
    const { cells } = this.#edit(block);
    const found = cells.get(key);
    if (found !== undefined) {
      cells.delete(key);
      this.taken++;
      this.kept -= utf8ByteLength(found.text);
    }
    return found?.text;
  }

  finish(): TableState["hidden"] {
    if (this.#open.size === 0) return this.#blocks;
    let blocks = PersistentMap.from(this.#blocks);
    for (const [block, { rows, cells }] of this.#open) {
      if (rows.size === 0 && cells.size === 0) blocks = blocks.without(block);
      else {
        const values = { rows: asReadonlyMap(rows), cells: asReadonlyMap(cells) };
        blocks = blocks.with(block, Object.freeze(values));
      }
    }
    return asReadonlyMap(blocks);
  }
}
