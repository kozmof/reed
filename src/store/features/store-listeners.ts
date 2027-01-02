/** Manage subscription lifetimes and drain nested store notifications. */
import type { ReedLogger } from "../../types/state.js";
import type { StoreListener, Unsubscribe } from "../../types/store.js";
import { MAX_OBSERVER_REENTRANT_STEPS, reportCaughtError } from "./diagnostics.js";

export function createStoreListeners(logger: ReedLogger | undefined) {
  let disposed = false;
  // Clone the listeners array when it changes during notification so the active
  // iteration keeps its snapshot. Otherwise, mutate it in place. Adding a listener
  // takes O(1), and removing one takes O(n) for n listeners.
  let listeners: { listener: StoreListener }[] = [];
  let notifying = false;
  // A dispatch from inside a listener cannot recurse through the listener list,
  // but its notification must not be lost. The active notification drains this
  // flag in a follow-up pass after its current listener snapshot completes.
  let notificationPending = false;

  /**
   * Notify all listeners of state change.
   * Only called when not in a transaction.
   *
   * Re-entrant notifications are coalesced into a follow-up pass. This avoids
   * recursive listener execution while ensuring subscribers that ran before a
   * nested dispatch are notified of the resulting state.
   *
   * Subscriptions added or removed during notification clone the listeners
   * array first. The active iteration keeps its original snapshot.
   */
  function notifyListeners(): void {
    if (notifying) {
      notificationPending = true;
      return;
    }
    notifying = true;
    let deliveryPasses = 0;
    try {
      do {
        notificationPending = false;
        for (const { listener } of listeners) {
          try {
            listener();
          } catch (error) {
            // Don't let one listener's error affect others
            reportCaughtError(logger, "Store listener threw an error", error);
          }
        }
        deliveryPasses++;
        if (notificationPending && deliveryPasses >= MAX_OBSERVER_REENTRANT_STEPS) {
          notificationPending = false;
          reportCaughtError(
            logger,
            "Store listener notification cycle exceeded the re-entrancy limit",
            new Error(
              `A listener requested more than ${MAX_OBSERVER_REENTRANT_STEPS} synchronous notification passes`,
            ),
          );
        }
      } while (notificationPending);
    } finally {
      notifying = false;
    }
  }

  /**
   * Subscribe to state changes.
   * @param listener - Function to call when state changes
   * @returns Unsubscribe function
   */
  function subscribe(listener: StoreListener): Unsubscribe {
    if (disposed) return () => {};
    // The same function can have several positions in the notification order.
    const registration = { listener };
    // Preserve the active notification snapshot by cloning before adding a
    // listener. Outside notification, append in place in O(1).
    if (notifying) {
      listeners = [...listeners, registration];
    } else {
      listeners.push(registration);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = listeners.indexOf(registration);
      if (idx === -1) return;
      if (notifying) {
        // Preserve the active iteration snapshot while removing only this
        // subscription when the same callback was registered more than once.
        listeners = [...listeners.slice(0, idx), ...listeners.slice(idx + 1)];
      } else {
        listeners.splice(idx, 1);
      }
    };
  }

  function disposeListeners(): void {
    disposed = true;
    listeners = [];
  }

  return { subscribe, notifyListeners, disposeListeners };
}
