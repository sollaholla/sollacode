import { describe, expect, it, vi } from "vite-plus/test";

import {
  cancelReconnectLifecycle,
  createWorkingLatch,
  deliverOrQueueAnnouncement,
  deliverOrQueueWakeLine,
  resolveAwaitedWorkForTurn,
  shouldForgetAwaitedWorkOnEvent,
  shouldReconnectAfterBackoff,
  shouldStopForDisabledFeature,
} from "./voiceSessionLifecycle";

describe("voice session lifecycle", () => {
  it("lets disabling voice cancel a reconnect that is mid-backoff", () => {
    expect(
      shouldStopForDisabledFeature({
        enabled: false,
        hasSession: false,
        sessionWanted: true,
      }),
    ).toBe(true);
    expect(
      shouldStopForDisabledFeature({
        enabled: false,
        hasSession: true,
        sessionWanted: false,
      }),
    ).toBe(true);
    expect(
      shouldStopForDisabledFeature({
        enabled: true,
        hasSession: true,
        sessionWanted: true,
      }),
    ).toBe(false);

    expect(
      shouldReconnectAfterBackoff({
        sessionWanted: true,
        orchestratorEnabled: false,
        hasActiveSession: false,
      }),
    ).toBe(false);
    expect(
      shouldReconnectAfterBackoff({
        sessionWanted: true,
        orchestratorEnabled: true,
        hasActiveSession: false,
      }),
    ).toBe(true);
    expect(
      shouldReconnectAfterBackoff({
        sessionWanted: true,
        orchestratorEnabled: true,
        hasActiveSession: true,
      }),
    ).toBe(false);
  });

  it("kills reconnect intent and clears any pending timer on unmount", () => {
    const clearTimer = vi.fn();
    const fakeTimer = setTimeout(() => undefined, 60_000);
    const sessionWantedRef = { current: true };
    const reconnectTimerRef: { current: ReturnType<typeof setTimeout> | null } = {
      current: fakeTimer,
    };

    try {
      cancelReconnectLifecycle({
        sessionWantedRef,
        reconnectTimerRef,
        clearTimer,
      });
    } finally {
      clearTimeout(fakeTimer);
    }

    expect(sessionWantedRef.current).toBe(false);
    expect(reconnectTimerRef.current).toBeNull();
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(clearTimer).toHaveBeenCalledWith(fakeTimer);
  });

  it("clears the working latch when the session goes away", () => {
    const reported: Array<boolean> = [];
    const latch = createWorkingLatch((working) => reported.push(working));

    latch.report(false);
    latch.report(true);
    latch.report(true);
    expect(latch.isReported()).toBe(true);
    expect(reported).toEqual([true]);

    latch.reset();
    latch.reset();
    expect(latch.isReported()).toBe(false);
    expect(reported).toEqual([true, false]);
  });

  it("treats a refused or stale-session announcement as undelivered and queues it", () => {
    const refusedSession = { announce: vi.fn(() => false) };
    const queued: Array<string> = [];

    expect(
      deliverOrQueueAnnouncement({
        currentSession: refusedSession,
        targetSession: refusedSession,
        text: "Build finished.",
        pendingWakeLines: queued,
      }),
    ).toBe(false);
    expect(queued).toEqual(["Build finished."]);

    const replacedSession = { announce: vi.fn(() => true) };
    const otherSession = { announce: vi.fn(() => true) };
    expect(
      deliverOrQueueAnnouncement({
        currentSession: otherSession,
        targetSession: replacedSession,
        text: "Stale target.",
        pendingWakeLines: queued,
      }),
    ).toBe(false);
    expect(replacedSession.announce).not.toHaveBeenCalled();
    expect(queued).toEqual(["Build finished.", "Stale target."]);
  });

  it("keeps the report-back promise across approval and input pauses", () => {
    expect(shouldForgetAwaitedWorkOnEvent("approval-needed")).toBe(false);
    expect(shouldForgetAwaitedWorkOnEvent("input-needed")).toBe(false);
    expect(shouldForgetAwaitedWorkOnEvent("thread-finished")).toBe(true);
    expect(shouldForgetAwaitedWorkOnEvent("thread-failed")).toBe(true);
  });

  it("delivers a wake line into a session the user already started without restarting", () => {
    const liveSession = { announce: vi.fn(() => true) };
    const startSession = vi.fn();
    const pendingWakeLines: Array<string> = [];

    expect(
      deliverOrQueueWakeLine({
        liveSession,
        line: "Done deploying.",
        pendingWakeLines,
        startSession,
      }),
    ).toBe(true);
    expect(liveSession.announce).toHaveBeenCalledWith("Done deploying.");
    expect(pendingWakeLines).toEqual([]);
    expect(startSession).not.toHaveBeenCalled();

    const deadSession = { announce: vi.fn(() => false) };
    expect(
      deliverOrQueueWakeLine({
        liveSession: deadSession,
        line: "Queued wake.",
        pendingWakeLines,
        startSession,
      }),
    ).toBe(false);
    expect(pendingWakeLines).toEqual(["Queued wake."]);
    expect(startSession).toHaveBeenCalledTimes(1);
  });

  it("does not turn bookkeeping turns into awaited spoken requests and prefers requestLabel", () => {
    expect(
      resolveAwaitedWorkForTurn({
        awaited: false,
        environmentId: "env-1",
        threadId: "thread-1",
        threadTitle: "Main",
        message: "[settings marker]",
        askedAt: 1_000,
      }),
    ).toBeNull();

    expect(
      resolveAwaitedWorkForTurn({
        environmentId: "env-1",
        threadId: "thread-1",
        threadTitle: "Main",
        message: "# Full plan markdown...",
        requestLabel: "implement the approved plan",
        askedAt: 2_000,
      }),
    ).toEqual({
      threadKey: "env-1:thread-1",
      threadTitle: "Main",
      request: "implement the approved plan",
      askedAt: 2_000,
    });
  });
});
