import { describe, expect, it } from "vitest";
import {
  attention,
  checkpoint,
  diff,
  events,
  history,
  position,
  query,
  rendering,
  scan,
  store,
  type AttentionApi,
  type CheckpointApi,
  type HistoryApi,
  type MarkSavedAction,
  type QueryApi,
  type RenderingApi,
  type ScanApi,
} from "./index.js";

describe("public package entry point", () => {
  it("initializes every runtime namespace", () => {
    expect(attention.emptyState).toBeDefined();
    expect(checkpoint.create).toBeTypeOf("function");
    expect(diff.diff).toBeTypeOf("function");
    expect(events.createEventEmitter).toBeTypeOf("function");
    expect(history.canUndo).toBeTypeOf("function");
    expect(query.getLength).toBeTypeOf("function");
    expect(rendering.getVisibleLines).toBeTypeOf("function");
    expect(scan.getValue).toBeTypeOf("function");
    expect(store.createDocumentStore).toBeTypeOf("function");
  });

  it("exports contracts for every typed namespace and save action", () => {
    const contracts: [AttentionApi, CheckpointApi, HistoryApi, QueryApi, RenderingApi, ScanApi] = [
      attention,
      checkpoint,
      history,
      query,
      rendering,
      scan,
    ];
    expect(contracts).toHaveLength(6);

    const savedAction: MarkSavedAction = store.DocumentActions.markSaved(1);
    expect(savedAction.timestamp).toBe(1);
  });

  it("preserves table and event methods on the transaction callback parameter", () => {
    const document = store.createDocumentStoreWithEvents({ content: "a\n", table: {} });
    const value: string | null = store.withTransaction(document, (tx) => {
      tx.addEventListener("table-change", () => {});
      tx.table.setCell(0, 0, "b");
      return query.getCellText(tx.getSnapshot(), 0, 0);
    });
    expect(value).toBe("b");
    expect(store.withTransaction<number>(document, () => 42)).toBe(42);
  });

  it("rejects sparse arrays and out-of-bounds batches before dispatch", () => {
    const document = store.createDocumentStore({ content: "a\n", table: {} });
    const before = document.getSnapshot();
    const sparse: unknown[] = [];
    sparse.length = 1;
    for (const action of [
      { type: "APPLY_TABLE_CHANGES", changes: sparse },
      {
        type: "APPLY_TABLE_CHANGES",
        changes: [{ type: "row-delete", id: "op", rows: sparse }],
      },
      { type: "SET_SELECTION", ranges: sparse },
      { type: "INSERT", start: 0, text: "x", selection: sparse },
      { type: "APPLY_EDITS", edits: [{ start: 0, end: 3, text: "" }] },
    ]) {
      expect(store.validateAction(action, 2).valid).toBe(false);
      expect(() => store.dispatchValidated(document, action)).toThrow("Invalid document action");
      expect(document.getSnapshot()).toBe(before);
    }
  });

  it("round-trips a store through the checkpoint namespace", () => {
    const documentStore = store.createDocumentStore({
      content: "checkpoint me",
      reconcileMode: "none",
    });
    documentStore.dispatch(store.DocumentActions.insert(position.byteOffset(0), "please "));

    const encoded = checkpoint.encode(documentStore.getEagerSnapshot());
    expect(checkpoint.isCheckpoint(JSON.parse(encoded))).toBe(true);

    const restored = store.createDocumentStoreFromCheckpoint(JSON.parse(encoded));
    expect(scan.getValue(restored.getSnapshot().pieceTable)).toBe("please checkpoint me");

    documentStore.dispose();
    restored.dispose();
  });

  it("executes façade-defined position and eviction helpers", () => {
    const documentStore = store.createDocumentStore({
      content: "😀x",
      reconcileMode: "none",
    });
    const state = documentStore.getEagerSnapshot();

    expect(query.isUtf8Boundary(state.pieceTable, position.byteOffset(0))).toBe(true);
    expect(query.isUtf8Boundary(state.pieceTable, position.byteOffset(1))).toBe(false);
    expect(query.isUtf8Boundary(state.pieceTable, position.byteOffset(4))).toBe(true);

    expect(position.selectionRange(0, 2, state)).toEqual({ anchor: 0, head: 4 });
    expect(store.didEvict(state, state, 0)).toBe(false);
    documentStore.dispose();

    const chunkStore = store.createDocumentStore({ chunked: true, reconcileMode: "none" });
    chunkStore.dispatch(store.DocumentActions.loadChunk(0, new TextEncoder().encode("abcdefgh")));
    const beforeEviction = chunkStore.getSnapshot();
    chunkStore.dispatch(store.DocumentActions.evictChunk(0));
    const afterEviction = chunkStore.getSnapshot();

    expect(store.didEvict(beforeEviction, afterEviction, 0)).toBe(true);
    chunkStore.dispose();
  });

  it("rejects edits and selections that split a UTF-8 sequence", () => {
    const documentStore = store.createDocumentStore({ content: "A😀B", reconcileMode: "none" });
    const before = documentStore.getSnapshot();

    expect(() =>
      documentStore.dispatch(store.DocumentActions.insert(position.byteOffset(2), "x")),
    ).toThrow(/UTF-8 code-point boundary/);
    expect(() =>
      documentStore.dispatch(
        store.DocumentActions.delete(position.byteOffset(1), position.byteOffset(3)),
      ),
    ).toThrow(/UTF-8 code-point boundary/);
    expect(() =>
      documentStore.dispatch(
        store.DocumentActions.setSelection([
          { anchor: position.byteOffset(2), head: position.byteOffset(2) },
        ]),
      ),
    ).toThrow(/UTF-8 code-point boundary/);
    expect(documentStore.getSnapshot()).toBe(before);
    documentStore.dispose();
  });

  it("validates untrusted actions and replaces a live store value", () => {
    const documentStore = store.createDocumentStore({ content: "Hello😀World" });
    expect(() =>
      store.dispatchValidated(documentStore, { type: "INSERT", start: 0.5, text: "x" }),
    ).toThrow(/integer/);

    const inserted = store.dispatchValidated(documentStore, {
      type: "INSERT",
      start: 0,
      text: ">> ",
    });
    expect(scan.getValue(inserted.pieceTable)).toBe(">> Hello😀World");
    const next = store.setValue(documentStore, "Hello😂World", { strategy: "diff" });
    expect(next).toBe(documentStore.getSnapshot());
    expect(scan.getValue(next.pieceTable)).toBe("Hello😂World");

    const fast = store.setValue(documentStore, "fast replacement");
    expect(scan.getValue(fast.pieceTable)).toBe("fast replacement");
    expect(store.setValue(documentStore, "fast replacement")).toBe(fast);
    expect(() => store.setValue(documentStore, 123 as unknown as string)).toThrow(
      /must be a string/,
    );
    documentStore.dispose();
  });

  it("runtime-freezes public namespace objects", () => {
    expect(Object.isFrozen(store)).toBe(true);
    expect(Object.isFrozen(store.unsafe)).toBe(true);
  });
});
