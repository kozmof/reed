/**
 * Branded types for type-safe position handling.
 *
 * Branded types (also called "opaque types" or "nominal types") prevent
 * accidentally mixing up different kinds of numeric values. For example,
 * byte offsets should not be confused with character offsets when dealing
 * with multi-byte UTF-8 characters.
 *
 * Usage:
 * ```typescript
 * const bytePos = 10 as ByteOffset;
 * const charPos = 5 as CharOffset;
 *
 * // Type error: can't assign ByteOffset to CharOffset
 * const wrongPos: CharOffset = bytePos;
 *
 * // OK: explicit conversion
 * const converted: CharOffset = charPos;
 * ```
 */

// =============================================================================
// Brand Symbol
// =============================================================================

/**
 * Compile-time symbol that distinguishes branded types.
 */
declare const brand: unique symbol;

/**
 * Generic brand interface.
 * The brand is a phantom type that only exists in the type system.
 */
interface Brand<B> {
  readonly [brand]: B;
}

/**
 * Create a branded type from a base type.
 * The brand only exists at compile time - no runtime overhead.
 */
type Branded<T, B> = T & Brand<B>;

// =============================================================================
// Readonly Typed Array
// =============================================================================

type ByteArrayCallback<R> = (value: number, index: number, array: ReadonlyUint8Array) => R;

/**
 * Read-only view of a Uint8Array.
 * Named properties (set, fill, copyWithin, ...) and numeric index writes are
 * blocked at the type level. Values produced by Reed state builders and action
 * creators are also wrapped in a runtime read-only proxy that rejects mutation.
 *
 * @remarks
 * The type alone is compile-time only. Use the public action/state helpers, or
 * copy and normalize external buffers before storing them, when runtime
 * immutability matters.
 */
export interface ReadonlyUint8Array extends Omit<
  Readonly<Uint8Array>,
  | "set"
  | "setFromBase64"
  | "setFromHex"
  | "fill"
  | "copyWithin"
  | "reverse"
  | "sort"
  | "forEach"
  | "map"
  | "filter"
  | "every"
  | "some"
  | "find"
  | "findIndex"
  | "findLast"
  | "findLastIndex"
  | "reduce"
  | "reduceRight"
  | "slice"
  | "subarray"
  | "valueOf"
> {
  readonly [index: number]: number;
  forEach(callback: ByteArrayCallback<void>, thisArg?: unknown): void;
  map(callback: ByteArrayCallback<number>, thisArg?: unknown): Uint8Array;
  filter(callback: ByteArrayCallback<unknown>, thisArg?: unknown): Uint8Array;
  every(callback: ByteArrayCallback<unknown>, thisArg?: unknown): boolean;
  some(callback: ByteArrayCallback<unknown>, thisArg?: unknown): boolean;
  find(callback: ByteArrayCallback<unknown>, thisArg?: unknown): number | undefined;
  findIndex(callback: ByteArrayCallback<unknown>, thisArg?: unknown): number;
  reduce(
    callback: (previous: number, value: number, index: number, array: ReadonlyUint8Array) => number,
  ): number;
  reduce<T>(
    callback: (previous: T, value: number, index: number, array: ReadonlyUint8Array) => T,
    initial: T,
  ): T;
  reduceRight(
    callback: (previous: number, value: number, index: number, array: ReadonlyUint8Array) => number,
  ): number;
  reduceRight<T>(
    callback: (previous: T, value: number, index: number, array: ReadonlyUint8Array) => T,
    initial: T,
  ): T;
  slice(begin?: number, end?: number): ReadonlyUint8Array;
  subarray(begin?: number, end?: number): ReadonlyUint8Array;
  valueOf(): ReadonlyUint8Array;
}

// =============================================================================
// Position Types
// =============================================================================

/**
 * Byte offset in a buffer or document.
 * Represents a position in terms of UTF-8 bytes.
 *
 * Use when:
 * - Indexing into Uint8Array buffers
 * - Working with piece table start/length values
 * - Calculating buffer positions
 */
export type ByteOffset = Branded<number, "ByteOffset">;

/**
 * Character offset in a string.
 * Represents a position in terms of UTF-16 code units (JavaScript's string indexing).
 *
 * Use when:
 * - Working with JavaScript string methods
 * - User-facing cursor positions
 * - Selection ranges in the editor UI
 */
