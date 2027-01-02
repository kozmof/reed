/**
 * Logic tests for the Reed document store.
 * Unit tests for reducer, state factories, action creators, and invariants.
 */

import { getValue } from "../core/piece-table.js";
import { planFixedChunks } from "../core/chunk-layout.js";
import { describe, it, expect, vi } from "vitest";
import {
  pstackSize,
  pstackPeek,
  pstackEmpty,
  pstackPush,
  pstackPop,
  pstackTrimToSize,
  pstackToArray,
} from "../../types/state.js";
import type { DocumentStoreConfig, HistorySelectionState } from "../../types/state.js";
import { documentReducer } from "./reducer.js";
import {
  createInitialState,
  createEmptyPieceTableState,
  createPieceTableState,
  createEmptyLineIndexState,
  createLineIndexState,
  createInitialSelectionState,
  createInitialHistoryState,
  createInitialMetadata,
  createPieceNode,
  createLineIndexNode,
  withState,
  withPieceNode,
  withLineIndexNode,
} from "./../core/state.js";
import { DocumentActions, serializeAction, deserializeAction } from "./actions.js";
import {
  isTextEditAction,
  isHistoryAction,
  isDocumentAction,
  validateAction,
} from "../../types/actions.js";
import type { DocumentAction } from "../../types/actions.js";
import { createDocumentStore, isDocumentStore } from "./store.js";
import {
  assertEagerOffsets,
  getLineCountFromIndex,
  getLineRangePrecise,
} from "./../core/line-index.js";
import { byteOffset, byteLength, type ByteOffset } from "../../types/branded.js";
import type { PieceNode } from "../../types/state.js";

function expectValidPieceTree(root: PieceNode | null): void {
  function visit(node: PieceNode | null): number {
    if (node === null) return 1;
    if (node.color === "red") {
      expect(node.left?.color).not.toBe("red");
      expect(node.right?.color).not.toBe("red");
    }
    const leftBlackHeight = visit(node.left);
    const rightBlackHeight = visit(node.right);
    expect(leftBlackHeight).toBe(rightBlackHeight);
    return leftBlackHeight + (node.color === "black" ? 1 : 0);
  }

  if (root !== null) expect(root.color).toBe("black");
  visit(root);
}

function getPieceIDs(root: PieceNode | null): string[] {
  if (root === null) return [];
  return [...getPieceIDs(root.left), root.id, ...getPieceIDs(root.right)];
}

// =============================================================================
// State Factory Tests
// =============================================================================

