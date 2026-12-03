import { describe, expect, it } from "vite-plus/test";

import {
  classifyThreadPause,
  isPausedFailedSession,
  isUsageLockedError,
  isUsageLockedPauseReason,
} from "./threadPause.ts";

describe("threadPause", () => {
  it("classifies usage-limit and out-of-credits provider messages across phrasings", () => {
    const usageCases = [
      "You've hit your weekly limit · resets Dec 5 at 1am (America/New_York) · out of usage credits",
      "Weekly limit reached for this account",
      "5-hour limit reached",
      "Model is out of usage until 18:00",
      "HTTP 429 Too Many Requests",
      "RESOURCE_EXHAUSTED (429)",
      "usageLimitExceeded",
      "Monthly spend limit exceeded",
      "Usage cap reached",
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h58m45s.",
    ];
    for (const message of usageCases) {
      expect(isUsageLockedError(message), message).toBe(true);
      expect(isUsageLockedPauseReason(classifyThreadPause(message)), message).toBe(true);
    }

    const creditCases = [
      "HTTP 402 Payment Required",
      "API error (status 402, usage balance exhausted)",
      "Your account is out of credits",
      "overageDisabledReason: out_of_credits",
      "insufficient_quota",
      "Purchase more credits to continue",
      "⚠ Your AI credits balance is too low to continue.",
    ];
    for (const message of creditCases) {
      expect(classifyThreadPause(message), message).toBe("out-of-credits");
      expect(isUsageLockedError(message), message).toBe(true);
    }

    expect(isUsageLockedError("API error: 503 overloaded")).toBe(false);
    expect(isUsageLockedError("Not logged in, please run /login")).toBe(false);
    expect(isUsageLockedError(null)).toBe(false);
    expect(isUsageLockedError("   ")).toBe(false);
  });

  it("treats error, reaped stopped, and interrupted sessions with lastError as paused failures", () => {
    expect(
      isPausedFailedSession({
        session: { status: "error", activeTurnId: null, lastError: "You've hit your weekly limit" },
        pendingWork: null,
      }),
    ).toBe(true);
    expect(
      isPausedFailedSession({
        session: {
          status: "stopped",
          activeTurnId: null,
          lastError: "You've hit your weekly limit",
        },
        pendingWork: null,
      }),
    ).toBe(true);
    expect(
      isPausedFailedSession({
        session: { status: "stopped", activeTurnId: null, lastError: null },
        pendingWork: null,
      }),
    ).toBe(false);
    expect(
      isPausedFailedSession({
        session: {
          status: "error",
          activeTurnId: "turn-1",
          lastError: "You've hit your weekly limit",
        },
        pendingWork: null,
      }),
    ).toBe(false);
    expect(
      isPausedFailedSession({
        session: { status: "error", activeTurnId: null, lastError: "You've hit your weekly limit" },
        pendingWork: { kind: "resume" },
      }),
    ).toBe(false);
  });
});
