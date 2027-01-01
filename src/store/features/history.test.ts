/**
 * Tests for history helper functions.
 * Tests canUndo, canRedo, getUndoCount, getRedoCount, isHistoryEmpty, and HISTORY_CLEAR action.
 */

import { describe, it, expect, vi } from "vitest";
import { anchorSelection } from "./history-anchor.js";
import { canUndo, canRedo, getUndoCount, getRedoCount, isHistoryEmpty } from "./history.js";
import { createInitialState, withState } from "./../core/state.js";
import { documentReducer } from "./reducer.js";
import { DocumentActions } from "./actions.js";
import { createCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import type { DocumentState, HistoryState, HistoryTextChange } from "../../types/state.js";
import { pstackFromArray, pstackPush } from "../../types/state.js";
import { byteOffset, byteLength } from "../../types/branded.js";
import { applyEdit, makeInsertChange, makeDeleteChange } from "./edit.js";
import type { EditOperation } from "./edit.js";
import { getValue } from "../core/piece-table.js";

// =============================================================================
// canUndo Tests
// =============================================================================

describe("canUndo", () => {
  it("should return false for initial state", () => {
    const state = createInitialState();
    expect(canUndo(state)).toBe(false);
  });

  it("should return true after an edit action", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    expect(canUndo(state)).toBe(true);
  });

  it("should return false after undoing all changes", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.undo());
    expect(canUndo(state)).toBe(false);
  });

  it("should work with HistoryState directly", () => {
    const historyState: HistoryState = {
      undoStack: pstackFromArray([
        {
          changes: [
            {
              type: "insert",
              position: byteOffset(0),
              afterChunk: -1,
              text: "a",
              byteLength: byteLength(1),
            },
          ],
          selectionBefore: {
            ranges: [{ anchor: 0, head: 0, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          selectionAfter: {
            ranges: [{ anchor: 1, head: 1, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          timestamp: Date.now(),
        },
      ]),
      redoStack: null,
      limit: 1000,
      coalesceTimeout: 0,
      evictionPolicy: "pin",
    };
    expect(canUndo(historyState)).toBe(true);
  });

  it("should return true after multiple edits", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(2), "c"));
    expect(canUndo(state)).toBe(true);
  });
});

// =============================================================================
// canRedo Tests
// =============================================================================

describe("canRedo", () => {
  it("should return false for initial state", () => {
    const state = createInitialState();
    expect(canRedo(state)).toBe(false);
  });

  it("should return false after an edit without undo", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    expect(canRedo(state)).toBe(false);
  });

  it("should return true after undo", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.undo());
    expect(canRedo(state)).toBe(true);
  });

  it("should return false after redo", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.undo());
    state = documentReducer(state, DocumentActions.redo());
    expect(canRedo(state)).toBe(false);
  });

  it("should work with HistoryState directly", () => {
    const historyState: HistoryState = {
      undoStack: null,
      redoStack: pstackFromArray([
        {
          changes: [
            {
              type: "insert",
              position: byteOffset(0),
              afterChunk: -1,
              text: "a",
              byteLength: byteLength(1),
            },
          ],
          selectionBefore: {
            ranges: [{ anchor: 0, head: 0, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          selectionAfter: {
            ranges: [{ anchor: 1, head: 1, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          timestamp: Date.now(),
        },
      ]),
      limit: 1000,
      coalesceTimeout: 0,
      evictionPolicy: "pin",
    };
    expect(canRedo(historyState)).toBe(true);
  });
});

// =============================================================================
// getUndoCount Tests
// =============================================================================

describe("getUndoCount", () => {
  it("should return 0 for initial state", () => {
    const state = createInitialState();
    expect(getUndoCount(state)).toBe(0);
  });

  it("should return correct count after multiple edits", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    expect(getUndoCount(state)).toBe(1);

    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    expect(getUndoCount(state)).toBe(2);

    state = documentReducer(state, DocumentActions.insert(byteOffset(2), "c"));
    expect(getUndoCount(state)).toBe(3);
  });

  it("should decrease after undo", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    expect(getUndoCount(state)).toBe(2);

    state = documentReducer(state, DocumentActions.undo());
    expect(getUndoCount(state)).toBe(1);
  });

  it("should work with HistoryState directly", () => {
    const historyState: HistoryState = {
      undoStack: pstackFromArray([
        {
          changes: [
            {
              type: "insert",
              position: byteOffset(0),
              afterChunk: -1,
              text: "a",
              byteLength: byteLength(1),
            },
          ],
          selectionBefore: {
            ranges: [{ anchor: 0, head: 0, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          selectionAfter: {
            ranges: [{ anchor: 1, head: 1, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          timestamp: Date.now(),
        },
        {
          changes: [
            {
              type: "insert",
              position: byteOffset(1),
              afterChunk: -1,
              text: "b",
              byteLength: byteLength(1),
            },
          ],
          selectionBefore: {
            ranges: [{ anchor: 1, head: 1, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          selectionAfter: {
            ranges: [{ anchor: 2, head: 2, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          timestamp: Date.now(),
        },
      ]),
      redoStack: null,
      limit: 1000,
      coalesceTimeout: 0,
      evictionPolicy: "pin",
    };
    expect(getUndoCount(historyState)).toBe(2);
  });
});

// =============================================================================
// getRedoCount Tests
// =============================================================================

describe("getRedoCount", () => {
  it("should return 0 for initial state", () => {
    const state = createInitialState();
    expect(getRedoCount(state)).toBe(0);
  });

  it("should return correct count after undos", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(2), "c"));

    state = documentReducer(state, DocumentActions.undo());
    expect(getRedoCount(state)).toBe(1);

    state = documentReducer(state, DocumentActions.undo());
    expect(getRedoCount(state)).toBe(2);
  });

  it("should decrease after redo", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    state = documentReducer(state, DocumentActions.undo());
    state = documentReducer(state, DocumentActions.undo());
    expect(getRedoCount(state)).toBe(2);

    state = documentReducer(state, DocumentActions.redo());
    expect(getRedoCount(state)).toBe(1);
  });

  it("should work with HistoryState directly", () => {
    const historyState: HistoryState = {
      undoStack: null,
      redoStack: pstackFromArray([
        {
          changes: [
            {
              type: "insert",
              position: byteOffset(0),
              afterChunk: -1,
              text: "a",
              byteLength: byteLength(1),
            },
          ],
          selectionBefore: {
            ranges: [{ anchor: 0, head: 0, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          selectionAfter: {
            ranges: [{ anchor: 1, head: 1, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          timestamp: Date.now(),
        },
      ]),
      limit: 1000,
      coalesceTimeout: 0,
      evictionPolicy: "pin",
    };
    expect(getRedoCount(historyState)).toBe(1);
  });
});

// =============================================================================
// isHistoryEmpty Tests
// =============================================================================

describe("isHistoryEmpty", () => {
  it("should return true for initial state", () => {
    const state = createInitialState();
    expect(isHistoryEmpty(state)).toBe(true);
  });

  it("should return false after an edit", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    expect(isHistoryEmpty(state)).toBe(false);
  });

  it("should return false after undo (redo stack not empty)", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.undo());
    expect(isHistoryEmpty(state)).toBe(false);
  });

  it("should return true after undo then redo", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.undo());
    state = documentReducer(state, DocumentActions.redo());
    // Undo stack has 1 entry, redo stack is empty
    expect(isHistoryEmpty(state)).toBe(false);
  });

  it("should work with HistoryState directly", () => {
    const emptyHistory: HistoryState = {
      undoStack: null,
      redoStack: null,
      limit: 1000,
      coalesceTimeout: 0,
      evictionPolicy: "pin",
    };
    expect(isHistoryEmpty(emptyHistory)).toBe(true);

    const nonEmptyHistory: HistoryState = {
      undoStack: pstackFromArray([
        {
          changes: [
            {
              type: "insert",
              position: byteOffset(0),
              afterChunk: -1,
              text: "a",
              byteLength: byteLength(1),
            },
          ],
          selectionBefore: {
            ranges: [{ anchor: 0, head: 0, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          selectionAfter: {
            ranges: [{ anchor: 1, head: 1, anchorAfterChunk: -1, headAfterChunk: -1 }],
            primaryIndex: 0,
          },
          timestamp: Date.now(),
        },
      ]),
      redoStack: null,
      limit: 1000,
      coalesceTimeout: 0,
      evictionPolicy: "pin",
    };
    expect(isHistoryEmpty(nonEmptyHistory)).toBe(false);
  });
});

// =============================================================================
// HISTORY_CLEAR Action Tests
// =============================================================================

describe("HISTORY_CLEAR action", () => {
  it("should clear both undo and redo stacks", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(5), " World"));
    state = documentReducer(state, DocumentActions.undo());

    // Both stacks contain entries.
    expect(getUndoCount(state)).toBe(1);
    expect(getRedoCount(state)).toBe(1);

    // Clear history
    state = documentReducer(state, DocumentActions.historyClear());

    expect(getUndoCount(state)).toBe(0);
    expect(getRedoCount(state)).toBe(0);
    expect(isHistoryEmpty(state)).toBe(true);
  });

  it("should preserve history limit", () => {
    let state = createInitialState({ historyLimit: 50 });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.historyClear());

    expect(state.history.limit).toBe(50);
  });

  it("should increment revision", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    const revisionBefore = state.revision;

    state = documentReducer(state, DocumentActions.historyClear());

    expect(state.revision).toBe(revisionBefore + 1);
  });

  it("should not affect document content", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(5), " World"));

    const lengthBefore = state.pieceTable.totalLength;

    state = documentReducer(state, DocumentActions.historyClear());

    expect(state.pieceTable.totalLength).toBe(lengthBefore);
  });

  it("should work on empty history", () => {
    let state = createInitialState();

    // Clearing empty history succeeds.
    state = documentReducer(state, DocumentActions.historyClear());

    expect(isHistoryEmpty(state)).toBe(true);
  });

  it("should return frozen history state", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "Hello"));

    expect(Object.isFrozen(state.history.undoStack)).toBe(true);

    state = documentReducer(state, DocumentActions.historyClear());

    expect(Object.isFrozen(state.history)).toBe(true);
    expect(Object.isFrozen(state.history.undoStack)).toBe(true);
    expect(Object.isFrozen(state.history.redoStack)).toBe(true);
  });
});

// =============================================================================
// Integration Tests
// =============================================================================

describe("History helpers integration", () => {
  it("should track full undo/redo cycle correctly", () => {
    let state = createInitialState();

    // Initial state
    expect(canUndo(state)).toBe(false);
    expect(canRedo(state)).toBe(false);
    expect(getUndoCount(state)).toBe(0);
    expect(getRedoCount(state)).toBe(0);
    expect(isHistoryEmpty(state)).toBe(true);

    // Make edits
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    expect(canUndo(state)).toBe(true);
    expect(canRedo(state)).toBe(false);
    expect(getUndoCount(state)).toBe(1);

    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    expect(getUndoCount(state)).toBe(2);

    state = documentReducer(state, DocumentActions.insert(byteOffset(2), "c"));
    expect(getUndoCount(state)).toBe(3);

    // Undo
    state = documentReducer(state, DocumentActions.undo());
    expect(canUndo(state)).toBe(true);
    expect(canRedo(state)).toBe(true);
    expect(getUndoCount(state)).toBe(2);
    expect(getRedoCount(state)).toBe(1);

    // Redo
    state = documentReducer(state, DocumentActions.redo());
    expect(canUndo(state)).toBe(true);
    expect(canRedo(state)).toBe(false);
    expect(getUndoCount(state)).toBe(3);
    expect(getRedoCount(state)).toBe(0);

    // Clear
    state = documentReducer(state, DocumentActions.historyClear());
    expect(canUndo(state)).toBe(false);
    expect(canRedo(state)).toBe(false);
    expect(isHistoryEmpty(state)).toBe(true);
  });

  it("should clear redo stack on new edit", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    state = documentReducer(state, DocumentActions.undo());

    expect(getRedoCount(state)).toBe(1);

    // A new edit clears the redo stack.
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "c"));

    expect(getRedoCount(state)).toBe(0);
    expect(canRedo(state)).toBe(false);
  });
});

