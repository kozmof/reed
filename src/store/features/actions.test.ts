/**
 * Tests for serializeAction and deserializeAction.
 * Verifies round-trip correctness for all action types, including transaction
 * actions whose serialization was previously untested.
 */

import { runInNewContext } from "node:vm";
import { describe, it, expect } from "vitest";
import { validateAction, type DocumentAction } from "../../types/actions.js";
import { DocumentActions, serializeAction, deserializeAction } from "./actions.js";
import { createDocumentStore } from "./store.js";
import { byteOffset, attentionID } from "../../types/branded.js";
import type { SelectionRange } from "../../types/state.js";
import type { NonEmptyReadonlyArray } from "../../types/utils.js";

describe("chunk byte validation", () => {
  it("accepts foreign bytes and Reed's read-only views for single and batch loads", () => {
    const bytes: Uint8Array = runInNewContext("Uint8Array.of(97, 98)");
    for (const data of [bytes, DocumentActions.loadChunk(0, bytes).data]) {
      const chunk = { chunkIndex: 0, data };
      expect(validateAction({ type: "LOAD_CHUNK", ...chunk }).valid).toBe(true);
      expect(validateAction({ type: "LOAD_CHUNKS", chunks: [chunk] }).valid).toBe(true);
    }
  });

  it("rejects other views even with a misleading tag", () => {
    const data = Object.defineProperty(new Uint16Array(2), Symbol.toStringTag, {
      value: "Uint8Array",
    });
    const chunk = { chunkIndex: 0, data };
    expect(validateAction({ type: "LOAD_CHUNK", ...chunk }).valid).toBe(false);
    expect(validateAction({ type: "LOAD_CHUNKS", chunks: [chunk] }).valid).toBe(false);
  });
});

