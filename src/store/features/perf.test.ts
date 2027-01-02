/**
 * Large-file performance tests for the Reed document store.
 *
 * Thresholds allow substantial timing variation across CI machines and catch
 * severe slowdowns. They do not detect every performance regression.
 * Use complexity.test.ts for deterministic checks of the red-black height
 * bound that supports logarithmic traversal.
 *
 * Run these tests in isolation for more consistent timings:
 *   npm run test:perf
 */

import { describe, it, expect, beforeAll } from "vitest";
import {
  createDocumentStore,
  createDocumentStoreFromCheckpoint,
  createDocumentStoreWithEvents,
  withTransaction,
} from "./store.js";
import { createCheckpoint, encodeCheckpoint, decodeCheckpoint } from "./checkpoint.js";
import { getUndoCount } from "./history.js";
import { createStreamingDocumentLoader } from "./streaming-loader.js";
import { exportTable } from "./table-export.js";
import { createInitialState, withLineIndexState } from "../core/state.js";
import { DocumentActions } from "./actions.js";
import { byteOffset } from "../../types/branded.js";
import { query } from "../../api/query.js";
import { rebuildLineIndex, getLineStartOffset, getCharStartOffset } from "../core/line-index.js";
import { reconcileViewport } from "../core/reconcile.js";
import { getText } from "../core/piece-table.js";
import type { LineIndexState } from "../../types/state.js";
import type { RowRef } from "../../types/table.js";
import {
  generateLargeContent,
  makeDeterministicRng,
  randomInt,
} from "../../../test-utils/large-content.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface BenchOptions {
  /** Number of measured runs used to compute the median. */
  runs?: number;
  /** Number of unmeasured warm-up runs. */
  warmupRuns?: number;
}

const STABLE_READ_BENCH: Readonly<BenchOptions> = Object.freeze({ runs: 3, warmupRuns: 1 });

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/** Measure wall-clock ms for `iterations` calls and return median across runs. */
function bench(fn: () => void, iterations = 1, options: BenchOptions = {}): number {
  const runs = Math.max(1, Math.floor(options.runs ?? 1));
  const warmupRuns = Math.max(0, Math.floor(options.warmupRuns ?? 0));

  for (let run = 0; run < warmupRuns; run++) {
    for (let i = 0; i < iterations; i++) fn();
  }

  const samples: number[] = [];
  for (let run = 0; run < runs; run++) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) fn();
    samples.push(performance.now() - t0);
  }

  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

/**
 * Assert elapsed ms is below `thresholdMs` and print a summary line.
 * The label format keeps output scannable: "[PERF] label: 12.3 ms / 1000 iters".
 */
function assertPerf(label: string, elapsedMs: number, thresholdMs: number, iterations = 1): void {
  const perOp = iterations > 1 ? ` (${(elapsedMs / iterations).toFixed(3)} ms/op)` : "";
  console.log(
    `[PERF] ${label}: ${elapsedMs.toFixed(1)} ms${iterations > 1 ? ` / ${iterations} iters${perOp}` : ""}`,
  );
  expect(elapsedMs, `${label} exceeded ${thresholdMs} ms`).toBeLessThan(thresholdMs);
}

/**
 * Fail a reconciliation benchmark that has nothing to repair.
 *
 * Reconciliation returns the original state in O(1) when no work is pending.
 * Require pending work so the benchmark measures a repair.
 *
 * `'full-rebuild-needed'` counts as pending work here: `reconcileFull` takes its
 * slow path on the sentinel and rebuilds the whole tree. Use
 * {@link expectRepairableWindow} for the viewport path, which does not.
 */
function expectPendingRepair(lineIndex: LineIndexState, label: string): void {
  const ranges = lineIndex.dirtyRanges;
  if (ranges === "full-rebuild-needed") return;
  expect(
    ranges.length,
    `${label}: nothing to reconcile — benchmark would time a no-op`,
  ).toBeGreaterThan(0);
}

/**
 * Stricter form of {@link expectPendingRepair} for viewport benchmarks.
 *
 * `reconcileRange` refuses the `'full-rebuild-needed'` sentinel outright, so a
 * window benchmark that reaches it silently measures nothing. The sentinel is
 * reachable because viewport repairs can split dirty ranges into left and right
 * remainders. Repeated repairs can push the count past `maxDirtyRanges`.
 */
function expectRepairableWindow(lineIndex: LineIndexState, label: string): void {
  const ranges = lineIndex.dirtyRanges;
  expect(ranges, `${label}: dirty ranges collapsed to a full-rebuild sentinel`).not.toBe(
    "full-rebuild-needed",
  );
  expectPendingRepair(lineIndex, label);
}

// ---------------------------------------------------------------------------
// Shared fixtures (generated once)
// ---------------------------------------------------------------------------

const LINES_SM = 10_000;
const LINES_MD = 50_000;
const LINES_LG = 900_000;

let content_sm: string; // ~10k lines ASCII prose
let content_md: string; // ~50k lines
let content_lg: string; // ~900k lines

beforeAll(() => {
  content_sm = generateLargeContent({ lineCount: LINES_SM, pattern: "prose", seed: 1 });
  content_md = generateLargeContent({ lineCount: LINES_MD, pattern: "prose", seed: 2 });
  content_lg = generateLargeContent({ lineCount: LINES_LG, pattern: "prose", seed: 3 });
});

// ---------------------------------------------------------------------------
// 1. Initial load — createInitialState
// ---------------------------------------------------------------------------

