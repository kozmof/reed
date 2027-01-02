/** The diff namespace compares text and replaces document content. */

import {
  diff as diffAlgorithm,
  computeSetValueActions,
  computeSetValueActionsOptimized,
  computeSetValueActionsFromState,
  computeSetValueActionsFromStateWithDiff,
  setValue,
  setValueWithDiff,
  setValueAuto,
} from "../store/features/diff.js";
export type { SetValueOptions } from "../store/features/diff.js";

export const diff = {
  diff: diffAlgorithm,
  computeSetValueActions,
  computeSetValueActionsOptimized,
  computeSetValueActionsFromState,
  computeSetValueActionsFromStateWithDiff,
  /** Replace one range in O(n) by default, or pass { strategy: "diff" } for finer edits. */
  setValue,
  /** Compute a memory-bounded Myers script in O(n²). Use when finer history matters. */
  setValueWithDiff,
  /**
   * Equivalent to `setValue`, retained for existing callers.
   */
  setValueAuto,
} as const;
