/**
 * Tests for branded position types.
 */

import { describe, it, expect } from "vitest";
import {
  byteOffset,
  charOffset,
  byteLength,
  lineNumber,
  columnNumber,
  rawByteOffset,
  rawCharOffset,
  isValidOffset,
  isValidLineNumber,
  addByteOffset,
  diffByteOffset,
  addCharOffset,
  diffCharOffset,
  compareByteOffsets,
  compareCharOffsets,
  nextLine,
  prevLine,
  clampByteOffset,
  clampCharOffset,
  ZERO_BYTE_OFFSET,
  ZERO_CHAR_OFFSET,
  LINE_ZERO,
  COLUMN_ZERO,
  type ByteOffset,
  type CharOffset,
  type LineNumber,
} from "./branded.js";
import {
  $unsafeDeclare,
  $beginCost,
  $withCost,
  $prove,
  $proveCtx,
  $constCostFn,
  $logCostFn,
  $linearCostFn,
  $nlognCostFn,
  $quadCostFn,
  $uncostedFn,
  $value,
  $zipCtx,
  $checked,
  $lift,
  $pipe,
  $from,
  $andThen,
  $map,
  $binarySearch,
  $sort,
  $filter,
  $linearScan,
  $forEachN,
  $mapN,
  type CostFn,
  type LogCost,
  type LinearCost,
  type RegionCtx,
} from "./cost-doc.js";