describe("State Factories", () => {
  describe("createInitialState", () => {
    it("should create state with default config", () => {
      const state = createInitialState();

      expect(state.revision).toBe(0);
      expect(state.pieceTable.totalLength).toBe(0);
      expect(state.lineIndex.lineCount).toBe(1);
      expect(state.selection.ranges.length).toBe(1);
      expect(pstackSize(state.history.undoStack)).toBe(0);
      expect(pstackSize(state.history.redoStack)).toBe(0);
      expect(state.metadata.isDirty).toBe(false);
    });

    it("should create state with initial content", () => {
      const state = createInitialState({ content: "Hello" });

      expect(state.pieceTable.totalLength).toBe(5);
      expect(state.pieceTable.originalBuffer.length).toBe(5);
    });

    it("should create state with custom history limit", () => {
      const state = createInitialState({ historyLimit: 100 });

      expect(state.history.limit).toBe(100);
    });

    it("should expose the supported UTF-8 encoding", () => {
      const state = createInitialState({ encoding: "utf-8" });

      expect(state.metadata.encoding).toBe("utf-8");
    });

    it("should reject unsupported encodings at runtime", () => {
      expect(() => createInitialState({ encoding: "utf-16" as unknown as "utf-8" })).toThrow(
        "encoding must be 'utf-8'",
      );
    });

    it("should create state with custom line ending", () => {
      const state = createInitialState({ lineEnding: "crlf" });

      expect(state.metadata.lineEnding).toBe("crlf");
    });

    it("should return frozen state", () => {
      const state = createInitialState();

      expect(Object.isFrozen(state)).toBe(true);
      expect(Object.isFrozen(state.pieceTable)).toBe(true);
      expect(Object.isFrozen(state.selection)).toBe(true);
      expect(Object.isFrozen(state.history)).toBe(true);
      expect(Object.isFrozen(state.metadata)).toBe(true);
    });

    it("should reject conflicting scheduler and reconcileMode config", () => {
      const scheduler = {
        schedule() {},
        cancel() {},
        runNow() {},
        get isRunning() {
          return false;
        },
      };

      expect(() =>
        createInitialState({
          scheduler,
          reconcileMode: "sync",
        } as unknown as DocumentStoreConfig),
      ).toThrow("cannot include both 'scheduler' and 'reconcileMode'");
    });
  });

  describe("document store configuration", () => {
    it("treats explicit undefined from JavaScript callers like an omitted option", () => {
      const options = {
        historyLimit: undefined,
        undoGroupTimeout: undefined,
        historyEvictionPolicy: undefined,
        maxDirtyRanges: undefined,
        totalFileSize: undefined,
      };
      for (const content of [undefined, "a\nb"]) {
        const doc = createDocumentStore({ ...options, content } as object);
        const state = doc.getSnapshot();
        expect(getValue(state.pieceTable)).toBe(content ?? "");
        expect(state.lineIndex.maxDirtyRanges).toBe(32);
        expect(state.history).toMatchObject({
          limit: 1000,
          coalesceTimeout: 0,
          evictionPolicy: "pin-bounded",
        });
        doc.dispose();
      }
    });

    it("throws for chunkSize, which 7.0.0 removed", () => {
      for (const chunkSize of [0, 64]) {
        expect(() => createInitialState({ chunkSize } as object)).toThrow("pass chunked: true");
      }
      expect(() => createInitialState({ chunkSize: undefined } as object)).not.toThrow();
    });

    it("throws for negative totalFileSize", () => {
      expect(() => createInitialState({ totalFileSize: -1 })).toThrow(
        "totalFileSize must be a non-negative safe integer",
      );
    });

    it("throws for fractional or unsafe totalFileSize", () => {
      expect(() => createInitialState({ totalFileSize: 4.5 })).toThrow(
        "totalFileSize must be a non-negative safe integer",
      );
      expect(() => createInitialState({ totalFileSize: Number.MAX_SAFE_INTEGER + 1 })).toThrow(
        "totalFileSize must be a non-negative safe integer",
      );
    });

    it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
      "throws for historyLimit %s",
      (historyLimit) => {
        expect(() => createInitialState({ historyLimit })).toThrow(
          "historyLimit must be a non-negative safe integer",
        );
      },
    );

    it.each([0, -1, 1.5, Infinity])("throws for historyMaxBytes %s", (historyMaxBytes) => {
      expect(() => createInitialState({ historyMaxBytes })).toThrow(
        "historyMaxBytes must be a positive safe integer",
      );
    });

    it("throws for negative undoGroupTimeout", () => {
      expect(() => createInitialState({ undoGroupTimeout: -1 })).toThrow(
        "undoGroupTimeout must be a non-negative number",
      );
    });

    it.each([0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
      "throws for maxDirtyRanges %s",
      (maxDirtyRanges) => {
        expect(() => createInitialState({ maxDirtyRanges })).toThrow(
          "maxDirtyRanges must be a positive safe integer",
        );
      },
    );

    it("throws for an invalid lineEnding", () => {
      // JavaScript consumers can bypass the type and pass an unknown value, which
      // would otherwise cause an opaque TypeError once normalization runs.
      expect(() => createInitialState({ lineEnding: "windows" as unknown as "lf" })).toThrow(
        "lineEnding must be one of 'lf', 'crlf', or 'cr'",
      );
    });

    it("throws for an invalid reconcileMode", () => {
      expect(() =>
        createInitialState({
          reconcileMode: "later" as unknown as "idle",
        }),
      ).toThrow("reconcileMode must be one of 'idle', 'sync', or 'none'");
    });

    it.each([null, undefined, { schedule() {} }, () => {}])(
      "rejects an invalid scheduler factory result at construction (%s)",
      (result) => {
        const scheduler = () => result;
        expect(() =>
          createDocumentStore({
            scheduler: scheduler as unknown as NonNullable<DocumentStoreConfig["scheduler"]>,
          }),
        ).toThrow(/scheduler/i);
      },
    );

    it("throws for an invalid scheduler object", () => {
      expect(() =>
        createInitialState({
          scheduler: { schedule() {} } as unknown as NonNullable<DocumentStoreConfig["scheduler"]>,
        }),
      ).toThrow("scheduler must be a factory function or an object");
    });

    it("throws for non-string content and non-boolean normalization config", () => {
      expect(() => createInitialState({ content: 42 as unknown as string })).toThrow(
        "content must be a string",
      );
      expect(() =>
        createInitialState({
          normalizeInsertedLineEndings: "yes" as unknown as boolean,
        }),
      ).toThrow("normalizeInsertedLineEndings must be a boolean");
    });

    it("accepts each valid lineEnding", () => {
      for (const lineEnding of ["lf", "crlf", "cr"] as const) {
        expect(() => createInitialState({ lineEnding })).not.toThrow();
      }
    });
  });

  describe("pstackToArray", () => {
    it("returns an empty array for an empty stack", () => {
      expect(pstackToArray(pstackEmpty())).toEqual([]);
    });

    it("returns items in FIFO order (bottom to top)", () => {
      const s = pstackPush(pstackPush(pstackPush(pstackEmpty<number>(), 1), 2), 3);
      expect(pstackToArray(s)).toEqual([1, 2, 3]);
    });

    it("round-trips through pstackToArray for a single-element stack", () => {
      const s = pstackPush(pstackEmpty<string>(), "hello");
      expect(pstackToArray(s)).toEqual(["hello"]);
    });

    it("keeps a large bounded stack balanced and preserves newest entries", () => {
      let stack = pstackEmpty<number>();
      for (let i = 0; i < 10_000; i++) stack = pstackPush(stack, i);

      const trimmed = pstackTrimToSize(stack, 1_000);
      expect(trimmed?.height).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(1_001)));
      expect(pstackToArray(trimmed)).toEqual(
        Array.from({ length: 1_000 }, (_, index) => 9_000 + index),
      );

      const [newest, rest] = pstackPop(trimmed!);
      expect(newest).toBe(9_999);
      expect(pstackSize(rest)).toBe(999);
    });
  });

  describe("createEmptyPieceTableState", () => {
    it("should create empty piece table", () => {
      const pieceTable = createEmptyPieceTableState();

      expect(pieceTable.root).toBeNull();
      expect(pieceTable.originalBuffer.length).toBe(0);
      expect(pieceTable.addBuffer.length).toBe(0);
      expect(pieceTable.totalLength).toBe(0);
    });

    it("should be frozen", () => {
      const pieceTable = createEmptyPieceTableState();
      expect(Object.isFrozen(pieceTable)).toBe(true);
    });
  });

  describe("createPieceTableState", () => {
    it("should create piece table from content", () => {
      const pieceTable = createPieceTableState("Hello World");

      expect(pieceTable.totalLength).toBe(11);
      expect(pieceTable.originalBuffer.length).toBe(11);
      expect(pieceTable.root).not.toBeNull();
    });

    it("should return empty state for empty content", () => {
      const pieceTable = createPieceTableState("");

      expect(pieceTable.totalLength).toBe(0);
      expect(pieceTable.root).toBeNull();
    });

    it("should keep add buffer capacity private", () => {
      const pieceTable = createPieceTableState("Hi");

      expect(pieceTable.addBuffer.bytes.length).toBe(0);
      expect(pieceTable.addBuffer.length).toBe(0);
    });
  });

  describe("createPieceNode", () => {
    it("should create node with default values", () => {
      const node = createPieceNode("original", byteOffset(0), byteLength(10));

      expect(node.bufferType).toBe("original");
      expect(node.start).toBe(0);
      expect(node.length).toBe(10);
      expect(node.color).toBe("black");
      expect(node.left).toBeNull();
      expect(node.right).toBeNull();
      expect(node.subtreeLength).toBe(10);
    });

    it("should calculate subtreeLength with children", () => {
      const left = createPieceNode("original", byteOffset(0), byteLength(5));
      const right = createPieceNode("add", byteOffset(0), byteLength(3));
      const parent = createPieceNode(
        "original",
        byteOffset(5),
        byteLength(10),
        "black",
        left,
        right,
      );

      expect(parent.subtreeLength).toBe(18); // 5 + 10 + 3
    });

    it("should support red color", () => {
      const node = createPieceNode("add", byteOffset(0), byteLength(5), "red");
      expect(node.color).toBe("red");
    });
  });

  describe("createEmptyLineIndexState", () => {
    it("should create state with 1 line count", () => {
      const lineIndex = createEmptyLineIndexState();

      expect(lineIndex.root).not.toBeNull();
      expect(lineIndex.root!.lineLength).toBe(0);
      expect(lineIndex.lineCount).toBe(1);
    });
  });

  describe("createLineIndexState", () => {
    it("should count lines correctly", () => {
      const lineIndex = createLineIndexState("Line 1\nLine 2\nLine 3");

      expect(lineIndex.lineCount).toBe(3);
      expect(lineIndex.root).not.toBeNull();
    });

    it("should handle CRLF line endings", () => {
      const lineIndex = createLineIndexState("Line 1\r\nLine 2\r\nLine 3");

      expect(lineIndex.lineCount).toBe(3);
    });

    it("should handle CR only line endings", () => {
      const lineIndex = createLineIndexState("Line 1\rLine 2\rLine 3");

      expect(lineIndex.lineCount).toBe(3);
    });

    it("should handle content without trailing newline", () => {
      const lineIndex = createLineIndexState("Single line");

      expect(lineIndex.lineCount).toBe(1);
    });
  });

  describe("createLineIndexNode", () => {
    it("should create node with metadata", () => {
      const node = createLineIndexNode(0, 10);

      expect(node.documentOffset).toBe(0);
      expect(node.lineLength).toBe(10);
      expect(node.subtreeLineCount).toBe(1);
      expect(node.subtreeByteLength).toBe(10);
    });

    it("should aggregate subtree metadata", () => {
      const left = createLineIndexNode(0, 5);
      const right = createLineIndexNode(15, 8);
      const parent = createLineIndexNode(5, 10, "black", left, right);

      expect(parent.subtreeLineCount).toBe(3);
      expect(parent.subtreeByteLength).toBe(23); // 5 + 10 + 8
    });
  });

  describe("createInitialSelectionState", () => {
    it("should create cursor at position 0", () => {
      const selection = createInitialSelectionState();

      expect(selection.ranges.length).toBe(1);
      expect(selection.ranges[0].anchor).toBe(0);
      expect(selection.ranges[0].head).toBe(0);
      expect(selection.primaryIndex).toBe(0);
    });
  });

  describe("createInitialHistoryState", () => {
    it("should create empty stacks with limit", () => {
      const history = createInitialHistoryState(500);

      expect(pstackSize(history.undoStack)).toBe(0);
      expect(pstackSize(history.redoStack)).toBe(0);
      expect(history.limit).toBe(500);
    });

    it("should use default limit of 1000", () => {
      const history = createInitialHistoryState();
      expect(history.limit).toBe(1000);
    });
  });

  describe("createInitialMetadata", () => {
    it("should create metadata with defaults", () => {
      const metadata = createInitialMetadata();

      expect(metadata.filePath).toBeUndefined();
      expect(metadata.encoding).toBe("utf-8");
      expect(metadata.lineEnding).toBe("lf");
      expect(metadata.isDirty).toBe(false);
      expect(metadata.lastSaved).toBeUndefined();
    });
  });

  describe("withState", () => {
    it("should create new state with changes", () => {
      const state = createInitialState();
      const newState = withState(state, { revision: 1 });

      expect(newState.revision).toBe(1);
      expect(newState).not.toBe(state);
    });

    it("should preserve unchanged properties", () => {
      const state = createInitialState();
      const newState = withState(state, { revision: 1 });

      expect(newState.pieceTable).toBe(state.pieceTable);
      expect(newState.selection).toBe(state.selection);
      expect(newState.history).toBe(state.history);
    });

    it("should return frozen state", () => {
      const state = createInitialState();
      const newState = withState(state, { revision: 1 });

      expect(Object.isFrozen(newState)).toBe(true);
    });
  });

  describe("withPieceNode", () => {
    it("should recalculate subtreeLength on child change", () => {
      const node = createPieceNode("original", byteOffset(0), byteLength(10));
      const newLeft = createPieceNode("add", byteOffset(0), byteLength(5));
      const newNode = withPieceNode(node, { left: newLeft });

      expect(newNode.subtreeLength).toBe(15); // 10 + 5
    });
  });

  describe("withLineIndexNode", () => {
    it("should recalculate subtree metadata on child change", () => {
      const node = createLineIndexNode(0, 10);
      const newLeft = createLineIndexNode(0, 5);
      const newNode = withLineIndexNode(node, { left: newLeft });

      expect(newNode.subtreeLineCount).toBe(2);
      expect(newNode.subtreeByteLength).toBe(15);
    });
  });
});