describe("Load: createInitialState", () => {
  it(`loads ${LINES_SM.toLocaleString()}-line document`, () => {
    let state: ReturnType<typeof createInitialState>;
    const ms = bench(() => {
      state = createInitialState({ content: content_sm });
    });
    assertPerf(`createInitialState (${LINES_SM.toLocaleString()} lines)`, ms, 100);
    // Check that the line count matches.
    expect(state!.lineIndex.lineCount).toBe(LINES_SM);
  });

  it(`loads ${LINES_MD.toLocaleString()}-line document`, () => {
    let state: ReturnType<typeof createInitialState>;
    const ms = bench(() => {
      state = createInitialState({ content: content_md });
    });
    assertPerf(`createInitialState (${LINES_MD.toLocaleString()} lines)`, ms, 250);
    expect(state!.lineIndex.lineCount).toBe(LINES_MD);
  });

  it(`loads ${LINES_LG.toLocaleString()}-line document`, () => {
    let state: ReturnType<typeof createInitialState>;
    const ms = bench(() => {
      state = createInitialState({ content: content_lg });
    });
    assertPerf(`createInitialState (${LINES_LG.toLocaleString()} lines)`, ms, 2_000);
    expect(state!.lineIndex.lineCount).toBe(LINES_LG);
  });
});

// ---------------------------------------------------------------------------
// 2. Balanced line-index queries — O(log n)
// ---------------------------------------------------------------------------

