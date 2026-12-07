// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  type OrchestrationProviderUsageAnalytics,
  type OrchestrationTokenUsageTotals,
  type OrchestrationUsageAnalyticsWindow,
} from "@t3tools/contracts";
import {
  joinProjectStatistics,
  type ProjectStatisticsEnvironmentState,
} from "@t3tools/client-runtime/state/project-statistics";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CacheUsageCard, UsageAnalyticsSection } from "./UsageAnalyticsSection";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

const environmentId = EnvironmentId.make("env-local");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");

function totals(input: Partial<OrchestrationTokenUsageTotals>): OrchestrationTokenUsageTotals {
  return {
    turns: 1,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    ...input,
  };
}

const claudeSlice: OrchestrationProviderUsageAnalytics = {
  provider: claudeDriver,
  totals: totals({
    turns: 10,
    inputTokens: 1_000,
    cachedInputTokens: 9_000,
    cacheWriteTokens: 0,
    outputTokens: 500,
    costUsd: 1.2,
  }),
  cache: {
    directInputTokens: 1_000,
    directCachedInputTokens: 9_000,
    directCacheWriteTokens: 0,
    directOutputTokens: 500,
    estimatedInputTokens: 0,
    estimatedCachedInputTokens: 0,
    estimatedCacheWriteTokens: 0,
    estimatedOutputTokens: 0,
    reportedTurns: 10,
    estimatedTurns: 0,
    source: "direct",
  },
  adeInjection: {
    sessionPolicies: 1_000,
    agentAndSideChatContext: 0,
    hostToolsHints: 0,
    automatedPrompts: 0,
    totalTokens: 1_000,
    source: "measured",
  },
  byCategory: [
    {
      category: "projectChats",
      usage: totals({
        turns: 10,
        inputTokens: 1_000,
        cachedInputTokens: 9_000,
        outputTokens: 500,
        costUsd: 1.2,
      }),
      estimatedTokens: 0,
    },
  ],
};

const codexSlice: OrchestrationProviderUsageAnalytics = {
  provider: codexDriver,
  totals: totals({
    turns: 4,
    inputTokens: 6_000,
    cachedInputTokens: 2_000,
    cacheWriteTokens: 0,
    outputTokens: 500,
    costUsd: 0,
  }),
  cache: {
    directInputTokens: 6_000,
    directCachedInputTokens: 2_000,
    directCacheWriteTokens: 0,
    directOutputTokens: 500,
    estimatedInputTokens: 0,
    estimatedCachedInputTokens: 0,
    estimatedCacheWriteTokens: 0,
    estimatedOutputTokens: 0,
    reportedTurns: 4,
    estimatedTurns: 0,
    source: "direct",
  },
  adeInjection: {
    sessionPolicies: 400,
    agentAndSideChatContext: 0,
    hostToolsHints: 0,
    automatedPrompts: 0,
    totalTokens: 400,
    source: "measured",
  },
  byCategory: [
    {
      category: "sideChats",
      usage: totals({
        turns: 4,
        inputTokens: 6_000,
        cachedInputTokens: 2_000,
        outputTokens: 500,
      }),
      estimatedTokens: 0,
    },
  ],
};

const combinedWindow: OrchestrationUsageAnalyticsWindow = {
  totals: totals({
    turns: 14,
    inputTokens: 7_000,
    cachedInputTokens: 11_000,
    outputTokens: 1_000,
    costUsd: 1.2,
  }),
  cache: {
    directInputTokens: 7_000,
    directCachedInputTokens: 11_000,
    directCacheWriteTokens: 0,
    directOutputTokens: 1_000,
    estimatedInputTokens: 0,
    estimatedCachedInputTokens: 0,
    estimatedCacheWriteTokens: 0,
    estimatedOutputTokens: 0,
    reportedTurns: 14,
    estimatedTurns: 0,
    source: "direct",
  },
  adeInjection: {
    sessionPolicies: 1_400,
    agentAndSideChatContext: 0,
    hostToolsHints: 0,
    automatedPrompts: 0,
    totalTokens: 1_400,
    source: "measured",
  },
  byCategory: [...claudeSlice.byCategory, ...codexSlice.byCategory],
  byProvider: [claudeSlice, codexSlice],
};