// =============================================================================
// Reducer Tests
// =============================================================================

describe("Document Reducer", () => {
  describe("INSERT action", () => {
    it("should increase total length", () => {
      const state = createInitialState();
      const newState = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));

      expect(newState.pieceTable.totalLength).toBe(5);
    });

    it("should increment revision", () => {
      const state = createInitialState();
      const newState = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hi"));

      expect(newState.revision).toBe(1);
    });

    it("should mark document as dirty", () => {
      const state = createInitialState();
      const newState = documentReducer(state, DocumentActions.insert(byteOffset(0), "A"));

      expect(newState.metadata.isDirty).toBe(true);
    });

    it("should push to history", () => {
      const state = createInitialState();
      const newState = documentReducer(state, DocumentActions.insert(byteOffset(0), "Test"));

      expect(pstackSize(newState.history.undoStack)).toBe(1);
      expect(pstackPeek(newState.history.undoStack)!.changes[0]!.type).toBe("insert");
    });

    it("should update line count for newlines", () => {
      const state = createInitialState();
      const newState = documentReducer(state, DocumentActions.insert(byteOffset(0), "A\nB\nC"));

      expect(newState.lineIndex.lineCount).toBe(3);
    });

    it("should grow add buffer when needed", () => {
      const state = createInitialState();
      const longText = "x".repeat(2000);
      const newState = documentReducer(state, DocumentActions.insert(byteOffset(0), longText));

      expect(newState.pieceTable.addBuffer.length).toBeGreaterThanOrEqual(2000);
    });

    it("is deterministic for the same state and timestamp-less action", () => {
      const state = createInitialState({ content: "abc" });
      const action = Object.freeze({ type: "INSERT" as const, start: byteOffset(1), text: "X" });
      const now = vi.spyOn(Date, "now");

      now.mockReturnValue(100);
      const first = documentReducer(state, action);
      now.mockReturnValue(200);
      const second = documentReducer(state, action);
      now.mockRestore();

      expect(getPieceIDs(first.pieceTable.root)).toEqual(getPieceIDs(second.pieceTable.root));
      expect(first.pieceTable.nextPieceID).toBe(second.pieceTable.nextPieceID);
      expect(pstackPeek(first.history.undoStack)?.timestamp).toBe(state.revision);
      expect(pstackPeek(second.history.undoStack)?.timestamp).toBe(state.revision);
    });

    it("should clamp inline edit selection to pre-edit document bounds", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.insert(byteOffset(5), "!", [
          { anchor: byteOffset(99), head: byteOffset(2) },
        ]),
      );

      const entry = pstackPeek(newState.history.undoStack)!;
      expect((entry.selectionBefore as HistorySelectionState).ranges[0].anchor).toBe(5);
      expect((entry.selectionBefore as HistorySelectionState).ranges[0].head).toBe(2);
    });

    it("rejects a forged empty inline selection before changing state", () => {
      const state = createInitialState({ content: "Hello" });
      const forgedAction = {
        type: "INSERT",
        start: byteOffset(5),
        text: "!",
        selection: [],
      } as unknown as DocumentAction;

      expect(() => documentReducer(state, forgedAction)).toThrow(
        new TypeError("Edit selection ranges must be non-empty"),
      );
      expect(state.pieceTable.totalLength).toBe(5);
      expect(state.selection.ranges).toHaveLength(1);
    });
  });

  describe("DELETE action", () => {
    it("should decrease total length", () => {
      const state = createInitialState({ content: "Hello World" });
      const newState = documentReducer(state, DocumentActions.delete(byteOffset(0), byteOffset(5)));

      expect(newState.pieceTable.totalLength).toBe(6);
    });

    it("should do nothing for zero-length delete", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(state, DocumentActions.delete(byteOffset(2), byteOffset(2)));

      expect(newState).toBe(state);
    });

    it("should do nothing for negative range", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(state, DocumentActions.delete(byteOffset(5), byteOffset(3)));

      expect(newState).toBe(state);
    });

    it("should not go below zero length", () => {
      const state = createInitialState({ content: "Hi" });
      const newState = documentReducer(
        state,
        DocumentActions.delete(byteOffset(0), byteOffset(100)),
      );

      expect(newState.pieceTable.totalLength).toBe(0);
    });
  });

  describe("REPLACE action", () => {
    it("should replace text range", () => {
      const state = createInitialState({ content: "Hello World" });
      const newState = documentReducer(
        state,
        DocumentActions.replace(byteOffset(6), byteOffset(11), "Universe"),
      );

      // Original: 11, Delete 5, Add 8 = 14
      expect(newState.pieceTable.totalLength).toBe(14);
    });

    it("should work as insert when range is empty", () => {
      const state = createInitialState({ content: "AB" });
      const newState = documentReducer(
        state,
        DocumentActions.replace(byteOffset(1), byteOffset(1), "X"),
      );

      expect(newState.pieceTable.totalLength).toBe(3);
    });
  });

  describe("SET_SELECTION action", () => {
    it("should update selection ranges", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.setSelection([{ anchor: byteOffset(1), head: byteOffset(4) }]),
      );

      expect(newState.selection.ranges[0].anchor).toBe(1);
      expect(newState.selection.ranges[0].head).toBe(4);
    });

    it("should clamp selection ranges to document bounds", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.setSelection([{ anchor: byteOffset(999), head: byteOffset(3) }]),
      );

      expect(newState.selection.ranges[0].anchor).toBe(5);
      expect(newState.selection.ranges[0].head).toBe(3);
    });

    it("should increment revision", () => {
      const state = createInitialState({ content: "hello" });
      const newState = documentReducer(
        state,
        DocumentActions.setSelection([{ anchor: byteOffset(0), head: byteOffset(3) }]),
      );

      expect(newState.revision).toBe(1);
      expect(newState.selectionRevision).toBe(1);
    });

    it("returns the same state for the current selection", () => {
      const state = createInitialState();
      const newState = documentReducer(
        state,
        DocumentActions.setSelection([{ anchor: byteOffset(0), head: byteOffset(0) }]),
      );

      expect(newState).toBe(state);
    });

    it("should not mark dirty", () => {
      const state = createInitialState();
      const newState = documentReducer(
        state,
        DocumentActions.setSelection([{ anchor: byteOffset(0), head: byteOffset(0) }]),
      );

      expect(newState.metadata.isDirty).toBe(false);
    });
  });

  describe("UNDO action", () => {
    it("should revert insert", () => {
      let state = createInitialState();
      state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
      expect(state.pieceTable.totalLength).toBe(5);

      state = documentReducer(state, DocumentActions.undo());
      expect(state.pieceTable.totalLength).toBe(0);
    });

    it("should move entry from undo to redo stack", () => {
      let state = createInitialState();
      state = documentReducer(state, DocumentActions.insert(byteOffset(0), "A"));
      expect(pstackSize(state.history.undoStack)).toBe(1);
      expect(pstackSize(state.history.redoStack)).toBe(0);

      state = documentReducer(state, DocumentActions.undo());
      expect(pstackSize(state.history.undoStack)).toBe(0);
      expect(pstackSize(state.history.redoStack)).toBe(1);
    });

    it("should return same state when nothing to undo", () => {
      const state = createInitialState();
      const newState = documentReducer(state, DocumentActions.undo());

      expect(newState).toBe(state);
    });
  });

  describe("REDO action", () => {
    it("should reapply undone action", () => {
      let state = createInitialState();
      state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
      state = documentReducer(state, DocumentActions.undo());
      expect(state.pieceTable.totalLength).toBe(0);

      state = documentReducer(state, DocumentActions.redo());
      expect(state.pieceTable.totalLength).toBe(5);
    });

    it("should return same state when nothing to redo", () => {
      const state = createInitialState();
      const newState = documentReducer(state, DocumentActions.redo());

      expect(newState).toBe(state);
    });
  });

  describe("Undo/Redo line index correctness (P3 fix)", () => {
    it("should update line count after undoing an insert with newlines", () => {
      let state = createInitialState();
      state = documentReducer(
        state,
        DocumentActions.insert(byteOffset(0), "Line 1\nLine 2\nLine 3"),
      );
      expect(getLineCountFromIndex(state.lineIndex)).toBe(3);

      state = documentReducer(state, DocumentActions.undo());
      expect(state.pieceTable.totalLength).toBe(0);
      expect(getLineCountFromIndex(state.lineIndex)).toBe(1);
    });

    it("keeps lazy queries exact and reconciles cached offsets after undo and redo", () => {
      let state = createInitialState({ content: "one\ntwo\nthree" });
      state = documentReducer(state, DocumentActions.insert(byteOffset(1), "X"));

      state = documentReducer(state, DocumentActions.undo());
      expect(state.lineIndex.rebuildPending).toBe(true);
      expect(getLineRangePrecise(state.lineIndex, 2)?.start).toBe(state.pieceTable.totalLength - 5);
      expect(() =>
        assertEagerOffsets(reconcileFull(state.lineIndex, state.revision), 10),
      ).not.toThrow();

      state = documentReducer(state, DocumentActions.redo());
      expect(state.lineIndex.rebuildPending).toBe(true);
      expect(getLineRangePrecise(state.lineIndex, 2)?.start).toBe(state.pieceTable.totalLength - 5);
      expect(() =>
        assertEagerOffsets(reconcileFull(state.lineIndex, state.revision), 10),
      ).not.toThrow();
    });

    it("should update line count after redoing an insert with newlines", () => {
      let state = createInitialState();
      state = documentReducer(state, DocumentActions.insert(byteOffset(0), "A\nB\nC\nD"));
      expect(getLineCountFromIndex(state.lineIndex)).toBe(4);

      state = documentReducer(state, DocumentActions.undo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(1);

      state = documentReducer(state, DocumentActions.redo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(4);
    });

    it("should update line count after undoing a delete that removed newlines", () => {
      let state = createInitialState({ content: "Line 1\nLine 2\nLine 3" });
      expect(getLineCountFromIndex(state.lineIndex)).toBe(3);

      // Delete "Line 2\n" (bytes 7-14)
      state = documentReducer(state, DocumentActions.delete(byteOffset(7), byteOffset(14)));
      expect(getLineCountFromIndex(state.lineIndex)).toBe(2);

      state = documentReducer(state, DocumentActions.undo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(3);
    });

    it("should update line count after undoing a replace that changed line structure", () => {
      let state = createInitialState({ content: "Hello World" });
      expect(getLineCountFromIndex(state.lineIndex)).toBe(1);

      // Replace "World" (bytes 6-11) with "A\nB\nC"
      state = documentReducer(
        state,
        DocumentActions.replace(byteOffset(6), byteOffset(11), "A\nB\nC"),
      );
      expect(getLineCountFromIndex(state.lineIndex)).toBe(3);

      state = documentReducer(state, DocumentActions.undo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(1);
    });

    it("should maintain correct line count through multiple undo/redo cycles", () => {
      let state = createInitialState();
      state = documentReducer(state, DocumentActions.insert(byteOffset(0), "A\nB"));
      expect(getLineCountFromIndex(state.lineIndex)).toBe(2);

      state = documentReducer(state, DocumentActions.insert(byteOffset(3), "\nC\nD"));
      expect(getLineCountFromIndex(state.lineIndex)).toBe(4);

      // Undo second insert
      state = documentReducer(state, DocumentActions.undo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(2);

      // Undo first insert
      state = documentReducer(state, DocumentActions.undo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(1);

      // Redo first insert
      state = documentReducer(state, DocumentActions.redo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(2);

      // Redo second insert
      state = documentReducer(state, DocumentActions.redo());
      expect(getLineCountFromIndex(state.lineIndex)).toBe(4);
    });
  });

  describe("APPLY_REMOTE action", () => {
    it("should apply remote insert", () => {
      const state = createInitialState();
      const newState = documentReducer(
        state,
        DocumentActions.applyRemote([{ type: "insert", start: byteOffset(0), text: "Remote" }]),
      );

      expect(newState.pieceTable.totalLength).toBe(6);
    });

    it("should apply remote delete", () => {
      const state = createInitialState({ content: "Hello World" });
      const newState = documentReducer(
        state,
        DocumentActions.applyRemote([
          { type: "delete", start: byteOffset(5), length: byteLength(6) },
        ]),
      );

      expect(newState.pieceTable.totalLength).toBe(5);
    });

    it("should not push to history", () => {
      const state = createInitialState();
      const newState = documentReducer(
        state,
        DocumentActions.applyRemote([{ type: "insert", start: byteOffset(0), text: "A" }]),
      );

      expect(pstackSize(newState.history.undoStack)).toBe(0);
    });

    it("should mark state as dirty after remote content changes", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.applyRemote([{ type: "insert", start: byteOffset(5), text: "!" }]),
      );

      expect(newState.metadata.isDirty).toBe(true);
    });

    it("should return the same state for no-op remote payloads", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.applyRemote([
          { type: "insert", start: byteOffset(5), text: "" },
          { type: "delete", start: byteOffset(0), length: byteLength(0) },
        ]),
      );

      expect(newState).toBe(state);
    });

    it("should return the same state for remote deletes outside document bounds", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.applyRemote([
          { type: "delete", start: byteOffset(99), length: byteLength(5) },
        ]),
      );

      expect(newState).toBe(state);
    });

    it("should use clamped positions for remote insert content and line index updates", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.applyRemote([{ type: "insert", start: byteOffset(99), text: "\nWorld" }]),
      );

      expect(
        getText(newState.pieceTable, byteOffset(0), byteOffset(newState.pieceTable.totalLength)),
      ).toBe("Hello\nWorld");
      expect(getLineCountFromIndex(newState.lineIndex)).toBe(2);
    });
  });

  describe("Structural sharing", () => {
    it("should preserve unchanged subtrees", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(
        state,
        DocumentActions.setSelection([{ anchor: byteOffset(1), head: byteOffset(1) }]),
      );

      // pieceTable should be same reference (unchanged)
      expect(newState.pieceTable).toBe(state.pieceTable);
      // lineIndex should be same reference (unchanged)
      expect(newState.lineIndex).toBe(state.lineIndex);
      // history should be same reference (SET_SELECTION doesn't affect history)
      expect(newState.history).toBe(state.history);
    });

    it("should only update affected parts", () => {
      const state = createInitialState({ content: "Hello" });
      const newState = documentReducer(state, DocumentActions.insert(byteOffset(5), "!"));

      // Selection should be same reference if not changed
      expect(newState.selection).toBe(state.selection);
    });
  });

  describe("History limit enforcement", () => {
    it("should trim undo stack when exceeding limit", () => {
      let state = createInitialState({ historyLimit: 3 });

      // Add 5 entries
      for (let i = 0; i < 5; i++) {
        state = documentReducer(state, DocumentActions.insert(byteOffset(i), String(i)));
      }

      // Should only keep last 3
      expect(pstackSize(state.history.undoStack)).toBe(3);
    });
  });
});

