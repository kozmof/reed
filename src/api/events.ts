/** The events namespace creates event emitters and document events. */

import {
  createEventEmitter,
  createStoreEventEmitter,
  createContentChangeEvent,
  createTableChangeEvent,
  createSelectionChangeEvent,
  createHistoryChangeEvent,
  createHistoryDropEvent,
  createAttentionChangeEvent,
  createSaveEvent,
  createDirtyChangeEvent,
  diffChangedAttentionIds,
  getAffectedRanges,
} from "../store/features/events.js";

export const events = {
  createEventEmitter,
  createStoreEventEmitter,
  createContentChangeEvent,
  createTableChangeEvent,
  createSelectionChangeEvent,
  createHistoryChangeEvent,
  createHistoryDropEvent,
  createAttentionChangeEvent,
  createSaveEvent,
  createDirtyChangeEvent,
  diffChangedAttentionIds,
  getAffectedRanges,
} as const;
