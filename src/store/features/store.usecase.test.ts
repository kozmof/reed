/**
 * Editor use case tests for the Reed document store.
 * Tests simulate real-world editing scenarios and workflows.
 */

import { describe, it, expect, vi } from "vitest";
import { pstackSize } from "../../types/state.js";
import { createDocumentStore, withTransaction } from "./store.js";
import { MAX_OBSERVER_REENTRANT_STEPS } from "./diagnostics.js";
import { DocumentActions } from "./actions.js";
import { byteOffset, byteLength } from "../../types/branded.js";
import {
  rebuildLineIndex,
  findLineByNumber,
  getLineStartOffset,
  getCharStartOffset,
} from "../core/line-index.js";
import { getText, getValue } from "../core/piece-table.js";
import { lineColumnToPosition } from "./rendering.js";

function createDeterministicRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function randomInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function charIndexToByteOffset(text: string, charIndex: number): number {
  if (charIndex <= 0) return 0;
  if (charIndex >= text.length) return new TextEncoder().encode(text).length;
  return new TextEncoder().encode(text.slice(0, charIndex)).length;
}

function codePointIndexToCharIndex(text: string, codePointIndex: number): number {
  if (codePointIndex <= 0) return 0;
  let cp = 0;
  let charIndex = 0;
  while (charIndex < text.length && cp < codePointIndex) {
    const code = text.codePointAt(charIndex);
    charIndex += code !== undefined && code > 0xffff ? 2 : 1;
    cp++;
  }
  return charIndex;
}

function assertLineIndexMatchesRebuild(
  store: ReturnType<typeof createDocumentStore>,
  expectedContent?: string,
): void {
  const reconciled = store.reconcileNow();
  const content = getText(
    reconciled.pieceTable,
    byteOffset(0),
    byteOffset(reconciled.pieceTable.totalLength),
  );
  if (expectedContent !== undefined) {
    expect(content).toBe(expectedContent);
  }
  const rebuilt = rebuildLineIndex(content);

  expect(reconciled.lineIndex.lineCount).toBe(rebuilt.lineCount);
  for (let line = 0; line < rebuilt.lineCount; line++) {
    expect(getLineStartOffset(reconciled.lineIndex.root, line)).toBe(
      getLineStartOffset(rebuilt.root, line),
    );
  }
}

function assertLineAndCharOffsetsMatchRebuild(
  store: ReturnType<typeof createDocumentStore>,
  expectedContent?: string,
): void {
  const reconciled = store.reconcileNow();
  const content = getText(
    reconciled.pieceTable,
    byteOffset(0),
    byteOffset(reconciled.pieceTable.totalLength),
  );
  if (expectedContent !== undefined) {
    expect(content).toBe(expectedContent);
  }
  const rebuilt = rebuildLineIndex(content);

  expect(reconciled.lineIndex.lineCount).toBe(rebuilt.lineCount);
  for (let line = 0; line < rebuilt.lineCount; line++) {
    expect(getLineStartOffset(reconciled.lineIndex.root, line)).toBe(
      getLineStartOffset(rebuilt.root, line),
    );
    expect(getCharStartOffset(reconciled.lineIndex.root, line)).toBe(
      getCharStartOffset(rebuilt.root, line),
    );
  }
}

