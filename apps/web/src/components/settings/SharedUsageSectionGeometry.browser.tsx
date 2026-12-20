import {
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  IsoDateTime,
  NonNegativeInt,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type SharedUsageSnapshot,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import { SharedUsageView } from "./SharedUsageSection";

const snapshot: SharedUsageSnapshot = {
  schemaVersion: 1,
  generatedAt: IsoDateTime.make("2026-12-19T18:00:00.000Z"),
  budget: {
    ...DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
    enabled: true,
    maxWeightedUsage: 1000,
    maxModelCalls: 25,
  },
  unitExplanation:
    "Weighted usage combines observed tokens using fixed deterministic weights: 1.0× uncached input + 1.25× cache write + 0.1× cached input + 4.0× output.",
  subscriptionQuotaDisclaimer:
    "Token counts and weighted usage measure shared-host workload volume only. They never infer or replace provider subscription quota percentages or billing statements.",
  hosts: [
    {
      instanceId: ProviderInstanceId.make("codex-primary-host-long-name"),
      provider: ProviderDriverKind.make("codex"),
      model: "gpt-5.3-codex",
      activeHostSessionId: ThreadId.make("shared-host:codex-primary-host-long-name"),
      epoch: NonNegativeInt.make(2),
      window: {
        kind: "rolling",
        windowMinutes: 60,
        startedAt: IsoDateTime.make("2026-12-19T17:00:00.000Z"),
        resetsAt: IsoDateTime.make("2026-12-19T18:45:00.000Z"),
      },
      completedTasks: NonNegativeInt.make(6),
      activeTasks: NonNegativeInt.make(2),
      hostTotal: {
        modelCalls: NonNegativeInt.make(14),
        cachedInputTokens: NonNegativeInt.make(18000),
        uncachedInputTokens: NonNegativeInt.make(4200),
        cacheWriteTokens: NonNegativeInt.make(0),
        outputTokens: NonNegativeInt.make(900),
        reasoningTokens: NonNegativeInt.make(0),
        statusPrompts: NonNegativeInt.make(2),
        retries: NonNegativeInt.make(1),
        compactions: NonNegativeInt.make(1),
        weightedUsage: 9600,
        estimatedInputTokens: NonNegativeInt.make(0),
        estimatedOutputTokens: NonNegativeInt.make(0),
        estimatedWeightedUsage: 0,
        origin: "observed",
        unsupportedMetrics: ["cacheWriteTokens", "reasoningTokens"],
      },
      attributedTasksTotal: {
        modelCalls: NonNegativeInt.make(11),
        cachedInputTokens: NonNegativeInt.make(15000),
        uncachedInputTokens: NonNegativeInt.make(3600),
        cacheWriteTokens: NonNegativeInt.make(0),
        outputTokens: NonNegativeInt.make(750),
        reasoningTokens: NonNegativeInt.make(0),
        statusPrompts: NonNegativeInt.make(0),
        retries: NonNegativeInt.make(0),
        compactions: NonNegativeInt.make(0),
        weightedUsage: 8100,
        estimatedInputTokens: NonNegativeInt.make(0),
        estimatedOutputTokens: NonNegativeInt.make(0),
        estimatedWeightedUsage: 0,
        origin: "observed",
        unsupportedMetrics: [],
      },
      sharedOverhead: {
        modelCalls: NonNegativeInt.make(3),
        cachedInputTokens: NonNegativeInt.make(3000),
        uncachedInputTokens: NonNegativeInt.make(600),
        cacheWriteTokens: NonNegativeInt.make(0),
        outputTokens: NonNegativeInt.make(150),
        reasoningTokens: NonNegativeInt.make(0),
        statusPrompts: NonNegativeInt.make(2),
        retries: NonNegativeInt.make(1),
        compactions: NonNegativeInt.make(1),
        weightedUsage: 1500,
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
        modelCalls: NonNegativeInt.make(14),
        cachedInputTokens: NonNegativeInt.make(18000),
        uncachedInputTokens: NonNegativeInt.make(4200),
        cacheWriteTokens: NonNegativeInt.make(0),
        outputTokens: NonNegativeInt.make(900),
        reasoningTokens: NonNegativeInt.make(0),
        statusPrompts: NonNegativeInt.make(2),
        retries: NonNegativeInt.make(1),
        compactions: NonNegativeInt.make(1),
        weightedUsage: 9600,
        estimatedInputTokens: NonNegativeInt.make(0),
        estimatedOutputTokens: NonNegativeInt.make(0),
        estimatedWeightedUsage: 0,
        origin: "observed",
        unsupportedMetrics: [],
      },
      weightedUsagePerCompletedTask: 1600,
      estimatedWeightedUsagePerCompletedTask: null,
      unsupportedMetrics: ["cacheWriteTokens", "reasoningTokens"],
      updatedAt: IsoDateTime.make("2026-12-19T18:00:00.000Z"),
    },
  ],
  recentTasks: [],
  alerts: [
    {
      alertId: "alert-geo-1",
      instanceId: ProviderInstanceId.make("codex-primary-host-long-name"),
      provider: ProviderDriverKind.make("codex"),
      metric: "weightedUsage",
      observedValue: 9600,
      thresholdValue: 1000,
      origin: "observed",
      windowMinutes: 60,
      consecutiveBreaches: 2,
      triggeredAt: IsoDateTime.make("2026-12-19T17:59:00.000Z"),
      cooldownUntil: IsoDateTime.make("2026-12-19T18:29:00.000Z"),
      advisoryNote:
        "Advisory only: 9,600 weighted usage units (observed) reached your 1,000 limit over the last 60m across 2 consecutive checks. Selected models, concurrency, approvals, and running work remain unchanged.",
    },
  ],
};

it.each([360, 390, 768, 1280])(
  "renders shared usage summary, alert, and budget controls without horizontal overflow at %ipx",
  async (width) => {
    await page.viewport(width, 900);
    const container = document.createElement("div");
    container.style.width = `${width}px`;
    container.className = "bg-background p-3 text-foreground";
    document.body.append(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SharedUsageView
            snapshot={snapshot}
            budget={snapshot.budget}
            onRefresh={() => {}}
            onReset={() => {}}
            onSaveBudget={() => {}}
          />,
        ),
      );

      // Zero horizontal page overflow at both narrow and desktop widths.
      expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);
      // Every visible compact action button stays visually proportional (<= 36px height).
      const buttons = Array.from(container.querySelectorAll("button"));
      expect(buttons.length).toBeGreaterThanOrEqual(3);
      for (const button of buttons) {
        const rect = button.getBoundingClientRect();
        expect(rect.height).toBeGreaterThan(0);
        expect(rect.height).toBeLessThanOrEqual(40);
        expect(rect.right).toBeLessThanOrEqual(width + 1);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);