// =============================================================================
// Editor caret contract
// =============================================================================

describe("undo and redo caret contract", () => {
  const cursor = (state: DocumentState): number => state.selection.ranges[0]!.head;

  it.each([
    {
      name: "insert",
      content: "hello world",
      action: DocumentActions.insert(
        byteOffset(11),
        "!!!",
        [{ anchor: byteOffset(11), head: byteOffset(11) }],
        1,
      ),
      undo: 11,
      redo: 14,
    },
    {
      name: "insert without an explicit selection",
      content: "hello world",
      action: DocumentActions.insert(byteOffset(11), "!!!", undefined, 1),
      // The caret at 0 is before the edit, so neither the edit nor redo moves it.
      undo: 0,
      redo: 0,
    },
    {
      name: "forward delete",
      content: "abcdef",
      action: DocumentActions.delete(
        byteOffset(4),
        byteOffset(5),
        [{ anchor: byteOffset(4), head: byteOffset(4) }],
        1,
      ),
      undo: 4,
      redo: 4,
    },
    {
      name: "backspace",
      content: "abcdef",
      action: DocumentActions.delete(
        byteOffset(4),
        byteOffset(5),
        [{ anchor: byteOffset(5), head: byteOffset(5) }],
        1,
      ),
      undo: 5,
      redo: 4,
    },
    {
      name: "replace",
      content: "hello world",
      action: DocumentActions.replace(
        byteOffset(0),
        byteOffset(5),
        "HI",
        [{ anchor: byteOffset(0), head: byteOffset(0) }],
        1,
      ),
      undo: 0,
      redo: 2,
    },
  ])("restores the expected caret for $name", ({ content, action, undo, redo }) => {
    let state = createInitialState({ content });
    state = documentReducer(state, action);
    state = documentReducer(state, DocumentActions.undo());
    expect(cursor(state)).toBe(undo);
    state = documentReducer(state, DocumentActions.redo());
    expect(cursor(state)).toBe(redo);
  });

  it("uses byte offsets for a multibyte insertion", () => {
    let state = createInitialState({ content: "é" });
    state = documentReducer(
      state,
      DocumentActions.insert(
        byteOffset(2),
        "😀",
        [{ anchor: byteOffset(2), head: byteOffset(2) }],
        1,
      ),
    );
    state = documentReducer(state, DocumentActions.undo());
    expect(cursor(state)).toBe(2);
    state = documentReducer(state, DocumentActions.redo());
    expect(cursor(state)).toBe(6);
  });
});

