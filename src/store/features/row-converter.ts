/**
 * Converts CSV or TSV bytes to the canonical form of a table, row by row, and
 * checks text that is already in it. Planning chunks and converting one chunk
 * run this same code, so a chunk converts to the length its plan declares.
 */

import {
  CR,
  DLE,
  ESCAPE_BYTES,
  ESCAPE_LETTERS,
  LF,
  TableFormatError,
  US,
} from "../core/cell-format.js";
import {
  decodeRun,
  encodedReplacementCount,
  isContinuationByte,
  textEncoder,
} from "../core/encoding.js";

/** The format of the file a table is read from. */
export type TableSourceFormat = "csv" | "tsv" | "canonical";

const QUOTE = 0x22;
const COMMA = 0x2c;
const TAB = 0x09;

// Where the converter is within a row.
/** Before the first byte of a cell. */
const CELL_START = 0;
/** In a cell, outside quotes. In canonical text, anywhere but after DLE. */
const PLAIN = 1;
/** Between quotes. */
const QUOTED = 2;
/** After a quote between quotes, which closes them or is half of a pair. */
const QUOTE_IN_QUOTED = 3;
/** After a CR that ends a row, which may be half of a CRLF. */
const ROW_CR = 4;
/** After DLE in canonical text. */
const ESCAPE = 5;

export interface RowConverterOptions {
  readonly from: TableSourceFormat;
  /** Pad each row to this many cells. Canonical rows must have as many already. */
  readonly columns?: number;
  /** Source offset of the first byte pushed, 0 by default. */
  readonly start?: number;
  /** Check the minimum output size of a partial row at each block boundary, including LF. */
  readonly onPartialRow?: (length: number, cells: number) => void;
  /** During planning, consume each repaired row immediately, before padding. */
  readonly onRow?: (sourceEnd: number, length: number, cells: number, invalid: number) => void;
}

export class RowConverter {
  readonly #canonical: boolean;
  readonly #delimiter: number;
  readonly #onPartialRow: RowConverterOptions["onPartialRow"];
  readonly #onRow: RowConverterOptions["onRow"];
  /** Cells in each row, or 0 while not known. */
  #columns: number;
  #out = new Uint8Array(1024);
  #length = 0;
  #nonAscii = false;
  #at = CELL_START;
  /** Source offset of the next byte. */
  #offset: number;
  /** Source offset of the row that holds it. */
  #rowStart: number;
  #cells = 1;
  /** The most bytes the rest of the block being pushed can write. */
  #pending = 0;

  constructor({ from, columns = 0, start = 0, onRow, onPartialRow }: RowConverterOptions) {
    this.#canonical = from === "canonical";
    this.#delimiter = from === "csv" ? COMMA : TAB;
    this.#columns = columns;
    this.#offset = start;
    this.#rowStart = start;
    this.#onRow = onRow;
    this.#onPartialRow = onPartialRow;
  }

