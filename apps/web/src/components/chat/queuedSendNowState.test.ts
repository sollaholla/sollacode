import { describe, expect, it } from "vite-plus/test";

import { createQueuedSendNowStore, QUEUED_SEND_NOW_TIMEOUT_MS } from "./queuedSendNowState";

describe("createQueuedSendNowStore", () => {
  it("blocks duplicate Send now clicks until the entry clears or expires", () => {
    const tracker = createQueuedSendNowStore(20_000);
    expect(
      tracker.begin({
        threadKey: "env:thread-1",
        messageId: "held-user-message:1",
        timeoutMessage: "Timed out",
        nowMs: 1_000,
      }),
    ).toBe(true);
    expect(
      tracker.begin({
        threadKey: "env:thread-1",
        messageId: "held-user-message:1",
        timeoutMessage: "Timed out",
        nowMs: 1_100,
      }),
    ).toBe(false);

    tracker.markAwaitingDelivery("held-user-message:1");
    expect(tracker.store.getState().entries["held-user-message:1"]).toMatchObject({
      phase: "waiting-for-delivery",
      startedAtMs: 1_000,
    });
    expect(
      tracker.begin({
        threadKey: "env:thread-1",
        messageId: "held-user-message:1",
        timeoutMessage: "Timed out",
        nowMs: 2_000,
      }),
    ).toBe(false);
  });

  it("keeps waiting entries alive while queued and clears them once delivered or removed", () => {
    const tracker = createQueuedSendNowStore();
    tracker.begin({
      threadKey: "env:thread-1",
      messageId: "held-user-message:1",
      timeoutMessage: "Timed out",
      nowMs: 1_000,
    });
    tracker.begin({
      threadKey: "env:thread-2",
      messageId: "held-user-message:2",
      timeoutMessage: "Timed out",
      nowMs: 1_000,
    });

    // Still dispatching: reconcile must not clear before the RPC settles.
    tracker.reconcile("env:thread-1", new Set());
    expect(tracker.store.getState().entries["held-user-message:1"]).toBeDefined();

    tracker.markAwaitingDelivery("held-user-message:1");
    tracker.markAwaitingDelivery("held-user-message:2");

    // Still queued on thread-1: entry survives.
    tracker.reconcile("env:thread-1", new Set(["held-user-message:1"]));
    expect(tracker.store.getState().entries["held-user-message:1"]).toBeDefined();

    // Once delivered/removed from thread-1, entry clears without touching thread-2.
    tracker.reconcile("env:thread-1", new Set());
    expect(tracker.store.getState().entries["held-user-message:1"]).toBeUndefined();
    expect(tracker.store.getState().entries["held-user-message:2"]).toBeDefined();
  });

  it("expires stuck entries after the timeout and allows retrying", () => {
    const tracker = createQueuedSendNowStore(QUEUED_SEND_NOW_TIMEOUT_MS);
    tracker.begin({
      threadKey: "env:thread-1",
      messageId: "held-user-message:stuck",
      timeoutMessage: "Queued message didn't send in time.",
      nowMs: 5_000,
    });
    tracker.markAwaitingDelivery("held-user-message:stuck");

    expect(tracker.nextExpiryDelayMs("env:thread-1", 10_000)).toBe(
      QUEUED_SEND_NOW_TIMEOUT_MS - 5_000,
    );
    expect(tracker.expireStale("env:thread-1", 5_000 + QUEUED_SEND_NOW_TIMEOUT_MS - 1)).toEqual([]);
    expect(tracker.store.getState().entries["held-user-message:stuck"]).toBeDefined();

    const expired = tracker.expireStale("env:thread-1", 5_000 + QUEUED_SEND_NOW_TIMEOUT_MS);
    expect(expired).toHaveLength(1);
    expect(expired[0]?.timeoutMessage).toBe("Queued message didn't send in time.");
    expect(tracker.store.getState().entries["held-user-message:stuck"]).toBeUndefined();
    expect(tracker.nextExpiryDelayMs("env:thread-1", 30_000)).toBeNull();

    // After timeout, pressing Send now again is permitted.
    expect(
      tracker.begin({
        threadKey: "env:thread-1",
        messageId: "held-user-message:stuck",
        timeoutMessage: "Queued message didn't send in time.",
        nowMs: 30_000,
      }),
    ).toBe(true);
  });
});
