/**
 * The checkpoint namespace captures a document state as JSON-safe data and loads
 * it without replaying the edits that produced it.
 *
 * `store.getSnapshot()` returns an in-memory `DocumentState`. A checkpoint
 * serializes that state. Capture requires a `DocumentState<'eager'>`. Obtain it
 * with `store.getEagerSnapshot()` or `await store.whenReconciled()`.
 * Checkpoints contain no pending reconciliation work.
 *
 * Restore rejects invalid data. A payload that would violate a piece-table or
 * line-index invariant raises `CheckpointError` instead of loading.
 * Add restore limits when input comes from outside the application.
 *
 * @example
 * ```ts
 * import { checkpoint } from "@kozmof/reed";
 *
 * const saved = checkpoint.encode(doc.getEagerSnapshot());
 * localStorage.setItem("draft", saved);
 *
 * const restored = checkpoint.decode(localStorage.getItem("draft")!, {
 *   maxJsonLength: 10_000_000,
 *   maxBufferBytes: 8_000_000,
 *   maxPieces: 100_000,
 *   maxLines: 500_000,
 * });
 * ```
 *
 * @see store.createDocumentStoreFromCheckpoint to restore straight into a live store
 */

import {
  createCheckpoint,
  restoreCheckpoint,
  encodeCheckpoint,
  decodeCheckpoint,
  isCheckpoint,
  isRestorableCheckpoint,
} from "../store/features/checkpoint.js";
import type { CheckpointApi } from "./interfaces.js";

export const checkpoint: CheckpointApi = {
  /** @complexity O(n) — one pass over the pieces, lines, and history */
  create: createCheckpoint,
  /**
   * @complexity O(n) to rebuild the trees, plus validation and history replay.
   * Chunked table replay uses logarithmic position lookups and measures touched
   * chunks on demand after column changes. See spec/11-checkpoint.md.
   */
  restore: restoreCheckpoint,
  /** @complexity O(n) — capture plus JSON.stringify */
  encode: encodeCheckpoint,
  /** @complexity JSON.parse plus the cost of restore */
  decode: decodeCheckpoint,
  /** @complexity O(1) envelope check. Restore performs full validation */
  isCheckpoint,
  /** @complexity O(1) envelope check, accepting older versions restore migrates */
  isRestorableCheckpoint,
};
