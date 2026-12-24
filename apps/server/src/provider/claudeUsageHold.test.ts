import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ClaudeUsageTrack,
  holdClaudeUsageWindows,
  trackClaudeFullRead,
} from "./claudeUsageHold.ts";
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

  it("lowers only the windows named in a set", () => {
    const weekly = holdClaudeUsageWindows(reading(98, 30), reading(3, 28), new Set(["seven_day"]));
    expect([weeklyOf(weekly), fableOf(weekly)]).toEqual([3, 30]);
    const fable = new Set(["model_scoped:Fable"]);
    const model = holdClaudeUsageWindows(reading(98, 30), reading(90, 2), fable);
    expect([weeklyOf(model), fableOf(model)]).toEqual([98, 2]);
  });
});

describe("trackClaudeFullRead", () => {
  /** Feeds full reads through the tracker and the hold, five minutes apart unless timed. */
  const follow = (
    first: unknown,
    reads: ReadonlyArray<unknown>,
    timeOf = (index: number) => index + 1,
  ) => {
    let track: ClaudeUsageTrack = {};
    let shown = first;
    return reads.map((read, index) => {
      const readAt = timeOf(index);
      const alreadyReset = track.reset?.at;
      track = trackClaudeFullRead(track, shown, read, readAt);
      const windows = track.reset?.at === alreadyReset ? undefined : track.reset?.windows;
      shown = holdClaudeUsageWindows(shown, read, windows === "all" ? "lower" : windows);
      return [weeklyOf(shown), fableOf(shown)];
    });
  };

  it("lets usage fall on the second low read, then climb again", () => {
    expect(
      follow(reading(98, 30), [reading(0, 30), reading(3.3, 30), reading(5, 31), reading(4, 31)]),
    ).toEqual([
      [98, 30],
      [3.3, 30],
      [5, 31],
      [5, 31],
    ]);
  });

  it("does not count the same read twice", () => {
    const low = reading(0, 30);
    expect(follow(reading(98, 30), [low, low, low], () => 1).at(-1)).toEqual([98, 30]);
  });

  it("does not count an older read as the second one", () => {
    const low = reading(0, 30);
    expect(follow(reading(98, 30), [low, low], (index) => 2 - index).at(-1)).toEqual([98, 30]);
  });

  it("needs two low reads in a row", () => {
    const reads = [0, 98, 0, 98, 0].map((weekly) => reading(weekly, 30));
    for (const shown of follow(reading(98, 30), reads)) expect(shown).toEqual([98, 30]);
  });

  it("keeps a steady figure while reports differ by a few points", () => {
    const reads = [7, 10, 7, 7, 1].map((weekly) => reading(weekly, 30));
    expect(follow(reading(7, 30), reads).map(([weekly]) => weekly)).toEqual([7, 10, 10, 10, 10]);
  });

  it("never counts reports from a window that already ended", () => {
    const reads = [reading(1, 1), reading(1, 1), reading(1, 1)];
    for (const shown of follow(reading(60, 60, NEXT_WEEK_ENDS), reads)) {
      expect(shown).toEqual([60, 60]);
    }
  });

  it("follows each limit on its own", () => {
    expect(follow(reading(60, 95), [reading(58, 0), reading(57, 2)])).toEqual([
      [60, 95],
      [60, 2],
    ]);
    // Weekly falls one read later than Fable, so it is confirmed one read later.
    expect(follow(reading(60, 95), [reading(60, 0), reading(0, 2), reading(1, 3)])).toEqual([
      [60, 95],
      [60, 2],
      [1, 3],
    ]);
  });

  it("recovers a window that reports no end time", () => {
    const idle = (utilization: number) => ({
      rate_limits: { five_hour: { utilization, resets_at: null } },
    });
    const first = trackClaudeFullRead({}, idle(80), idle(0), 1);
    expect(first.reset).toBeUndefined();
    const second = trackClaudeFullRead(first, idle(80), idle(0), 2);
    expect(second).toEqual({ reset: { at: 2, windows: new Set(["five_hour"]) } });
  });

  it("ignores readings it cannot compare", () => {
    expect(trackClaudeFullRead({}, undefined, reading(0, 0), 1)).toEqual({});
    expect(trackClaudeFullRead({}, reading(98, 98), { rate_limits: null }, 1)).toEqual({});
    expect(trackClaudeFullRead({}, reading(98, 98), reading(0, 0), Number.NaN)).toEqual({});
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