describe("Balanced line-index queries (O(log n))", () => {
  const ITERS = 10_000;

  it(`getLineStartOffset × ${ITERS.toLocaleString()} on ${LINES_LG.toLocaleString()}-line index`, () => {
    const state = createInitialState({ content: content_lg });
    const root = state.lineIndex.root;
    const lineCount = state.lineIndex.lineCount;
    const totalBytes = state.pieceTable.totalLength;
    const rng = makeDeterministicRng(99);
    const ms = bench(
      () => {
        const line = Math.floor(rng() * lineCount);
        getLineStartOffset(root, line);
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`getLineStartOffset (${LINES_LG.toLocaleString()} lines)`, ms, 100, ITERS);

    expect(getLineStartOffset(root, 0)).toBe(0);
    const lastLineStart = getLineStartOffset(root, lineCount - 1);
    expect(lastLineStart).toBeGreaterThanOrEqual(0);
    expect(lastLineStart).toBeLessThan(totalBytes);
  });

  it(`findLineByNumber × ${ITERS.toLocaleString()} on ${LINES_LG.toLocaleString()}-line index`, () => {
    const state = createInitialState({ content: content_lg });
    const rng = makeDeterministicRng(100);
    const lineCount = state.lineIndex.lineCount;
    const ms = bench(
      () => {
        const line = Math.floor(rng() * lineCount);
        query.findLineByNumber(state, line);
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`findLineByNumber (${LINES_LG.toLocaleString()} lines)`, ms, 100, ITERS);

    expect(query.findLineByNumber(state, Math.floor(lineCount / 2))).not.toBeNull();
  });

  it(`findLineAtPosition × ${ITERS.toLocaleString()} on ${LINES_LG.toLocaleString()}-line index`, () => {
    const state = createInitialState({ content: content_lg });
    const totalBytes = state.pieceTable.totalLength;
    const rng = makeDeterministicRng(101);
    const ms = bench(
      () => {
        const pos = byteOffset(Math.floor(rng() * totalBytes));
        query.findLineAtPosition(state, pos);
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`findLineAtPosition (${LINES_LG.toLocaleString()} lines)`, ms, 100, ITERS);

    const probe = query.findLineAtPosition(state, byteOffset(Math.floor(totalBytes / 2)));
    expect(probe).not.toBeNull();
    expect(probe!.lineNumber).toBeGreaterThanOrEqual(0);
    expect(probe!.lineNumber).toBeLessThan(state.lineIndex.lineCount);
  });

  it(`getLineCount × ${ITERS.toLocaleString()} is O(1)`, () => {
    const state = createInitialState({ content: content_lg });
    const ms = bench(
      () => {
        query.getLineCount(state);
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`getLineCount (O(1))`, ms, 20, ITERS);
    expect(query.getLineCount(state)).toBe(LINES_LG);
  });

  it("getLineCount stays O(1) with 100,000 unloaded chunks", () => {
    const base = createInitialState({ chunked: true });
    const unloadedLineCountsByChunk = new Map(
      Array.from({ length: 100_000 }, (_, chunkIndex) => [chunkIndex, 1] as const),
    );
    const lineIndex = withLineIndexState(base.lineIndex, { unloadedLineCountsByChunk });
    const state = { ...base, lineIndex };
    const iterations = 1_000;

    const ms = bench(() => query.getLineCount(state), iterations, STABLE_READ_BENCH);
    assertPerf("getLineCount (100,000 unloaded chunks)", ms, 20, iterations);
    expect(query.getLineCount(state)).toBe(100_001);
  });
});

// ---------------------------------------------------------------------------
// 3. Piece table reads — getText
// ---------------------------------------------------------------------------

describe("Piece table reads (getText)", () => {
  it("reads full 100k-line document", () => {
    const state = createInitialState({ content: content_lg });
    const total = state.pieceTable.totalLength;
    let result = "";
    const ms = bench(() => {
      result = getText(state.pieceTable, byteOffset(0), byteOffset(total));
    });
    assertPerf(`getText full doc (${LINES_LG.toLocaleString()} lines)`, ms, 500);
    expect(result).toBe(content_lg);
  });

  it("reads 1 000 × 200-byte slice (random positions)", () => {
    const ITERS = 1_000;
    const SLICE = 200;
    const state = createInitialState({ content: content_lg });
    const total = state.pieceTable.totalLength;
    const rng = makeDeterministicRng(200);
    const ms = bench(
      () => {
        const start = Math.floor(rng() * (total - SLICE));
        getText(state.pieceTable, byteOffset(start), byteOffset(start + SLICE));
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`getText 200-byte slice`, ms, 50, ITERS);

    const probeStart = Math.floor(total / 3);
    const probe = getText(state.pieceTable, byteOffset(probeStart), byteOffset(probeStart + SLICE));
    expect(probe.length).toBe(SLICE);
  });
});

// ---------------------------------------------------------------------------
// 4. Streaming viewport latency
// ---------------------------------------------------------------------------

describe("Streaming viewport latency", () => {
  it("loads a 100-chunk viewport within the local-processing budget", async () => {
    const chunkCount = 10_000;
    const viewportChunkCount = 100;
    const chunkSize = 4_096;
    const store = createDocumentStore({
      chunked: true,
      totalFileSize: chunkCount * chunkSize,
      reconcileMode: "none",
    });
    const chunk = new Uint8Array(chunkSize).fill(97);
    const metadata = Array.from({ length: chunkCount }, (_, chunkIndex) => ({
      chunkIndex,
      byteLength: chunkSize,
      lineCount: 0,
    }));
    const loader = createStreamingDocumentLoader(
      store,
      {
        totalChunkCount: chunkCount,
        loadChunk: async () => chunk,
      },
      metadata,
      {
        prefetchWindowSize: 0,
        chunkManagerConfig: { maxLoadedChunks: viewportChunkCount },
      },
    );

    const start = performance.now();
    await loader.setViewport(0, viewportChunkCount - 1);
    const elapsedMs = performance.now() - start;

    assertPerf("load 100-chunk viewport", elapsedMs, 100);
    expect(store.getSnapshot().pieceTable.chunkMap.size).toBe(viewportChunkCount);
    loader.dispose();
    store.dispose();
  });
});

// ---------------------------------------------------------------------------
// 5. Edits — insert / delete
// ---------------------------------------------------------------------------

describe("Edits via store.dispatch", () => {
  it("1 000 appends (end-of-document inserts)", () => {
    const ITERS = 1_000;
    const store = createDocumentStore({ content: content_md });
    const ms = bench(() => {
      const len = store.getSnapshot().pieceTable.totalLength;
      store.dispatch(DocumentActions.insert(byteOffset(len), "x"));
    }, ITERS);
    assertPerf(`append × ${ITERS}`, ms, 500, ITERS);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(content_md.length + ITERS);
  });

  it("1 000 prepends (beginning inserts)", () => {
    const ITERS = 1_000;
    const store = createDocumentStore({ content: content_md });
    const ms = bench(() => {
      store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
    }, ITERS);
    assertPerf(`prepend × ${ITERS}`, ms, 500, ITERS);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(content_md.length + ITERS);
  });

  it("1 000 inserts at document midpoint", () => {
    const ITERS = 1_000;
    const store = createDocumentStore({ content: content_md });
    const ms = bench(() => {
      const len = store.getSnapshot().pieceTable.totalLength;
      const mid = byteOffset(Math.floor(len / 2));
      store.dispatch(DocumentActions.insert(mid, "x"));
    }, ITERS);
    assertPerf(`midpoint insert × ${ITERS}`, ms, 500, ITERS);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(content_md.length + ITERS);
  });

  it("1 000 random-position single-byte deletes", () => {
    const ITERS = 1_000;
    // Pre-build a large store so deletes can run without exhausting content
    const store = createDocumentStore({ content: content_lg });
    const rng = makeDeterministicRng(400);
    const ms = bench(() => {
      const len = store.getSnapshot().pieceTable.totalLength;
      if (len < 2) return;
      const start = Math.floor(rng() * (len - 1));
      store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(start + 1)));
    }, ITERS);
    assertPerf(`random delete × ${ITERS}`, ms, 500, ITERS);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(content_lg.length - ITERS);
  });

  // Scattered inserts create many pieces. Interior deletes then exercise
  // splitting and joining over a deep tree.
  it("2 000 interior deletes over a heavily fragmented tree", () => {
    const INSERTS = 4_000;
    const DELETES = 2_000;
    const store = createDocumentStore({ content: content_sm, reconcileMode: "none" });
    const rng = makeDeterministicRng(401);

    for (let i = 0; i < INSERTS; i++) {
      const length = store.getSnapshot().pieceTable.totalLength;
      store.dispatch(DocumentActions.insert(byteOffset(Math.floor(rng() * length)), "xy"));
    }

    const ms = bench(() => {
      const length = store.getSnapshot().pieceTable.totalLength;
      if (length < 2) return;
      const start = Math.floor(rng() * (length - 1));
      store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(start + 1)));
    }, DELETES);

    assertPerf(`fragmented delete × ${DELETES}`, ms, 2_000, DELETES);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(
      content_sm.length + INSERTS * 2 - DELETES,
    );
    store.dispose();
  });
});

// ---------------------------------------------------------------------------
// 6. Reconciliation
// ---------------------------------------------------------------------------

describe("Reconciliation", () => {
  it("reconcileNow after 500 inserts on 50k-line document", () => {
    const EDITS = 500;
    const store = createDocumentStore({ content: content_md });

    // Apply edits without reconciling
    for (let i = 0; i < EDITS; i++) {
      const len = store.getSnapshot().pieceTable.totalLength;
      store.dispatch(DocumentActions.insert(byteOffset(len), `line${i}\n`));
    }
    expectPendingRepair(store.getSnapshot().lineIndex, "reconcileNow");

    const ms = bench(() => {
      store.reconcileNow();
    });
    assertPerf(`reconcileNow after ${EDITS} edits`, ms, 100);

    const state = store.getSnapshot();
    expect(state.lineIndex.dirtyRanges.length).toBe(0);
    expect(state.lineIndex.rebuildPending).toBe(false);
  });

  it("rebuildLineIndex from scratch on 100k-line document", () => {
    let result: ReturnType<typeof rebuildLineIndex>;
    const ms = bench(() => {
      result = rebuildLineIndex(content_lg);
    });
    assertPerf(`rebuildLineIndex (${LINES_LG.toLocaleString()} lines)`, ms, 2_000);
    expect(result!.lineCount).toBe(LINES_LG);
  });

  it("setViewport reconciles 500-line window on 900k-line document", () => {
    const ITERS = 20;
    const WINDOW = 500;
    const store = createDocumentStore({ content: content_lg });
    // Touch the document with a structural edit so viewport reconciliation has
    // inserted lines as well as downstream offset changes to repair.
    store.dispatch(DocumentActions.insert(byteOffset(0), "a\nb"));
    expectRepairableWindow(store.getSnapshot().lineIndex, "setViewport");

    const lineCount = store.getSnapshot().lineIndex.lineCount;
    const rng = makeDeterministicRng(500);
    const ms = bench(() => {
      const start = Math.floor(rng() * (lineCount - WINDOW));
      store.setViewport(start, start + WINDOW);
    }, ITERS);
    // The first call dominates the total, so this measures the store path
    // end to end (listener notification, scheduled reconciliation) rather than
    // steady-state repair cost. See the reconcileViewport benchmark below.
    assertPerf(`setViewport cold (${WINDOW} lines) × ${ITERS}`, ms, 250, ITERS);
  });

  it("reconcileViewport repairs a 500-line window on a 900k-line document", () => {
    const ITERS = 100;
    const WINDOW = 500;
    const store = createDocumentStore({ content: content_lg });
    store.dispatch(DocumentActions.insert(byteOffset(0), "a\nb"));

    const dirty = store.getSnapshot().lineIndex;
    const revision = store.getSnapshot().revision;
    expectRepairableWindow(dirty, "reconcileViewport");

    const rng = makeDeterministicRng(500);
    // Reuse the immutable `dirty` state so every iteration repairs the same
    // pending ranges without dispatch overhead. Store dispatches would consume
    // the ranges or collapse them at the cap, leaving no work to measure.
    const ms = bench(
      () => {
        const start = Math.floor(rng() * (dirty.lineCount - WINDOW));
        reconcileViewport(dirty, start, start + WINDOW, revision);
      },
      ITERS,
      STABLE_READ_BENCH,
    );

    assertPerf(`reconcileViewport (${WINDOW} lines)`, ms, 100, ITERS);
    expect(reconcileViewport(dirty, 0, WINDOW, revision)).not.toBe(dirty);
    store.dispose();
  });
});

// ---------------------------------------------------------------------------
// 7. Undo / redo
// ---------------------------------------------------------------------------

describe("Undo / redo", () => {
  it("200 undos then 200 redos on 50k-line document", () => {
    const STEPS = 200;
    const store = createDocumentStore({ content: content_md });
    let insertedBytes = 0;

    // Build undo history
    for (let i = 0; i < STEPS; i++) {
      const len = store.getSnapshot().pieceTable.totalLength;
      const text = `${i}\n`;
      insertedBytes += text.length;
      store.dispatch(DocumentActions.insert(byteOffset(len), text));
    }

    const ms = bench(() => {
      for (let i = 0; i < STEPS; i++) {
        store.dispatch(DocumentActions.undo());
      }
      for (let i = 0; i < STEPS; i++) {
        store.dispatch(DocumentActions.redo());
      }
    });
    assertPerf(`${STEPS} undo + ${STEPS} redo`, ms, 500);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(content_md.length + insertedBytes);
  });
});

// ---------------------------------------------------------------------------
// 8. Scaling ratio (cost-algebra validation)
//
// These tests confirm that cost annotations are not silently wrong by
// measuring the actual growth rate between the 10k-line and 900k-line
// fixtures. An O(log n) operation's time should grow by roughly
// log(900k)/log(10k) ≈ 1.5×, not 90× (the linear ratio).
// A measured ratio > 8× is treated as a regression. The extra slack absorbs
// cache and branch-prediction effects on very different tree sizes while still
// failing anything close to linear growth.
// ---------------------------------------------------------------------------

describe("Scaling ratio (cost-algebra validation)", () => {
  const ITERS = 5_000;
  const SUBLINEAR_RATIO_THRESHOLD = 8;

  it("getLineStartOffset ratio (10k → 900k lines) is sub-linear", () => {
    const state_sm = createInitialState({ content: content_sm });
    const state_lg = createInitialState({ content: content_lg });
    const rng_sm = makeDeterministicRng(1001);
    const rng_lg = makeDeterministicRng(1002);

    const ms_sm = bench(
      () => {
        getLineStartOffset(state_sm.lineIndex.root, Math.floor(rng_sm() * LINES_SM));
      },
      ITERS,
      STABLE_READ_BENCH,
    );

    const ms_lg = bench(
      () => {
        getLineStartOffset(state_lg.lineIndex.root, Math.floor(rng_lg() * LINES_LG));
      },
      ITERS,
      STABLE_READ_BENCH,
    );

    const ratio = ms_sm > 0 ? ms_lg / ms_sm : 1;
    // O(log n): expected ≈ log(900k)/log(10k) ≈ 1.5×. Threshold 8× still rejects O(n).
    console.log(
      `[PERF] scaling ratio ${LINES_LG.toLocaleString()}/${LINES_SM.toLocaleString()} lines: ${ratio.toFixed(2)}×`,
    );
    expect(ratio, "getLineStartOffset must not scale linearly with document size").toBeLessThan(
      SUBLINEAR_RATIO_THRESHOLD,
    );
  });

  it("findLineAtPosition ratio (10k → 900k lines) is sub-linear", () => {
    const state_sm = createInitialState({ content: content_sm });
    const state_lg = createInitialState({ content: content_lg });
    const rng_sm = makeDeterministicRng(1003);
    const rng_lg = makeDeterministicRng(1004);

    const ms_sm = bench(
      () => {
        const pos = byteOffset(Math.floor(rng_sm() * state_sm.pieceTable.totalLength));
        query.findLineAtPosition(state_sm, pos);
      },
      ITERS,
      STABLE_READ_BENCH,
    );

    const ms_lg = bench(
      () => {
        const pos = byteOffset(Math.floor(rng_lg() * state_lg.pieceTable.totalLength));
        query.findLineAtPosition(state_lg, pos);
      },
      ITERS,
      STABLE_READ_BENCH,
    );

    const ratio = ms_sm > 0 ? ms_lg / ms_sm : 1;
    console.log(`[PERF] findLineAtPosition scaling ratio: ${ratio.toFixed(2)}×`);
    expect(ratio, "findLineAtPosition must not scale linearly with document size").toBeLessThan(
      SUBLINEAR_RATIO_THRESHOLD,
    );
  });
});

// ---------------------------------------------------------------------------
// 9. Stress: mixed edit workload
// ---------------------------------------------------------------------------

describe("Mixed edit workload", () => {
  it("1 000 mixed inserts/deletes/queries on 50k-line document", () => {
    const ITERS = 1_000;
    const store = createDocumentStore({ content: content_md });
    const rng = makeDeterministicRng(600);
    let queries = 0;
    let expectedLength = content_md.length;

    const ms = bench(() => {
      const state = store.getSnapshot();
      const len = state.pieceTable.totalLength;
      const op = rng();

      if (op < 0.5) {
        // Insert
        const pos = byteOffset(Math.floor(rng() * len));
        store.dispatch(DocumentActions.insert(pos, "ab"));
        expectedLength += 2;
      } else if (op < 0.85 && len > 2) {
        // Delete
        const start = Math.floor(rng() * (len - 1));
        store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(start + 1)));
        expectedLength -= 1;
      } else {
        // Query
        const lineCount = state.lineIndex.lineCount;
        const line = Math.floor(rng() * lineCount);
        getLineStartOffset(state.lineIndex.root, line);
        queries++;
      }
    }, ITERS);

    assertPerf(`mixed workload × ${ITERS} (${queries} queries)`, ms, 500, ITERS);
    expect(queries).toBeGreaterThan(0);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(expectedLength);
  });
});

