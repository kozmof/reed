/** Reads and validates untrusted checkpoint JSON one field at a time. */

import {
  CheckpointError,
  type CheckpointErrorCode,
  type CheckpointRestoreOptions,
} from "../../types/checkpoint.js";
import { base64DecodedLength, decodeBase64 } from "../core/base64.js";
import { isInt } from "./checkpoint-migrate.js";
import { errorMessage } from "./diagnostics.js";

export function fail(code: CheckpointErrorCode, message: string): never {
  throw new CheckpointError(code, message);
}

export interface RestoreLimits {
  readonly maxJsonLength: number;
  readonly maxBufferBytes: number;
  readonly maxPieces: number;
  readonly maxLines: number;
  readonly maxHistoryEntries: number;
  readonly maxAttentions: number;
  readonly maxCollectionItems: number;
  readonly maxStringCodeUnits: number;
}

export interface RestoreBudget {
  readonly limits: RestoreLimits;
  remainingBufferBytes: number;
  remainingCollectionItems: number;
  remainingStringCodeUnits: number;
}

export const UNLIMITED_RESTORE_RESOURCE = Number.MAX_SAFE_INTEGER;

export function readRestoreLimit(value: number | undefined, what: string): number {
  if (value === undefined) return UNLIMITED_RESTORE_RESOURCE;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${what} must be a non-negative safe integer`);
  }
  return value;
}

export function normalizeRestoreOptions(options: CheckpointRestoreOptions): RestoreLimits {
  return {
    maxJsonLength: readRestoreLimit(options.maxJsonLength, "maxJsonLength"),
    maxBufferBytes: readRestoreLimit(options.maxBufferBytes, "maxBufferBytes"),
    maxPieces: readRestoreLimit(options.maxPieces, "maxPieces"),
    maxLines: readRestoreLimit(options.maxLines, "maxLines"),
    maxHistoryEntries: readRestoreLimit(options.maxHistoryEntries, "maxHistoryEntries"),
    maxAttentions: readRestoreLimit(options.maxAttentions, "maxAttentions"),
    maxCollectionItems: readRestoreLimit(options.maxCollectionItems, "maxCollectionItems"),
    maxStringCodeUnits: readRestoreLimit(options.maxStringCodeUnits, "maxStringCodeUnits"),
  };
}

export function assertResourceLimit(actual: number, limit: number, what: string): void {
  if (actual > limit) {
    fail("RESOURCE_LIMIT", `${what} ${actual} exceeds the configured limit of ${limit}`);
  }
}

export function createRestoreBudget(limits: RestoreLimits): RestoreBudget {
  return {
    limits,
    remainingBufferBytes: limits.maxBufferBytes,
    remainingCollectionItems: limits.maxCollectionItems,
    remainingStringCodeUnits: limits.maxStringCodeUnits,
  };
}

export function consumeRestoreBudget(
  budget: RestoreBudget,
  remaining: "remainingCollectionItems" | "remainingStringCodeUnits",
  amount: number,
  what: string,
): void {
  assertResourceLimit(amount, budget[remaining], what);
  budget[remaining] -= amount;
}

export function readObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("MALFORMED", `${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function readArray(value: unknown, what: string, budget: RestoreBudget): readonly unknown[] {
  if (!Array.isArray(value)) {
    fail("MALFORMED", `${what} must be an array`);
  }
  consumeRestoreBudget(budget, "remainingCollectionItems", value.length, `${what} array elements`);
  return value;
}

export function readString(value: unknown, what: string, budget: RestoreBudget): string {
  if (typeof value !== "string") {
    fail("MALFORMED", `${what} must be a string`);
  }
  consumeRestoreBudget(
    budget,
    "remainingStringCodeUnits",
    value.length,
    `${what} string code units`,
  );
  return value;
}

export function readBoolean(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") {
    fail("MALFORMED", `${what} must be a boolean`);
  }
  return value;
}

/** Validate a safe integer no smaller than `min`. `expected` words the error. */
export function readInteger(
  value: unknown,
  what: string,
  min: number = Number.MIN_SAFE_INTEGER,
  expected = `a safe integer of at least ${min}`,
): number {
  if (!isInt(value) || value < min) {
    fail("MALFORMED", `${what} must be ${expected}`);
  }
  return value;
}

/**
 * Validate a non-negative safe integer for an offset, length, or count,
 * worded as the spec's error messages are.
 */
export function readCount(value: unknown, what: string): number {
  return readInteger(value, what, 0, "a non-negative safe integer");
}

/** Read an optional chunk placement key (>= -1), defaulting to -1. */
export function readPlacementKey(value: unknown, what: string): number {
  return value === undefined ? -1 : readInteger(value, what, -1);
}

export function readFiniteNumber(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("MALFORMED", `${what} must be a finite number`);
  }
  return value;
}

export function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string,
  budget: RestoreBudget,
): T {
  const stringValue = readString(value, what, budget);
  if (!allowed.includes(stringValue as T)) {
    fail("MALFORMED", `${what} must be one of ${allowed.join(", ")}`);
  }
  return stringValue as T;
}

export function readOptionalString(
  value: unknown,
  what: string,
  budget: RestoreBudget,
): string | undefined {
  return value === undefined ? undefined : readString(value, what, budget);
}

/**
 * The decoded length of `base64`, checked against limits before decoding.
 * decodeBase64 rejects a length that is not a multiple of four, but the limit
 * is checked first, so that case rounds up.
 */
export function decodedLengthBound(base64: string): number {
  return base64.length % 4 === 0 ? base64DecodedLength(base64) : Math.ceil(base64.length / 4) * 3;
}

export function readBytes(value: unknown, what: string, budget: RestoreBudget): Uint8Array {
  const base64 = readString(value, what, budget);
  const decodedLength = decodedLengthBound(base64);
  assertResourceLimit(decodedLength, budget.remainingBufferBytes, `${what} decoded bytes`);
  try {
    const bytes = decodeBase64(base64);
    assertResourceLimit(bytes.length, budget.remainingBufferBytes, `${what} decoded bytes`);
    budget.remainingBufferBytes -= bytes.length;
    return bytes;
  } catch (error) {
    if (error instanceof CheckpointError) throw error;
    fail("MALFORMED", `${what} is not valid base64: ${errorMessage(error)}`);
  }
}
