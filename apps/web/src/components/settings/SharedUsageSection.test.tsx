// @vitest-environment happy-dom

import {
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  IsoDateTime,
  NonNegativeInt,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type SharedUsageSnapshot,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { SharedUsageView } from "./SharedUsageSection";

function makeFixtureSnapshot(options?: { readonly budgetEnabled?: boolean }): SharedUsageSnapshot {
  const budgetEnabled = options?.budgetEnabled ?? false;
  return {
    schemaVersion: 1,
    generatedAt: IsoDateTime.make("2026-12-19T18:00:00.000Z"),
    budget: {
      ...DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
      enabled: budgetEnabled,
      maxWeightedUsage: 1000,
      maxModelCalls: 50,
    },
    unitExplanation:
      "Weighted usage combines observed tokens using fixed deterministic weights: 1.0× uncached input + 1.25× cache write + 0.1× cached input + 4.0× output. Fallback estimates (from byte length when a provider omits token counts) are reported separately and never added to observed token totals.",
    subscriptionQuotaDisclaimer:
      "Token counts and weighted usage measure shared-host workload volume only. They never infer or replace provider subscription quota percentages or billing statements.",
    hosts: [
      {
        instanceId: ProviderInstanceId.make("codex-main"),
        provider: ProviderDriverKind.make("codex"),
        model: "gpt-5.3-codex",
        activeHostSessionId: ThreadId.make("shared-host:codex-main"),
        epoch: NonNegativeInt.make(1),
        window: {
          kind: "rolling",
          windowMinutes: 60,
          startedAt: IsoDateTime.make("2026-12-19T17:00:00.000Z"),
          resetsAt: IsoDateTime.make("2026-12-19T18:45:00.000Z"),
        },
        completedTasks: NonNegativeInt.make(4),
        activeTasks: NonNegativeInt.make(1),
        hostTotal: {
          modelCalls: NonNegativeInt.make(9),
          cachedInputTokens: NonNegativeInt.make(4000),
          uncachedInputTokens: NonNegativeInt.make(1200),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(400),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(2),
          retries: NonNegativeInt.make(1),
          compactions: NonNegativeInt.make(1),
          weightedUsage: 3200,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: ["cacheWriteTokens", "reasoningTokens"],
        },
        attributedTasksTotal: {
          modelCalls: NonNegativeInt.make(6),
          cachedInputTokens: NonNegativeInt.make(3200),
          uncachedInputTokens: NonNegativeInt.make(900),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(320),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 2500,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: [],
        },
        sharedOverhead: {
          modelCalls: NonNegativeInt.make(3),
          cachedInputTokens: NonNegativeInt.make(600),
          uncachedInputTokens: NonNegativeInt.make(200),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(60),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(2),
          retries: NonNegativeInt.make(1),
          compactions: NonNegativeInt.make(1),
          weightedUsage: 500,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: [],
        },
        unattributable: {
          modelCalls: NonNegativeInt.make(0),
          cachedInputTokens: NonNegativeInt.make(200),
          uncachedInputTokens: NonNegativeInt.make(100),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(20),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 200,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: [],
        },
        windowUsage: {
          modelCalls: NonNegativeInt.make(9),
          cachedInputTokens: NonNegativeInt.make(4000),
          uncachedInputTokens: NonNegativeInt.make(1200),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(400),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(2),
          retries: NonNegativeInt.make(1),
          compactions: NonNegativeInt.make(1),
          weightedUsage: 3200,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: [],
        },
        weightedUsagePerCompletedTask: 800,
        estimatedWeightedUsagePerCompletedTask: null,
        unsupportedMetrics: ["cacheWriteTokens", "reasoningTokens"],
        updatedAt: IsoDateTime.make("2026-12-19T18:00:00.000Z"),
      },
      {
        instanceId: ProviderInstanceId.make("antigravity-main"),
        provider: ProviderDriverKind.make("antigravity"),
        activeHostSessionId: null,
        epoch: NonNegativeInt.make(0),
        window: {
          kind: "rolling",
          windowMinutes: 60,
          startedAt: IsoDateTime.make("2026-12-19T17:00:00.000Z"),
          resetsAt: IsoDateTime.make("2026-12-19T18:30:00.000Z"),
        },
        completedTasks: NonNegativeInt.make(1),
        activeTasks: NonNegativeInt.make(0),
        hostTotal: {
          modelCalls: NonNegativeInt.make(1),
          cachedInputTokens: NonNegativeInt.make(0),
          uncachedInputTokens: NonNegativeInt.make(0),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(0),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 0,
          estimatedInputTokens: NonNegativeInt.make(250),
          estimatedOutputTokens: NonNegativeInt.make(50),
          estimatedWeightedUsage: 450,
          origin: "estimated",
          unsupportedMetrics: ["providerTokenUsage"],
        },
        attributedTasksTotal: {
          modelCalls: NonNegativeInt.make(1),
          cachedInputTokens: NonNegativeInt.make(0),
          uncachedInputTokens: NonNegativeInt.make(0),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(0),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 0,
          estimatedInputTokens: NonNegativeInt.make(250),
          estimatedOutputTokens: NonNegativeInt.make(50),
          estimatedWeightedUsage: 450,
          origin: "estimated",
          unsupportedMetrics: ["providerTokenUsage"],
        },
        sharedOverhead: {
          modelCalls: NonNegativeInt.make(0),
          cachedInputTokens: NonNegativeInt.make(0),
          uncachedInputTokens: NonNegativeInt.make(0),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(0),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 0,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: [],
        },
        unattributable: {
          modelCalls: NonNegativeInt.make(0),
          cachedInputTokens: NonNegativeInt.make(0),
          uncachedInputTokens: NonNegativeInt.make(0),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(0),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 0,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: [],
        },
        windowUsage: {
          modelCalls: NonNegativeInt.make(1),
          cachedInputTokens: NonNegativeInt.make(0),
          uncachedInputTokens: NonNegativeInt.make(0),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(0),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 0,
          estimatedInputTokens: NonNegativeInt.make(250),
          estimatedOutputTokens: NonNegativeInt.make(50),
          estimatedWeightedUsage: 450,
          origin: "estimated",
          unsupportedMetrics: ["providerTokenUsage"],
        },
        weightedUsagePerCompletedTask: 0,
        estimatedWeightedUsagePerCompletedTask: 450,
        unsupportedMetrics: ["providerTokenUsage"],
        updatedAt: IsoDateTime.make("2026-12-19T18:00:00.000Z"),
      },
    ],
    recentTasks: [
      {
        taskKey: "chat-1\u0000req-1",
        chatId: ThreadId.make("vibe-item:abc1234567"),
        requestId: TurnId.make("req-1"),
        hostInstanceId: ProviderInstanceId.make("codex-main"),
        provider: ProviderDriverKind.make("codex"),
        model: "gpt-5.3-codex",
        status: "completed",
        startedAt: IsoDateTime.make("2026-12-19T17:50:00.000Z"),
        completedAt: IsoDateTime.make("2026-12-19T17:55:00.000Z"),
        usage: {
          modelCalls: NonNegativeInt.make(2),
          cachedInputTokens: NonNegativeInt.make(1000),
          uncachedInputTokens: NonNegativeInt.make(300),
          cacheWriteTokens: NonNegativeInt.make(0),
          outputTokens: NonNegativeInt.make(100),
          reasoningTokens: NonNegativeInt.make(0),
          statusPrompts: NonNegativeInt.make(0),
          retries: NonNegativeInt.make(0),
          compactions: NonNegativeInt.make(0),
          weightedUsage: 800,
          estimatedInputTokens: NonNegativeInt.make(0),
          estimatedOutputTokens: NonNegativeInt.make(0),
          estimatedWeightedUsage: 0,
          origin: "observed",
          unsupportedMetrics: [],
        },
      },
    ],
    alerts: budgetEnabled
      ? [
          {
            alertId: "alert-1",
            instanceId: ProviderInstanceId.make("codex-main"),
            provider: ProviderDriverKind.make("codex"),
            metric: "weightedUsage",
            observedValue: 3200,
            thresholdValue: 1000,
            origin: "observed",
            windowMinutes: 60,
            consecutiveBreaches: 2,
            triggeredAt: IsoDateTime.make("2026-12-19T17:59:00.000Z"),
            cooldownUntil: IsoDateTime.make("2026-12-19T18:29:00.000Z"),
            advisoryNote:
              "Advisory only: 3,200 weighted usage units (observed) reached your 1,000 limit over the last 60m across 2 consecutive checks. Selected models, concurrency, approvals, and running work remain unchanged.",
          },
        ]
      : [],
  };
}

describe("SharedUsageView", () => {
  it("separates observed vs estimated usage, shows overhead & unattributable breakdowns, explains units/quota disclaimer, and keeps budgets disabled by default", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSaveBudget = vi.fn();
    const onReset = vi.fn();
    try {
      const snap = makeFixtureSnapshot({ budgetEnabled: false });
      await act(async () =>
        root.render(
          <SharedUsageView
            snapshot={snap}
            budget={snap.budget}
            onSaveBudget={onSaveBudget}
            onReset={onReset}
          />,
        ),
      );

      expect(container.textContent).toContain("Observed total");
      expect(container.textContent).toContain("3,200 wu");
      expect(container.textContent).toContain("800 wu");
      expect(container.textContent).toContain("Shared overhead (once)");
      expect(container.textContent).toContain("Status prompts: 2 · Retries: 1 · Compactions: 1");
      expect(container.textContent).toContain("Unattributable");
      expect(container.textContent).toContain("Estimated fallback (separate from observed):");
      expect(container.textContent).toContain("450 wu");
      expect(container.textContent).toContain("Not reported by provider:");
      expect(container.textContent).toContain("Cache write tokens");
      expect(container.textContent).toContain("never infer or replace provider subscription quota");
      expect(container.textContent).toContain("Budget alerts are off by default");
      expect(container.textContent).not.toContain("Sustained shared usage alert");

      // Toggle budget alerts ON -> triggers onSaveBudget with enabled: true.
      const toggle = container.querySelector<HTMLElement>(
        '[aria-label="Enable sustained-usage budget alerts"]',
      );
      expect(toggle).toBeTruthy();
      await act(async () => toggle!.click());
      expect(onSaveBudget).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));

      // Re-render with budget enabled and active alert -> advisory alert renders in live region.
      const activeSnap = makeFixtureSnapshot({ budgetEnabled: true });
      await act(async () =>
        root.render(
          <SharedUsageView
            snapshot={activeSnap}
            budget={activeSnap.budget}
            onSaveBudget={onSaveBudget}
            onReset={onReset}
          />,
        ),
      );

      expect(container.textContent).toContain("Sustained shared usage alert");
      expect(container.textContent).toContain("Advisory only:");
      expect(container.textContent).toContain("Cooldown active until");

      // Expand recent tasks disclosure.
      const expandBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Recent attributed tasks"),
      );
      expect(expandBtn?.getAttribute("aria-expanded")).toBe("false");
      await act(async () => expandBtn!.click());
      expect(expandBtn?.getAttribute("aria-expanded")).toBe("true");
      expect(container.textContent).toContain("abc1234567");

      // Reset one host button calls onReset with that instanceId.
      const resetCodex = container.querySelector<HTMLButtonElement>(
        '[aria-label="Reset shared usage for codex-main"]',
      );
      await act(async () => resetCodex!.click());
      expect(onReset).toHaveBeenCalledWith(ProviderInstanceId.make("codex-main"));
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
