import type { ServerProvider } from "@t3tools/contracts";
import { KIMI_USAGE_SOURCE } from "@t3tools/shared/kimiUsage";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import { addUsageReport, paceBackgroundWork, usagePacingNotice } from "./sharedUsagePacing.ts";
import type { UsageReadings } from "./sharedUsagePacing.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-01-05T12:00:00.000Z");
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const claude = (type: string, percent: number, resetAt: number) => ({
  rate_limit_info: {
    status: "allowed",
    rateLimitType: type,
    utilization: percent / 100,
    resetsAt: resetAt / 1_000,
  },
});
const codex = (percent: number, minutes: number, resetAt: number, limitId = "codex") => ({
  rateLimits: {
    limitId,
    primary: { usedPercent: percent, windowDurationMins: minutes, resetsAt: resetAt / 1_000 },
  },
});
const stored = (driver: string, accountUsage: unknown, at = NOW) =>
  ({ driver, accountUsage, accountUsageReportedAt: iso(at) }) as unknown as ServerProvider;

const pace = (
  driver: string,
  reports: ReadonlyArray<{ readonly raw: unknown; readonly at?: number }>,
  options: {
    readonly account?: ServerProvider;
    readonly model?: string;
    readonly nowMs?: number;
  } = {},
) => {
  const readings: UsageReadings = new Map();
  for (const { raw, at } of reports) addUsageReport(readings, driver, { raw, at: at ?? NOW });
  return paceBackgroundWork({
    driver,
    account: options.account,
    readings,
    model: options.model,
    nowMs: options.nowMs ?? NOW,
  });
};

describe("shared mode usage pacing", () => {
  it("holds background work from 75% of a short window and 90% of a long one", () => {
    const reset = NOW + 2 * HOUR;
    assert.isNull(pace("claudeAgent", [{ raw: claude("five_hour", 74, reset) }]));
    assert.strictEqual(
      pace("claudeAgent", [{ raw: claude("five_hour", 75, reset) }])?.resumeAt,
      reset,
    );
    const weekly = NOW + 3 * DAY;
    assert.isNull(pace("claudeAgent", [{ raw: claude("seven_day", 89, weekly) }]));
    assert.strictEqual(
      pace("claudeAgent", [{ raw: claude("seven_day", 90, weekly) }])?.resumeAt,
      weekly,
    );
    // A week about to end is no reason to leave the rest of it unused.
    assert.isNull(pace("claudeAgent", [{ raw: claude("seven_day", 80, NOW + HOUR) }]));
  });

  it("waits for the window that resets last, and remembers each one", () => {
    const pacing = pace("claudeAgent", [
      { raw: claude("seven_day", 95, NOW + 2 * DAY), at: NOW - MINUTE },
      { raw: claude("five_hour", 80, NOW + HOUR) },
    ]);
    assert.strictEqual(pacing?.resumeAt, NOW + 2 * DAY);
    // Codex also reports single models, which says nothing about the account.
    assert.isNotNull(
      pace("codex", [
        { raw: codex(93, 10_080, NOW + DAY), at: NOW - MINUTE },
        { raw: codex(0, 10_080, NOW + DAY, "codex-mini") },
      ]),
    );
  });

  it("trusts a high reading until its window resets, and not a moment longer", () => {
    const reset = NOW + 4 * HOUR;
    const reports = [{ raw: claude("five_hour", 80, reset) }];
    assert.isNotNull(pace("claudeAgent", reports, { nowMs: reset - 1 }));
    assert.isNull(pace("claudeAgent", reports, { nowMs: reset }));
  });

  it("goes by the newer of the stored usage and the live report", () => {
    const windows = (percent: number) => ({
      rate_limits: { five_hour: { utilization: percent, resets_at: iso(NOW + HOUR) } },
    });
    const live = [{ raw: claude("five_hour", 80, NOW + HOUR), at: NOW - 5 * MINUTE }];
    assert.isNull(pace("claudeAgent", live, { account: stored("claudeAgent", windows(10)) }));
    assert.isNotNull(
      pace("claudeAgent", live, {
        account: stored("claudeAgent", windows(10), NOW - 10 * MINUTE),
      }),
    );
    assert.isNotNull(pace("claudeAgent", [], { account: stored("claudeAgent", windows(80)) }));
  });

  it("lets work try again when nothing says when a full window resets", () => {
    const raw = {
      windows: [{ key: "gemini", label: "Gemini", usedPercent: 92, windowDurationMs: 5 * HOUR }],
    };
    const options = { model: "gemini-pro" };
    assert.strictEqual(pace("antigravity", [{ raw }], options)?.resumeAt, null);
    assert.isNull(pace("antigravity", [{ raw, at: NOW - 21 * MINUTE }], options));
  });

  it("only counts a model family's window for that family", () => {
    const raw = {
      windows: [
        { key: "gemini", label: "Gemini", usedPercent: 95, resetsAt: iso(NOW + HOUR) },
        { key: "claude", label: "Claude", usedPercent: 5, resetsAt: iso(NOW + HOUR) },
      ],
    };
    assert.isNotNull(pace("antigravity", [{ raw }], { model: "gemini-pro" }));
    assert.isNull(pace("antigravity", [{ raw }], { model: "claude-sonnet" }));
  });

  it("fits its notice on one timeline row", () => {
    const pacing = pace("claudeAgent", [{ raw: claude("seven_day", 95, NOW + 6 * DAY) }])!;
    const notice = usagePacingNotice(pacing, NOW);
    assert.include(notice, "Paused to save usage for your chats.");
    assert.include(notice, "95% used");
    assert.include(notice, "6 days");
    assert.isAtMost(notice.length, 120);
  });

  /** Every driver needs a decision here. `null` means it reports nothing to pace by. */
  const nearlySpent: Record<string, { readonly raw: unknown; readonly model?: string } | null> = {
    claudeAgent: { raw: claude("five_hour", 90, NOW + HOUR) },
    codex: { raw: codex(95, 10_080, NOW + DAY) },
    antigravity: {
      raw: {
        windows: [{ key: "gemini", label: "Gemini", usedPercent: 95, resetsAt: iso(NOW + HOUR) }],
      },
      model: "gemini-pro",
    },
    grok: {
      raw: {
        config: {
          creditUsagePercent: 95,
          currentPeriod: { type: "WEEKLY", start: iso(NOW - 5 * DAY), end: iso(NOW + 2 * DAY) },
        },
      },
    },
    kimi: {
      raw: {
        source: KIMI_USAGE_SOURCE,
        windows: [
          {
            key: "300m",
            label: "5h",
            usedPercent: 90,
            resetsAt: iso(NOW + HOUR),
            windowDurationMs: 5 * HOUR,
          },
        ],
      },
    },
    cursor: null,
    opencode: null,
    muse: null,
    deepcode: null,
    mcpBridge: null,
  };
  for (const { driverKind } of BUILT_IN_DRIVERS) {
    it(`has a rule for ${driverKind}`, () => {
      assert.property(nearlySpent, driverKind);
      const usage = nearlySpent[driverKind];
      if (usage) {
        const options = usage.model ? { model: usage.model } : {};
        assert.isNotNull(pace(driverKind, [{ raw: usage.raw }], options));
      } else {
        const anything = [{ raw: { usedPercent: 100, windows: [{ usedPercent: 100 }] } }];
        assert.isNull(pace(driverKind, anything));
      }
    });
  }
});
