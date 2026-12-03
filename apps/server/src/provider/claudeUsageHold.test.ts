import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { holdClaudeUsageWindows } from "./claudeUsageHold.ts";
import { isFirstReadingAfterReset, mergeClaudeLiveUsage } from "./Layers/ProviderRegistry.ts";

const WEEK_ENDS = "2026-11-17T02:00:00Z";
const WEEK_ENDS_SECONDS = Date.parse(WEEK_ENDS) / 1000;
const NEXT_WEEK_ENDS = "2026-11-24T02:00:00Z";

const reading = (weekly: number, fable: number, endsAt = WEEK_ENDS) => ({
  rate_limits: {
    seven_day: { utilization: weekly, resets_at: endsAt },
    model_scoped: [{ display_name: "Fable", utilization: fable, resets_at: endsAt }],
  },
  rateLimitResetCredits: { availableCount: 1 },
});

const weeklyOf = (usage: unknown) =>
  (usage as ReturnType<typeof reading>).rate_limits.seven_day.utilization;
const fableOf = (usage: unknown) =>
  (usage as ReturnType<typeof reading>).rate_limits.model_scoped[0]?.utilization;

describe("holdClaudeUsageWindows", () => {
  it("keeps the higher figure when two reports of one window disagree", () => {
    const held = holdClaudeUsageWindows(reading(10, 40), reading(7, 45));
    expect(weeklyOf(held)).toBe(10);
    expect(fableOf(held)).toBe(45);
  });

  it("lets the figure fall once the window has rolled over", () => {
    const held = holdClaudeUsageWindows(reading(90, 90), reading(2, 1, NEXT_WEEK_ENDS));
    expect(weeklyOf(held)).toBe(2);
    expect(fableOf(held)).toBe(1);
  });

  it("ignores a report from a window that already ended", () => {
    const held = holdClaudeUsageWindows(reading(2, 1, NEXT_WEEK_ENDS), reading(90, 90));
    expect(weeklyOf(held)).toBe(2);
    expect(fableOf(held)).toBe(1);
  });

  it("keeps the lower figure when asked, for just after a reset", () => {
    const held = holdClaudeUsageWindows(reading(3, 0), reading(57, 100), "lower");
    expect(weeklyOf(held)).toBe(3);
    expect(fableOf(held)).toBe(0);
  });
});

describe("mergeClaudeLiveUsage holds windows", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const event = (fraction: number) => ({
    rate_limit_info: {
      unifiedWindows: { seven_day: { utilization: fraction, resetsAt: WEEK_ENDS_SECONDS } },
    },
  });

  it("does not let a CLI with an older figure pull usage down", () => {
    expect(weeklyOf(mergeClaudeLiveUsage(claude, reading(10, 40), event(0.07)))).toBe(10);
    expect(weeklyOf(mergeClaudeLiveUsage(claude, reading(10, 40), event(0.12)))).toBe(12);
  });

  it("only lowers usage just after a reset", () => {
    expect(weeklyOf(mergeClaudeLiveUsage(claude, reading(3, 0), event(0.57), "lower"))).toBe(3);
    expect(weeklyOf(mergeClaudeLiveUsage(claude, reading(57, 0), event(0.01), "lower"))).toBe(1);
  });
});

describe("isFirstReadingAfterReset", () => {
  const resetAt = Date.parse("2026-11-11T08:00:00Z");
  it("is true only for the first reading taken after the reset", () => {
    expect(isFirstReadingAfterReset(undefined, undefined, "2026-11-11T08:01:00Z")).toBe(false);
    expect(isFirstReadingAfterReset(resetAt, "2026-11-11T07:59:00Z", "2026-11-11T07:59:30Z")).toBe(
      false,
    );
    expect(isFirstReadingAfterReset(resetAt, "2026-11-11T07:59:00Z", "2026-11-11T08:00:05Z")).toBe(
      true,
    );
    expect(isFirstReadingAfterReset(resetAt, "2026-11-11T08:00:05Z", "2026-11-11T08:05:00Z")).toBe(
      false,
    );
  });
});