export type CharOffset = Branded<number, "CharOffset">;

/**
 * Byte length (size/count of bytes).
 * Represents a length in terms of UTF-8 bytes.
 *
 * Use `ByteLength` for a byte count and `ByteOffset` for a position.
 */
export type ByteLength = Branded<number, "ByteLength">;

/**
 * Line number (0-indexed).
 * Represents a line in the document.
 */
export type LineNumber = Branded<number, "LineNumber">;

/**
 * Column number (0-indexed).
 * Represents a character position within a line.
 */
export type ColumnNumber = Branded<number, "ColumnNumber">;

// These APIs also accept plain numbers. The optional brand catches swapped
// coordinates when callers opt in, without changing existing numeric calls.
declare const indexKind: unique symbol;
type Index<K extends string> = number & { readonly [indexKind]?: K };

/** Zero-based row among the rows currently in memory. */
export type TableRowIndex = Index<"TableRow">;
/** Zero-based row in the whole table, including unloaded rows. */
export type TableFileRowIndex = Index<"TableFileRow">;
/** Zero-based column among the visible columns of a table. */
export type TableColumnIndex = Index<"TableColumn">;
/** Zero-based chunk in the source file. */
export type ChunkIndex = Index<"Chunk">;

// =============================================================================
// Identity Types
// =============================================================================

/**
 * Stable identifier for a piece node. Survives tree rotations and rebalancing.
 * Branded so it cannot be confused with an AttentionID or a plain string.
 */
export type PieceID = Branded<string, "PieceID">;

/**
 * Stable identifier for an Attention.
 * Branded so it cannot be confused with a PieceID or a plain string.
 */
export type AttentionID = Branded<string, "AttentionID">;

// =============================================================================
// Constructor Functions
// =============================================================================

export function tableRowIndex(value: number): TableRowIndex {
  if (!isValidOffset(value)) throw new RangeError(`tableRowIndex: invalid index ${value}`);
  return value;
}

export function tableFileRowIndex(value: number): TableFileRowIndex {
  if (!isValidOffset(value)) throw new RangeError(`tableFileRowIndex: invalid index ${value}`);
  return value;
}

export function tableColumnIndex(value: number): TableColumnIndex {
  if (!isValidOffset(value)) throw new RangeError(`tableColumnIndex: invalid index ${value}`);
  return value;
}

/** Loading index i stores i + 1 as nextExpectedChunk in the checkpoint. */
export function isValidChunkIndex(value: unknown): value is number {
  return typeof value === "number" && isValidOffset(value) && value < Number.MAX_SAFE_INTEGER;
}

export function chunkIndex(value: number): ChunkIndex {
  if (!isValidChunkIndex(value)) throw new RangeError(`chunkIndex: invalid index ${value}`);
  return value;
}

/**
 * Create a ByteOffset from a number.
 * Throws RangeError for negative, non-integer, NaN, or infinite values.
 */
export function byteOffset(value: number): ByteOffset {
  if (!isValidOffset(value)) {
    throw new RangeError(`byteOffset: invalid value ${value} (must be a non-negative integer)`);
  }
  return value as ByteOffset;
}

/**
 * Create a CharOffset from a number.
 * Throws RangeError for negative, non-integer, NaN, or infinite values.
 */
export function charOffset(value: number): CharOffset {
  if (!isValidOffset(value)) {
    throw new RangeError(`charOffset: invalid value ${value} (must be a non-negative integer)`);
  }
  return value as CharOffset;
}

/**
 * Create a ByteLength from a number.
 * Throws RangeError for negative, non-integer, NaN, or infinite values.
 */
export function byteLength(value: number): ByteLength {
  if (!isValidOffset(value)) {
    throw new RangeError(`byteLength: invalid value ${value} (must be a non-negative integer)`);
  }
  return value as ByteLength;
}

/**
 * Create a LineNumber from a number.
 * Throws RangeError for negative, non-integer, NaN, or infinite values.
 */
export function lineNumber(value: number): LineNumber {
  if (!isValidLineNumber(value)) {
    throw new RangeError(`lineNumber: invalid value ${value} (must be a non-negative integer)`);
  }
  return value as LineNumber;
}

/**
 * Create a ColumnNumber from a number.
 * Throws RangeError for negative, non-integer, NaN, or infinite values.
 */
