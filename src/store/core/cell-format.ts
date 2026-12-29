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

/**
 * The text that stands for `value` in a table document. Most values stay as they
 * are. A surrogate without its pair becomes U+FFFD, since UTF-8 cannot hold it.
 *
 * @complexity O(n) in the length of `value`
 */
export function encodeCell(value: string): string {
  return value
    .replace(LONE_SURROGATE, "\uFFFD")
    .replace(NEEDS_ESCAPE, (character) => CELL_ESCAPE + ESCAPED[character]!);
}

/**
 * The value that `text`, the text of one cell, stands for. Reverses `encodeCell`.
 *
 * @throws TableFormatError when `text` holds a character that has to be escaped,
 *         or an escape that `encodeCell` does not write
 * @complexity O(n) in the length of `text`
 */
export function decodeCell(text: string): string {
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