// =============================================================================
// Action Creator Tests
// =============================================================================

describe("Action Creators", () => {
  describe("DocumentActions", () => {
    it("should create INSERT action", () => {
      const action = DocumentActions.insert(byteOffset(5), "Hello");

      expect(action.type).toBe("INSERT");
      expect(action.start).toBe(5);
      expect(action.text).toBe("Hello");
    });

    it("should create DELETE action", () => {
      const action = DocumentActions.delete(byteOffset(0), byteOffset(10));

      expect(action.type).toBe("DELETE");
      expect(action.start).toBe(0);
      expect(action.end).toBe(10);
    });

    it("should create REPLACE action", () => {
      const action = DocumentActions.replace(byteOffset(5), byteOffset(10), "New");

      expect(action.type).toBe("REPLACE");
      expect(action.start).toBe(5);
      expect(action.end).toBe(10);
      expect(action.text).toBe("New");
    });

    it("should create SET_SELECTION action", () => {
      const ranges = [{ anchor: byteOffset(0), head: byteOffset(5) }] as const;
      const action = DocumentActions.setSelection(ranges);

      expect(action.type).toBe("SET_SELECTION");
      expect(action.ranges).toEqual(ranges);
      expect(action.ranges).not.toBe(ranges);
    });

    it("should create UNDO action", () => {
      const action = DocumentActions.undo();
      expect(action.type).toBe("UNDO");
    });

    it("should create REDO action", () => {
      const action = DocumentActions.redo();
      expect(action.type).toBe("REDO");
    });

    it("should create APPLY_REMOTE action", () => {
      const changes = [{ type: "insert" as const, start: byteOffset(0), text: "Hi" }];
      const action = DocumentActions.applyRemote(changes);

      expect(action.type).toBe("APPLY_REMOTE");
      expect(action.changes).toEqual(changes);
      expect(action.changes).not.toBe(changes);
    });

    it("should create LOAD_CHUNK action", () => {
      const data = new Uint8Array([1, 2, 3]);
      const action = DocumentActions.loadChunk(0, data);

      expect(action.type).toBe("LOAD_CHUNK");
      expect(action.chunkIndex).toBe(0);
      expect(Array.from(action.data)).toEqual(Array.from(data));
      expect(action.data).not.toBe(data);
    });

    it("should create EVICT_CHUNK action", () => {
      const action = DocumentActions.evictChunk(5);

      expect(action.type).toBe("EVICT_CHUNK");
      expect(action.chunkIndex).toBe(5);
    });
  });

  describe("serializeAction / deserializeAction", () => {
    it("should round-trip INSERT action", () => {
      const action = DocumentActions.insert(byteOffset(10), "Hello");
      const json = serializeAction(action);
      const restored = deserializeAction(json);

      expect(restored).toEqual(action);
    });

    it("should round-trip DELETE action", () => {
      const action = DocumentActions.delete(byteOffset(5), byteOffset(15));
      const json = serializeAction(action);
      const restored = deserializeAction(json);

      expect(restored).toEqual(action);
    });

    it("should round-trip LOAD_CHUNK action with Uint8Array", () => {
      const data = new Uint8Array([65, 66, 67, 68]); // ABCD
      const action = DocumentActions.loadChunk(3, data);
      const json = serializeAction(action);
      const restored = deserializeAction(json);

      expect(restored.type).toBe("LOAD_CHUNK");
      expect((restored as typeof action).chunkIndex).toBe(3);
      expect((restored as typeof action).data).toBeInstanceOf(Uint8Array);
      expect(Array.from((restored as typeof action).data)).toEqual([65, 66, 67, 68]);
    });

    it("should produce valid JSON", () => {
      const action = DocumentActions.replace(byteOffset(0), byteOffset(5), "Test");
      const json = serializeAction(action);

      expect(() => JSON.parse(json)).not.toThrow();
    });
  });
});