// ---------------------------------------------------------------------------
// 10. Multibyte content (kanji + emoji)
//
// Kanji:  3 UTF-8 bytes, 1 UTF-16 code unit  → byteOffset ≠ charOffset
// Emoji:  4 UTF-8 bytes, 2 UTF-16 code units → byteOffset ≠ charOffset,
//                                               charOffset ≠ codePointOffset
// These patterns exercise all three offset spaces simultaneously.
// ---------------------------------------------------------------------------

const LINES_MB = 50_000;
let content_mb: string; // multibyte fixture, built once

// Use a nested beforeAll so Vitest prepares this fixture before its tests.
beforeAll(() => {
  content_mb = generateLargeContent({ lineCount: LINES_MB, pattern: "multibyte", seed: 7 });
});

describe("Multibyte content (kanji + emoji)", () => {
  it(`loads ${LINES_MB.toLocaleString()}-line multibyte document`, () => {
    let state: ReturnType<typeof createInitialState>;
    const ms = bench(() => {
      state = createInitialState({ content: content_mb });
    });
    assertPerf(`createInitialState multibyte (${LINES_MB.toLocaleString()} lines)`, ms, 250);
    expect(state!.lineIndex.lineCount).toBe(LINES_MB);

    // Byte size must exceed JS string length due to multi-byte chars
    expect(state!.pieceTable.totalLength).toBeGreaterThan(content_mb.length);
  });

  it(`getLineStartOffset (byte) × 10 000 on multibyte index`, () => {
    const ITERS = 10_000;
    const state = createInitialState({ content: content_mb });
    const root = state.lineIndex.root;
    const lineCount = state.lineIndex.lineCount;
    const totalBytes = state.pieceTable.totalLength;
    const rng = makeDeterministicRng(700);
    const ms = bench(
      () => {
        const line = Math.floor(rng() * lineCount);
        getLineStartOffset(root, line);
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`getLineStartOffset byte (multibyte)`, ms, 100, ITERS);

    expect(getLineStartOffset(root, 0)).toBe(0);
    const lastStart = getLineStartOffset(root, lineCount - 1);
    expect(lastStart).toBeGreaterThanOrEqual(0);
    expect(lastStart).toBeLessThan(totalBytes);
  });

  it(`getCharStartOffset (UTF-16) × 10 000 on multibyte index`, () => {
    const ITERS = 10_000;
    const state = createInitialState({ content: content_mb });
    const root = state.lineIndex.root;
    const lineCount = state.lineIndex.lineCount;
    const rng = makeDeterministicRng(701);
    const ms = bench(
      () => {
        const line = Math.floor(rng() * lineCount);
        getCharStartOffset(root, line);
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`getCharStartOffset UTF-16 (multibyte)`, ms, 100, ITERS);

    // Check that UTF-16 offsets differ from byte offsets for multibyte content.
    const byteOff = getLineStartOffset(root, LINES_MB - 1);
    const charOff = getCharStartOffset(root, LINES_MB - 1);
    expect(charOff).toBeLessThan(byteOff);

    const probeLine = Math.floor(lineCount / 2);
    const probeLoc = query.findLineAtCharPosition(state, getCharStartOffset(root, probeLine));
    expect(probeLoc?.lineNumber).toBe(probeLine);
  });

  it(`findLineAtCharPosition × 10 000 on multibyte index`, () => {
    const ITERS = 10_000;
    const state = createInitialState({ content: content_mb });
    const totalChars = state.lineIndex.root?.subtreeCharLength ?? 0;
    const rng = makeDeterministicRng(702);
    const ms = bench(
      () => {
        const pos = Math.floor(rng() * totalChars);
        query.findLineAtCharPosition(state, pos);
      },
      ITERS,
      STABLE_READ_BENCH,
    );
    assertPerf(`findLineAtCharPosition (multibyte)`, ms, 100, ITERS);

    expect(totalChars).toBeGreaterThan(0);
    expect(query.findLineAtCharPosition(state, 0)?.lineNumber).toBe(0);
    const nearEnd = query.findLineAtCharPosition(state, Math.max(0, totalChars - 1));
    expect(nearEnd).not.toBeNull();
    expect(nearEnd!.lineNumber).toBeLessThan(LINES_MB);
  });

  it("getText on multibyte document", () => {
    const state = createInitialState({ content: content_mb });
    const total = state.pieceTable.totalLength;
    let result: string;
    const ms = bench(() => {
      result = getText(state.pieceTable, byteOffset(0), byteOffset(total));
    });
    assertPerf(`getText full multibyte doc`, ms, 100);
    expect(result!).toBe(content_mb);
  });

  it("1 000 appends of kanji + emoji strings", () => {
    const ITERS = 1_000;
    // Append tokens containing kanji (3 bytes each) and emoji (4 bytes each).
    const tokens = ["日本語", "😀", "世界", "🚀", "漢字", "🎉"];
    const tokenBytes = tokens.map(utf8ByteLength);
    const store = createDocumentStore({ content: content_mb });
    const initialBytes = store.getSnapshot().pieceTable.totalLength;
    let insertedBytes = 0;
    let t = 0;
    const ms = bench(() => {
      const len = store.getSnapshot().pieceTable.totalLength;
      const tokenIndex = t++ % tokens.length;
      store.dispatch(DocumentActions.insert(byteOffset(len), tokens[tokenIndex]!));
      insertedBytes += tokenBytes[tokenIndex]!;
    }, ITERS);
    assertPerf(`append kanji/emoji × ${ITERS}`, ms, 500, ITERS);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(initialBytes + insertedBytes);
  });

  it("1 000 inserts of kanji + emoji at line boundaries", () => {
    const ITERS = 1_000;
    const tokens = ["日本語\n", "😀\n", "世界\n", "🚀\n"];
    const tokenBytes = tokens.map(utf8ByteLength);
    const store = createDocumentStore({ content: content_mb });
    const initial = store.getSnapshot();
    const initialBytes = initial.pieceTable.totalLength;
    const initialLineCount = initial.lineIndex.lineCount;
    // Reconcile once to get valid byte-boundary line offsets
    const reconciled = store.reconcileNow();
    const lineCount = reconciled.lineIndex.lineCount;
    const rng = makeDeterministicRng(710);
    let inserted = 0;
    let insertedBytes = 0;
    const ms = bench(() => {
      // Read the current state after each insert because offsets shift.
      // Use line 0, which always starts at byte offset 0.
      const targetLine = Math.floor(rng() * Math.min(lineCount, 100));
      // getLineStartOffset on the current lazy state root still returns the
      // stored offset for unmodified lines near the start of the document.
      const off = getLineStartOffset(store.getSnapshot().lineIndex.root, targetLine);
      const tokenIndex = inserted++ % tokens.length;
      store.dispatch(DocumentActions.insert(byteOffset(off), tokens[tokenIndex]!));
      insertedBytes += tokenBytes[tokenIndex]!;
    }, ITERS);
    assertPerf(`insert kanji/emoji at line boundary × ${ITERS}`, ms, 500, ITERS);
    const final = store.getSnapshot();
    expect(final.pieceTable.totalLength).toBe(initialBytes + insertedBytes);
    expect(final.lineIndex.lineCount).toBe(initialLineCount + ITERS);
  });

  it("reconcileNow after 500 multibyte inserts", () => {
    const EDITS = 500;
    const store = createDocumentStore({ content: content_mb });
    const tokens = ["日本語", "😀世界", "漢字🚀", "🎉🌟"];
    const initialLineCount = store.getSnapshot().lineIndex.lineCount;
    for (let i = 0; i < EDITS; i++) {
      const len = store.getSnapshot().pieceTable.totalLength;
      store.dispatch(DocumentActions.insert(byteOffset(len), tokens[i % tokens.length] + "\n"));
    }
    expectPendingRepair(store.getSnapshot().lineIndex, "reconcileNow multibyte");

    const ms = bench(() => {
      store.reconcileNow();
    });
    assertPerf(`reconcileNow after ${EDITS} multibyte edits`, ms, 100);
    const final = store.getSnapshot();
    expect(final.lineIndex.dirtyRanges.length).toBe(0);
    expect(final.lineIndex.rebuildPending).toBe(false);
    expect(final.lineIndex.lineCount).toBe(initialLineCount + EDITS);
  });
});

// ---------------------------------------------------------------------------
// 7. Checkpoint capture and restore
// ---------------------------------------------------------------------------

describe("Checkpoint capture and restore", () => {
  it(`captures and restores a ${LINES_MD.toLocaleString()}-line document`, () => {
    const store = createDocumentStore({ content: content_md });
    const state = store.reconcileNow();

    let checkpoint!: ReturnType<typeof createCheckpoint>;
    const captureMs = bench(() => {
      checkpoint = createCheckpoint(state);
    });
    assertPerf(`createCheckpoint (${LINES_MD.toLocaleString()} lines)`, captureMs, 750);

    let restored!: ReturnType<typeof createDocumentStoreFromCheckpoint>;
    const restoreMs = bench(() => {
      restored = createDocumentStoreFromCheckpoint(checkpoint, { reconcileMode: "none" });
    });
    assertPerf(`restoreCheckpoint (${LINES_MD.toLocaleString()} lines)`, restoreMs, 400);

    expect(restored.getSnapshot().lineIndex.lineCount).toBe(state.lineIndex.lineCount);
    expect(restored.getSnapshot().pieceTable.totalLength).toBe(state.pieceTable.totalLength);
    store.dispose();
    restored.dispose();
  });

  it("encodes a normalized checkpoint at roughly document size", () => {
    const store = createDocumentStore({ content: content_sm });
    const state = store.reconcileNow();
    const documentBytes = state.pieceTable.totalLength;

    let encoded!: string;
    const ms = bench(() => {
      encoded = encodeCheckpoint(state, { mode: "normalized" });
    });
    assertPerf(`encodeCheckpoint normalized (${LINES_SM.toLocaleString()} lines)`, ms, 500);

    // base64 costs 4 bytes per 3, plus the line list and envelope.
    console.log(
      `[PERF] normalized payload: ${(encoded.length / documentBytes).toFixed(2)}× document bytes`,
    );
    expect(encoded.length).toBeLessThan(documentBytes * 3);
    expect(decodeCheckpoint(encoded).pieceTable.totalLength).toBe(documentBytes);
    store.dispose();
  });

  it(`string round-trip of a ${LINES_MD.toLocaleString()}-line document`, () => {
    const store = createDocumentStore({ content: content_md });
    const state = store.reconcileNow();

    let json!: string;
    const ms = bench(
      () => {
        json = encodeCheckpoint(state);
        decodeCheckpoint(json);
      },
      1,
      STABLE_READ_BENCH,
    );

    assertPerf(`encode + decode (${LINES_MD.toLocaleString()} lines)`, ms, 1_000);
    expect(decodeCheckpoint(json).lineIndex.lineCount).toBe(state.lineIndex.lineCount);
    store.dispose();
  });
});

// ---------------------------------------------------------------------------
// 8. Attentions and tables
// ---------------------------------------------------------------------------

describe("Attentions and tables", () => {
  it.each([1_000, 10_000])("200 inserts with %i attentions", (count) => {
    const ITERS = 200;
    const store = createDocumentStore({ content: content_sm });
    const rng = makeDeterministicRng(43);
    const position = () => Math.floor(rng() * (content_sm.length - 50));
    for (let i = 0; i < count; i++) {
      const start = position();
      store.dispatch(DocumentActions.createAttention(byteOffset(start), byteOffset(start + 20)));
    }
    const ms = bench(() => {
      store.dispatch(DocumentActions.insert(byteOffset(position()), "x"));
    }, ITERS);
    assertPerf(`insert × ${ITERS}, ${count} attentions`, ms, 3_000, ITERS);
    expect(store.getSnapshot().attention.attentions.size).toBe(count);
    store.dispose();
  });

  it.each([1, 2_000])("changes the columns of 50 000 rows with %i attentions", (count) => {
    const rows = 50_000;
    const store = createDocumentStore({ content: "aa\u001fbb\n".repeat(rows), table: {} });
    for (let i = 0; i < count; i++) {
      const start = i * 24 + 3;
      store.dispatch(DocumentActions.createAttention(byteOffset(start), byteOffset(start + 2)));
    }
    const insertMs = bench(() => store.table.insertColumn(1, { value: "N" }));
    assertPerf(`insert a column, ${count} attentions`, insertMs, 1_500);
    const undoMs = bench(() => void store.dispatch(DocumentActions.undo()));
    assertPerf(`undo it, ${count} attentions`, undoMs, 1_500);
    const cells = Array.from({ length: rows }, () => ["x"]);
    const pasteMs = bench(() => store.table.pasteCells(0, 0, cells));
    assertPerf(`paste ${rows} cells, ${count} attentions`, pasteMs, 2_000);
    store.dispose();
  });

  it("inserts 5 000 rows one at a time", () => {
    const rows = 50_000;
    const store = createDocumentStore({ content: "a\u001fb\n".repeat(rows), table: {} });
    const rng = makeDeterministicRng(7);
    const ms = bench(() => {
      for (let i = 0; i < 5_000; i++) store.table.insertRow(randomInt(rng, 0, rows - 1), ["x"]);
    });
    assertPerf("insert × 5000 at scattered rows", ms, 7_500, 5_000);
    expect(query.getRowCount(store.getSnapshot()).resident).toBe(rows + 5_000);
    store.dispose();
  });

  it("changes rows and columns of a table with 1 000 columns", () => {
    const [rows, columns] = [500, 1_000];
    const store = createDocumentStore({
      content: `${"cell\u001f".repeat(columns - 1)}cell\n`.repeat(rows),
      table: {},
    });
    store.table.insertColumn(0);
    const changes = [
      () => store.table.deleteRow(0, rows),
      () => store.table.deleteColumn(1, columns / 2),
    ];
    for (const [i, change] of changes.entries()) {
      const ms = bench(() => {
        change();
        store.dispatch(DocumentActions.undo());
      });
      assertPerf(`${i === 0 ? "delete all rows" : "delete 500 columns"} and undo`, ms, 1_000, 1);
    }
    expect(query.getColumnCount(store.getSnapshot())).toBe(columns + 1);
    store.dispose();
  });

  it("reads mixed table history events after a wide paste", () => {
    const width = 2_000;
    const store = createDocumentStoreWithEvents({
      content: "a\u001f".repeat(width) + "b\n",
      table: {},
      reconcileMode: "none",
    });
    withTransaction(
      store,
      () => {
        store.table.pasteCells(0, 0, [Array<string>(width).fill("xx")]);
        store.dispatch(DocumentActions.insert(byteOffset(3 * width), "x"));
      },
      { groupHistory: true },
    );
    let count = 0;
    store.addEventListener("table-change", (event) => {
      count += event.changes.length;
    });
    const ms = bench(() => {
      store.dispatch(DocumentActions.undo());
      store.dispatch(DocumentActions.redo());
    });
    expect(count).toBe(2 * (width + 1));
    assertPerf("mixed table history events after a wide paste", ms, 1_000);
    store.dispose();
  });

  it("takes remote text with a long history", () => {
    const rows = 2_000;
    const store = createDocumentStore({ content: "a\u001fb\n".repeat(rows), table: {} });
    for (let i = 0; i < 100; i++) {
      store.table.pasteCells(
        0,
        0,
        Array.from({ length: rows }, () => [String(i)]),
      );
    }
    const ITERS = 500;
    const ms = bench(() => {
      const change = { type: "insert", start: byteOffset(0), text: "x" } as const;
      store.dispatch(DocumentActions.applyRemote([change]));
    }, ITERS);
    assertPerf("remote insert after 100 pastes", ms, 1_000, ITERS);
    expect(getUndoCount(store.getSnapshot())).toBe(100);
    store.dispose();
  });

  it("tells listeners which of 12 000 rows were deleted", () => {
    const rows = 12_000;
    const store = createDocumentStoreWithEvents({
      content: "a\u001fb\n".repeat(rows),
      table: {},
    });
    let ranges = 0;
    store.addEventListener("content-change", ({ affectedRanges }) => {
      ranges = affectedRanges.length;
    });
    const odd = Array.from({ length: rows / 2 }, (_, i) => ({
      first: [0, 2 * i + 1] as const,
      count: 1,
    }));
    const ms = bench(() => {
      store.dispatch(
        DocumentActions.applyTableChanges([{ type: "row-delete", id: "odd", rows: odd }]),
      );
    });
    assertPerf("delete every other row, with a listener", ms, 1_500);
    expect(ranges).toBe(rows / 2);
    store.dispose();
  });

  it.each([
    ["rows of the file, with 1 000 attentions", 1_000, false],
    ["rows of one insert", 0, true],
  ] as const)("deletes every other one of 32 000 %s", (name, count, inserted) => {
    const rows = 32_000;
    const store = createDocumentStore({
      content: "a\u001fb\n".repeat(inserted ? 1 : rows),
      table: {},
    });
    if (inserted) {
      const cells = Array.from({ length: rows }, () => ["x"]);
      store.table.insertRows(0, cells, { side: "after" });
    }
    for (let i = 0; i < count; i++) {
      const start = i * 128;
      store.dispatch(DocumentActions.createAttention(byteOffset(start), byteOffset(start + 3)));
    }
    const [source] = query.getRowRef(store.getSnapshot(), 1)!;
    const ranges = Array.from({ length: rows / 2 }, (_, i) => ({
      first: [source, 2 * i] as unknown as RowRef,
      count: 1,
    }));
    const before = query.getRowCount(store.getSnapshot()).resident;
    const change = { type: "row-delete", id: "odd", rows: ranges } as const;
    const ms = bench(() => void store.dispatch(DocumentActions.applyTableChanges([change])));
    assertPerf(`delete scattered ${name}`, ms, 3_000);
    expect(query.getRowCount(store.getSnapshot()).resident).toBe(before - rows / 2);
    const undoMs = bench(() => void store.dispatch(DocumentActions.undo()));
    assertPerf("undo it", undoMs, 3_000);
    expect(query.getRowCount(store.getSnapshot()).resident).toBe(before);
    store.dispose();
  });

  it("exports 4 000 chunks before any of them is loaded", async () => {
    const chunks = 4_000;
    const store = createDocumentStore({ chunked: true, table: {}, totalFileSize: 4 * chunks });
    const metadata = Array.from({ length: chunks }, (_, chunkIndex) => ({
      chunkIndex,
      byteLength: 4,
      lineCount: 1,
    }));
    store.dispatch(DocumentActions.declareChunkMetadata(metadata, 2));
    const data = utf8Encoder.encode("a\u001fb\n");
    const restored = createDocumentStoreFromCheckpoint(createCheckpoint(store.getEagerSnapshot()), {
      table: {},
    });
    for (const [name, { getSnapshot }] of Object.entries({ declared: store, restored })) {
      let length = 0;
      const start = performance.now();
      for await (const piece of exportTable(getSnapshot(), "csv", { loadChunk: () => data })) {
        length += piece.length;
      }
      assertPerf(`export of ${chunks} chunks, ${name}`, performance.now() - start, 2_000);
      expect(length).toBe(4 * chunks);
    }
  });

  it("pastes into 6 000 rows between deleted ones, and edits each in one group", () => {
    const rows = 12_000;
    const store = createDocumentStore({ content: "a\u001fb\n".repeat(rows), table: {} });
    const every = (rest: number) =>
      Array.from({ length: rows / 2 }, (_, i) => ({
        first: [0, 2 * i + rest] as const,
        count: 1,
      }));
    store.table.setCell(1, 0, "edited");
    const deleteMs = bench(() => {
      store.dispatch(
        DocumentActions.applyTableChanges([{ type: "row-delete", id: "odd", rows: every(1) }]),
      );
    });
    assertPerf("delete every other row", deleteMs, 1_500);
    const pasteMs = bench(() => {
      store.table.pasteCells(
        0,
        0,
        Array.from({ length: rows / 2 }, () => ["x"]),
      );
    });
    assertPerf("paste between deleted rows", pasteMs, 1_000);
    const groupMs = bench(() => {
      withTransaction(
        store,
        () => {
          for (let row = 0; row < rows / 2; row++) store.table.setCell(row, 1, "y");
        },
        { groupHistory: true },
      );
    });
    assertPerf("set cells one by one in a group", groupMs, 2_000);
    expect(query.getCellText(store.getSnapshot(), rows / 2 - 1, 1)).toBe("y");
    store.dispose();
  });
});