  push(block: Uint8Array): void {
    // An escaped byte takes two.
    this.#pending = 2 * block.length;
    this.#reserve(0);
    if (this.#canonical) this.#pushCanonical(block);
    else this.#pushDelimited(block);
    this.#pending = 0;
    // Removing CSV quotes has already happened. UTF-8 repair can only
    // increase this length, and even a pending CR needs one output LF.
    if (this.#offset > this.#rowStart) this.#onPartialRow?.(this.#length + 1, this.#cells);
  }

  /** End the last row, which may lack a line break. Returns whether a quote is still open. */
  end(): boolean {
    const unclosed = this.#at === QUOTED;
    if (this.#offset > this.#rowStart) {
      if (this.#canonical) this.#fail("does not end with LF");
      this.#endRow(this.#offset);
    }
    this.#at = CELL_START;
    return unclosed;
  }

  /** Return the converted chunk, repairing invalid UTF-8 as during planning. */
  take(): Uint8Array {
    const { bytes } = this.#converted();
    this.#length = 0;
    this.#nonAscii = false;
    return bytes.buffer === this.#out.buffer ? bytes.slice() : bytes;
  }

  #converted(): { bytes: Uint8Array; invalidSequences: number } {
    const raw = this.#out.subarray(0, this.#length);
    const { text, exact } = decodeRun(raw);
    if (exact) return { bytes: raw, invalidSequences: 0 };
    if (this.#canonical) throw new TableFormatError("the table text holds invalid UTF-8");
    const bytes = textEncoder.encode(text);
    return {
      bytes,
      invalidSequences: encodedReplacementCount(bytes) - encodedReplacementCount(raw),
    };
  }

  #pushDelimited(block: Uint8Array): void {
    const start = this.#offset;
    let at = this.#at;
    for (let i = 0; i < block.length; i++) {
      const byte = block[i]!;
      if (at === ROW_CR) {
        at = CELL_START;
        this.#endRow(start + (byte === LF ? i + 1 : i));
        if (byte === LF) continue;
      }
      if (at === QUOTED) {
        if (byte === QUOTE) at = QUOTE_IN_QUOTED;
        else this.#write(byte);
      } else if (at === QUOTE_IN_QUOTED && byte === QUOTE) {
        this.#write(byte);
        at = QUOTED;
      } else if (byte === this.#delimiter) {
        this.#out[this.#length++] = US;
        this.#cells++;
        at = CELL_START;
      } else if (byte === LF) {
        at = CELL_START;
        this.#endRow(start + i + 1);
      } else if (byte === CR) {
        at = ROW_CR;
      } else if (byte === QUOTE && at === CELL_START) {
        at = QUOTED;
      } else {
        // A continuation byte just after a closing quote is always stray.
        // Mark it with an invalid lead byte so removing the quote cannot join
        // two broken sequences. The UTF-8 decoder replaces and counts it once.
        this.#write(at === QUOTE_IN_QUOTED && isContinuationByte(byte) ? 0xff : byte);
        at = PLAIN;
      }
    }
    this.#at = at;
    this.#offset = start + block.length;
  }

  #pushCanonical(block: Uint8Array): void {
    const start = this.#offset;
    let at = this.#at;
    for (let i = 0; i < block.length; i++) {
      const byte = block[i]!;
      if (byte >= 0x80) this.#nonAscii = true;
      if (at === ESCAPE) {
        if (ESCAPE_LETTERS[byte] === 0) this.#fail("holds DLE outside an escape");
        at = PLAIN;
      } else if (byte === LF) {
        this.#endRow(start + i + 1);
        continue;
      } else if (byte === DLE) at = ESCAPE;
      else if (byte === US) this.#cells++;
      else if (byte === CR) this.#fail("holds a CR");
      this.#out[this.#length++] = byte;
    }
    this.#at = at;
    this.#offset = start + block.length;
  }

  /** Write one byte of a value, escaped when it has to be. */
  #write(byte: number): void {
    if (byte >= 0x80) this.#nonAscii = true;
    const letter = ESCAPE_BYTES[byte]!;
    if (letter !== 0) this.#out[this.#length++] = DLE;
    this.#out[this.#length++] = letter === 0 ? byte : letter;
  }

  #endRow(sourceEnd: number): void {
    const cells = this.#cells;
    if (this.#canonical) {
      this.#columns ||= cells;
      if (cells !== this.#columns) this.#fail(`has ${cells} cells; expected ${this.#columns}`);
    }
    const missing = Math.max(0, this.#columns - cells);
    this.#reserve(missing + 1);
    this.#out.fill(US, this.#length, this.#length + missing);
    this.#length += missing;
    this.#out[this.#length++] = LF;
    this.#cells = 1;
    this.#rowStart = sourceEnd;
    if (this.#onRow !== undefined) {
      // LF ends any incomplete sequence, so repairing a row here gives the
      // same bytes as repairing it together with its neighbors on load.
      if (this.#nonAscii) {
        const { bytes, invalidSequences } = this.#converted();
        this.#onRow(sourceEnd, bytes.length, cells, invalidSequences);
        this.#nonAscii = false;
      } else {
        this.#onRow(sourceEnd, this.#length, cells, 0);
      }
      this.#length = 0;
    }
  }

  /** Make room for `extra` bytes besides what the block being pushed can write. */
  #reserve(extra: number): void {
    const needed = this.#length + this.#pending + extra;
    if (needed <= this.#out.length) return;
    const grown = new Uint8Array(Math.max(needed, 2 * this.#out.length));
    grown.set(this.#out.subarray(0, this.#length));
    this.#out = grown;
  }

  #fail(problem: string): never {
    throw new TableFormatError(`the row at byte ${this.#rowStart} ${problem}`);
  }
}