// =============================================================================
// Type Guard Tests
// =============================================================================

describe("Type Guards", () => {
  describe("isTextEditAction", () => {
    it("should return true for INSERT", () => {
      expect(isTextEditAction(DocumentActions.insert(byteOffset(0), "a"))).toBe(true);
    });

    it("should return true for DELETE", () => {
      expect(isTextEditAction(DocumentActions.delete(byteOffset(0), byteOffset(1)))).toBe(true);
    });

    it("should return true for REPLACE", () => {
      expect(isTextEditAction(DocumentActions.replace(byteOffset(0), byteOffset(1), "x"))).toBe(
        true,
      );
    });

    it("should return false for UNDO", () => {
      expect(isTextEditAction(DocumentActions.undo())).toBe(false);
    });
  });

  describe("isHistoryAction", () => {
    it("should return true for UNDO", () => {
      expect(isHistoryAction(DocumentActions.undo())).toBe(true);
    });

    it("should return true for REDO", () => {
      expect(isHistoryAction(DocumentActions.redo())).toBe(true);
    });

    it("should return false for INSERT", () => {
      expect(isHistoryAction(DocumentActions.insert(byteOffset(0), "a"))).toBe(false);
    });
  });

  describe("isDocumentAction", () => {
    it("should validate INSERT action", () => {
      expect(isDocumentAction({ type: "INSERT", start: 0, text: "a" })).toBe(true);
      expect(isDocumentAction({ type: "INSERT", start: "x", text: "a" })).toBe(false);
      expect(isDocumentAction({ type: "INSERT", start: 0 })).toBe(false);
    });

    it("should validate DELETE action", () => {
      expect(isDocumentAction({ type: "DELETE", start: 0, end: 5 })).toBe(true);
      expect(isDocumentAction({ type: "DELETE", start: 0 })).toBe(false);
    });

    it("should validate REPLACE action", () => {
      expect(isDocumentAction({ type: "REPLACE", start: 0, end: 5, text: "x" })).toBe(true);
      expect(isDocumentAction({ type: "REPLACE", start: 0, end: 5 })).toBe(false);
    });

    it("should validate SET_SELECTION action", () => {
      expect(isDocumentAction({ type: "SET_SELECTION", ranges: [{ anchor: 0, head: 1 }] })).toBe(
        true,
      );
      expect(isDocumentAction({ type: "SET_SELECTION", ranges: [] })).toBe(false);
      expect(isDocumentAction({ type: "SET_SELECTION" })).toBe(false);
    });

    it("should validate simple actions", () => {
      expect(isDocumentAction({ type: "UNDO" })).toBe(true);
      expect(isDocumentAction({ type: "REDO" })).toBe(true);
      expect(isDocumentAction({ type: "HISTORY_CLEAR" })).toBe(true);
    });

    it("should validate APPLY_REMOTE action", () => {
      expect(isDocumentAction({ type: "APPLY_REMOTE", changes: [] })).toBe(true);
      expect(isDocumentAction({ type: "APPLY_REMOTE" })).toBe(false);
    });

    it("should validate LOAD_CHUNK action", () => {
      expect(
        isDocumentAction({
          type: "LOAD_CHUNK",
          chunkIndex: 0,
          data: new Uint8Array(0),
        }),
      ).toBe(true);
      expect(isDocumentAction({ type: "LOAD_CHUNK", chunkIndex: 0 })).toBe(false);
    });

    it("should validate EVICT_CHUNK action", () => {
      expect(isDocumentAction({ type: "EVICT_CHUNK", chunkIndex: 0 })).toBe(true);
      expect(isDocumentAction({ type: "EVICT_CHUNK" })).toBe(false);
    });

    it("should reject invalid values", () => {
      expect(isDocumentAction(null)).toBe(false);
      expect(isDocumentAction(undefined)).toBe(false);
      expect(isDocumentAction("string")).toBe(false);
      expect(isDocumentAction(123)).toBe(false);
      expect(isDocumentAction({})).toBe(false);
      expect(isDocumentAction({ type: "INVALID" })).toBe(false);
    });
  });

  describe("validateAction", () => {
    it("should accept out-of-bounds integer edits that the reducer clamps", () => {
      expect(validateAction({ type: "INSERT", start: -10, text: "x" }, 5)).toEqual({
        valid: true,
        errors: [],
      });
      expect(validateAction({ type: "DELETE", start: -2, end: 99 }, 5)).toEqual({
        valid: true,
        errors: [],
      });
      expect(validateAction({ type: "REPLACE", start: 50, end: 75, text: "x" }, 5)).toEqual({
        valid: true,
        errors: [],
      });
    });

    it("should reject non-integral and non-finite edit positions", () => {
      expect(validateAction({ type: "INSERT", start: 1.5, text: "x" }).valid).toBe(false);
      expect(validateAction({ type: "DELETE", start: Number.NaN, end: 2 }).valid).toBe(false);
      expect(validateAction({ type: "REPLACE", start: 0, end: Infinity, text: "x" }).valid).toBe(
        false,
      );
    });

    it("should reject malformed selection ranges", () => {
      expect(validateAction({ type: "SET_SELECTION", ranges: [] }).valid).toBe(false);
      expect(
        validateAction({ type: "SET_SELECTION", ranges: [{ anchor: 0.5, head: 1 }] }).valid,
      ).toBe(false);
      expect(validateAction({ type: "INSERT", start: 0, text: "x", selection: [] }).valid).toBe(
        false,
      );
    });

    it("should check the placement keys of selection ranges", () => {
      const select = (range: Record<string, unknown>) =>
        validateAction({ type: "SET_SELECTION", ranges: [{ anchor: 0, head: 1, ...range }] }).valid;
      expect(select({ anchorAfterChunk: -1, headAfterChunk: 3 })).toBe(true);
      expect(select({ anchorAfterChunk: undefined })).toBe(true);
      expect(select({ anchorAfterChunk: "3" })).toBe(false);
      expect(select({ headAfterChunk: 1.5 })).toBe(false);
      expect(select({ headAfterChunk: -2 })).toBe(false);
      expect(select({ anchorAfterChunk: Number.NaN })).toBe(false);
      expect(
        validateAction({
          type: "INSERT",
          start: 0,
          text: "x",
          selection: [{ anchor: 0, head: 0, headAfterChunk: null }],
        }).valid,
      ).toBe(false);
    });

    it("should reject malformed remote changes and chunk metadata", () => {
      expect(
        validateAction({
          type: "APPLY_REMOTE",
          changes: [{ type: "delete", start: 0, length: 1.5 }],
        }).valid,
      ).toBe(false);
      expect(
        validateAction({ type: "LOAD_CHUNK", chunkIndex: -1, data: new Uint8Array() }).valid,
      ).toBe(false);
      expect(
        validateAction({
          type: "DECLARE_CHUNK_METADATA",
          metadata: [{ chunkIndex: 0, byteLength: 10, lineCount: Number.NaN }],
        }).valid,
      ).toBe(false);
    });

    it("should still reject inverted edit ranges", () => {
      const result = validateAction({ type: "DELETE", start: 5, end: 3 });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain("DELETE start (5) cannot be greater than end (3)");
    });

    it("should reject DELETE with invalid timestamp", () => {
      const result = validateAction({ type: "DELETE", start: 0, end: 5, timestamp: NaN });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("timestamp"))).toBe(true);
    });

    it("should reject DELETE with empty selection array", () => {
      const result = validateAction({ type: "DELETE", start: 0, end: 5, selection: [] });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("selection"))).toBe(true);
    });

    it("should reject INSERT with invalid timestamp", () => {
      const result = validateAction({ type: "INSERT", start: 0, text: "x", timestamp: NaN });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("timestamp"))).toBe(true);
    });

    it("should reject when documentLength is not a non-negative integer", () => {
      const result = validateAction({ type: "INSERT", start: 0, text: "x" }, 1.5);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("documentLength"))).toBe(true);
    });

    it("should reject REPLACE with non-integer start", () => {
      const result = validateAction({ type: "REPLACE", start: 1.5, end: 5, text: "x" });
      expect(result.valid).toBe(false);
      expect(
        result.errors.some((e) => e.includes('REPLACE action requires an integer "start"')),
      ).toBe(true);
    });

    it("should reject REPLACE with inverted range", () => {
      const result = validateAction({ type: "REPLACE", start: 10, end: 5, text: "x" });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("cannot be greater than end"))).toBe(true);
    });

    it("should reject REPLACE with invalid timestamp", () => {
      const result = validateAction({
        type: "REPLACE",
        start: 0,
        end: 5,
        text: "x",
        timestamp: NaN,
      });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("timestamp"))).toBe(true);
    });

    it("should reject REPLACE with empty selection array", () => {
      const result = validateAction({
        type: "REPLACE",
        start: 0,
        end: 5,
        text: "x",
        selection: [],
      });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("selection"))).toBe(true);
    });

    it("should reject APPLY_REMOTE insert change when text is not a string", () => {
      const result = validateAction({
        type: "APPLY_REMOTE",
        changes: [{ type: "insert", start: 0, text: 42 }],
      });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("text must be a string"))).toBe(true);
    });

    it("should reject APPLY_REMOTE when a change is null (non-object)", () => {
      const result = validateAction({
        type: "APPLY_REMOTE",
        changes: [null],
      });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("must be an object"))).toBe(true);
    });

    it("should reject APPLY_REMOTE when a change has unknown type", () => {
      const result = validateAction({
        type: "APPLY_REMOTE",
        changes: [{ type: "update", start: 0 }],
      });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("type must be"))).toBe(true);
    });

    it("should reject APPLY_REMOTE when change.start is not a non-negative integer", () => {
      const result = validateAction({
        type: "APPLY_REMOTE",
        changes: [{ type: "insert", start: -1, text: "A" }],
      });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("start must be a non-negative integer"))).toBe(
        true,
      );
    });

    it("should reject DECLARE_CHUNK_METADATA when metadata is not an array", () => {
      const result = validateAction({
        type: "DECLARE_CHUNK_METADATA",
        metadata: "not-an-array",
      });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("metadata"))).toBe(true);
    });
  });

  it("should cancel pending maintenance on dispose", () => {
    let cancelCount = 0;
    const store = createDocumentStore({
      scheduler: {
        schedule() {},
        cancel() {
          cancelCount++;
        },
        runNow() {},
        get isRunning() {
          return false;
        },
      },
    });

    store.dispose();

    expect(cancelCount).toBe(1);
  });

  it("closes a nested history group on disposal without notifying or undoing edits", () => {
    const store = createDocumentStore({ reconcileMode: "none" });
    const listener = vi.fn();
    store.subscribe(listener);
    store.beginTransaction();
    store.beginTransaction({ groupHistory: true });
    store.dispatch(DocumentActions.insert(byteOffset(0), "saved"));
    store.dispose();
    expect(store.isInTransaction()).toBe(false);
    expect(store.getSnapshot().history.group).toBeUndefined();
    expect(getValue(store.getSnapshot().pieceTable)).toBe("saved");
    expect(listener).not.toHaveBeenCalled();
  });

  it.skipIf(!globalThis.gc)("releases nested transaction snapshots on disposal", async () => {
    const store = createDocumentStore({ reconcileMode: "none", historyLimit: 0 });
    const begin = () => {
      store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
      const saved = new WeakRef(store.getSnapshot());
      store.beginTransaction();
      return saved;
    };
    const saved = [begin(), begin()];
    store.dispatch(DocumentActions.insert(byteOffset(0), "y"));
    const current = store.getSnapshot();
    store.dispose();
    // WeakRef keeps its target alive until the current task finishes.
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      globalThis.gc!();
      if (saved.every((ref) => ref.deref() === undefined)) break;
    }
    expect(saved.every((ref) => ref.deref() === undefined)).toBe(true);
    expect(store.getSnapshot()).toBe(current);
    expect(store.isInTransaction()).toBe(false);
  });

  it("should ignore mutation and scheduling APIs after dispose", async () => {
    let scheduleCount = 0;
    const store = createDocumentStore({
      content: "Hello",
      scheduler: {
        schedule() {
          scheduleCount++;
        },
        cancel() {},
        runNow() {},
        get isRunning() {
          return false;
        },
      },
    });
    const snapshot = store.getSnapshot();

    store.dispose();
    const afterDispatch = store.dispatch(DocumentActions.insert(byteOffset(5), "!"));
    store.scheduleReconciliation();
    store.setViewport(0, 1);
    store.beginTransaction();
    store.commitTransaction();
    store.rollbackTransaction();

    expect(afterDispatch).toBe(snapshot);
    expect(store.getSnapshot()).toBe(snapshot);
    expect(store.getSnapshot().pieceTable.totalLength).toBe(5);
    expect(scheduleCount).toBe(0);
    await expect(store.whenReconciled()).rejects.toThrow("DocumentStore has been disposed");
  });

  it("should release subscribers and reject new subscriptions after dispose", () => {
    const store = createDocumentStore({ content: "Hello" });
    const existingListener = vi.fn();
    const lateListener = vi.fn();
    store.subscribe(existingListener);

    store.dispose();
    store.subscribe(lateListener);
    store.emergencyReset();

    expect(existingListener).not.toHaveBeenCalled();
    expect(lateListener).not.toHaveBeenCalled();
  });

  it("rejects an unknown action without changing the store", () => {
    const store = createDocumentStore({ content: "Hello" });
    const snapshot = store.getSnapshot();
    const listener = vi.fn();
    store.subscribe(listener);
    const invalidAction = { type: "BOGUS" } as unknown as Parameters<typeof store.dispatch>[0];

    expect(() => store.dispatch(invalidAction)).toThrow(TypeError);
    expect(store.getSnapshot()).toBe(snapshot);
    expect(listener).not.toHaveBeenCalled();

    store.dispose();
  });

  describe("isDocumentStore", () => {
    it("should return true for valid store", () => {
      const store = createDocumentStore();
      expect(isDocumentStore(store)).toBe(true);
    });

    it("should return false for invalid values", () => {
      expect(isDocumentStore(null)).toBe(false);
      expect(isDocumentStore(undefined)).toBe(false);
      expect(isDocumentStore({})).toBe(false);
      expect(isDocumentStore({ subscribe: () => {} })).toBe(false);
    });
  });
});