describe("UsageAnalyticsSection per-provider breakdown", () => {
  it("renders provider filter buttons, per-provider cache/ADE rows, and filters on selection", async () => {
    const environments: ReadonlyArray<ProjectStatisticsEnvironmentState> = [
      {
        environmentId,
        result: {
          generatedAt: "2026-10-10T12:00:00.000Z",
          tokenTrackingSince: "2026-10-01T00:00:00.000Z",
          projects: [
            {
              projectId: ProjectId.make("alpha"),
              activeThreads: 1,
              archivedThreads: 0,
              turns: 10,
              messages: 20,
              lastActivityAt: "2026-10-10T10:00:00.000Z",
              storage: { historyBytes: 100, attachmentBytes: 0, artifactBytes: 0, worktrees: 0 },
              tokens: {
                allTime: claudeSlice.totals,
                last30Days: claudeSlice.totals,
                daily: [],
                byProvider: [],
              },
              threads: [],
              analytics: {
                allTime: { ...claudeSlice, byProvider: [claudeSlice] },
                last30Days: { ...claudeSlice, byProvider: [claudeSlice] },
              },
            },
            {
              projectId: ProjectId.make("beta"),
              activeThreads: 1,
              archivedThreads: 0,
              turns: 4,
              messages: 8,
              lastActivityAt: "2026-10-10T11:00:00.000Z",
              storage: { historyBytes: 100, attachmentBytes: 0, artifactBytes: 0, worktrees: 0 },
              tokens: {
                allTime: codexSlice.totals,
                last30Days: codexSlice.totals,
                daily: [],
                byProvider: [],
              },
              threads: [],
              analytics: {
                allTime: { ...codexSlice, byProvider: [codexSlice] },
                last30Days: { ...codexSlice, byProvider: [codexSlice] },
              },
            },
          ],
          analytics: { allTime: combinedWindow, last30Days: combinedWindow },
        },
        folders: null,
        agentFolders: [],
        error: null,
        isLoading: false,
      },
    ];

    const overviews = joinProjectStatistics(
      [
        {
          id: ProjectId.make("alpha"),
          environmentId,
          title: "Alpha",
          workspaceRoot: "/Users/me/code/alpha",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-10-10T10:00:00.000Z",
        },
        {
          id: ProjectId.make("beta"),
          environmentId,
          title: "Beta",
          workspaceRoot: "/Users/me/code/beta",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-10-10T11:00:00.000Z",
        },
      ],
      environments,
    );

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <UsageAnalyticsSection
            environments={environments}
            overviews={overviews}
            onOpenProject={() => undefined}
          />,
        );
      });

      const cacheCard = container.querySelector("#setting-cache-usage")!;
      const adeCard = container.querySelector("#setting-ade-injections")!;
      const projectBar = container.querySelector("#setting-usage-by-project")!;

      // Combined view shows 61% cache hit rate (11K / 18K), both providers, and both projects.
      expect(cacheCard.textContent).toContain("61%");
      expect(cacheCard.textContent).toContain("Claude");
      expect(cacheCard.textContent).toContain("Codex");
      expect(adeCard.textContent).toContain("~1.4K");
      expect(projectBar.textContent).toContain("Alpha");
      expect(projectBar.textContent).toContain("Beta");

      // Click the Codex provider filter button.
      const filterGroup = container.querySelector('[aria-label="Filter usage by provider"]')!;
      const codexButton = Array.from(filterGroup.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Codex"),
      )!;
      await act(async () => {
        codexButton.click();
      });

      // Cache usage switches to Codex (25% hit rate: 2K / 8K), ADE switches to ~400, By project filters to Beta.
      expect(cacheCard.textContent).toContain("25%");
      expect(cacheCard.textContent).toContain("2K of 8K input tokens read from cache");
      expect(adeCard.textContent).toContain("~400");
      expect(projectBar.textContent).toContain("Beta");
      expect(projectBar.textContent).not.toContain("Alpha");

      // Click All providers to return to the combined view.
      const allButton = Array.from(filterGroup.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("All providers"),
      )!;
      await act(async () => {
        allButton.click();
      });

      expect(cacheCard.textContent).toContain("61%");
      expect(projectBar.textContent).toContain("Alpha");
      expect(projectBar.textContent).toContain("Beta");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("supports standalone provider switching inside CacheUsageCard", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<CacheUsageCard analytics={combinedWindow} />);
      });

      expect(container.textContent).toContain("61%");

      const claudeRow = Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Claude"),
      )!;
      await act(async () => {
        claudeRow.click();
      });

      expect(container.textContent).toContain("90%");
      expect(container.textContent).toContain("9K of 10K input tokens read from cache");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("keeps MacStyleUsageBar role=img bars purely presentational while placing interactive controls in the legend", async () => {
    const alphaId = ProjectId.make("alpha");
    const alphaWindow: OrchestrationUsageAnalyticsWindow = {
      ...claudeSlice,
      byProvider: [claudeSlice],
    };
    const environments: ReadonlyArray<ProjectStatisticsEnvironmentState> = [
      {
        environmentId,
        result: {
          generatedAt: "2026-10-10T12:00:00.000Z",
          tokenTrackingSince: "2026-10-01T00:00:00.000Z",
          projects: [
            {
              projectId: alphaId,
              activeThreads: 1,
              archivedThreads: 0,
              turns: 10,
              messages: 20,
              lastActivityAt: "2026-10-10T10:00:00.000Z",
              storage: { historyBytes: 0, attachmentBytes: 0, artifactBytes: 0, worktrees: 0 },
              tokens: {
                allTime: claudeSlice.totals,
                last30Days: claudeSlice.totals,
                daily: [],
                byProvider: [],
              },
              threads: [],
              analytics: { allTime: alphaWindow, last30Days: alphaWindow },
            },
          ],
          analytics: { allTime: combinedWindow, last30Days: combinedWindow },
        },
        folders: null,
        agentFolders: [],
        error: null,
        isLoading: false,
      },
    ];
    const overviews = joinProjectStatistics(
      [
        {
          id: alphaId,
          environmentId,
          title: "Alpha",
          workspaceRoot: "/Users/me/code/alpha",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-10-10T10:00:00.000Z",
        },
      ],
      environments,
    );

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <UsageAnalyticsSection
            environments={environments}
            overviews={overviews}
            onOpenProject={vi.fn()}
          />,
        );
      });

      const imgBars = [...container.querySelectorAll<HTMLElement>('[role="img"]')];
      expect(imgBars.length).toBeGreaterThanOrEqual(2);
      for (const bar of imgBars) {
        expect(bar.querySelector("button")).toBeNull();
        expect(bar.querySelector("[tabindex]")).toBeNull();
      }
      const legendButtons = [...container.querySelectorAll<HTMLButtonElement>("ul button")];
      expect(legendButtons.length).toBeGreaterThanOrEqual(1);
      for (const button of legendButtons) {
        expect(button.className).toContain("min-h-7");
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