export function columnNumber(value: number): ColumnNumber {
  if (!isValidLineNumber(value)) {
    throw new RangeError(`columnNumber: invalid value ${value} (must be a non-negative integer)`);
  }
  return value as ColumnNumber;
}

/**
 * Brand a raw string as a PieceID without validation or runtime conversion.
 * Use when generating or deserializing opaque piece IDs.
 */
export function pieceID(value: string): PieceID {
  return value as PieceID;
}

/** Brand a raw string as an opaque AttentionID without validation or runtime conversion. */
export function attentionID(value: string): AttentionID {
  return value as AttentionID;
}

// =============================================================================
// Extraction Helpers
// =============================================================================

/**
 * Extract the raw number from a ByteOffset.
 * Return the number unchanged because the brand exists only at compile time.
 * Use this instead of `as unknown as number` when you need a plain number
 * from a branded offset (e.g. after reading state.selection.ranges[i].head).
 */
export function rawByteOffset(o: ByteOffset): number {
  return o as number;
}

/** Extract the number from a CharOffset without runtime conversion. */
export function rawCharOffset(o: CharOffset): number {
  return o as number;
}

// =============================================================================
// Type Guards
// =============================================================================

/**
 * Check if a value is a valid offset (non-negative safe integer).
 */
export function isValidOffset(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Check if a value is a valid line number (non-negative safe integer).
 */
export function isValidLineNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// =============================================================================
// Arithmetic Helpers
// =============================================================================

/**
 * Add a delta to a ByteOffset.
 * Preserves the brand type and rejects invalid arithmetic results.
 */
export function addByteOffset(offset: ByteOffset, delta: number): ByteOffset {
  return byteOffset(offset + delta);
}

/**
 * Subtract two ByteOffsets to get a numeric difference.
 */
export function diffByteOffset(a: ByteOffset, b: ByteOffset): number {
  return a - b;
}

/**
 * Add a delta to a CharOffset.
 * Preserves the brand type and rejects invalid arithmetic results.
 */
export function addCharOffset(offset: CharOffset, delta: number): CharOffset {
  return charOffset(offset + delta);
}

/**
 * Subtract two CharOffsets to get a numeric difference.
 */
export function diffCharOffset(a: CharOffset, b: CharOffset): number {
  return a - b;
}

/**
 * Increment a LineNumber. Throws RangeError if the result exceeds the safe integer range.
 */
export function nextLine(line: LineNumber): LineNumber {
  return lineNumber(line + 1);
}

/**
 * Decrement a LineNumber.
 * Preserves the brand type.
 */
export function prevLine(line: LineNumber): LineNumber {
  return Math.max(0, line - 1) as LineNumber;
}

// =============================================================================
// Comparison Helpers
// =============================================================================

/**
 * Compare two ByteOffsets.
 * Returns negative if a < b, zero if equal, positive if a > b.
 */
export function compareByteOffsets(a: ByteOffset, b: ByteOffset): number {
  return a - b;
}

/**
 * Compare two CharOffsets.
 * Returns negative if a < b, zero if equal, positive if a > b.
 */
export function compareCharOffsets(a: CharOffset, b: CharOffset): number {
  return a - b;
}

/**
 * Clamp a ByteOffset to a valid range.
 */
export function clampByteOffset(offset: ByteOffset, min: ByteOffset, max: ByteOffset): ByteOffset {
  return Math.max(min, Math.min(max, offset)) as ByteOffset;
}

/**
 * Clamp a CharOffset to a valid range.
 */
export function clampCharOffset(offset: CharOffset, min: CharOffset, max: CharOffset): CharOffset {
  return Math.max(min, Math.min(max, offset)) as CharOffset;
}

// =============================================================================
// Zero Constants
// =============================================================================

/**
 * Zero byte offset - useful as a starting point.
 */
export const ZERO_BYTE_OFFSET: ByteOffset = 0 as ByteOffset;

/**
 * Zero char offset - useful as a starting point.
 */
export const ZERO_CHAR_OFFSET: CharOffset = 0 as CharOffset;

/**
 * Zero byte length.
 */
export const ZERO_BYTE_LENGTH: ByteLength = 0 as ByteLength;

/**
 * Line zero - the first line.
 */
export const LINE_ZERO: LineNumber = 0 as LineNumber;

/**
 * Column zero - the first column.
 */
export const COLUMN_ZERO: ColumnNumber = 0 as ColumnNumber;