describe("serializeAction / deserializeAction", () => {
  describe("round-trips", () => {
    const cases: Array<[string, DocumentAction]> = [
      ["INSERT", DocumentActions.insert(byteOffset(0), "hello")],
      ["DELETE", DocumentActions.delete(byteOffset(2), byteOffset(7))],
      ["REPLACE", DocumentActions.replace(byteOffset(0), byteOffset(3), "xyz")],
      [
        "SET_SELECTION",
        DocumentActions.setSelection([{ anchor: byteOffset(0), head: byteOffset(5) }]),
      ],
      ["UNDO", DocumentActions.undo()],
      ["REDO", DocumentActions.redo()],
      ["HISTORY_CLEAR", DocumentActions.historyClear()],
      ["EVICT_CHUNK", DocumentActions.evictChunk(3)],
      ["APPLY_REMOTE (empty)", DocumentActions.applyRemote([])],
      ["CREATE_ATTENTION", DocumentActions.createAttention(byteOffset(6), byteOffset(11))],
      ["DELETE_ATTENTION", DocumentActions.deleteAttention(attentionID("a0"))],
    ];

    it.each(cases)("%s serializes to valid JSON", (_, action) => {
      const json = serializeAction(action);
      expect(() => JSON.parse(json)).not.toThrow();
    });

    it.each(cases)("%s round-trips correctly", (_, action) => {
      const deserialized = deserializeAction(serializeAction(action));
      expect(deserialized).toEqual(action);
      expect(deserialized.type).toBe(action.type);
    });

    it("preserves missing timestamps on all edit types", () => {
      const start = byteOffset(0);
      const end = byteOffset(1);
      const actions: DocumentAction[] = [
        { type: "INSERT", start, text: "x" },
        { type: "DELETE", start, end },
        { type: "REPLACE", start, end, text: "x" },
        { type: "APPLY_EDITS", edits: [{ start, end, text: "x" }] },
        {
          type: "APPLY_TABLE_CHANGES",
          changes: [{ type: "cell-set", row: [0, 0], column: 0, value: "x" }],
        },
      ];
      for (const action of actions) {
        const restored = deserializeAction(serializeAction(action));
        expect(restored).toStrictEqual(action);
        expect(Object.isFrozen(restored)).toBe(true);
      }
    });

    it("uses revision time when replaying a timestamp-less edit after a timed edit", () => {
      const doc = createDocumentStore({ undoGroupTimeout: 10 });
      doc.dispatch(DocumentActions.insert(byteOffset(0), "a", undefined, 0));
      const next = doc.dispatch(deserializeAction('{"type":"INSERT","start":1,"text":"b"}'));
      expect(next.history.undoStack?.top.timestamp).toBe(1);
      expect(doc.dispatch(DocumentActions.undo()).pieceTable.totalLength).toBe(0);
      doc.dispose();
    });

    it("LOAD_CHUNK preserves Uint8Array data through base64 encoding", () => {
      const data = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f]); // "Hello"
      const action = DocumentActions.loadChunk(0, data);
      const deserialized = deserializeAction(serializeAction(action));
      expect(deserialized.type).toBe("LOAD_CHUNK");
      if (deserialized.type === "LOAD_CHUNK") {
        expect(deserialized.data).toBeInstanceOf(Uint8Array);
        expect(Array.from(deserialized.data)).toEqual(Array.from(data));
      }
    });

    it("LOAD_CHUNKS preserves every buffer through base64 encoding", () => {
      const action = DocumentActions.loadChunks([
        { chunkIndex: 2, data: new Uint8Array([1, 2, 3]) },
        { chunkIndex: 5, data: new Uint8Array([254, 255]) },
      ]);
      const restored = deserializeAction(serializeAction(action));

      expect(restored.type).toBe("LOAD_CHUNKS");
      if (restored.type === "LOAD_CHUNKS") {
        expect(restored.chunks.map((chunk) => chunk.chunkIndex)).toEqual([2, 5]);
        expect(Array.from(restored.chunks[0]!.data)).toEqual([1, 2, 3]);
        expect(Array.from(restored.chunks[1]!.data)).toEqual([254, 255]);
        expect(() => ((restored.chunks[0]!.data as Uint8Array)[0] = 9)).toThrow(TypeError);
      }
    });

    it("LOAD_CHUNK with empty Uint8Array round-trips correctly", () => {
      const action = DocumentActions.loadChunk(1, new Uint8Array(0));
      const deserialized = deserializeAction(serializeAction(action));
      expect(deserialized.type).toBe("LOAD_CHUNK");
      if (deserialized.type === "LOAD_CHUNK") {
        expect(deserialized.data).toBeInstanceOf(Uint8Array);
        expect(deserialized.data.length).toBe(0);
      }
    });

    it("LOAD_CHUNK with a large Uint8Array round-trips without stack overflow", () => {
      const data = new Uint8Array(300_000);
      for (let i = 0; i < data.length; i++) {
        data[i] = i % 251;
      }

      const json = serializeAction(DocumentActions.loadChunk(2, data));
      const deserialized = deserializeAction(json);

      expect(deserialized.type).toBe("LOAD_CHUNK");
      if (deserialized.type === "LOAD_CHUNK") {
        expect(deserialized.data.length).toBe(data.length);
        expect(deserialized.data[0]).toBe(data[0]);
        expect(deserialized.data[12345]).toBe(data[12345]);
        expect(deserialized.data[data.length - 1]).toBe(data[data.length - 1]);
      }
    });

    it("INSERT with unicode text round-trips correctly", () => {
      const action = DocumentActions.insert(byteOffset(0), "😀 hello\nworld");
      const deserialized = deserializeAction(serializeAction(action));
      expect(deserialized).toEqual(action);
    });
  });
  // =============================================================================
  // Action immutability tests
  // =============================================================================

  describe("DocumentActions immutability", () => {
    it("snapshots and freezes selection payloads", () => {
      const selection = [{ anchor: byteOffset(0), head: byteOffset(5) }] satisfies [SelectionRange];
      const action = DocumentActions.insert(byteOffset(0), "x", selection);

      selection[0]!.head = byteOffset(9);

      expect(action.selection).toEqual([{ anchor: byteOffset(0), head: byteOffset(5) }]);
      expect(Object.isFrozen(action.selection)).toBe(true);
      expect(Object.isFrozen(action.selection?.[0])).toBe(true);
      expect(
        () =>
          ((action.selection as unknown as Array<{ anchor: number; head: number }>)[0]!.head = 1),
      ).toThrow(TypeError);
    });

    it("rejects empty inline selections at runtime", () => {
      const empty = [] as unknown as NonEmptyReadonlyArray<SelectionRange>;
      const factories = [
        () => DocumentActions.insert(byteOffset(0), "x", empty),
        () => DocumentActions.delete(byteOffset(0), byteOffset(1), empty),
        () => DocumentActions.replace(byteOffset(0), byteOffset(1), "x", empty),
        () => DocumentActions.insertComposed(byteOffset(0), byteOffset(1), "x", empty),
      ];

      for (const create of factories) {
        expect(create).toThrow(new TypeError("Selection ranges must be non-empty"));
      }
    });

    it("snapshots and freezes remote changes", () => {
      const changes = [{ type: "insert" as const, start: byteOffset(1), text: "A" as string }];
      const action = DocumentActions.applyRemote(changes);

      changes[0]!.text = "B";

      expect(action.changes).toEqual([{ type: "insert", start: byteOffset(1), text: "A" }]);
      expect(Object.isFrozen(action.changes)).toBe(true);
      expect(Object.isFrozen(action.changes[0])).toBe(true);
    });

    it("copies LOAD_CHUNK data and exposes it as runtime read-only", () => {
      const data = new Uint8Array([1, 2, 3]);
      const action = DocumentActions.loadChunk(0, data);

      data[0] = 9;

      expect(Array.from(action.data)).toEqual([1, 2, 3]);
      expect(action.data).toBeInstanceOf(Uint8Array);
      expect(() => ((action.data as Uint8Array)[0] = 7)).toThrow(TypeError);
    });

    it("snapshots and freezes chunk metadata payloads", () => {
      const metadata = [{ chunkIndex: 0, byteLength: 10, lineCount: 2 }];
      const action = DocumentActions.declareChunkMetadata(metadata);

      metadata[0]!.lineCount = 99;

      expect(action.metadata).toEqual([{ chunkIndex: 0, byteLength: 10, lineCount: 2 }]);
      expect(Object.isFrozen(action.metadata)).toBe(true);
      expect(Object.isFrozen(action.metadata[0])).toBe(true);
    });

    it("normalizes deserialized edit actions to the same frozen shape", () => {
      const action = deserializeAction(
        JSON.stringify({
          type: "INSERT",
          start: 0,
          text: "x",
          timestamp: 123,
          selection: [{ anchor: 0, head: 1 }],
        }),
      );

      expect(action.type).toBe("INSERT");
      expect(Object.isFrozen(action)).toBe(true);

      if (action.type === "INSERT") {
        expect(action.timestamp).toBe(123);
        expect(action.selection).toEqual([{ anchor: byteOffset(0), head: byteOffset(1) }]);
        expect(Object.isFrozen(action.selection)).toBe(true);
        expect(Object.isFrozen(action.selection?.[0])).toBe(true);
        expect(
          () =>
            ((action.selection as unknown as Array<{ anchor: number; head: number }>)[0]!.head = 2),
        ).toThrow(TypeError);
      }
    });

    it("normalizes deserialized LOAD_CHUNK actions to runtime read-only buffers", () => {
      const action = deserializeAction(
        JSON.stringify({ type: "LOAD_CHUNK", chunkIndex: 0, data: "AQID" }),
      );

      expect(action.type).toBe("LOAD_CHUNK");
      expect(Object.isFrozen(action)).toBe(true);

      if (action.type === "LOAD_CHUNK") {
        expect(Array.from(action.data)).toEqual([1, 2, 3]);
        expect(() => ((action.data as Uint8Array)[0] = 9)).toThrow(TypeError);
      }
    });
  });

  // =============================================================================
  // Error cases
  // =============================================================================

  describe("deserializeAction errors", () => {
    it("throws on invalid JSON", () => {
      expect(() => deserializeAction("not json")).toThrow();
    });

    it("throws on unknown action type", () => {
      expect(() => deserializeAction(JSON.stringify({ type: "UNKNOWN_ACTION" }))).toThrow(
        /Invalid deserialized action/,
      );
    });

    it("throws on missing required fields (INSERT without text)", () => {
      expect(() => deserializeAction(JSON.stringify({ type: "INSERT", start: 0 }))).toThrow(
        /Invalid deserialized action/,
      );
    });

    it("throws on invalid numeric invariants", () => {
      expect(() =>
        deserializeAction(JSON.stringify({ type: "INSERT", start: 1.5, text: "x" })),
      ).toThrow(/Invalid deserialized action/);
      expect(() =>
        deserializeAction(JSON.stringify({ type: "LOAD_CHUNK", chunkIndex: -1, data: "" })),
      ).toThrow(/Invalid deserialized action/);
    });

    it("throws on malformed base64 payloads", () => {
      expect(() =>
        deserializeAction(JSON.stringify({ type: "LOAD_CHUNK", chunkIndex: 0, data: "AA*A" })),
      ).toThrow(/Invalid base64 payload/);
      expect(() =>
        deserializeAction(JSON.stringify({ type: "LOAD_CHUNK", chunkIndex: 0, data: "ĀAAA" })),
      ).toThrow(/Invalid base64 payload/);
    });

    it("throws on non-object input", () => {
      expect(() => deserializeAction(JSON.stringify(null))).toThrow();
      expect(() => deserializeAction(JSON.stringify(42))).toThrow();
    });

    it("throws on base64 with invalid length (not a multiple of 4)", () => {
      expect(() =>
        deserializeAction(JSON.stringify({ type: "LOAD_CHUNK", chunkIndex: 0, data: "ABCDE" })),
      ).toThrow("Invalid base64 payload length");
    });

    it("throws on base64 with padding in a non-final block", () => {
      // "AB==" is valid as a final block but invalid in the middle of a multi-block payload
      expect(() =>
        deserializeAction(JSON.stringify({ type: "LOAD_CHUNK", chunkIndex: 0, data: "AB==ABCD" })),
      ).toThrow("Invalid base64 payload");
    });

    it("throws on base64 with single '=' without matching '='", () => {
      // Reject "AB=C" because a single padding character must be in the last position.
      expect(() =>
        deserializeAction(JSON.stringify({ type: "LOAD_CHUNK", chunkIndex: 0, data: "AB=C" })),
      ).toThrow("Invalid base64 payload");
    });

    it("deserializes DECLARE_CHUNK_METADATA correctly", () => {
      const metadata = [{ chunkIndex: 0, byteLength: 100, lineCount: 5 }];
      const action = deserializeAction(
        JSON.stringify({ type: "DECLARE_CHUNK_METADATA", metadata }),
      );
      expect(action.type).toBe("DECLARE_CHUNK_METADATA");
      if (action.type === "DECLARE_CHUNK_METADATA") {
        expect(action.metadata).toEqual(metadata);
      }
    });
  });

  describe("DocumentActions.insertComposed", () => {
    it("returns a REPLACE action with the composed text", () => {
      const action = DocumentActions.insertComposed(byteOffset(0), byteOffset(3), "hello");
      expect(action.type).toBe("REPLACE");
      expect(action.start).toBe(0);
      expect(action.end).toBe(3);
      expect(action.text).toBe("hello");
    });

    it("passes selection through to the REPLACE action", () => {
      const selection = [{ anchor: byteOffset(0), head: byteOffset(5) }] satisfies [SelectionRange];
      const action = DocumentActions.insertComposed(
        byteOffset(1),
        byteOffset(4),
        "日本語",
        selection,
      );
      expect(action.type).toBe("REPLACE");
      expect(action.selection).toEqual(selection);
    });
  });
});
