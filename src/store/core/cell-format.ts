/**
 * The canonical form of a table: how rows and cells are written in a document.
 *
 * Every line is a row and ends with LF, the last one included. US separates the
 * cells of a row, and every row has the same number of cells. A value that holds
 * LF, CR, US or DLE has them escaped with DLE, so those bytes always mean the
 * same thing wherever a reader starts. None of them occurs inside a multibyte
 * UTF-8 character.
 */

/** Separates the cells of a row (US, unit separator). */
export const CELL_DELIMITER = "\u001f";

/** Starts an escape pair inside a cell (DLE, data link escape). */
export const CELL_ESCAPE = "\u0010";

export const LF = 0x0a;
export const CR = 0x0d;
export const US = 0x1f;
export const DLE = 0x10;

/** The letter that follows DLE for each escaped character. */
const ESCAPED: Readonly<Record<string, string>> = {
  "\n": "n",
  "\r": "r",
  [CELL_DELIMITER]: "s",
  [CELL_ESCAPE]: CELL_ESCAPE,
};
const UNESCAPED = new Map(
  Object.entries(ESCAPED).map(([character, letter]) => [letter, character]),
);

/** The byte that follows DLE for each escaped byte. 0 for bytes written as they are. */
export const ESCAPE_BYTES = new Uint8Array(256);
/** 1 for each byte that may follow DLE. */
export const ESCAPE_LETTERS = new Uint8Array(256);
for (const [character, letter] of Object.entries(ESCAPED)) {
  ESCAPE_BYTES[character.charCodeAt(0)] = letter.charCodeAt(0);
  ESCAPE_LETTERS[letter.charCodeAt(0)] = 1;
}

// The control characters are the point of these patterns.
// oxlint-disable-next-line no-control-regex
const NEEDS_ESCAPE = /[\n\r\u001f\u0010]/g;
// oxlint-disable-next-line no-control-regex
const ESCAPE_PAIR = /\u0010([^]?)/g;
/** With the `u` flag, matches only surrogates that are not part of a pair. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;

/** Text that is not in the canonical form of a table. */
export class TableFormatError extends Error {
  override readonly name = "TableFormatError";
}

const strictDecoder = new TextDecoder("utf-8", { fatal: true });

function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    strictDecoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * What keeps `bytes`, whole rows of a table with `columns` columns, from being in
 * the canonical form, or null when nothing does. Rows count from 0.
 *
 * @complexity O(n) in the length of `bytes`
 */
export function canonicalFormProblem(
  bytes: Uint8Array,
  columns: number,
): { readonly row: number; readonly problem: string } | null {
  let row = 0;
  let cells = 1;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte > US) continue;
    if (byte === US) cells++;
    else if (byte === LF) {
      if (cells !== columns) {
        return { row, problem: `it has ${cells} cells in a table of ${columns} columns` };
      }
      row++;
      cells = 1;
    } else if (byte === DLE) {
      if (ESCAPE_LETTERS[bytes[++i] ?? 0] === 0) {
        return { row, problem: "it holds an unknown escape" };
      }
    } else if (byte === CR) return { row, problem: "it holds a CR" };
  }
  if (bytes.length > 0 && bytes[bytes.length - 1] !== LF) {
    return { row, problem: "it does not end with LF" };
  }
  if (isValidUtf8(bytes)) return null;
  // Find the row only now, as this is rare.
  for (let start = 0, at = 0; ; at++) {
    const end = bytes.indexOf(LF, start) + 1;
    if (end === 0 || !isValidUtf8(bytes.subarray(start, end))) {
      return { row: at, problem: "it is not valid UTF-8" };
    }
    start = end;
  }
}

/** Whether `text` can be the text of one cell, with its escapes complete. */
export function isCellText(text: string): boolean {
  if (/[\n\r]/.test(text) || text.includes(CELL_DELIMITER)) return false;
  if (!text.includes(CELL_ESCAPE)) return true;
  for (const [, letter] of text.matchAll(ESCAPE_PAIR)) {
    if (!UNESCAPED.has(letter!)) return false;
  }
  return true;
}

/** Whether `encodeCell` can return `text`. Unlike `isCellText`, rejects lone surrogates. */
export function isEncodedCell(text: string): boolean {
  return isCellText(text) && text.search(LONE_SURROGATE) < 0;
}

/** Match UTF-8 storage without changing any existing cell escapes. */
export function normalizeCellText(text: string): string {
  return text.replace(LONE_SURROGATE, "\uFFFD");
}

/**
 * The text that stands for `value` in a table document. Most values stay as they
 * are. A surrogate without its pair becomes U+FFFD, since UTF-8 cannot hold it.
 *
 * @complexity O(n) in the length of `value`
 */
export function encodeCell(value: string): string {
  return normalizeCellText(value).replace(
    NEEDS_ESCAPE,
    (character) => CELL_ESCAPE + ESCAPED[character]!,
  );
}

/**
 * The value that `text`, the text of one cell, stands for. Reverses `encodeCell`.
 *
 * @throws TableFormatError for an unpaired surrogate, an unescaped control
 *         character that ends a cell or row, or an unknown escape
 * @complexity O(n) in the length of `text`
 */
export function decodeCell(text: string): string {
  if (text.search(LONE_SURROGATE) >= 0) {
    throw new TableFormatError("decodeCell: the text holds an unpaired surrogate");
  }
  if (/[\n\r]/.test(text) || text.includes(CELL_DELIMITER)) {
    throw new TableFormatError("decodeCell: the text holds a line break or a cell delimiter");
  }
  if (!text.includes(CELL_ESCAPE)) return text;
  return text.replace(ESCAPE_PAIR, (_, letter: string) => {
    const character = UNESCAPED.get(letter);
    if (character === undefined) {
      throw new TableFormatError(
        `decodeCell: ${JSON.stringify(CELL_ESCAPE + letter)} is not an escape`,
      );
    }
    return character;
  });
}
