import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { summarizeProviderUsage } from "./providerUsage.ts";

const reportedAt = "2026-08-16T12:00:00.000Z";
const nowMs = Date.parse(reportedAt) + 60_000;
const future = "2026-08-20T12:00:00.000Z";
const futureSeconds = Date.parse(future) / 1000;
const past = "2026-08-16T11:00:00.000Z";

const providerWith = (driver: string, accountUsage: unknown, models: ReadonlyArray<string> = []) =>
  ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: reportedAt,
    availability: "available",
    accountUsage,
    accountUsageReportedAt: reportedAt,
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
  }) satisfies ServerProvider;

const summarize = (provider: ServerProvider, at = nowMs) =>
  summarizeProviderUsage(provider, { nowMs: at, listAllModels: false });

const codexUsage = (rateLimits: Record<string, unknown>) => ({
  rateLimits: {
    limitId: "codex",
    secondary: null,
    credits: { balance: "0", hasCredits: false, unlimited: false },
    ...rateLimits,
  },
});

describe("summarizeProviderUsage", () => {
  it("treats Codex's limit-reached flag as exhausted before a window reads 100%", () => {
    const summary = summarize(
      providerWith(
        "codex",
        codexUsage({
          primary: { usedPercent: 98, windowDurationMins: 10080, resetsAt: futureSeconds },
          rateLimitReachedType: "primary",
        }),
      ),
    );
    expect(summary.status).toBe("exhausted");
    expect(summary.usableAgainAt).toBeNull();
  });

  it("keeps a spent Codex quota usable while credits remain", () => {
    const summary = summarize(
      providerWith(
        "codex",
        codexUsage({
          primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: futureSeconds },
          credits: { balance: "12.50", hasCredits: true, unlimited: false },
        }),
      ),
    );
    expect(summary.status).toBe("near_limit");
  });

  it("reads Grok at 100% with no pay-as-you-go room as exhausted until the period ends", () => {
    const summary = summarize(
      providerWith("grok", {
        config: {
          creditUsagePercent: 100,
          currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: past, end: future },
          onDemandCap: { val: 0 },
          onDemandUsed: { val: 0 },
          prepaidBalance: { val: 0 },
        },
      }),
    );
    expect(summary.status).toBe("exhausted");
    expect(summary.usableAgainAt).toBe(future);
  });

  it("does not guess when Grok stops reporting its figure", () => {
    const summary = summarize(
      providerWith("grok", {
        config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: past, end: future } },
      }),
    );
    expect(summary.status).toBe("unknown");
  });

  it("does not count a limit whose reset has already passed", () => {
    const summary = summarize(
      providerWith("claudeAgent", {
        rate_limits: { seven_day: { utilization: 100, resets_at: past } },
      }),
    );
    expect(summary.status).toBe("unknown");
    expect(summary.highestUsedPercent).toBeNull();
    expect(summary.windows[0]?.detail).toBe("Reset since this reading");
  });

  it("keeps Claude usable when only the Fable limit is spent, and says which models are out", () => {
    const summary = summarize(
      providerWith(
        "claudeAgent",
        {
          rate_limits: {
            seven_day: { utilization: 40, resets_at: future },
            seven_day_fable: { utilization: 100, resets_at: future },
          },
        },
        ["claude-fable-5", "claude-opus-5-5"],
      ),
    );
    expect(summary.status).toBe("ok");
    expect(summary.models.map((model) => [model.slug, model.percentLeft])).toEqual([
      ["claude-fable-5", 0],
      ["claude-opus-5-5", 60],
    ]);
  });

  it("flags Claude extra usage when the plan limit is spent", () => {
    const summary = summarize(
      providerWith("claudeAgent", {
        rate_limits: {
          seven_day: { utilization: 100, resets_at: future },
          extra_usage: { is_enabled: true, spend_limit_reached: false, disabled_reason: null },
        },
      }),
    );
    expect(summary.status).toBe("exhausted");
    expect(summary.message).toContain("extra cost");
  });

  it("calls Antigravity exhausted only when every model pool is", () => {
    const pools = (geminiLeft: number) =>
      providerWith("antigravity", {
        windows: [
          { key: "gemini", label: "Gemini", remainingPercent: geminiLeft, resetsAt: future },
          { key: "claude-gpt", label: "Claude and GPT", remainingPercent: 0, resetsAt: future },
        ],
      });
    expect(summarize(pools(30)).status).toBe("ok");
    expect(summarize(pools(0)).status).toBe("exhausted");
  });

  it("marks an old reading stale and session-scoped drivers as such", () => {
    const later = nowMs + 30 * 60_000;
    expect(
      summarize(
        providerWith(
          "codex",
          codexUsage({
            primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: futureSeconds },
          }),
        ),
        later,
      ).stale,
    ).toBe(true);
    expect(summarize(providerWith("opencode", { cost: 1 })).status).toBe("session_scoped");
  });
});