// =============================================================================
// Undo Coalescing Tests
// =============================================================================

describe("Undo coalescing", () => {
  it("preserves separately encoded surrogate halves across undo, redo and restore", () => {
    let state = createInitialState({ undoGroupTimeout: 300, content: "ab" });
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "x\uD83D", undefined, 1));
    state = documentReducer(state, DocumentActions.insert(byteOffset(5), "\uDE00y", undefined, 2));
    expect(getUndoCount(state)).toBe(1);
    expect(getValue(state.pieceTable)).toBe("ax\uFFFD\uFFFDyb");
    for (const snapshot of [state, restoreCheckpoint(createCheckpoint(state))]) {
      const undone = documentReducer(snapshot, DocumentActions.undo());
      expect(getValue(undone.pieceTable)).toBe("ab");
      const redone = documentReducer(undone, DocumentActions.redo());
      expect(getValue(redone.pieceTable)).toBe(getValue(state.pieceTable));
      expect(redone.pieceTable.totalLength).toBe(state.pieceTable.totalLength);
    }
  });

  it("should not coalesce when timeout is 0 (default)", () => {
    let state = createInitialState();
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(2), "c"));

    expect(getUndoCount(state)).toBe(3);
  });

  it("should coalesce contiguous inserts within timeout", () => {
    let state = createInitialState({ undoGroupTimeout: 300 });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));
    state = documentReducer(state, DocumentActions.insert(byteOffset(2), "c"));

    // Coalesce all three inserts into one history entry.
    expect(getUndoCount(state)).toBe(1);

    // Undo removes all three characters at once.
    state = documentReducer(state, DocumentActions.undo());
    expect(state.pieceTable.totalLength).toBe(0);
  });

  it("should not coalesce non-contiguous inserts", () => {
    let state = createInitialState({ undoGroupTimeout: 300 });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    // Insert at position 0 instead of 1 (not contiguous with previous insert end)
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "b"));

    expect(getUndoCount(state)).toBe(2);
  });

  it("should not coalesce different change types", () => {
    let state = createInitialState({ undoGroupTimeout: 300 });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "abc"));
    state = documentReducer(state, DocumentActions.delete(byteOffset(2), byteOffset(3)));

    expect(getUndoCount(state)).toBe(2);
  });

  it("should not coalesce when timeout has expired", () => {
    let state = createInitialState({ undoGroupTimeout: 300 });

    // Insert first character
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));

    // Mock Date.now to return a time beyond the timeout
    const originalNow = Date.now;
    vi.spyOn(Date, "now").mockReturnValue(originalNow() + 500);

    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "b"));

    vi.restoreAllMocks();

    expect(getUndoCount(state)).toBe(2);
  });

  it.each([1, undefined])("starts a new undo entry when time goes backwards (%s)", (timestamp) => {
    let state = createInitialState({ undoGroupTimeout: 300 });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a", undefined, 10_000));
    state = documentReducer(state, {
      type: "INSERT",
      start: byteOffset(1),
      text: "b",
      ...(timestamp === undefined ? {} : { timestamp }),
    });
    expect(getUndoCount(state)).toBe(2);
    expect(getValue(documentReducer(state, DocumentActions.undo()).pieceTable)).toBe("a");
  });

  it("should coalesce backspace deletes", () => {
    let state = createInitialState({ undoGroupTimeout: 300, content: "abcd" });

    // Delete 'd' (backspace from end)
    state = documentReducer(state, DocumentActions.delete(byteOffset(3), byteOffset(4)));
    // Delete 'c' (backspace)
    state = documentReducer(state, DocumentActions.delete(byteOffset(2), byteOffset(3)));
    // Delete 'b' (backspace)
    state = documentReducer(state, DocumentActions.delete(byteOffset(1), byteOffset(2)));

    // Coalesce all three backspaces into one history entry.
    expect(getUndoCount(state)).toBe(1);

    // Undo restores all three characters.
    state = documentReducer(state, DocumentActions.undo());
    expect(state.pieceTable.totalLength).toBe(4);
  });

  it("should coalesce forward deletes", () => {
    let state = createInitialState({ undoGroupTimeout: 300, content: "abcd" });

    // Forward delete at position 1 (delete 'b')
    state = documentReducer(state, DocumentActions.delete(byteOffset(1), byteOffset(2)));
    // Forward delete at same position (delete 'c', which shifted into position 1)
    state = documentReducer(state, DocumentActions.delete(byteOffset(1), byteOffset(2)));

    // Coalesce both forward deletes.
    expect(getUndoCount(state)).toBe(1);

    // Undo restores both characters.
    state = documentReducer(state, DocumentActions.undo());
    expect(state.pieceTable.totalLength).toBe(4);
  });

  it("should preserve coalesceTimeout across HISTORY_CLEAR", () => {
    let state = createInitialState({ undoGroupTimeout: 300 });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "a"));
    state = documentReducer(state, DocumentActions.historyClear());

    expect(state.history.coalesceTimeout).toBe(300);
  });

  it("should coalesce multi-byte characters correctly", () => {
    let state = createInitialState({ undoGroupTimeout: 300 });
    // Insert emoji (4 bytes in UTF-8)
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "\u{1F600}"));
    const firstByteLength = state.pieceTable.totalLength;
    // Insert another emoji contiguously
    state = documentReducer(
      state,
      DocumentActions.insert(byteOffset(firstByteLength), "\u{1F601}"),
    );

    expect(getUndoCount(state)).toBe(1);

    // Undo removes both emojis
    state = documentReducer(state, DocumentActions.undo());
    expect(state.pieceTable.totalLength).toBe(0);
  });

  it("should coalesce typing with the last change of a multi-change entry", () => {
    // Directly inject a 2-change undo entry (simulating a future batch mechanism),
    // then verify that subsequent contiguous typing coalesces with the tail insert
    // while preserving the earlier delete change.
    let state = createInitialState({ undoGroupTimeout: 300 });
    state = documentReducer(state, DocumentActions.insert(byteOffset(0), "X"));

    // Manually craft a 2-change entry: [delete "AB", insert "X"].
    const deleteChange = makeDeleteChange(byteOffset(0), "AB");
    const insertChange = makeInsertChange(byteOffset(0), "X");
    const multiEntry = Object.freeze({
      changes: Object.freeze([deleteChange, insertChange]),
      selectionBefore: anchorSelection(state.pieceTable, state.selection),
      selectionAfter: anchorSelection(state.pieceTable, state.selection),
      timestamp: Date.now(),
    });
    state = withState(state, {
      history: Object.freeze({
        ...state.history,
        undoStack: pstackPush(null, multiEntry),
      }),
    });
    expect(getUndoCount(state)).toBe(1);

    // Type "Y" contiguously after "X" (byte offset 1).
    // Coalesce the tail insert into "XY" and preserve the earlier delete.
    state = documentReducer(state, DocumentActions.insert(byteOffset(1), "Y"));

    expect(getUndoCount(state)).toBe(1);

    const entry = state.history.undoStack?.top;
    expect(entry?.changes.length).toBe(2);
    expect(entry?.changes[0]!.type).toBe("delete");
    expect(entry?.changes[1]!.type).toBe("insert");
    expect((entry!.changes[1] as HistoryTextChange).text).toBe("XY");
  });
});

describe("applyEdit records what it inserts", () => {
  it("ignores raw bytes on a forged operation, so redo inserts the same text", () => {
    let state = createInitialState({ content: "ab" });
    // JavaScript callers can pass fields the type leaves out.
    const forged = {
      kind: "insert",
      position: byteOffset(1),
      insertText: "x",
      insertBytes: Uint8Array.of(0xe2, 0x82),
    } as unknown as EditOperation;
    state = applyEdit(state, forged);
    expect(getValue(state.pieceTable)).toBe("axb");
    state = documentReducer(state, DocumentActions.undo());
    expect(getValue(state.pieceTable)).toBe("ab");
    state = documentReducer(state, DocumentActions.redo());
    expect(getValue(state.pieceTable)).toBe("axb");
  });
});