// =============================================================================
// Sync reconciliation re-entrancy
// =============================================================================

describe("sync reconciliation re-entrancy", () => {
  it("drains line-index work a listener dispatches while reconciliation is running", () => {
    const store = createDocumentStore({ reconcileMode: "sync" });

    // In sync mode the first dispatch notifies (call #1) and then runs
    // reconciliation, whose setState triggers notification #2 while the scheduler
    // is running. A dispatch from that notification schedules follow-up work
    // that the scheduler must drain.
    let notifyCount = 0;
    store.subscribe(() => {
      notifyCount += 1;
      if (notifyCount === 2) {
        store.dispatch(DocumentActions.insert(byteOffset(0), "x\ny\nz\n"));
      }
    });

    store.dispatch(DocumentActions.insert(byteOffset(0), "a\nb\nc\n"));

    // Both edits are reconciled: nothing is left pending once dispatch returns.
    expect(store.getSnapshot().lineIndex.rebuildPending).toBe(false);
  });
});

// =============================================================================
// Immutability Tests
// =============================================================================

describe("Immutability", () => {
  it("should not allow direct state mutation", () => {
    const state = createInitialState();

    expect(() => {
      (state as { revision: number }).revision = 999;
    }).toThrow();
  });

  it("should not allow metadata mutation", () => {
    const state = createInitialState();

    expect(() => {
      (state.metadata as { isDirty: boolean }).isDirty = true;
    }).toThrow();
  });

  it("should not allow selection mutation", () => {
    const state = createInitialState();

    expect(() => {
      (state.selection.ranges as unknown as { anchor: ByteOffset; head: ByteOffset }[]).push({
        anchor: byteOffset(5),
        head: byteOffset(5),
      });
    }).toThrow();
  });

  it("should not allow history stack mutation", () => {
    const state = createInitialState();

    expect(() => {
      (state.history.undoStack as unknown as unknown[]).push({});
    }).toThrow();
  });

  it("should not allow piece-table collection mutation", () => {
    const state = createInitialState({ chunked: true });

    expect(() => {
      (state.pieceTable.loadedChunks as unknown as Set<number>).add(1);
    }).toThrow();

    expect(() => {
      (state.pieceTable.chunkMetadata as unknown as Map<number, unknown>).set(0, {});
    }).toThrow();

    expect(() => {
      (state.lineIndex.unloadedLineCountsByChunk as unknown as Map<number, number>).set(0, 1);
    }).toThrow();
  });

  it("should not allow byte-buffer mutation through snapshots", () => {
    const state = createInitialState({ content: "Hello" });

    expect(() => {
      (state.pieceTable.originalBuffer as Uint8Array)[0] = 0x58;
    }).toThrow();

    expect(() => {
      // @ts-expect-error Snapshot subarrays reject writes at compile time and runtime.
      state.pieceTable.originalBuffer.subarray(0, 1)[0] = 0x58;
    }).toThrow();

    expect(() => {
      (state.pieceTable.addBuffer.bytes as Uint8Array)[0] = 0x58;
    }).toThrow();
  });

  it("should not expose later add-buffer writes through old snapshots", () => {
    const store = createDocumentStore();

    store.dispatch(DocumentActions.insert(byteOffset(0), "ab"));
    store.dispatch(DocumentActions.insert(byteOffset(2), "c"));
    const snapshot = store.getSnapshot();

    store.dispatch(DocumentActions.insert(byteOffset(3), "d"));

    expect(snapshot.pieceTable.addBuffer.length).toBe(3);
    expect(snapshot.pieceTable.addBuffer.bytes.length).toBe(3);
    expect(snapshot.pieceTable.addBuffer.bytes[3]).toBeUndefined();
  });

  it("should defensively copy chunk bytes before storing them in state", () => {
    const bytes = new Uint8Array([0x41, 0x42, 0x43]);
    const state0 = createInitialState({ chunked: true, totalFileSize: 3 });
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));

    bytes[0] = 0x58;

    expect(state1.pieceTable.chunkMap.get(0)![0]).toBe(0x41);
    expect(() => {
      (state1.pieceTable.chunkMap.get(0)! as Uint8Array)[0] = 0x58;
    }).toThrow();
  });
});