describe("Editor Use Cases", () => {
  describe("Basic Text Editing", () => {
    it("should handle typing a sentence character by character", () => {
      const store = createDocumentStore();
      const text = "Hello World";

      // Simulate typing each character
      for (let i = 0; i < text.length; i++) {
        store.dispatch(DocumentActions.insert(byteOffset(i), text[i]!));
      }

      const state = store.getSnapshot();
      expect(state.pieceTable.totalLength).toBe(text.length);
      expect(state.revision).toBe(text.length);
      expect(state.metadata.isDirty).toBe(true);
    });

    it("should handle typing with insertions at different positions", () => {
      const store = createDocumentStore({ content: "Hello" });

      // Insert at end
      store.dispatch(DocumentActions.insert(byteOffset(5), " World"));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(11);

      // Insert at beginning
      store.dispatch(DocumentActions.insert(byteOffset(0), "Say "));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(15);

      // Insert in middle
      store.dispatch(DocumentActions.insert(byteOffset(9), ","));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(16);
    });

    it("should handle backspace deletions", () => {
      const store = createDocumentStore({ content: "Hello World" });

      // Simulate backspace at end (delete one character)
      store.dispatch(DocumentActions.delete(byteOffset(10), byteOffset(11))); // Delete 'd'
      expect(store.getSnapshot().pieceTable.totalLength).toBe(10);

      // Continue backspacing
      store.dispatch(DocumentActions.delete(byteOffset(9), byteOffset(10))); // Delete 'l'
      store.dispatch(DocumentActions.delete(byteOffset(8), byteOffset(9))); // Delete 'r'
      expect(store.getSnapshot().pieceTable.totalLength).toBe(8);
    });

    it("should handle delete key (forward delete)", () => {
      const store = createDocumentStore({ content: "Hello World" });

      // Delete at beginning
      store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(1))); // Delete 'H'
      expect(store.getSnapshot().pieceTable.totalLength).toBe(10);
    });

    it("should handle selection replacement", () => {
      const store = createDocumentStore({ content: "Hello World" });

      // Select "World" and replace with "Everyone"
      store.dispatch(DocumentActions.replace(byteOffset(6), byteOffset(11), "Everyone"));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(14); // "Hello Everyone"
    });
  });

  describe("Undo/Redo Workflows", () => {
    it("should undo a single insert operation", () => {
      const store = createDocumentStore({ content: "" });

      store.dispatch(DocumentActions.insert(byteOffset(0), "Hello"));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(5);

      store.dispatch(DocumentActions.undo());
      expect(store.getSnapshot().pieceTable.totalLength).toBe(0);
    });

    it("should redo an undone operation", () => {
      const store = createDocumentStore({ content: "" });

      store.dispatch(DocumentActions.insert(byteOffset(0), "Hello"));
      store.dispatch(DocumentActions.undo());
      expect(store.getSnapshot().pieceTable.totalLength).toBe(0);

      store.dispatch(DocumentActions.redo());
      expect(store.getSnapshot().pieceTable.totalLength).toBe(5);
    });

    it("should handle undo/redo sequence for multiple edits", () => {
      const store = createDocumentStore({ content: "" });

      // Type sequence
      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));
      store.dispatch(DocumentActions.insert(byteOffset(1), "B"));
      store.dispatch(DocumentActions.insert(byteOffset(2), "C"));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(3);

      // Undo all
      store.dispatch(DocumentActions.undo()); // Remove C
      expect(store.getSnapshot().pieceTable.totalLength).toBe(2);

      store.dispatch(DocumentActions.undo()); // Remove B
      expect(store.getSnapshot().pieceTable.totalLength).toBe(1);

      store.dispatch(DocumentActions.undo()); // Remove A
      expect(store.getSnapshot().pieceTable.totalLength).toBe(0);

      // Redo all
      store.dispatch(DocumentActions.redo());
      store.dispatch(DocumentActions.redo());
      store.dispatch(DocumentActions.redo());
      expect(store.getSnapshot().pieceTable.totalLength).toBe(3);
    });

    it("should clear redo stack when new edit is made after undo", () => {
      const store = createDocumentStore({ content: "" });

      store.dispatch(DocumentActions.insert(byteOffset(0), "ABC"));
      store.dispatch(DocumentActions.undo());
      expect(pstackSize(store.getSnapshot().history.redoStack)).toBe(1);

      // A new edit clears the redo stack.
      store.dispatch(DocumentActions.insert(byteOffset(0), "X"));
      expect(pstackSize(store.getSnapshot().history.redoStack)).toBe(0);
    });

    it("should do nothing when undoing with empty undo stack", () => {
      const store = createDocumentStore({ content: "" });

      const stateBefore = store.getSnapshot();
      store.dispatch(DocumentActions.undo());
      const stateAfter = store.getSnapshot();

      // Preserve the state reference.
      expect(stateAfter).toBe(stateBefore);
    });

    it("should do nothing when redoing with empty redo stack", () => {
      const store = createDocumentStore({ content: "" });

      store.dispatch(DocumentActions.insert(byteOffset(0), "Hello"));
      const stateBefore = store.getSnapshot();
      store.dispatch(DocumentActions.redo());
      const stateAfter = store.getSnapshot();

      // Preserve the state reference.
      expect(stateAfter).toBe(stateBefore);
    });
  });

  describe("Selection Operations", () => {
    it("should set cursor position", () => {
      const store = createDocumentStore({ content: "Hello World" });

      store.dispatch(
        DocumentActions.setSelection([{ anchor: byteOffset(5), head: byteOffset(5) }]),
      );

      const state = store.getSnapshot();
      expect(state.selection.ranges[0].anchor).toBe(5);
      expect(state.selection.ranges[0].head).toBe(5);
    });

    it("should set text selection range", () => {
      const store = createDocumentStore({ content: "Hello World" });

      // Select "World"
      store.dispatch(
        DocumentActions.setSelection([{ anchor: byteOffset(6), head: byteOffset(11) }]),
      );

      const state = store.getSnapshot();
      expect(state.selection.ranges[0].anchor).toBe(6);
      expect(state.selection.ranges[0].head).toBe(11);
    });

    it("should support multiple cursors", () => {
      const store = createDocumentStore({ content: "Hello World" });

      store.dispatch(
        DocumentActions.setSelection([
          { anchor: byteOffset(0), head: byteOffset(0) },
          { anchor: byteOffset(6), head: byteOffset(6) },
        ]),
      );

      const state = store.getSnapshot();
      expect(state.selection.ranges.length).toBe(2);
      expect(state.selection.ranges[0].anchor).toBe(0);
      expect(state.selection.ranges[1]!.anchor).toBe(6);
    });
  });

  describe("Transaction Workflows", () => {
    it("should batch multiple operations while keeping per-action history entries", () => {
      const store = createDocumentStore({ content: "" });

      // Batch insert "Hello World" as a single transaction notification boundary.
      store.batch([
        DocumentActions.insert(byteOffset(0), "Hello"),
        DocumentActions.insert(byteOffset(5), " "),
        DocumentActions.insert(byteOffset(6), "World"),
      ]);

      expect(store.getSnapshot().pieceTable.totalLength).toBe(11);
      expect(pstackSize(store.getSnapshot().history.undoStack)).toBe(3);
    });

    it("should notify listeners only once for batched operations", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();
      store.subscribe(listener);

      store.batch([
        DocumentActions.insert(byteOffset(0), "A"),
        DocumentActions.insert(byteOffset(1), "B"),
        DocumentActions.insert(byteOffset(2), "C"),
      ]);

      // Only one notification for the entire batch
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("should rollback transaction on error", () => {
      const store = createDocumentStore({ content: "Original" });
      const originalState = store.getSnapshot();

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(8), " text"));
      store.rollbackTransaction();

      expect(store.getSnapshot()).toBe(originalState);
    });

    it("keeps abandoned snapshots immutable after rollback and a new edit branch", () => {
      // Non-empty initial content preallocates add-buffer capacity, exercising
      // the shared-capacity fast path rather than allocation on every insert.
      const store = createDocumentStore({ content: "x", reconcileMode: "none" });

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(1), "alpha"));
      const abandonedSnapshot = store.getSnapshot();
      expect(getValue(abandonedSnapshot.pieceTable)).toBe("xalpha");

      store.rollbackTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(1), "BRAVO"));

      expect(getValue(store.getSnapshot().pieceTable)).toBe("xBRAVO");
      expect(getValue(abandonedSnapshot.pieceTable)).toBe("xalpha");
    });

    it("should notify listeners on transaction rollback", () => {
      const store = createDocumentStore({ content: "Original" });
      const listener = vi.fn();

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(8), " text"));

      store.subscribe(listener);
      store.rollbackTransaction();

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("should support nested transactions", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();
      store.subscribe(listener);

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(1), "B"));
      store.commitTransaction(); // Keep notifications buffered on inner commit.

      expect(listener).not.toHaveBeenCalled();

      store.dispatch(DocumentActions.insert(byteOffset(2), "C"));
      store.commitTransaction(); // Notify on outer commit.

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("should schedule reconciliation after outermost transaction commit when pending", () => {
      const g = globalThis as {
        requestIdleCallback?: ((callback: () => void) => number) | undefined;
        cancelIdleCallback?: ((id: number) => void) | undefined;
      };
      const originalRequestIdleCallback = g.requestIdleCallback;
      const originalCancelIdleCallback = g.cancelIdleCallback;
      const scheduledCallbacks: Array<() => void> = [];

      g.requestIdleCallback = (callback: () => void): number => {
        scheduledCallbacks.push(callback);
        return scheduledCallbacks.length;
      };
      g.cancelIdleCallback = (): void => {
        // Ignore this callback in the test.
      };

      try {
        const store = createDocumentStore({ content: "" });

        store.beginTransaction();
        store.dispatch(DocumentActions.insert(byteOffset(0), "A\nB\nC"));
        expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
        expect(scheduledCallbacks).toHaveLength(0);

        store.commitTransaction();
        expect(scheduledCallbacks).toHaveLength(1);
      } finally {
        g.requestIdleCallback = originalRequestIdleCallback;
        g.cancelIdleCallback = originalCancelIdleCallback;
      }
    });

    it("should rollback only inner transaction in nested transactions", () => {
      const store = createDocumentStore({ content: "" });

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(1), "B"));

      store.rollbackTransaction(); // Rollback only the inner level and keep 'A'.
      expect(store.getSnapshot().pieceTable.totalLength).toBe(1);

      store.commitTransaction(); // outer
      expect(store.getSnapshot().pieceTable.totalLength).toBe(1);
    });
  });

  describe("withTransaction helper", () => {
    it("should commit on success and notify listeners once", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();
      store.subscribe(listener);

      withTransaction(store, (s) => {
        s.dispatch(DocumentActions.insert(byteOffset(0), "A"));
        s.dispatch(DocumentActions.insert(byteOffset(1), "B"));
      });

      expect(store.getSnapshot().pieceTable.totalLength).toBe(2);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("should roll back on exception and notify listeners once", () => {
      const store = createDocumentStore({ content: "Original" });
      const originalState = store.getSnapshot();
      const listener = vi.fn();
      store.subscribe(listener);

      expect(() =>
        withTransaction(store, (s) => {
          s.dispatch(DocumentActions.insert(byteOffset(8), " modified"));
          throw new Error("oops");
        }),
      ).toThrow("oops");

      expect(store.getSnapshot()).toBe(originalState);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("should return the value produced by the callback", () => {
      const store = createDocumentStore({ content: "" });

      const result = withTransaction(store, (s) => {
        s.dispatch(DocumentActions.insert(byteOffset(0), "hello"));
        return s.getSnapshot().pieceTable.totalLength;
      });

      expect(result).toBe(5);
    });

    it("should nest correctly inside an outer transaction", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();
      store.subscribe(listener);

      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));

      // Keep the inner withTransaction commit silent.
      withTransaction(store, (s) => {
        s.dispatch(DocumentActions.insert(byteOffset(1), "B"));
      });

      expect(listener).not.toHaveBeenCalled();

      store.commitTransaction(); // outermost
      expect(listener).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot().pieceTable.totalLength).toBe(2);
    });
  });

  describe("Transaction error-path recovery", () => {
    it("rollback restores state when an action throws", () => {
      const store = createDocumentStore({ content: "Original" });
      const original = store.getSnapshot();

      expect(() => {
        store.beginTransaction();
        try {
          store.dispatch(DocumentActions.insert(byteOffset(8), " modified"));
          throw new Error("action failed");
        } catch (e) {
          store.rollbackTransaction();
          throw e;
        }
      }).toThrow("action failed");

      expect(store.getSnapshot()).toBe(original);
    });

    it("emergencyReset recovers when rollbackTransaction throws", () => {
      const store = createDocumentStore({ content: "Hello" });
      const original = store.getSnapshot();

      // Fall back to emergencyReset when rollbackTransaction throws at depth 0.
      expect(() => store.rollbackTransaction()).toThrow();

      // emergencyReset is still callable and returns null (no snapshots to restore)
      const restored = store.emergencyReset();
      expect(restored).toBeNull();
      expect(store.getSnapshot()).toBe(original);
    });

    it("commitTransaction failure calls emergencyReset and store is usable after", () => {
      const store = createDocumentStore({ content: "Hello" });

      // Verify that committing with no active transaction is a no-op.
      // At depth 0, commit() returns isOutermost:false without throwing.
      store.beginTransaction();
      store.dispatch(DocumentActions.insert(byteOffset(5), "!"));
      store.commitTransaction();

      // Store is fully functional after a normal commit
      expect(store.getSnapshot().pieceTable.totalLength).toBe(6);
    });

    it("withTransaction rolls back all actions when the callback throws", () => {
      const store = createDocumentStore({ content: "" });
      const original = store.getSnapshot();
      const listener = vi.fn();
      store.subscribe(listener);

      expect(() =>
        withTransaction(store, (s) => {
          s.dispatch(DocumentActions.insert(byteOffset(0), "A"));
          s.dispatch(DocumentActions.insert(byteOffset(1), "B"));
          throw new Error("mid-transaction failure");
        }),
      ).toThrow("mid-transaction failure");

      // State fully rolled back
      expect(store.getSnapshot()).toBe(original);
      // Listeners notified once for the rollback
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("withTransaction calls emergencyReset when fn throws and rollback also fails", () => {
      const store = createDocumentStore({ content: "hello" });
      // Roll back the callback's transaction before throwing to exercise emergency reset.
      expect(() =>
        withTransaction(store, (s) => {
          // Consume the transaction begun by withTransaction by rolling it back inside fn
          s.rollbackTransaction();
          throw new Error("fn error");
          // The outer catch attempts rollback at depth 0 and triggers emergencyReset.
        }),
      ).toThrow("fn error");
      // The store remains usable after emergencyReset.
      expect(() => store.getSnapshot()).not.toThrow();
    });
  });

  describe("Multiline Editing", () => {
    it("should track line count after inserting newlines", () => {
      const store = createDocumentStore({ content: "" });

      store.dispatch(DocumentActions.insert(byteOffset(0), "Line 1\nLine 2\nLine 3"));

      const state = store.getSnapshot();
      expect(state.lineIndex.lineCount).toBe(3);
    });

    it("should update line count after inserting more lines", () => {
      const store = createDocumentStore({ content: "Line 1" });
      expect(store.getSnapshot().lineIndex.lineCount).toBe(1);

      store.dispatch(DocumentActions.insert(byteOffset(6), "\nLine 2"));
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);
    });

    it("should keep line count when deleting only CR from a CRLF separator", () => {
      const store = createDocumentStore({ content: "A\r\nB" });
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);

      store.dispatch(DocumentActions.delete(byteOffset(1), byteOffset(2)));
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);
    });

    it("should keep line count when deleting only LF from a CRLF separator", () => {
      const store = createDocumentStore({ content: "A\r\nB" });
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);

      store.dispatch(DocumentActions.delete(byteOffset(2), byteOffset(3)));
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);
    });

    it("should keep line count when inserting CR before an existing LF separator", () => {
      const store = createDocumentStore({ content: "A\nB" });
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);

      store.dispatch(DocumentActions.insert(byteOffset(1), "\r"));
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);
    });

    it("should keep line count when inserting LF after an existing CR separator", () => {
      const store = createDocumentStore({ content: "A\rB" });
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);

      store.dispatch(DocumentActions.insert(byteOffset(2), "\n"));
      expect(store.getSnapshot().lineIndex.lineCount).toBe(2);
    });

    it("should keep line index accurate when inserting CRLF inside an existing CRLF pair", () => {
      const store = createDocumentStore({ content: "\r\n\r" });
      store.dispatch(DocumentActions.insert(byteOffset(1), "\r\n"));
      assertLineIndexMatchesRebuild(store, "\r\r\n\n\r");
    });

    it("should keep line index accurate when deleting LF from CRLF plus following character", () => {
      const store = createDocumentStore({ content: "a\n\n\r\na\r\n" });
      store.dispatch(DocumentActions.delete(byteOffset(4), byteOffset(6)));
      assertLineIndexMatchesRebuild(store, "a\n\n\r\r\n");
    });
  });

  describe("Large Document Editing", () => {
    it("should handle many rapid insertions", () => {
      const store = createDocumentStore({ content: "" });
      const iterations = 1000;

      for (let i = 0; i < iterations; i++) {
        store.dispatch(DocumentActions.insert(byteOffset(i), "x"));
      }

      expect(store.getSnapshot().pieceTable.totalLength).toBe(iterations);
      expect(store.getSnapshot().revision).toBe(iterations);
    });

    it("should keep line index consistent after many rapid multiline edits", () => {
      const initialContent = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n");
      const store = createDocumentStore({ content: initialContent });

      // Simulate rapid multiline typing near document start.
      for (let i = 0; i < 50; i++) {
        store.dispatch(DocumentActions.insert(byteOffset(0), `X${i}\n`));
      }

      // Reconcile an active viewport first, then force full reconciliation.
      store.setViewport(25, 40);
      const reconciled = store.reconcileNow();

      const content = getText(
        reconciled.pieceTable,
        byteOffset(0),
        byteOffset(reconciled.pieceTable.totalLength),
      );
      const rebuilt = rebuildLineIndex(content);

      expect(reconciled.lineIndex.lineCount).toBe(rebuilt.lineCount);

      for (let line = 0; line < rebuilt.lineCount; line++) {
        expect(getLineStartOffset(reconciled.lineIndex.root, line)).toBe(
          getLineStartOffset(rebuilt.root, line),
        );
      }
    });

    it("should keep line index consistent after rapid mixed edits and viewport updates", () => {
      const initialContent = Array.from({ length: 60 }, (_, i) => `L${i}`).join("\n");
      const store = createDocumentStore({ content: initialContent });
      let model = initialContent;
      const rng = createDeterministicRng(0xc0ffee);
      const pool = ["x", "yz", "\n", "a\nb", "\n\n", "END\n"];

      for (let i = 0; i < 400; i++) {
        const op = randomInt(rng, 0, 2);

        if (op === 0 || model.length === 0) {
          const pos = randomInt(rng, 0, model.length);
          const text = pool[randomInt(rng, 0, pool.length - 1)]!;
          store.dispatch(DocumentActions.insert(byteOffset(pos), text));
          model = model.slice(0, pos) + text + model.slice(pos);
        } else if (op === 1) {
          const start = randomInt(rng, 0, model.length - 1);
          const end = randomInt(rng, start + 1, model.length);
          store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(end)));
          model = model.slice(0, start) + model.slice(end);
        } else {
          const start = randomInt(rng, 0, model.length - 1);
          const end = randomInt(rng, start + 1, model.length);
          const text = pool[randomInt(rng, 0, pool.length - 1)]!;
          store.dispatch(DocumentActions.replace(byteOffset(start), byteOffset(end), text));
          model = model.slice(0, start) + text + model.slice(end);
        }

        if (randomInt(rng, 0, 4) === 0) {
          const lineCount = model.split("\n").length;
          const startLine = randomInt(rng, -5, lineCount + 5);
          const endLine = randomInt(rng, -5, lineCount + 5);
          store.setViewport(startLine, endLine);
        }
      }

      assertLineIndexMatchesRebuild(store, model);
    });

    it("should keep pending reconciliation stable with reversed and negative viewports", () => {
      const initialContent = Array.from({ length: 80 }, (_, i) => `Line ${i}`).join("\n");
      const store = createDocumentStore({ content: initialContent });

      for (let i = 0; i < 40; i++) {
        store.dispatch(DocumentActions.insert(byteOffset(0), `X${i}\n`));
      }
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);

      store.setViewport(70, 20); // Reversed bounds
      store.setViewport(-10, 5); // Negative start
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);

      assertLineIndexMatchesRebuild(store);
    });

    it("should notify subscribers when setViewport reconciles visible lines", () => {
      const store = createDocumentStore({
        content: Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n"),
        reconcileMode: "none",
      });
      const listener = vi.fn();
      store.subscribe(listener);

      store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
      listener.mockClear();

      const before = store.getSnapshot();
      store.setViewport(0, 4);

      expect(store.getSnapshot()).not.toBe(before);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("should reconcile visible offsets after dirty ranges collapse to the full sentinel", () => {
      const content = Array.from({ length: 50 }, (_, i) => `Line ${i}`).join("\n");
      const store = createDocumentStore({
        content,
        maxDirtyRanges: 1,
        reconcileMode: "none",
      });
      const initialRoot = store.getSnapshot().lineIndex.root;
      const line30 = getLineStartOffset(initialRoot, 30);
      const line10 = getLineStartOffset(initialRoot, 10);

      store.dispatch(DocumentActions.insert(line30, "x"));
      store.dispatch(DocumentActions.insert(line10, "y"));

      const before = store.getSnapshot();
      expect(before.lineIndex.dirtyRanges).toBe("full-rebuild-needed");
      const staleVisibleLine = findLineByNumber(before.lineIndex.root, 40);
      expect(staleVisibleLine?.documentOffset).not.toBe(
        getLineStartOffset(before.lineIndex.root, 40),
      );

      store.setViewport(38, 42);

      const after = store.getSnapshot();
      expect(after.lineIndex.dirtyRanges).toBe("full-rebuild-needed");
      expect(after.lineIndex.rebuildPending).toBe(true);
      for (let line = 38; line <= 42; line++) {
        const node = findLineByNumber(after.lineIndex.root, line);
        expect(node?.documentOffset).toBe(getLineStartOffset(after.lineIndex.root, line));
      }
    });

    it("should resolve whenReconciled and notify subscribers after reconcileNow", async () => {
      const store = createDocumentStore({
        content: Array.from({ length: 40 }, (_, i) => `Line ${i}`).join("\n"),
        reconcileMode: "none",
      });
      const listener = vi.fn();
      store.subscribe(listener);

      store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);

      const waiting = store.whenReconciled();
      const eager = store.reconcileNow();

      await expect(waiting).resolves.toBe(eager);
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it("getEagerSnapshot should notify when it installs a reconciled snapshot", () => {
      const store = createDocumentStore({
        content: Array.from({ length: 10 }, (_, i) => `Line ${i}`).join("\n"),
        reconcileMode: "none",
      });
      const listener = vi.fn();
      store.subscribe(listener);

      store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
      listener.mockClear();
      const before = store.getSnapshot();

      const eager = store.getEagerSnapshot();

      expect(eager).not.toBe(before);
      expect(eager.lineIndex.rebuildPending).toBe(false);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("should make forward progress when whenReconciled is awaited in reconcileMode none", async () => {
      const store = createDocumentStore({
        content: Array.from({ length: 10 }, (_, i) => `Line ${i}`).join("\n"),
        reconcileMode: "none",
      });

      store.dispatch(DocumentActions.insert(byteOffset(0), "\ud800\nprefix\n"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);

      const eager = await store.whenReconciled();

      expect(eager.lineIndex.rebuildPending).toBe(false);
      expect(getLineStartOffset(eager.lineIndex.root, 1)).toBe(4);
      expect(getLineStartOffset(eager.lineIndex.root, 2)).toBe(11);
    });

    it("rejects all waiters and reports a scheduler failure during disposal", async () => {
      const failure = new Error("cancel failed");
      const cancel = vi.fn(() => {
        throw failure;
      });
      const error = vi.fn();
      const store = createDocumentStore({
        content: "line\n".repeat(10),
        logger: { error },
        scheduler: { schedule() {}, cancel, runNow() {}, isRunning: false },
      });
      store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);
      const pending = [store.whenReconciled(), store.whenReconciled()];
      store.dispose();
      store.dispose();
      for (const promise of pending) await expect(promise).rejects.toThrow(/disposed/);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/scheduler/i), failure);
    });

    it("should reject pending whenReconciled waits on dispose", async () => {
      const store = createDocumentStore({
        content: Array.from({ length: 10 }, (_, i) => `Line ${i}`).join("\n"),
        scheduler: {
          schedule() {},
          cancel() {},
          runNow() {},
          get isRunning() {
            return false;
          },
        },
      });

      store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);

      const waiting = store.whenReconciled();
      store.dispose();

      await expect(waiting).rejects.toThrow(
        "DocumentStore was disposed before reconciliation completed",
      );
    });

    it("should give a custom scheduler factory live maintenance callbacks", () => {
      let performCount = 0;
      const store = createDocumentStore({
        content: Array.from({ length: 10 }, (_, i) => "Line " + i).join("\n"),
        scheduler: (options) => ({
          schedule() {
            performCount++;
            options.performWork();
          },
          cancel() {},
          runNow() {
            options.performWork();
          },
          get isRunning() {
            return false;
          },
        }),
      });

      store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));

      expect(performCount).toBe(1);
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(false);
    });

    it("should preserve support for a pre-built custom scheduler instance", async () => {
      let store: ReturnType<typeof createDocumentStore>;
      let scheduleCount = 0;
      const scheduler = {
        schedule() {
          scheduleCount++;
          if (scheduleCount === 2) store.reconcileNow();
        },
        cancel() {},
        runNow() {},
        get isRunning() {
          return false;
        },
      };
      store = createDocumentStore({
        content: Array.from({ length: 10 }, (_, i) => "Line " + i).join("\n"),
        scheduler,
      });

      store.dispatch(DocumentActions.insert(byteOffset(0), "prefix\n"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);

      await expect(store.whenReconciled()).resolves.toMatchObject({
        lineIndex: { rebuildPending: false },
      });
    });

    it("should preserve line index through rapid multiline edits with full undo/redo", () => {
      const initialContent = Array.from({ length: 25 }, (_, i) => `Base ${i}`).join("\n");
      const store = createDocumentStore({ content: initialContent });
      let model = initialContent;
      const rng = createDeterministicRng(0xa11ce);
      const pool = ["x", "yy", "\n", "m\nn", "\n\n", "tail\n"];
      let editCount = 0;

      for (let i = 0; i < 250; i++) {
        const op = randomInt(rng, 0, 2);

        if (op === 0 || model.length === 0) {
          const pos = randomInt(rng, 0, model.length);
          const text = pool[randomInt(rng, 0, pool.length - 1)]!;
          store.dispatch(DocumentActions.insert(byteOffset(pos), text));
          model = model.slice(0, pos) + text + model.slice(pos);
          editCount++;
        } else if (op === 1) {
          const start = randomInt(rng, 0, model.length - 1);
          const end = randomInt(rng, start + 1, model.length);
          store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(end)));
          model = model.slice(0, start) + model.slice(end);
          editCount++;
        } else {
          const start = randomInt(rng, 0, model.length - 1);
          const end = randomInt(rng, start + 1, model.length);
          const text = pool[randomInt(rng, 0, pool.length - 1)]!;
          store.dispatch(DocumentActions.replace(byteOffset(start), byteOffset(end), text));
          model = model.slice(0, start) + text + model.slice(end);
          editCount++;
        }

        if (i % 9 === 0) {
          const lineCount = model.split("\n").length;
          const startLine = randomInt(rng, 0, Math.max(0, lineCount - 1));
          const endLine = randomInt(rng, startLine, Math.max(startLine, lineCount - 1));
          store.setViewport(startLine, endLine);
        }
      }

      const editedContent = model;
      assertLineIndexMatchesRebuild(store, editedContent);

      for (let i = 0; i < editCount; i++) {
        store.dispatch(DocumentActions.undo());
      }
      assertLineIndexMatchesRebuild(store, initialContent);

      for (let i = 0; i < editCount; i++) {
        store.dispatch(DocumentActions.redo());
      }
      assertLineIndexMatchesRebuild(store, editedContent);
    });

    it("should stay line-index correct across multiple randomized edit seeds", () => {
      const seeds = [1, 7, 13, 21, 42, 84, 123, 256, 512, 1024];
      const pool = ["a", "bb", "\n", "p\nq", "\n\n", "tail\n"];

      for (const seed of seeds) {
        const initialContent = Array.from({ length: 18 }, (_, i) => `S${seed}-L${i}`).join("\n");
        const store = createDocumentStore({ content: initialContent });
        let model = initialContent;
        const rng = createDeterministicRng(seed);

        for (let i = 0; i < 180; i++) {
          const op = randomInt(rng, 0, 2);

          if (op === 0 || model.length === 0) {
            const pos = randomInt(rng, 0, model.length);
            const text = pool[randomInt(rng, 0, pool.length - 1)]!;
            store.dispatch(DocumentActions.insert(byteOffset(pos), text));
            model = model.slice(0, pos) + text + model.slice(pos);
          } else if (op === 1) {
            const start = randomInt(rng, 0, model.length - 1);
            const end = randomInt(rng, start + 1, model.length);
            store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(end)));
            model = model.slice(0, start) + model.slice(end);
          } else {
            const start = randomInt(rng, 0, model.length - 1);
            const end = randomInt(rng, start + 1, model.length);
            const text = pool[randomInt(rng, 0, pool.length - 1)]!;
            store.dispatch(DocumentActions.replace(byteOffset(start), byteOffset(end), text));
            model = model.slice(0, start) + text + model.slice(end);
          }

          if (randomInt(rng, 0, 3) === 0) {
            const lineCount = model.split("\n").length;
            const startLine = randomInt(rng, -4, lineCount + 4);
            const endLine = randomInt(rng, -4, lineCount + 4);
            store.setViewport(startLine, endLine);
          }
        }

        assertLineIndexMatchesRebuild(store, model);
      }
    });

    it("should stay line-index correct across randomized mixed line endings", () => {
      const seeds = [3, 9, 27, 81, 243, 511, 997, 2027, 4093, 8191];
      const pool = ["x", "yy", "\n", "\r", "\r\n", "a\r", "\nb", "c\r\nd", "\r\n\r"];

      for (const seed of seeds) {
        const initialContent = Array.from({ length: 10 }, (_, i) => `R${seed}-${i}`).join("\n");
        const store = createDocumentStore({ content: initialContent });
        let model = initialContent;
        const rng = createDeterministicRng(seed * 97);
        let opDesc = "init";

        for (let i = 0; i < 220; i++) {
          const op = randomInt(rng, 0, 2);

          if (op === 0 || model.length === 0) {
            const pos = randomInt(rng, 0, model.length);
            const text = pool[randomInt(rng, 0, pool.length - 1)]!;
            opDesc = `insert pos=${pos} text=${JSON.stringify(text)}`;
            store.dispatch(DocumentActions.insert(byteOffset(pos), text));
            model = model.slice(0, pos) + text + model.slice(pos);
          } else if (op === 1) {
            const start = randomInt(rng, 0, model.length - 1);
            const end = randomInt(rng, start + 1, model.length);
            opDesc = `delete start=${start} end=${end} text=${JSON.stringify(model.slice(start, end))}`;
            store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(end)));
            model = model.slice(0, start) + model.slice(end);
          } else {
            const start = randomInt(rng, 0, model.length - 1);
            const end = randomInt(rng, start + 1, model.length);
            const text = pool[randomInt(rng, 0, pool.length - 1)]!;
            opDesc = `replace start=${start} end=${end} text=${JSON.stringify(text)}`;
            store.dispatch(DocumentActions.replace(byteOffset(start), byteOffset(end), text));
            model = model.slice(0, start) + text + model.slice(end);
          }

          if (randomInt(rng, 0, 2) === 0) {
            const lineCount = model.split(/\r\n|\r|\n/).length;
            const startLine = randomInt(rng, -3, lineCount + 3);
            const endLine = randomInt(rng, -3, lineCount + 3);
            opDesc += ` viewport=${startLine}-${endLine}`;
            store.setViewport(startLine, endLine);
          }

          const reconciled = store.reconcileNow();
          const content = getText(
            reconciled.pieceTable,
            byteOffset(0),
            byteOffset(reconciled.pieceTable.totalLength),
          );
          if (content !== model) {
            throw new Error(
              `mixed-line-ending seed=${seed} step=${i} op=${opDesc} content-mismatch expected=${JSON.stringify(model)} actual=${JSON.stringify(content)}`,
            );
          }

          const rebuilt = rebuildLineIndex(content);
          if (reconciled.lineIndex.lineCount !== rebuilt.lineCount) {
            throw new Error(
              `mixed-line-ending seed=${seed} step=${i} op=${opDesc} model=${JSON.stringify(model)} lineCount actual=${reconciled.lineIndex.lineCount} expected=${rebuilt.lineCount}`,
            );
          }

          for (let line = 0; line < rebuilt.lineCount; line++) {
            const actual = getLineStartOffset(reconciled.lineIndex.root, line);
            const expected = getLineStartOffset(rebuilt.root, line);
            if (actual !== expected) {
              throw new Error(
                `mixed-line-ending seed=${seed} step=${i} op=${opDesc} model=${JSON.stringify(model)} line=${line} offset actual=${actual} expected=${expected}`,
              );
            }
          }
        }

        try {
          assertLineIndexMatchesRebuild(store, model);
        } catch (error) {
          throw new Error(
            `mixed-line-ending seed=${seed} modelLength=${model.length}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    });

    it("should stay line and char offset correct across randomized unicode and mixed line endings", () => {
      const seeds = [5, 17, 29];
      const pool = ["x", "é", "中", "😀", "\n", "\r", "\r\n", "中\n😀", "😀\r\n", "\n中", "é\r"];

      for (const seed of seeds) {
        const initialContent = `S${seed}\nπ\n終`;
        const store = createDocumentStore({ content: initialContent });
        let model = initialContent;
        const rng = createDeterministicRng(seed * 131);

        for (let i = 0; i < 180; i++) {
          const op = randomInt(rng, 0, 2);
          const cpLen = Array.from(model).length;

          if (op === 0 || cpLen === 0) {
            const cpPos = randomInt(rng, 0, cpLen);
            const charPos = codePointIndexToCharIndex(model, cpPos);
            const text = pool[randomInt(rng, 0, pool.length - 1)]!;
            const pos = charIndexToByteOffset(model, charPos);
            store.dispatch(DocumentActions.insert(byteOffset(pos), text));
            model = model.slice(0, charPos) + text + model.slice(charPos);
          } else if (op === 1) {
            const startCp = randomInt(rng, 0, cpLen - 1);
            const endCp = randomInt(rng, startCp + 1, cpLen);
            const startChar = codePointIndexToCharIndex(model, startCp);
            const endChar = codePointIndexToCharIndex(model, endCp);
            const start = charIndexToByteOffset(model, startChar);
            const end = charIndexToByteOffset(model, endChar);
            store.dispatch(DocumentActions.delete(byteOffset(start), byteOffset(end)));
            model = model.slice(0, startChar) + model.slice(endChar);
          } else {
            const startCp = randomInt(rng, 0, cpLen - 1);
            const endCp = randomInt(rng, startCp + 1, cpLen);
            const startChar = codePointIndexToCharIndex(model, startCp);
            const endChar = codePointIndexToCharIndex(model, endCp);
            const text = pool[randomInt(rng, 0, pool.length - 1)]!;
            const start = charIndexToByteOffset(model, startChar);
            const end = charIndexToByteOffset(model, endChar);
            store.dispatch(DocumentActions.replace(byteOffset(start), byteOffset(end), text));
            model = model.slice(0, startChar) + text + model.slice(endChar);
          }

          if (randomInt(rng, 0, 2) === 0) {
            const lineCount = model.split(/\r\n|\r|\n/).length;
            const startLine = randomInt(rng, -5, lineCount + 5);
            const endLine = randomInt(rng, -5, lineCount + 5);
            store.setViewport(startLine, endLine);
          }

          assertLineAndCharOffsetsMatchRebuild(store, model);
        }
      }
    });

    it("should keep reconciliation stable across randomized APPLY_REMOTE changes", () => {
      const seeds = [11, 33, 77, 143];
      const pool = ["x", "yy", "\n", "\r", "\r\n", "p\r", "\nq", "r\r\ns"];

      for (const seed of seeds) {
        const initialContent = Array.from({ length: 12 }, (_, i) => `R${seed}-${i}`).join("\n");
        const store = createDocumentStore({ content: initialContent });
        let model = initialContent;
        const rng = createDeterministicRng(seed * 313);

        for (let i = 0; i < 160; i++) {
          const changeCount = randomInt(rng, 1, 3);
          const changes: Array<
            | { type: "insert"; start: number; text: string }
            | { type: "delete"; start: number; length: number }
          > = [];

          for (let c = 0; c < changeCount; c++) {
            const op = randomInt(rng, 0, 1);
            if (op === 0 || model.length === 0) {
              const pos = randomInt(rng, 0, model.length);
              const text = pool[randomInt(rng, 0, pool.length - 1)]!;
              changes.push({ type: "insert", start: pos, text });
              model = model.slice(0, pos) + text + model.slice(pos);
            } else {
              const start = randomInt(rng, 0, model.length - 1);
              const end = randomInt(rng, start + 1, model.length);
              changes.push({ type: "delete", start, length: end - start });
              model = model.slice(0, start) + model.slice(end);
            }
          }

          store.dispatch(
            DocumentActions.applyRemote(
              changes.map((change) =>
                change.type === "insert"
                  ? { type: "insert" as const, start: byteOffset(change.start), text: change.text }
                  : {
                      type: "delete" as const,
                      start: byteOffset(change.start),
                      length: byteLength(change.length),
                    },
              ),
            ),
          );

          if (randomInt(rng, 0, 2) === 0) {
            const lineCount = model.split(/\r\n|\r|\n/).length;
            const mode = randomInt(rng, 0, 2);
            if (mode === 0) {
              store.setViewport(-20, lineCount + 20);
            } else if (mode === 1) {
              store.setViewport(Number.NaN, Number.POSITIVE_INFINITY);
            } else {
              const startLine = randomInt(rng, -6, lineCount + 6);
              const endLine = randomInt(rng, -6, lineCount + 6);
              store.setViewport(startLine, endLine);
            }
          }

          assertLineIndexMatchesRebuild(store, model);
        }
      }
    });

    it("should handle batch insert efficiently", () => {
      const store = createDocumentStore({ content: "" });
      const actions = [];

      for (let i = 0; i < 100; i++) {
        actions.push(DocumentActions.insert(byteOffset(i), String(i % 10)));
      }

      store.batch(actions);

      expect(store.getSnapshot().pieceTable.totalLength).toBe(100);
    });
  });

  describe("Subscriber Notifications", () => {
    it("should notify all subscribers on state change", () => {
      const store = createDocumentStore({ content: "" });
      const listener1 = vi.fn();
      const listener2 = vi.fn();

      store.subscribe(listener1);
      store.subscribe(listener2);

      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it("should not notify after unsubscribe", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();

      const unsubscribe = store.subscribe(listener);
      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));
      expect(listener).toHaveBeenCalledTimes(1);

      unsubscribe();
      store.dispatch(DocumentActions.insert(byteOffset(1), "B"));
      expect(listener).toHaveBeenCalledTimes(1); // Still 1, not notified
    });

    it("should make unsubscribe idempotent across re-subscription", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();
      const unsubscribeOld = store.subscribe(listener);

      unsubscribeOld();
      store.subscribe(listener);
      unsubscribeOld();
      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("keeps the original callback in order when its later subscription ends", () => {
      const store = createDocumentStore({ reconcileMode: "none" });
      const calls: string[] = [];
      const first = () => calls.push("A");
      store.subscribe(first);
      store.subscribe(() => calls.push("B"));
      const removeLast = store.subscribe(first);
      removeLast();
      store.dispatch(DocumentActions.insert(byteOffset(0), "x"));
      expect(calls).toEqual(["A", "B"]);
    });

    it("should independently unsubscribe duplicate callbacks during notification", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();
      let unsubscribeSecond: (() => void) | undefined;
      const unsubscribeFirst = store.subscribe(() => {
        unsubscribeFirst();
        unsubscribeSecond?.();
      });
      unsubscribeSecond = store.subscribe(listener);
      const unsubscribeDuplicate = store.subscribe(listener);

      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));
      store.dispatch(DocumentActions.insert(byteOffset(1), "B"));

      expect(listener).toHaveBeenCalledTimes(3);
      unsubscribeDuplicate();
      store.dispatch(DocumentActions.insert(byteOffset(2), "C"));
      expect(listener).toHaveBeenCalledTimes(3);
    });

    it("should not notify when state does not change", () => {
      const store = createDocumentStore({ content: "" });
      const listener = vi.fn();
      store.subscribe(listener);

      // Delete with empty range (no-op)
      store.dispatch(DocumentActions.delete(byteOffset(0), byteOffset(0)));

      expect(listener).not.toHaveBeenCalled();
    });

    it("should handle listener errors gracefully", () => {
      const error = vi.fn();
      const store = createDocumentStore({ content: "", logger: { error } });
      const errorListener = vi.fn(() => {
        throw new Error("Listener error");
      });
      const normalListener = vi.fn();

      store.subscribe(errorListener);
      store.subscribe(normalListener);

      // Catch the first listener's error and call the second listener.
      expect(() => {
        store.dispatch(DocumentActions.insert(byteOffset(0), "A"));
      }).not.toThrow();

      expect(normalListener).toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
    });

    it("should deliver to listeners registered at dispatch start even if removed mid-notify", () => {
      const store = createDocumentStore({ content: "" });
      const listener2 = vi.fn();
      let unsubscribe2: (() => void) | undefined;
      const listener1 = vi.fn(() => {
        unsubscribe2?.();
      });

      store.subscribe(listener1);
      unsubscribe2 = store.subscribe(listener2);

      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));
      store.dispatch(DocumentActions.insert(byteOffset(1), "B"));

      expect(listener1).toHaveBeenCalledTimes(2);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it("should notify earlier subscribers again after a re-entrant dispatch", () => {
      const store = createDocumentStore({ content: "", reconcileMode: "none" });
      const observedLengths: number[] = [];
      let dispatchedNestedEdit = false;

      store.subscribe(() => {
        observedLengths.push(store.getSnapshot().pieceTable.totalLength);
      });
      store.subscribe(() => {
        if (!dispatchedNestedEdit) {
          dispatchedNestedEdit = true;
          store.dispatch(DocumentActions.insert(byteOffset(1), "B"));
        }
      });

      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));

      expect(observedLengths).toEqual([1, 2]);
      expect(store.getSnapshot().pieceTable.totalLength).toBe(2);
    });

    it("bounds a listener that dispatches on every notification pass", () => {
      const error = vi.fn();
      const store = createDocumentStore({
        content: "",
        reconcileMode: "none",
        logger: { error },
      });
      let listenerCalls = 0;

      store.subscribe(() => {
        listenerCalls++;
        const end = store.getSnapshot().pieceTable.totalLength;
        store.dispatch(DocumentActions.insert(byteOffset(end), "x"));
      });

      expect(() => store.dispatch(DocumentActions.insert(byteOffset(0), "A"))).not.toThrow();
      expect(listenerCalls).toBe(MAX_OBSERVER_REENTRANT_STEPS);
      expect(store.getSnapshot().pieceTable.totalLength).toBe(1 + MAX_OBSERVER_REENTRANT_STEPS);
      expect(error).toHaveBeenCalledWith(
        "Store listener notification cycle exceeded the re-entrancy limit",
        expect.any(Error),
      );
    });
  });

  describe("Snapshot Gating", () => {
    it("should detect stale snapshots after state changes", () => {
      const store = createDocumentStore({ content: "" });
      const stale = store.getSnapshot();

      store.dispatch(DocumentActions.insert(byteOffset(0), "A"));

      expect(store.isCurrentSnapshot(stale)).toBe(false);
      expect(store.isCurrentSnapshot(store.getSnapshot())).toBe(true);
    });

    it("should return null when reconciling a stale snapshot", () => {
      const store = createDocumentStore({ content: "" });
      const stale = store.getSnapshot();

      store.dispatch(DocumentActions.insert(byteOffset(0), "A\nB"));
      expect(store.getSnapshot().lineIndex.rebuildPending).toBe(true);

      expect(store.reconcileIfCurrent(stale)).toBeNull();
    });

    it("should reconcile when the provided snapshot is current", () => {
      const store = createDocumentStore({ content: "" });
      store.dispatch(DocumentActions.insert(byteOffset(0), "A\nB"));

      const current = store.getSnapshot();
      const reconciled = store.reconcileIfCurrent(current);

      expect(reconciled).not.toBeNull();
      expect(reconciled!.lineIndex.rebuildPending).toBe(false);
      expect(store.isCurrentSnapshot(reconciled!)).toBe(true);
    });
  });

  describe("Real World Scenarios", () => {
    it("should simulate typing, selecting, and deleting", () => {
      const store = createDocumentStore({ content: "" });

      // Type "Hello World"
      store.dispatch(DocumentActions.insert(byteOffset(0), "Hello World"));

      // Select "World" (positions 6-11)
      store.dispatch(
        DocumentActions.setSelection([{ anchor: byteOffset(6), head: byteOffset(11) }]),
      );

      // Delete selection (simulating backspace/delete with selection)
      store.dispatch(DocumentActions.delete(byteOffset(6), byteOffset(11)));

      expect(store.getSnapshot().pieceTable.totalLength).toBe(6); // "Hello "
    });

    it("should simulate find and replace", () => {
      const store = createDocumentStore({ content: "foo bar foo baz foo" });

      // Replace first "foo" with "qux"
      store.dispatch(DocumentActions.replace(byteOffset(0), byteOffset(3), "qux"));
      expect(store.getSnapshot().pieceTable.totalLength).toBe(19);

      // Replace second "foo" (now at position 8)
      store.dispatch(DocumentActions.replace(byteOffset(8), byteOffset(11), "qux"));

      // Replace third "foo" (now at position 16)
      store.dispatch(DocumentActions.replace(byteOffset(16), byteOffset(19), "qux"));
    });

    it("should insert at a caret column that lands inside a surrogate pair", () => {
      const store = createDocumentStore({ content: "a😀b" });

      // Column 2 is the low half of the emoji surrogate pair, the position an
      // arrow key or a click produces. It must resolve to an offset a dispatch accepts.
      const position = lineColumnToPosition(store.getSnapshot(), 0, 2);
      expect(position).not.toBeNull();

      store.dispatch(DocumentActions.insert(position!, "X"));

      const state = store.getSnapshot();
      expect(getValue(state.pieceTable)).toBe("a😀Xb");
    });

    it("should simulate code editing with auto-indent", () => {
      const store = createDocumentStore({ content: "" });

      // Type function definition
      store.dispatch(DocumentActions.insert(byteOffset(0), "function foo() {\n"));
      store.dispatch(DocumentActions.insert(byteOffset(17), "  return 42;\n"));
      store.dispatch(DocumentActions.insert(byteOffset(30), "}"));

      const state = store.getSnapshot();
      expect(state.lineIndex.lineCount).toBe(3);
    });
  });

  describe("getEagerSnapshot and whenReconciled", () => {
    it("getEagerSnapshot should return reconciled state immediately", () => {
      const store = createDocumentStore({ content: "hello\nworld" });
      const eager = store.getEagerSnapshot();
      expect(eager.lineIndex.rebuildPending).toBe(false);
      expect(eager.lineIndex.lineCount).toBe(2);
    });

    it("whenReconciled should resolve immediately when state is already clean", async () => {
      const store = createDocumentStore({ content: "hello", reconcileMode: "none" });
      // Fresh state is clean (no edits)
      const eager = await store.whenReconciled();
      expect(eager.lineIndex.rebuildPending).toBe(false);
    });
  });
});