describe("Branded Types", () => {
  describe("constructor functions", () => {
    it("should create ByteOffset from number", () => {
      const offset = byteOffset(42);
      expect(offset).toBe(42);
    });

    it("should create CharOffset from number", () => {
      const offset = charOffset(10);
      expect(offset).toBe(10);
    });

    it("should create LineNumber from number", () => {
      const line = lineNumber(5);
      expect(line).toBe(5);
    });

    it("should create ColumnNumber from number", () => {
      const col = columnNumber(20);
      expect(col).toBe(20);
    });
  });

  describe("validation functions", () => {
    it("should validate valid offsets", () => {
      expect(isValidOffset(0)).toBe(true);
      expect(isValidOffset(100)).toBe(true);
      expect(isValidOffset(1000000)).toBe(true);
    });

    it("should reject invalid offsets", () => {
      expect(isValidOffset(-1)).toBe(false);
      expect(isValidOffset(-100)).toBe(false);
      expect(isValidOffset(1.5)).toBe(false);
      expect(isValidOffset(NaN)).toBe(false);
      expect(isValidOffset(Infinity)).toBe(false);
      expect(isValidOffset(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    });

    it("should validate valid line numbers", () => {
      expect(isValidLineNumber(0)).toBe(true);
      expect(isValidLineNumber(1)).toBe(true);
      expect(isValidLineNumber(1000)).toBe(true);
    });

    it("should reject invalid line numbers", () => {
      expect(isValidLineNumber(-1)).toBe(false);
      expect(isValidLineNumber(0.5)).toBe(false);
      expect(isValidLineNumber(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    });
  });

  describe("arithmetic helpers", () => {
    it("should add to ByteOffset", () => {
      const offset = byteOffset(10);
      const result = addByteOffset(offset, 5);
      expect(result).toBe(15);
    });

    it("should compute ByteOffset difference", () => {
      const a = byteOffset(20);
      const b = byteOffset(15);
      expect(diffByteOffset(a, b)).toBe(5);
    });

    it("should add to CharOffset", () => {
      const offset = charOffset(10);
      const result = addCharOffset(offset, 3);
      expect(result).toBe(13);
    });

    it("should reject invalid arithmetic results", () => {
      expect(() => addByteOffset(byteOffset(1), -2)).toThrow(RangeError);
      expect(() => addByteOffset(byteOffset(1), 0.5)).toThrow(RangeError);
      expect(() => addCharOffset(charOffset(Number.MAX_SAFE_INTEGER), 1)).toThrow(RangeError);
    });

    it("should increment line number", () => {
      const line = lineNumber(5);
      expect(nextLine(line)).toBe(6);
      expect(nextLine(lineNumber(Number.MAX_SAFE_INTEGER - 1))).toBe(Number.MAX_SAFE_INTEGER);
      expect(() => nextLine(lineNumber(Number.MAX_SAFE_INTEGER))).toThrow(RangeError);
    });

    it("should decrement line number", () => {
      const line = lineNumber(5);
      expect(prevLine(line)).toBe(4);
    });

    it("should not go below zero for line number", () => {
      const line = lineNumber(0);
      expect(prevLine(line)).toBe(0);
    });
  });

  describe("clamping", () => {
    it("should clamp ByteOffset to range", () => {
      const min = byteOffset(5);
      const max = byteOffset(15);

      expect(clampByteOffset(byteOffset(0), min, max)).toBe(5);
      expect(clampByteOffset(byteOffset(10), min, max)).toBe(10);
      expect(clampByteOffset(byteOffset(20), min, max)).toBe(15);
    });

    it("should clamp CharOffset to range", () => {
      const min = charOffset(0);
      const max = charOffset(100);

      expect(clampCharOffset(charOffset(50), min, max)).toBe(50);
      expect(clampCharOffset(charOffset(200), min, max)).toBe(100);
    });
  });

  describe("charOffset error throw", () => {
    it("should throw RangeError for invalid charOffset", () => {
      expect(() => charOffset(-1)).toThrow(RangeError);
      expect(() => charOffset(NaN)).toThrow(RangeError);
    });
  });

  describe("lineNumber and columnNumber error throws", () => {
    it("should throw RangeError for invalid lineNumber", () => {
      expect(() => lineNumber(-1)).toThrow(RangeError);
      expect(() => lineNumber(1.5)).toThrow(RangeError);
      expect(() => lineNumber(NaN)).toThrow(RangeError);
    });

    it("should throw RangeError for invalid columnNumber", () => {
      expect(() => columnNumber(-1)).toThrow(RangeError);
      expect(() => columnNumber(0.5)).toThrow(RangeError);
    });
  });

  describe("rawByteOffset and rawCharOffset", () => {
    it("should extract the underlying number from a ByteOffset", () => {
      const offset = byteOffset(42);
      expect(rawByteOffset(offset)).toBe(42);
    });

    it("should extract the underlying number from a CharOffset", () => {
      const offset = charOffset(17);
      expect(rawCharOffset(offset)).toBe(17);
    });
  });

  describe("byteLength constructor", () => {
    it("should create ByteLength from valid number", () => {
      expect(byteLength(0)).toBe(0);
      expect(byteLength(42)).toBe(42);
    });

    it("should throw for invalid values", () => {
      expect(() => byteLength(-1)).toThrow(RangeError);
      expect(() => byteLength(1.5)).toThrow(RangeError);
      expect(() => byteLength(NaN)).toThrow(RangeError);
    });
  });

  describe("diffCharOffset", () => {
    it("should compute CharOffset difference", () => {
      const a = charOffset(20);
      const b = charOffset(15);
      expect(diffCharOffset(a, b)).toBe(5);
    });

    it("should return negative when a < b", () => {
      const a = charOffset(5);
      const b = charOffset(10);
      expect(diffCharOffset(a, b)).toBe(-5);
    });

    it("should return zero for equal offsets", () => {
      const a = charOffset(7);
      expect(diffCharOffset(a, a)).toBe(0);
    });
  });

  describe("compareByteOffsets", () => {
    it("should return negative when a < b", () => {
      expect(compareByteOffsets(byteOffset(3), byteOffset(10))).toBeLessThan(0);
    });

    it("should return zero for equal offsets", () => {
      expect(compareByteOffsets(byteOffset(5), byteOffset(5))).toBe(0);
    });

    it("should return positive when a > b", () => {
      expect(compareByteOffsets(byteOffset(10), byteOffset(3))).toBeGreaterThan(0);
    });
  });

  describe("compareCharOffsets", () => {
    it("should return negative when a < b", () => {
      expect(compareCharOffsets(charOffset(1), charOffset(9))).toBeLessThan(0);
    });

    it("should return zero for equal offsets", () => {
      expect(compareCharOffsets(charOffset(4), charOffset(4))).toBe(0);
    });

    it("should return positive when a > b", () => {
      expect(compareCharOffsets(charOffset(9), charOffset(1))).toBeGreaterThan(0);
    });
  });

  describe("zero constants", () => {
    it("should provide zero constants", () => {
      expect(ZERO_BYTE_OFFSET).toBe(0);
      expect(ZERO_CHAR_OFFSET).toBe(0);
      expect(LINE_ZERO).toBe(0);
      expect(COLUMN_ZERO).toBe(0);
    });
  });

  describe("type safety", () => {
    // These tests verify that the branded types work at runtime
    // The actual type safety is enforced at compile time by TypeScript
    it("should allow using branded types as numbers", () => {
      const byte: ByteOffset = byteOffset(10);
      const char: CharOffset = charOffset(5);
      const line: LineNumber = lineNumber(3);

      // Branded types can be used in arithmetic
      expect(byte + char).toBe(15);
      expect(line * 2).toBe(6);
    });

    it("should support comparison operations", () => {
      const a = byteOffset(10);
      const b = byteOffset(20);

      expect(a < b).toBe(true);
      expect(a === byteOffset(10)).toBe(true);
      expect(b > a).toBe(true);
    });
  });

  describe("cost boundaries", () => {
    it("should reject unwrapped callback plan", () => {
      // eslint-disable-next-line no-constant-condition
      if (false) {
        // @ts-expect-error $prove requires a checked plan wrapper
        $prove("O(log n)", () => $pipe($lift("O(1)", [1, 2, 3]), $binarySearch(2)));
      }
    });

    it("should reject context input for unchecked declaration", () => {
      // @ts-expect-error $unsafeDeclare only accepts plain values
      $unsafeDeclare("O(1)", $lift("O(1)", 7));
    });

    it("should declare plain values at unchecked boundary", () => {
      const result = $unsafeDeclare("O(1)", 7);
      expect(result).toBe(7);
    });

    it("should keep legacy labels compatible", () => {
      const legacy = $unsafeDeclare("const", 3);
      const bigO = $unsafeDeclare("O(1)", 3);
      expect(legacy).toBe(bigO);
    });

    it("should validate $checked log plan", () => {
      const result = $prove(
        "O(log n)",
        $checked(() => $pipe($lift("O(1)", [1, 2, 3]), $binarySearch(2))),
      );
      expect(result).toBe(1);
    });

    it("should validate linear context", () => {
      const linearCtx = $pipe(
        $lift("O(1)", [1, 2, 3]),
        $linearScan((x: number) => x === 2),
      );
      const result = $proveCtx("O(n)", linearCtx);
      expect(result).toBe(2);
    });

    it("should execute callback exactly once", () => {
      let calls = 0;
      const result = $prove(
        "O(log n)",
        $checked(() => {
          calls += 1;
          return $pipe($lift("O(1)", [1, 2, 3]), $binarySearch(2));
        }),
      );
      expect(result).toBe(1);
      expect(calls).toBe(1);
    });

    it("should support compact $ boundary helper", () => {
      const c = $unsafeDeclare("O(1)", 1);
      const l = $proveCtx("O(log n)", $pipe($lift("O(1)", [1, 2, 3]), $binarySearch(2)));
      const n = $proveCtx(
        "O(n)",
        $pipe(
          $lift("O(1)", [1, 2, 3]),
          $linearScan((x: number) => x === 3),
        ),
      );
      expect(c + l + (n ?? 0)).toBe(5);
    });
  });

  describe("cost context boundaries ($beginCost / $lift / $proveCtx)", () => {
    it("should prove a plain value against an opened context (single label)", () => {
      const result: LinearCost<number> = $proveCtx($beginCost("O(n)"), 42);
      expect(result).toBe(42);
    });

    it("should reject proving a too-expensive value under a cheaper bound", () => {
      const linVal: LinearCost<number> = $unsafeDeclare("O(n)", 5);
      // @ts-expect-error O(n) value cannot be proven under an O(log n) bound
      $proveCtx($beginCost("O(log n)"), linVal);
    });

    it("should reject an expensive branded value hidden in a nested payload", () => {
      const linVal: LinearCost<number> = $unsafeDeclare("O(n)", 5);
      // @ts-expect-error nested O(n) payload exceeds the O(log n) bound
      $proveCtx($beginCost("O(log n)"), { cheap: 1, expensive: linVal });
    });

    it("should accept a nested payload within the bound", () => {
      const logVal: LogCost<number> = $unsafeDeclare("O(log n)", 3);
      const proven = $proveCtx($beginCost("O(log n)"), { cheap: 1, ok: logVal });
      expect(proven.cheap).toBe(1);
    });

    it("should insert a value with $lift(ctx, value) and prove it", () => {
      const ctx = $beginCost("O(log n)");
      const lifted = $lift(ctx, 7);
      const proven = $proveCtx(ctx, lifted);
      expect(proven).toBe(7);
    });

    it("should reject lifting a too-expensive value into a cheaper context", () => {
      const ctx = $beginCost("O(log n)");
      const linVal: LinearCost<number> = $unsafeDeclare("O(n)", 5);
      // @ts-expect-error O(n) value cannot enter an O(log n) context
      $lift(ctx, linVal);
    });
  });

  describe("cost context regions ($withCost)", () => {
    it("should prove a value isolated within a region scope", () => {
      const result: LogCost<number> = $withCost("O(log n)", (ctx) =>
        $proveCtx(ctx, $lift(ctx, 11)),
      );
      expect(result).toBe(11);
    });

    it("should prevent a region-bound value from escaping its scope (#5)", () => {
      type EscapedValue = RegionCtx<unknown, { p: 0; l: 0 }, number>;
      // @ts-expect-error a region-bound value cannot escape its $withCost scope
      const _escaped: EscapedValue = $withCost("O(log n)", (ctx) => $lift(ctx, 1));
      expect(true).toBe(true);
    });

    it("does NOT separate sibling $beginCost contexts — documented limitation (#3)", () => {
      const a = $beginCost("O(log n)");
      const b = $beginCost("O(log n)");
      const v = $lift(a, 5);
      // Ideally this would be rejected (`v` belongs to `a`, not `b`), but
      // `$beginCost` mints region `unknown`, so TypeScript treats same-bound
      // contexts as interchangeable. This compiles intentionally and locks in
      // the limitation described in the module-level note in cost-doc.ts.
      const proven = $proveCtx(b, v);
      expect(proven).toBe(5);
    });
  });

  describe("cost function contracts", () => {
    it("should annotate function output with log cost", () => {
      const fn: CostFn<"log", [number], number> = $logCostFn((value: number) => value + 1);
      const result = fn(41);
      expect(result).toBe(42);
    });

    it("should compose functions via $pipe/$andThen and use the dominant cost", () => {
      const fetch = $logCostFn((arr: readonly number[], x: number) => arr.indexOf(x));
      const double = $linearCostFn((n: number) => n * 2);

      const plan = $checked(() =>
        $pipe(
          $from(fetch([10, 20, 30], 20)), // log: indexOf = 1
          $andThen((idx: number) => $from(double(idx))), // linear: 1 * 2 = 2
          $map((n: number) => n + 1), // linear: 2 + 1 = 3
        ),
      );

      const linearResult: LinearCost<number> = $prove("O(n)", plan);
      expect(linearResult).toBe(3);
      // @ts-expect-error linear is not <= log
      const _logResult: LogCost<number> = $prove("O(n)", plan);
    });

    it("should support direct linear function annotation", () => {
      const fn: CostFn<"linear", [number], string> = $linearCostFn((value: number) =>
        String(value),
      );
      expect(fn(7)).toBe("7");
    });

    it("should add and remove const-cost function branding", () => {
      const costed = $constCostFn((value: number) => value + 1);
      const plain = $uncostedFn(costed);

      expect($value(costed(4))).toBe(5);
      expect(plain(9)).toBe(10);
    });

    it("should support nlogn and quad function annotation", () => {
      const nlogn: CostFn<"nlogn", [readonly number[]], number[]> = $nlognCostFn(
        (values: readonly number[]) => [...values].sort((a, b) => a - b),
      );
      const quad: CostFn<"quad", [number], number> = $quadCostFn((value: number) => value * value);

      expect(nlogn([3, 1, 2])).toEqual([1, 2, 3]);
      expect(quad(4)).toBe(16);
    });

    it("should preserve dominant cost when sequencing log then linear via $andThen", () => {
      const fetch = $logCostFn((arr: readonly number[], x: number) => arr.indexOf(x));
      const double = $linearCostFn((n: number) => n * 2);

      const plan = $checked(() =>
        $pipe(
          $from(fetch([10, 20, 30], 20)), // log: indexOf = 1
          $andThen((idx: number) => $from(double(idx))), // linear: 1 * 2 = 2
          $map((n: number) => n + 1), // linear: 2 + 1 = 3
        ),
      );

      const linearResult: LinearCost<number> = $prove("O(n)", plan);
      expect(linearResult).toBe(3);
      // @ts-expect-error linear is not <= log
      const _logResult: LogCost<number> = $prove("O(n)", plan);
    });

    it("should combine two context values using $zipCtx with dominant cost", () => {
      const fetchIndex = $logCostFn((arr: readonly number[], x: number) => arr.indexOf(x));
      const findAbove = $linearCostFn((arr: readonly number[], threshold: number) =>
        arr.filter((v) => v > threshold),
      );

      // left: O(log n), value = indexOf(3) = 2
      // right: O(n), value = [3, 4, 5]
      // Pick [3,4,5][2] = 5 with O(n) as the dominant cost.
      const plan = $checked(() => {
        const left = $from(fetchIndex([1, 2, 3, 4, 5], 3));
        const right = $from(findAbove([1, 2, 3, 4, 5], 2));
        return $zipCtx(left, right, (idx, arr) => arr[idx] ?? -1);
      });

      const linearResult: LinearCost<number> = $prove("O(n)", plan);
      expect(linearResult).toBe(5);
      // @ts-expect-error linear is not <= log
      const _logResult: LogCost<number> = $prove("O(n)", plan);
    });
  });

  describe("cost context pipeline", () => {
    it("should validate $checked plan boundaries", () => {
      const checkedLogPlan = $checked(() => $pipe($lift("O(1)", [1, 2, 3]), $binarySearch(2)));

      expect($prove("O(log n)", checkedLogPlan)).toBe(1);
      // @ts-expect-error log is not <= const
      $prove("O(1)", checkedLogPlan);
    });

    it("should model sequential composition as dominant cost", () => {
      const seqLog = $pipe(
        $lift("O(1)", [1, 2, 3]),
        $binarySearch(2),
        $map((index: number) => index + 10),
      );

      expect($proveCtx("O(log n)", seqLog)).toBe(11);
      // @ts-expect-error log is not <= const
      $proveCtx("O(1)", seqLog);
    });

    it("should infer nlogn for linear nesting with log body", () => {
      const nestedNlogn = $pipe(
        $lift("O(1)", [1, 2, 3, 4]),
        $forEachN((x: number) => $pipe($lift("O(1)", [1, 2, 3, 4, 5]), $binarySearch(x))),
        $map((xs: readonly number[]) => xs.length),
      );

      expect($proveCtx("O(n log n)", nestedNlogn)).toBe(4);
      // @ts-expect-error nlogn is not <= linear
      $proveCtx("O(n)", nestedNlogn);
    });

    it("should infer quad for linear nesting with linear body", () => {
      const nestedQuad = $pipe(
        $lift("O(1)", [1, 2, 3, 4]),
        $forEachN((x: number) =>
          $pipe(
            $lift("O(1)", [1, 2, 3, 4, 5]),
            $linearScan((y: number) => y === x),
          ),
        ),
      );

      expect($proveCtx("O(n^2)", nestedQuad)).toEqual([1, 2, 3, 4]);
      // @ts-expect-error quad is not <= nlogn
      $proveCtx("O(n log n)", nestedQuad);
    });

    it("should compose function-call costs incrementally with $from + $andThen", () => {
      const lookup: CostFn<"log", [readonly number[], number], number> = $logCostFn(
        (values: readonly number[], target: number) => values.indexOf(target),
      );
      const project: CostFn<"linear", [number], string> = $linearCostFn(
        (index: number) => `index:${index}`,
      );

      const incrementalPlan = $checked(() =>
        $pipe(
          $from(lookup([10, 20, 30], 20)),
          $andThen((index: number) => $from(project(index))),
        ),
      );

      expect($prove("O(n)", incrementalPlan)).toBe("index:1");
      // @ts-expect-error linear is not <= log
      $prove("O(log n)", incrementalPlan);
    });
    it("should cover search misses and collection combinators", () => {
      const searched = $pipe($lift("O(1)", [1, 3, 5]), $binarySearch(4));
      const sortedDefault = $pipe($lift("O(1)", ["b", "a"]), $sort<string>());
      const sortedNumeric = $pipe(
        $lift("O(1)", [3, 1, 2]),
        $sort<number>((a, b) => a - b),
      );
      const filtered = $pipe(
        $lift("O(1)", [1, 2, 3, 4]),
        $filter((value: number) => value % 2 === 0),
      );
      const mapped = $pipe(
        $lift("O(1)", [1, 2, 3]),
        $mapN((value: number) => $lift("O(1)", value * 2)),
      );

      expect($proveCtx("O(log n)", searched)).toBe(-1);
      expect($proveCtx("O(n log n)", sortedDefault)).toEqual(["a", "b"]);
      expect($proveCtx("O(n log n)", sortedNumeric)).toEqual([1, 2, 3]);
      expect($proveCtx("O(n)", filtered)).toEqual([2, 4]);
      expect($proveCtx("O(n)", mapped)).toEqual([2, 4, 6]);
    });
  });
});