// =============================================================================
// Store getSnapshot Identity Tests
// =============================================================================

describe("Store getSnapshot Identity", () => {
  it("should return same reference when state unchanged", () => {
    const store = createDocumentStore();

    const snapshot1 = store.getSnapshot();
    const snapshot2 = store.getSnapshot();

    expect(snapshot1).toBe(snapshot2);
  });

  it("should return different reference after state change", () => {
    const store = createDocumentStore();

    const snapshot1 = store.getSnapshot();
    store.dispatch(DocumentActions.insert(byteOffset(0), "A"));
    const snapshot2 = store.getSnapshot();

    expect(snapshot1).not.toBe(snapshot2);
  });

  it("should return same reference for no-op actions", () => {
    const store = createDocumentStore();

    const snapshot1 = store.getSnapshot();
    store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(0))); // No-op
    const snapshot2 = store.getSnapshot();

    expect(snapshot1).toBe(snapshot2);
  });

  it("getServerSnapshot should return same as getSnapshot", () => {
    const store = createDocumentStore({ content: "Test" });

    expect(store.getServerSnapshot!()).toBe(store.getSnapshot());
  });
});

// =============================================================================
// Chunk Loading Tests (Phase 3)
// =============================================================================

import { textEncoder } from "../core/encoding.js";
import { getText } from "../core/piece-table.js";
import { reconcileFull } from "../core/line-index.js";

describe("LOAD_CHUNK", () => {
  it("is a no-op when the store is not in chunked mode", () => {
    const state = createInitialState({ content: "hello" });
    const next = documentReducer(state, DocumentActions.loadChunk(0, textEncoder.encode("world")));
    expect(next).toBe(state);
  });

  it("accepts out-of-order chunk loads (random-access support)", () => {
    const state = createInitialState({ chunked: true });
    // Accept chunk 1 as the first load even though chunk 0 is not loaded yet.
    const bytes = textEncoder.encode("hello");
    const next = documentReducer(state, DocumentActions.loadChunk(1, bytes));
    expect(next).not.toBe(state);
    expect(next.pieceTable.chunkMap.has(1)).toBe(true);
    expect(next.pieceTable.totalLength).toBe(bytes.length);
    // nextExpectedChunk advances to max(0, 1+1) = 2
    expect(next.pieceTable.nextExpectedChunk).toBe(2);
  });

  it("is a no-op for a duplicate load of the same chunk", () => {
    const state0 = createInitialState({ chunked: true });
    const state1 = documentReducer(
      state0,
      DocumentActions.loadChunk(0, textEncoder.encode("hello")),
    );
    // Loading chunk 0 again should be rejected
    const state2 = documentReducer(
      state1,
      DocumentActions.loadChunk(0, textEncoder.encode("hello")),
    );
    expect(state2).toBe(state1);
  });

  it("is a no-op when data is empty", () => {
    const state = createInitialState({ chunked: true });
    const next = documentReducer(state, DocumentActions.loadChunk(0, new Uint8Array(0)));
    expect(next).toBe(state);
  });

  it("increases totalLength by the chunk byte length", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("Hello\nWorld\n");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    expect(state1.pieceTable.totalLength).toBe(bytes.length);
  });

  it("makes chunk content readable via getText", () => {
    const state0 = createInitialState({ chunked: true });
    const content = "Hello\nWorld\n";
    const bytes = textEncoder.encode(content);
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const read = getText(state1.pieceTable, byteOffset(0), byteOffset(bytes.length));
    expect(read).toBe(content);
  });

  it("advances nextExpectedChunk after a successful load", () => {
    const state0 = createInitialState({ chunked: true });
    const state1 = documentReducer(
      state0,
      DocumentActions.loadChunk(0, textEncoder.encode("chunk0")),
    );
    expect(state1.pieceTable.nextExpectedChunk).toBe(1);
  });

  it("loads a batch atomically and advances revision by the number loaded", () => {
    const state0 = createInitialState({ chunked: true });
    const state1 = documentReducer(
      state0,
      DocumentActions.loadChunks([
        { chunkIndex: 0, data: textEncoder.encode("aaaaaaaa") },
        { chunkIndex: 1, data: textEncoder.encode("bbbbbbbb") },
      ]),
    );

    expect(state1.revision).toBe(state0.revision + 2);
    expect(state1.pieceTable.chunkMap.size).toBe(2);
    expect(getText(state1.pieceTable, byteOffset(0), byteOffset(16))).toBe("aaaaaaaabbbbbbbb");
  });

  it("rejects an entire batch when one chunk violates geometry", () => {
    let state = createInitialState({ chunked: true, totalFileSize: 16 });
    state = documentReducer(state, DocumentActions.declareChunkMetadata(planFixedChunks(16, 8)));
    const next = documentReducer(
      state,
      DocumentActions.loadChunks([
        { chunkIndex: 0, data: textEncoder.encode("aaaaaaaa") },
        { chunkIndex: 1, data: textEncoder.encode("too-long!") },
      ]),
    );
    expect(next).toBe(state);
  });

  it("loads two sequential chunks and concatenates their content", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes0 = textEncoder.encode("Hello\n");
    const bytes1 = textEncoder.encode("World\n");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes0));
    const state2 = documentReducer(state1, DocumentActions.loadChunk(1, bytes1));

    expect(state2.pieceTable.totalLength).toBe(bytes0.length + bytes1.length);
    const read = getText(
      state2.pieceTable,
      byteOffset(0),
      byteOffset(state2.pieceTable.totalLength),
    );
    expect(read).toBe("Hello\nWorld\n");
  });

  it("keeps UTF-16 line metrics correct when UTF-8 sequences span chunks", () => {
    const bytes = textEncoder.encode("🎉");
    const state0 = createInitialState({ chunked: true });
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes.slice(0, 2)));
    const state2 = documentReducer(state1, DocumentActions.loadChunk(1, bytes.slice(2)));

    expect(getText(state2.pieceTable, byteOffset(0), byteOffset(bytes.length))).toBe("🎉");
    expect(state2.lineIndex.root?.subtreeCharLength).toBe("🎉".length);
    expect(state2.lineIndex.rebuildPending).toBe(false);

    const state3 = documentReducer(state2, DocumentActions.evictChunk(1));
    expect(state3.lineIndex.root?.subtreeCharLength).toBe(
      new TextDecoder().decode(bytes.slice(0, 2)).length,
    );

    const state4 = documentReducer(state3, DocumentActions.loadChunk(1, bytes.slice(2)));
    expect(state4.lineIndex.root?.subtreeCharLength).toBe("🎉".length);
  });

  it("updates the line index with the new chunk lines", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("line1\nline2\nline3\n");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    // After reconciliation, line count should include the new lines (4: 3 + trailing empty)
    const eager = reconcileFull(state1.lineIndex, state1.revision);
    expect(eager.lineCount).toBeGreaterThanOrEqual(3);
  });

  it("bumps the revision on a successful load", () => {
    const state0 = createInitialState({ chunked: true });
    const state1 = documentReducer(
      state0,
      DocumentActions.loadChunk(0, textEncoder.encode("data")),
    );
    expect(state1.revision).toBe(state0.revision + 1);
  });
});

