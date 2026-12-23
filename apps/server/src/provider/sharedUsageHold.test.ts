import type { ServerProvider } from "@t3tools/contracts";
import { ANTIGRAVITY_QUOTA_WARNINGS, isTerminalProviderRefusal } from "@t3tools/shared/agentMode";
import { isUsageLockedError } from "@t3tools/shared/threadPause";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  limitReset,
  saysWhichLimit,
  usageHoldNotice,
  usageHoldUntil,
  usageLimitFailure,
  type UsageReset,
} from "./sharedUsageHold.ts";

const NOW = 1_760_000_000_000;
const HOUR = 60 * 60_000;
const seconds = (ms: number) => ms / 1_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
/** The reset to go by, from a live report, the account's stored usage, or both. */
const resetFrom = (
  driver: string,
  sources: { readonly report?: unknown; readonly stored?: unknown },
): UsageReset | null =>
  limitReset({
    driver,
    report: "report" in sources ? { raw: sources.report, at: NOW } : undefined,
    account:
      "stored" in sources
        ? ({
            driver,
            accountUsage: sources.stored,
            accountUsageReportedAt: iso(NOW),
          } as unknown as ServerProvider)
        : undefined,
    model: driver === "codex" ? "gpt" : undefined,
    nowMs: NOW,
  });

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
    expect(resetFrom("claudeAgent", { report: report({}) })).toEqual({
      at: NOW + HOUR,
      certain: true,
    });
    // A reset that already passed explains nothing.
    const stale = report({ resetsAt: seconds(NOW - HOUR) });
    expect(resetFrom("claudeAgent", { report: stale })).toBeNull();
    const fine = report({ status: "allowed", utilization: 0.4 });
    expect(resetFrom("claudeAgent", { report: fine })).toBeNull();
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
    expect(resetFrom("codex", { report: report({}) })).toEqual({
      at: NOW + 2 * HOUR,
      certain: true,
    });
    const paid = report({ credits: { hasCredits: true, unlimited: false, balance: "12.50" } });
    expect(resetFrom("codex", { report: paid })).toBeNull();
  });

  it("ignores reports it cannot read", () => {
    for (const raw of [null, "text", [], {}, { rate_limit_info: { status: "rejected" } }]) {
      expect(resetFrom("claudeAgent", { report: raw })).toBeNull();
      expect(resetFrom("codex", { report: raw })).toBeNull();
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
    const read = (...used: [number, number]) => resetFrom("codex", { report: report(...used) });
    expect(read(100, 96)).toEqual({ at: NOW + HOUR, certain: true });
    expect(read(40, 96)).toEqual({ at: NOW + 70 * HOUR, certain: false });
    expect(read(40, 94)).toBeNull();
  });

  it("goes by a reset that is certain before one that is not, else by the live report", () => {
    const usage = (usedPercent: number, resetsAt: number) => ({
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent, windowDurationMins: 10_080, resetsAt: seconds(resetsAt) },
      },
    });
    const near = usage(96, NOW + 3 * HOUR);
    const spent = usage(100, NOW + HOUR);
    const certain = { at: NOW + HOUR, certain: true };
    expect(resetFrom("codex", { report: near, stored: spent })).toEqual(certain);
    expect(resetFrom("codex", { report: spent, stored: near })).toEqual(certain);
    const both = { report: near, stored: usage(97, NOW + 2 * HOUR) };
    expect(resetFrom("codex", both)).toEqual({ at: NOW + 3 * HOUR, certain: false });
    const past = { report: usage(100, NOW - 1), stored: near };
    expect(resetFrom("codex", past)).toEqual({ at: NOW + 3 * HOUR, certain: false });
    expect(resetFrom("codex", {})).toBeNull();
  });

  it("does not blame a used-up Claude plan while extra usage pays", () => {
    const at = NOW + HOUR;
    const stored = (extra_usage?: object) => ({
      rate_limits: {
        five_hour: { utilization: 100, resets_at: iso(at) },
        ...(extra_usage ? { extra_usage } : {}),
      },
    });
    const report = (status: string, extra: object = {}) => ({
      rate_limit_info: {
        status,
        rateLimitType: "five_hour",
        utilization: 1,
        resetsAt: seconds(at),
        ...extra,
      },
    });
    const on = { is_enabled: true, spend_limit_reached: false, disabled_reason: null };
    const certain = (sources: Parameters<typeof resetFrom>[1]) => {
      const reset = resetFrom("claudeAgent", sources);
      expect(reset?.at).toBe(at);
      return reset?.certain;
    };
    // The stored reading says whether extra usage is on, unless a live report does.
    expect(certain({ stored: stored(on) })).toBe(false);
    expect(certain({ stored: stored() })).toBe(true);
    expect(certain({ stored: stored({ ...on, is_enabled: false }) })).toBe(true);
    expect(certain({ stored: stored({ ...on, spend_limit_reached: true }) })).toBe(true);
    expect(certain({ stored: stored({ ...on, disabled_reason: "out_of_credits" }) })).toBe(true);
    expect(certain({ report: report("allowed"), stored: stored(on) })).toBe(false);
    expect(certain({ report: report("allowed"), stored: stored() })).toBe(true);
    for (const pays of [
      { overageStatus: "allowed" },
      { overageStatus: "allowed_warning" },
      { isUsingOverage: true },
      { overageInUse: true },
    ]) {
      expect(certain({ report: report("allowed", pays) })).toBe(false);
      expect(certain({ report: report("rejected", pays), stored: stored() })).toBe(false);
    }
    // Without a full reading, the last live report is what gets stored.
    const paying = report("rejected", { overageStatus: "allowed", isUsingOverage: true });
    expect(certain({ stored: paying })).toBe(false);
    expect(certain({ stored: report("rejected", { overageStatus: "rejected" }) })).toBe(true);
    // Refused by the plan with nothing to pay past it.
    expect(certain({ report: report("rejected"), stored: stored(on) })).toBe(true);
    const spent = report("rejected", { overageStatus: "rejected", overageInUse: true });
    expect(certain({ report: spent, stored: stored(on) })).toBe(true);
  });

  it("keeps the last report when Claude sends one that names no limit", () => {
    const says = (rate_limit_info: object) => saysWhichLimit("claudeAgent", { rate_limit_info });
    expect(says({ status: "rejected", isUsingOverage: false })).toBe(false);
    expect(says({ status: "rejected", rateLimitType: "five_hour" })).toBe(true);
    expect(says({ status: "rejected", resetsAt: seconds(NOW) })).toBe(true);
    expect(says({ status: "rejected", overageStatus: "rejected" })).toBe(true);
    expect(says({ status: "rejected", unifiedWindows: { five_hour: { utilization: 1 } } })).toBe(
      true,
    );
    // Back to normal is news too.
    expect(says({ status: "allowed", isUsingOverage: false })).toBe(true);
    expect(saysWhichLimit("codex", { rateLimits: {} })).toBe(true);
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
