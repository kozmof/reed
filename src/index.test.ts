import { describe, expect, expectTypeOf, it } from "vitest";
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
  type ChunkIndex,
  type EvictChunksAction,
  type HistoryApi,
  type MarkSavedAction,
  type QueryApi,
  type RenderingApi,
  type ScanApi,
  type StoreEvent,
  type TableChangeEvent,
  type TableColumnIndex,
  type TableRowIndex,
  type TableFileRowIndex,
} from "./index.js";

describe("public package entry point", () => {
  it.each(["fast", "diff"] as const)(
    "keeps CRLF pairs intact in normalized %s replacements",
    (strategy) => {
      for (const [content, target] of [
        ["a\nb", "a\r\nb"],
        ["a\rb", "a\r\nb"],
        ["😀\nb", "😀\r\nb"],
        ["😀\rb", "😀\r\nb"],
        ["\n", "\r\n"],
        ["\r", "\r\n"],
        ["a\nb\rc", "!a\r\nb\r\nc?"],
      ] as const) {
        const doc = store.createDocumentStore({
          content,
          lineEnding: "crlf",
          normalizeInsertedLineEndings: true,
          reconcileMode: "none",
        });
        const detached = diff.setValue(doc.getSnapshot(), target, { strategy });
        expect(scan.getValue(detached.pieceTable)).toBe(target);
        const live = store.setValue(doc, target, { strategy });
        expect(scan.getValue(live.pieceTable)).toBe(target);
        expect(store.setValue(doc, target, { strategy })).toBe(live);
        doc.dispose();
      }
    },
  );

  it("honors the diff strategy on a detached state", () => {
    const doc = store.createDocumentStore({ content: "abc" });
    const state = doc.getSnapshot();
    const next = diff.setValue(state, "!abc!", { strategy: "diff" });
    expect(next.revision).toBe(state.revision + 2);
    expect(scan.getValue(next.pieceTable)).toBe("!abc!");
    expect(doc.getSnapshot()).toBe(state);
  });

  it.each(["fast", "diff"] as const)("preserves a leading file BOM during %s edits", (strategy) => {
    const doc = store.createDocumentStore({ content: "\uFEFFhello" });
    const next = store.setValue(doc, "hello!", { strategy });
    expect(scan.getValue(next.pieceTable)).toBe("hello!");
    expect(next.pieceTable.totalLength).toBe(9);
    expect(scan.getValue(doc.dispatch(store.DocumentActions.undo()).pieceTable)).toBe("hello");
    doc.dispose();
  });

  it.each(["fast", "diff"] as const)("keeps exactly one split file BOM with %s", (strategy) => {
    const doc = store.createDocumentStore({ chunked: true });
    doc.dispatch(store.DocumentActions.loadChunk(0, Uint8Array.of(0xef)));
    doc.dispatch(store.DocumentActions.loadChunk(1, Uint8Array.of(0xbb, 0xbf, 97)));
    for (const target of ["", "b", "\uFEFFb"]) {
      const { pieceTable } = diff.setValue(doc.getSnapshot(), target, { strategy });
      const raw = query.getContentText(
        pieceTable,
        position.byteOffset(0),
        position.byteOffset(pieceTable.totalLength),
      );
      expect(raw).toBe(target === "" ? "\uFEFF" : "\uFEFFb");
    }
    doc.dispose();
  });

  it("uses raw byte boundaries for malformed UTF-8 in a diff", () => {
    const doc = store.createDocumentStore({ chunked: true });
    const state = doc.dispatch(store.DocumentActions.loadChunk(0, Uint8Array.of(0xff, 97, 98, 99)));
    expect(diff.setValueWithDiff(state, "\uFFFDabc")).toBe(state);
    const target = "\uFFFDa!bc";
    expect(scan.getValue(diff.setValueWithDiff(state, target).pieceTable)).toBe(target);
    expect(scan.getValue(store.setValue(doc, target, { strategy: "diff" }).pieceTable)).toBe(
      target,
    );
    expect(doc.dispatch(store.DocumentActions.undo()).pieceTable.totalLength).toBe(4);
  });

  it.each(["fast", "diff"] as const)(
    "keeps a later chunk's leading U+FEFF visible to %s",
    (strategy) => {
      const doc = store.createDocumentStore({ chunked: true });
      const state = doc.dispatch(
        store.DocumentActions.loadChunk(1, new TextEncoder().encode("\uFEFFabc")),
      );
      expect(scan.getValue(state.pieceTable)).toBe("\uFEFFabc");
      expect(diff.setValueAuto(state, "\uFEFFabc", { strategy })).toBe(state);
      expect(scan.getValue(diff.setValueAuto(state, "abc", { strategy }).pieceTable)).toBe("abc");
      expect(scan.getValue(store.setValue(doc, "abc", { strategy }).pieceTable)).toBe("abc");
    },
  );

  it.each([
    ["crlf", "\n", "\r\n"],
    ["lf", "\r\n", "\n"],
  ] as const)(
    "counts normalized %s bytes before subsequent diff edits",
    (lineEnding, input, output) => {
      const doc = store.createDocumentStore({
        content: "abc",
        lineEnding,
        normalizeInsertedLineEndings: true,
      });
      const target = input + "ab!c";
      const expected = output + "ab!c";
      const detached = diff.setValueWithDiff(doc.getSnapshot(), target);
      const live = store.setValue(doc, target, { strategy: "diff" });
      expect(scan.getValue(detached.pieceTable)).toBe(expected);
      expect(scan.getValue(live.pieceTable)).toBe(expected);
    },
  );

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

  it("exports namespace, save and eviction contracts", () => {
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
    const eviction: EvictChunksAction = store.DocumentActions.evictChunks([0], 1);
    expect(eviction.type).toBe("EVICT_CHUNKS");
    expect(savedAction.timestamp).toBe(1);
  });

  it("distinguishes opt-in table and chunk indices while accepting numbers", () => {
    const doc = store.createDocumentStore({ table: {}, content: "a\n" });
    const row: TableRowIndex = position.tableRowIndex(0);
    const fileRow: TableFileRowIndex = position.tableFileRowIndex(0);
    const column: TableColumnIndex = position.tableColumnIndex(0);
    const chunk: ChunkIndex = position.chunkIndex(0);
    doc.table.setCell(row, column, "b");
    expect(query.getCellText(doc.getSnapshot(), 0, 0)).toBe("b");
    expect(store.DocumentActions.evictChunk(chunk).chunkIndex).toBe(0);
    const state = doc.getSnapshot();
    const ref = query.getRowRefAtFileRow(state, fileRow)!;
    const location = query.findRow(state, ref)!;
    expectTypeOf(location.fileRow).toEqualTypeOf<TableFileRowIndex>();
    expectTypeOf(query.getRowRefAtFileRow).parameter(1).not.toMatchTypeOf<TableRowIndex>();
    expectTypeOf(query.getRowRef).parameter(1).not.toMatchTypeOf<TableFileRowIndex>();
    expectTypeOf<
      Extract<typeof location, { status: "visible" }>["row"]
    >().toEqualTypeOf<TableRowIndex>();
    expectTypeOf<
      Extract<typeof location, { status: "unloaded" }>["chunkIndex"]
    >().toEqualTypeOf<ChunkIndex>();
    expectTypeOf(query.findColumn(state, 0)!.column).toEqualTypeOf<TableColumnIndex>();
    const cell = query.findCellAtPosition(state, position.byteOffset(0))!;
    expectTypeOf(cell.row).toEqualTypeOf<TableRowIndex>();
    expectTypeOf(cell.col).toEqualTypeOf<TableColumnIndex>();
    const visible = rendering.getVisibleCells(state, {
      startLine: row,
      visibleLineCount: 1,
      startCol: column,
      colCount: 1,
    })[0]!;
    expectTypeOf(visible.row).toEqualTypeOf<TableRowIndex>();
    expectTypeOf(visible.cells[0]!.col).toEqualTypeOf<TableColumnIndex>();
    expect(() => position.tableFileRowIndex(-1)).toThrow(RangeError);
    expectTypeOf(doc.table.setCell).parameter(0).not.toMatchTypeOf<TableColumnIndex>();
    expectTypeOf(query.getCellText).parameter(2).not.toMatchTypeOf<ChunkIndex>();
    const viewport = expectTypeOf(rendering.getVisibleCells).parameter(1);
    viewport.toHaveProperty("startLine").toEqualTypeOf<TableRowIndex>();
    viewport.toHaveProperty("startCol").toEqualTypeOf<TableColumnIndex>();
    expectTypeOf(store.DocumentActions.evictChunk).parameter(0).not.toMatchTypeOf<TableRowIndex>();
    expect(() => position.tableRowIndex(-1)).toThrow(RangeError);
    expect(() => position.tableColumnIndex(0.1)).toThrow(RangeError);
    expect(() => position.chunkIndex(Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
    expect(() => position.chunkIndex(2 ** 53)).toThrow(RangeError);
    doc.dispose();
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

  it("copies inherited remote and selection fields without plugin metadata", () => {
    const doc = store.createDocumentStoreWithEvents({ content: "abc" });
    const actions: unknown[] = [];
    doc.addEventListener("content-change", (event) => actions.push(event.origin.action));
    const extra: Record<string, unknown> = {};
    extra.self = extra;
    const changes = [
      { type: "insert", start: 0, text: "X" },
      { type: "delete", start: 1, length: 1 },
    ];
    store.dispatchValidated(doc, {
      type: "APPLY_REMOTE",
      changes: changes.map((change) => Object.assign(Object.create(change), { extra })),
    });
    expect(scan.getValue(doc.getSnapshot().pieceTable)).toBe("Xbc");
    expect(actions).toStrictEqual([{ type: "APPLY_REMOTE", changes }]);
    const range = { anchor: 1, head: 2, anchorAfterChunk: -1, headAfterChunk: 0 };
    const input = Object.assign(Object.create(range), { extra });
    expect(store.DocumentActions.setSelection([input]).ranges).toStrictEqual([range]);
    doc.dispose();
  });

  it("snapshots inherited metadata fields for validated and direct declarations", () => {
    for (const validated of [true, false]) {
      const doc = store.createDocumentStore({ chunked: true, totalFileSize: 4 });
      let count = 2;
      const entry = Object.freeze(
        Object.assign(
          Object.create({
            chunkIndex: 0,
            byteLength: 4,
            get lineCount() {
              return count;
            },
          }),
          { extra: {} },
        ),
      );
      const action = { type: "DECLARE_CHUNK_METADATA", metadata: [entry] } as const;
      if (validated) store.dispatchValidated(doc, action);
      else doc.dispatch(action);
      count = 3;
      const expected = { chunkIndex: 0, byteLength: 4, lineCount: 2 };
      expect(doc.getSnapshot().pieceTable.chunkMetadata.get(0)).toStrictEqual(expected);
      const restored = checkpoint.decode(checkpoint.encode(doc.getEagerSnapshot()));
      expect(restored.pieceTable.chunkMetadata.get(0)).toStrictEqual(expected);
      doc.dispose();
    }
  });

  it("keeps validated table events stable until delivery and lazy reads", () => {
    const doc = store.createDocumentStoreWithEvents({ table: {}, content: "a\n" });
    const events: StoreEvent<TableChangeEvent>[] = [];
    doc.addEventListener("table-change", (event) => events.push(event));
    const cell = { type: "cell-set", row: [0, 0], column: 0, value: "b" };
    const action = Object.freeze({ type: "APPLY_TABLE_CHANGES", changes: [cell] });
    doc.beginTransaction();
    store.dispatchValidated(doc, action);
    cell.value = "wrong";
    doc.commitTransaction();
    cell.row[1] = 7;
    const committed = { ...cell, row: [0, 0], value: "b" };
    expect(events[0]!.changes).toEqual([committed]);
    expect(events[0]!.origin.action).toStrictEqual({ ...action, changes: [committed] });
    const insert = { type: "INSERT", start: 1, text: "x" };
    store.dispatchValidated(doc, insert);
    insert.text = "wrong";
    expect(events[1]!.changes[0]).toMatchObject({ text: "x" });
    expect(events[1]!.origin.action).toStrictEqual({ ...insert, text: "x" });
    expect(query.getCellText(doc.getSnapshot(), 0, 0)).toBe("bx");
    doc.dispose();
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
