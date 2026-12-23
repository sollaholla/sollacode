import { ANTIGRAVITY_QUOTA_WARNINGS, isTerminalProviderRefusal } from "@t3tools/shared/agentMode";
import { isUsageLockedError } from "@t3tools/shared/threadPause";
import { describe, expect, it } from "vite-plus/test";

import {
  clearestReset,
  reportedLimitReset,
  usageHoldNotice,
  usageHoldUntil,
  usageLimitFailure,
  type UsageReset,
} from "./sharedUsageHold.ts";

const NOW = 1_760_000_000_000;
const HOUR = 60 * 60_000;
const seconds = (ms: number) => ms / 1_000;

describe("shared usage hold", () => {
  it("reads when Claude's refused window resets", () => {
    const report = (extra: object) => ({
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: seconds(NOW + HOUR),
        ...extra,
      },
    });
    expect(reportedLimitReset("claudeAgent", report({}), undefined, NOW)).toEqual({
      at: NOW + HOUR,
      certain: true,
    });
    // A reset that already passed explains nothing.
    const stale = report({ resetsAt: seconds(NOW - HOUR) });
    expect(reportedLimitReset("claudeAgent", stale, undefined, NOW)).toBeNull();
    const fine = report({ status: "allowed", utilization: 0.4 });
    expect(reportedLimitReset("claudeAgent", fine, undefined, NOW)).toBeNull();
  });

  it("reads Codex's spent window, unless the account runs on credits", () => {
    const report = (extra: object) => ({
      rateLimits: {
        limitId: "codex",
        primary: {
          usedPercent: 100,
          windowDurationMins: 10_080,
          resetsAt: seconds(NOW + 2 * HOUR),
        },
        ...extra,
      },
    });
    expect(reportedLimitReset("codex", report({}), "gpt", NOW)).toEqual({
      at: NOW + 2 * HOUR,
      certain: true,
    });
    const paid = report({ credits: { hasCredits: true, unlimited: false, balance: "12.50" } });
    expect(reportedLimitReset("codex", paid, "gpt", NOW)).toBeNull();
  });

  it("ignores reports it cannot read", () => {
    for (const raw of [null, "text", [], {}, { rate_limit_info: { status: "rejected" } }]) {
      expect(reportedLimitReset("claudeAgent", raw, undefined, NOW)).toBeNull();
      expect(reportedLimitReset("codex", raw, undefined, NOW)).toBeNull();
    }
  });

  it("tells a spent window from one that is only nearly full", () => {
    const report = (primary: number, secondary: number) => ({
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: primary, windowDurationMins: 1_440, resetsAt: seconds(NOW + HOUR) },
        secondary: {
          usedPercent: secondary,
          windowDurationMins: 10_080,
          resetsAt: seconds(NOW + 70 * HOUR),
        },
      },
    });
    const read = (...used: [number, number]) =>
      reportedLimitReset("codex", report(...used), "gpt", NOW);
    expect(read(100, 96)).toEqual({ at: NOW + HOUR, certain: true });
    expect(read(40, 96)).toEqual({ at: NOW + 70 * HOUR, certain: false });
    expect(read(40, 94)).toBeNull();
  });

  it("goes by a reset that is certain before one that is not", () => {
    const likely = { at: NOW + 3 * HOUR, certain: false };
    const certain = { at: NOW + HOUR, certain: true };
    expect(clearestReset([likely, certain], NOW)).toBe(certain);
    expect(clearestReset([null, likely], NOW)).toBe(likely);
    expect(clearestReset([{ at: NOW - 1, certain: true }, likely], NOW)).toBe(likely);
    expect(clearestReset([null, null], NOW)).toBeNull();
  });

  it("waits for a certain reset within one session window, and no longer", () => {
    const until = (at: number, detail = "You've hit your session limit") =>
      usageHoldUntil({ detail, reset: { at, certain: true }, attempts: 0, nowMs: NOW });
    expect(until(NOW + 5 * HOUR)?.known).toBe(true);
    expect(until(NOW + 5 * HOUR)?.at).toBeGreaterThan(NOW + 5 * HOUR);
    expect(until(NOW + 5 * HOUR)?.at).toBeLessThan(NOW + 5 * HOUR + 60_001);
    expect(until(NOW + 30 * HOUR)).toBeNull();
    expect(until(NOW + HOUR, "Connection reset by peer")).toBeNull();
  });

  it("tries after 1, 5 and 15 minutes before it believes a nearly full window", () => {
    const waits = (reset: UsageReset | null, detail = "429 Too Many Requests") =>
      [0, 1, 2, 3, 4].map((attempts) => {
        const until = usageHoldUntil({ detail, reset, attempts, nowMs: NOW });
        return until && (until.known ? "reset" : (until.at - NOW) / 60_000);
      });
    expect(waits(null)).toEqual([1, 5, 15, null, null]);
    expect(waits({ at: NOW + 5 * HOUR, certain: false })).toEqual([1, 5, 15, "reset", null]);
    expect(waits({ at: NOW + 70 * HOUR, certain: false })).toEqual([1, 5, 15, null, null]);
    // Credits only come back by themselves when a window is about to reset.
    const credits = "You've hit your usage limit. Purchase more credits to continue.";
    expect(waits(null, credits)).toEqual([null, null, null, null, null]);
    expect(waits({ at: NOW + HOUR, certain: false }, credits)).toEqual([1, 5, 15, "reset", null]);
  });

  it("keeps the notice short enough to show whole", () => {
    expect(usageHoldNotice(125 * 60_000, true)).toBe(
      "Usage limit reached on this account. Continues by itself in about 2 h 5 min.",
    );
    expect(usageHoldNotice(20_000, false)).toBe(
      "Usage limit reached on this account. Tries again by itself in about 1 min.",
    );
    expect(usageHoldNotice(6 * HOUR + 59 * 60_000, false).length).toBeLessThanOrEqual(120);
  });

  it("hands the limit over in words the server stops retrying on", () => {
    for (const detail of [
      "You've hit your session limit · resets 3pm (America/New_York)",
      "You've hit your weekly limit · resets Dec 3 at 2am (America/New_York) · out of usage credits",
      "You've hit your usage limit. Visit https://example.com to purchase more credits.",
      "Antigravity was rejected by Google with RESOURCE_EXHAUSTED (429). Check the account quota.",
      ...ANTIGRAVITY_QUOTA_WARNINGS,
      "exceeded retry limit, last status: 429 Too Many Requests",
      `API Error: 429 rate_limit_error ${"details ".repeat(200)}`,
    ]) {
      const reason = usageLimitFailure(detail);
      expect(isTerminalProviderRefusal(reason), reason).toBe(true);
      expect(isUsageLockedError(reason), reason).toBe(true);
    }
  });
});