describe("EVICT_CHUNK", () => {
  it("is a no-op when the chunk is not loaded", () => {
    const state0 = createInitialState({ chunked: true });
    const next = documentReducer(state0, DocumentActions.evictChunk(0));
    expect(next).toBe(state0);
  });

  it("decreases totalLength after eviction", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("Hello World");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const state2 = documentReducer(state1, DocumentActions.evictChunk(0));
    expect(state2.pieceTable.totalLength).toBe(0);
  });

  it("removes chunk from chunkMap after eviction", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("Hello World");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const state2 = documentReducer(state1, DocumentActions.evictChunk(0));
    expect(state2.pieceTable.chunkMap.has(0)).toBe(false);
  });

  it("makes evicted content unreadable (tree empty after clean eviction)", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("Hello World");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const state2 = documentReducer(state1, DocumentActions.evictChunk(0));
    expect(state2.pieceTable.root).toBeNull();
  });

  it("is blocked when user edits exist in the chunk range", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("Hello World");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    // Insert a user edit within the loaded chunk
    const state2 = documentReducer(state1, DocumentActions.insert(byteOffset(0), "EDIT"));
    // Eviction should be blocked
    const state3 = documentReducer(state2, DocumentActions.evictChunk(0));
    expect(state3).toBe(state2);
  });

  it("is blocked when bytes have been deleted from the chunk with no add pieces remaining", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("abcdef");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const state2 = documentReducer(state1, DocumentActions.delete(byteOffset(2), byteOffset(4)));

    const state3 = documentReducer(state2, DocumentActions.evictChunk(0));

    expect(state3).toBe(state2);
    expect(state3.pieceTable.chunkMap.has(0)).toBe(true);
  });

  it("bumps the revision on a successful eviction", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("data");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const state2 = documentReducer(state1, DocumentActions.evictChunk(0));
    expect(state2.revision).toBe(state1.revision + 1);
  });

  it("evicting chunk 0 then loading chunk 0 again is allowed (re-load of evicted chunk)", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes = textEncoder.encode("data");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes));
    const state2 = documentReducer(state1, DocumentActions.evictChunk(0));
    // Re-loading a previously evicted chunk is now supported.
    const state3 = documentReducer(state2, DocumentActions.loadChunk(0, bytes));
    expect(state3).not.toBe(state2);
    expect(state3.pieceTable.chunkMap.has(0)).toBe(true);
    expect(state3.pieceTable.totalLength).toBe(bytes.length);
  });

  it("accepts gap-then-fill out-of-order loading (chunk 0, chunk 2, then chunk 1)", () => {
    const state0 = createInitialState({ chunked: true });
    const b0 = textEncoder.encode("aaaa");
    const b1 = textEncoder.encode("bbbb");
    const b2 = textEncoder.encode("cccc");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, b0));
    const state2 = documentReducer(state1, DocumentActions.loadChunk(2, b2));
    const state3 = documentReducer(state2, DocumentActions.loadChunk(1, b1));
    // All three chunks must be in memory and total length must be sum of all three.
    expect(state3.pieceTable.chunkMap.has(0)).toBe(true);
    expect(state3.pieceTable.chunkMap.has(1)).toBe(true);
    expect(state3.pieceTable.chunkMap.has(2)).toBe(true);
    expect(state3.pieceTable.totalLength).toBe(b0.length + b1.length + b2.length);
  });

  it("re-loaded chunk content appears at the correct document position", () => {
    const state0 = createInitialState({ chunked: true });
    const bytes0 = textEncoder.encode("AAA");
    const bytes1 = textEncoder.encode("BBB");
    const state1 = documentReducer(state0, DocumentActions.loadChunk(0, bytes0));
    const state2 = documentReducer(state1, DocumentActions.loadChunk(1, bytes1));
    const state3 = documentReducer(state2, DocumentActions.evictChunk(0));
    const state4 = documentReducer(state3, DocumentActions.loadChunk(0, bytes0));
    // After re-loading chunk 0, the document should read 'AAABBB' in full.
    const text = getText(
      state4.pieceTable,
      byteOffset(0),
      byteOffset(state4.pieceTable.totalLength),
    );
    expect(text).toBe("AAABBB");
  });

  it("preserves red-black invariants when eviction leaves four pieces", () => {
    let state = createInitialState({ chunked: true });
    for (let i = 0; i < 5; i++) {
      state = documentReducer(state, DocumentActions.loadChunk(i, new Uint8Array([65 + i])));
    }

    state = documentReducer(state, DocumentActions.evictChunk(2));

    expectValidPieceTree(state.pieceTable.root);
  });

  it("preserves red-black invariants across varied chunk counts and evictions", () => {
    for (let chunkCount = 2; chunkCount <= 24; chunkCount++) {
      for (let evicted = 0; evicted < chunkCount; evicted++) {
        let state = createInitialState({ chunked: true });
        for (let i = 0; i < chunkCount; i++) {
          state = documentReducer(state, DocumentActions.loadChunk(i, new Uint8Array([65])));
        }

        state = documentReducer(state, DocumentActions.evictChunk(evicted));

        expectValidPieceTree(state.pieceTable.root);
      }
    }
  });
});

describe("reconciliation with editing subscribers", () => {
  it.each(["getEagerSnapshot", "reconcileNow", "reconcileIfCurrent"] as const)(
    "%s returns the reconciled snapshot even when a subscriber edits",
    (method) => {
      const store = createDocumentStore({ content: "a\nb\nc", reconcileMode: "none" });
      store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
      const before = store.getSnapshot();
      let edited = false;
      store.subscribe(() => {
        if (edited) return;
        edited = true;
        store.dispatch(DocumentActions.insert(byteOffset(0), "y"));
      });
      const eager = method === "reconcileIfCurrent" ? store[method](before) : store[method]();
      expect(eager).not.toBeNull();
      expect(eager!.lineIndex.rebuildPending).toBe(false);
      expect(eager!.lineIndex.dirtyRanges).toEqual([]);
      expect(eager!.revision).toBe(before.revision);
      expect(() => assertEagerOffsets(eager!.lineIndex)).not.toThrow();
      expect(store.getSnapshot().revision).toBe(before.revision + 1);
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
      expect(store.isCurrentSnapshot(eager!)).toBe(false);
      store.dispose();
    },
  );
});
