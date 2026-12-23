import { ANTIGRAVITY_QUOTA_WARNINGS, isTerminalProviderRefusal } from "@t3tools/shared/agentMode";
import { isUsageLockedError } from "@t3tools/shared/threadPause";
import { describe, expect, it } from "vite-plus/test";

import {
  reportedLimitResetAt,
  usageHoldNotice,
  usageHoldUntil,
  usageLimitFailure,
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
    expect(reportedLimitResetAt("claudeAgent", report({}), undefined, NOW)).toBe(NOW + HOUR);
    // A reset that already passed explains nothing.
    const stale = report({ resetsAt: seconds(NOW - HOUR) });
    expect(reportedLimitResetAt("claudeAgent", stale, undefined, NOW)).toBeNull();
    const fine = report({ status: "allowed", utilization: 0.4 });
    expect(reportedLimitResetAt("claudeAgent", fine, undefined, NOW)).toBeNull();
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
    expect(reportedLimitResetAt("codex", report({}), "gpt", NOW)).toBe(NOW + 2 * HOUR);
    const paid = report({ credits: { hasCredits: true, unlimited: false, balance: "12.50" } });
    expect(reportedLimitResetAt("codex", paid, "gpt", NOW)).toBeNull();
  });

  it("ignores reports it cannot read", () => {
    for (const raw of [null, "text", [], {}, { rate_limit_info: { status: "rejected" } }]) {
      expect(reportedLimitResetAt("claudeAgent", raw, undefined, NOW)).toBeNull();
      expect(reportedLimitResetAt("codex", raw, undefined, NOW)).toBeNull();
    }
  });

  it("waits for a reset within one session window, and no longer", () => {
    const until = (
      resetAt: number | null,
      detail = "You've hit your session limit",
      attempts = 0,
    ) => usageHoldUntil({ detail, resetAt, attempts, nowMs: NOW });
    expect(until(NOW + 5 * HOUR)).toBeGreaterThan(NOW + 5 * HOUR);
    expect(until(NOW + 5 * HOUR)).toBeLessThan(NOW + 5 * HOUR + 60_001);
    expect(until(NOW + 30 * HOUR)).toBeNull();
    // Credits only come back by themselves when the account also reports a reset.
    const credits = "You've hit your usage limit. Purchase more credits to continue.";
    expect(until(null, credits)).toBeNull();
    expect(until(NOW + HOUR, credits)).not.toBeNull();
    expect(until(NOW + HOUR, "Connection reset by peer")).toBeNull();
    expect([0, 1, 2, 3].map((n) => until(null, "429 Too Many Requests", n))).toEqual([
      NOW + 60_000,
      NOW + 300_000,
      NOW + 900_000,
      null,
    ]);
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
