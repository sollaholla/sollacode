import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationProjectFolderUsage,
  type OrchestrationProjectStatistics,
  type OrchestrationProviderUsageAnalytics,
  type OrchestrationTokenUsageTotals,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import {
  adeInjectionSummary,
  agentUsageBarSegments,
  cacheEfficiencySummary,
  categoryUsageBarSegments,
  dailyTokenSeries,
  distinctFolderBytes,
  filterProjectOverviews,
  folderUsageNotes,
  formatByteSize,
  formatPercent,
  formatTokenCount,
  formatUsdAmount,
  joinProjectStatistics,
  mergeUsageAnalytics,
  projectStatisticsStatus,
  projectStorageBytes,
  projectUsageBarSegments,
  projectWindowTokens,
  projectWindowTotalTokens,
  providerUsageBarSegments,
  providerUsageRows,
  selectProviderUsageAnalytics,
  type ProjectStatisticsEnvironmentState,
  sortProjectOverviews,
  storageSegments,
  summarizeProjectOverviews,
  tokenTrackingNote,
  isBuiltInProject,
  storageCleanupThreads,
} from "./projectStatistics.ts";

const environmentId = EnvironmentId.make("env-1");

const project = (id: string, title: string, updatedAt = "2026-10-01T00:00:00.000Z") =>
  ({
    id: ProjectId.make(id),
    environmentId,
    title,
    workspaceRoot: `/Users/me/code/${title.toLowerCase()}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
  }) satisfies EnvironmentProject;

const usage = (tokens: number, costUsd = 0): OrchestrationTokenUsageTotals => ({
  turns: 1,
  inputTokens: tokens,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costUsd,
});

const statistics = (
  projectId: string,
  input: { storage: number; tokens: number; lastActivityAt: string | null; costUsd?: number },
): OrchestrationProjectStatistics => ({
  projectId: ProjectId.make(projectId),
  activeThreads: 1,
  archivedThreads: 0,
  turns: 1,
  messages: 2,
  lastActivityAt: input.lastActivityAt,
  storage: { historyBytes: input.storage, attachmentBytes: 0, artifactBytes: 0, worktrees: 0 },
  tokens: {
    allTime: usage(input.tokens, input.costUsd),
    last30Days: usage(input.tokens, input.costUsd),
    daily: [],
    byProvider: [],
  },
  threads: [],
});

const folder = (projectId: string, bytes: number | null): OrchestrationProjectFolderUsage => ({
  projectId: ProjectId.make(projectId),
  bytes,
  measuredAt: bytes === null ? null : "2026-10-10T12:00:00.000Z",
  measuring: false,
  skippedFolders: [],
  unreadableFolders: 0,
  error: null,
});

const overviews = joinProjectStatistics(
  [
    project("alpha", "Alpha"),
    project("beta", "beta"),
    project("solla-agents", "Agents"),
    project("fresh", "Fresh", "2026-10-09T00:00:00.000Z"),
  ],
  [
    {
      environmentId,
      result: {
        generatedAt: "2026-10-10T12:00:00.000Z",
        tokenTrackingSince: "2026-10-10T00:00:00.000Z",
        projects: [
          statistics("alpha", {
            storage: 10,
            tokens: 500,
            lastActivityAt: "2026-10-05T00:00:00.000Z",
          }),
          statistics("beta", {
            storage: 900,
            tokens: 50,
            lastActivityAt: "2026-10-08T00:00:00.000Z",
            costUsd: 1.5,
          }),
          statistics("solla-agents", {
            storage: 5_000,
            tokens: 9_000,
            lastActivityAt: "2026-10-10T00:00:00.000Z",
          }),
          // Deleted since: not on the live list, so not shown.
          statistics("gone", { storage: 1, tokens: 1, lastActivityAt: null }),
        ],
      },
      folders: [folder("alpha", 1_000), { ...folder("beta", null), measuring: true }],
      agentFolders: [],
      error: null,
      isLoading: false,
    },
  ],
);

const titles = (entries: ReadonlyArray<{ project: { title: string } }>) =>
  entries.map((entry) => entry.project.title);

describe("project overviews", () => {
  it("joins statistics onto the live projects and marks the built-in ones", () => {
    expect(titles(overviews)).toEqual(["Alpha", "beta", "Agents", "Fresh"]);
    expect(overviews.find((entry) => entry.project.id === "fresh")?.statistics).toBeNull();
    expect(overviews.filter((entry) => entry.builtIn).map((entry) => entry.project.id)).toEqual([
      "solla-agents",
    ]);
  });

  it("sorts the user's own projects first, by the chosen measure", () => {
    expect(titles(sortProjectOverviews(overviews, "name"))).toEqual([
      "Alpha",
      "beta",
      "Fresh",
      "Agents",
    ]);
    // A project with no statistics yet falls back to when it changed.
    expect(titles(sortProjectOverviews(overviews, "recent"))).toEqual([
      "Fresh",
      "beta",
      "Alpha",
      "Agents",
    ]);
    // Alpha's folder outweighs beta's chats.
    expect(titles(sortProjectOverviews(overviews, "storage"))).toEqual([
      "Alpha",
      "beta",
      "Fresh",
      "Agents",
    ]);
    expect(titles(sortProjectOverviews(overviews, "tokens"))).toEqual([
      "Alpha",
      "beta",
      "Fresh",
      "Agents",
    ]);
  });

  it("filters on every word, across name and folder", () => {
    expect(titles(filterProjectOverviews(overviews, "code BET"))).toEqual(["beta"]);
    expect(titles(filterProjectOverviews(overviews, "  "))).toHaveLength(4);
    expect(filterProjectOverviews(overviews, "alpha nothing")).toEqual([]);
  });

  it("totals what it can count", () => {
    expect(summarizeProjectOverviews(overviews)).toEqual({
      projects: 3,
      // Chats, then Alpha's folder: beta's is still being measured.
      storageBytes: 5_910 + 1_000,
      tokensLast30Days: 9_550,
      tokensLast30DaysIncludesEstimate: false,
      costLast30DaysUsd: 1.5,
    });
  });

  it("counts a project folder inside another measured one only once", () => {
    const home = { ...project("home", "Home"), workspaceRoot: "/Users/me" };
    const entries = joinProjectStatistics(
      [home, project("alpha", "Alpha"), project("beta", "Beta")],
      [
        {
          environmentId,
          result: null,
          folders: [folder("home", 100_000), folder("alpha", 1_000), folder("beta", null)],
          agentFolders: [],
          error: null,
          isLoading: false,
        },
      ],
    );
    expect(distinctFolderBytes(entries)).toBe(100_000);
    expect(projectStorageBytes(entries[1]!)).toBe(1_000);
    expect(distinctFolderBytes(entries.slice(1))).toBe(1_000);
  });

  it("says why a folder has no size, or what its size leaves out", () => {
    expect(folderUsageNotes(null)).toEqual([]);
    expect(folderUsageNotes({ ...folder("a", null), measuring: true })).toEqual([
      "Measuring the folder…",
    ]);
    expect(folderUsageNotes({ ...folder("a", null), error: "This folder doesn't exist." })).toEqual(
      ["This folder doesn't exist."],
    );
    const notes = folderUsageNotes({
      ...folder("a", 5),
      skippedFolders: ["Music", "Pictures"],
      unreadableFolders: 2,
    });
    expect(notes[0]).toContain("Not counted: Music, Pictures.");
    expect(notes[0]).toContain("Full Disk Access");
    expect(notes[1]).toBe("2 folders inside couldn't be read.");
  });
});

describe("Solla Code's own workspaces", () => {
  const cleanupRoot = {
    id: "generated-id",
    workspaceRoot: "/Users/me/.solla/maintenance/storage-cleanup",
  };

  it("treats the Orchestrator, Agents, Quick chat and Storage cleanup as not projects", () => {
    expect(isBuiltInProject({ id: "solla-orchestrator", workspaceRoot: "/a" })).toBe(true);
    expect(isBuiltInProject({ id: "solla-agents", workspaceRoot: "/a" })).toBe(true);
    expect(isBuiltInProject({ id: "solla-quick-chat", workspaceRoot: "/a" })).toBe(true);
    expect(isBuiltInProject(cleanupRoot)).toBe(true);
    expect(
      isBuiltInProject({
        id: "generated-id",
        workspaceRoot: "C:\\Users\\me\\.solla\\maintenance\\storage-cleanup",
      }),
    ).toBe(true);
  });

  it("leaves a person's project alone, even with a similar name", () => {
    expect(isBuiltInProject({ id: "p", workspaceRoot: "/work/storage-cleanup" })).toBe(false);
  });

  it("finds cleanup chats on one computer, newest first, leaving archived ones out", () => {
    const projects = [
      { ...project("generated-id", "Storage cleanup"), workspaceRoot: cleanupRoot.workspaceRoot },
      project("alpha", "Alpha"),
    ];
    const thread = (id: string, projectId: string, updatedAt: string, archivedAt?: string) => ({
      id,
      environmentId: projects[0]!.environmentId,
      projectId,
      updatedAt,
      archivedAt: archivedAt ?? null,
    });
    const found = storageCleanupThreads(
      [
        thread("old", "generated-id", "2026-10-01T00:00:00.000Z"),
        thread("new", "generated-id", "2026-10-02T00:00:00.000Z"),
        thread("gone", "generated-id", "2026-10-03T00:00:00.000Z", "2026-10-04T00:00:00.000Z"),
        thread("other", "alpha", "2026-10-05T00:00:00.000Z"),
      ],
      projects,
      projects[0]!.environmentId,
    );
    expect(found.map((entry) => entry.id)).toEqual(["new", "old"]);
  });
});

describe("projectStatisticsStatus", () => {
  it("reports loading and failure from any environment, and the earliest tracking start", () => {
    const answered = (since: string | null) => ({
      generatedAt: "2026-10-10T12:00:00.000Z",
      tokenTrackingSince: since,
      projects: [],
    });
    expect(
      projectStatisticsStatus([
        {
          environmentId,
          result: answered("2026-10-09T00:00:00.000Z"),
          folders: null,
          agentFolders: [],
          error: null,
          isLoading: false,
        },
        {
          environmentId: EnvironmentId.make("env-2"),
          result: answered("2026-10-02T00:00:00.000Z"),
          folders: null,
          agentFolders: [],
          error: null,
          isLoading: true,
        },
        {
          environmentId: EnvironmentId.make("env-3"),
          result: null,
          folders: null,
          agentFolders: [],
          error: "Couldn't load project statistics.",
          isLoading: false,
        },
      ]),
    ).toEqual({
      isLoading: true,
      error: "Couldn't load project statistics.",
      tokenTrackingSince: "2026-10-02T00:00:00.000Z",
    });
  });
});

describe("dailyTokenSeries", () => {
  it("fills the days nothing ran so the chart keeps its time axis", () => {
    const series = dailyTokenSeries(
      [
        { day: "2026-10-01", tokens: 5 },
        { day: "2026-10-10", tokens: 7 },
      ],
      "2026-10-10T23:59:00.000Z",
      10,
    );
    expect(series).toHaveLength(10);
    expect(series[0]).toEqual({ day: "2026-10-01", tokens: 5 });
    expect(series[5]).toEqual({ day: "2026-10-06", tokens: 0 });
    expect(series[9]).toEqual({ day: "2026-10-10", tokens: 7 });
  });
});

describe("shares", () => {
  it("splits storage into its parts, and an empty project into zeros", () => {
    expect(
      storageSegments({
        historyBytes: 300,
        attachmentBytes: 100,
        artifactBytes: 0,
        worktrees: 2,
      }).map((segment) => [segment.key, segment.fraction]),
    ).toEqual([
      ["history", 0.75],
      ["attachments", 0.25],
      ["artifacts", 0],
    ]);
    // Once measured, the folder leads.
    expect(
      storageSegments(
        { historyBytes: 300, attachmentBytes: 100, artifactBytes: 0, worktrees: 0 },
        600,
      ).map((segment) => [segment.key, segment.fraction]),
    ).toEqual([
      ["folder", 0.6],
      ["history", 0.3],
      ["attachments", 0.1],
      ["artifacts", 0],
    ]);
    expect(
      storageSegments({
        historyBytes: 0,
        attachmentBytes: 0,
        artifactBytes: 0,
        worktrees: 0,
      }).every((segment) => segment.fraction === 0),
    ).toBe(true);
  });

  it("names providers as configured, falling back to the product name", () => {
    const rows = providerUsageRows(
      [
        {
          providerInstanceId: ProviderInstanceId.make("claude-work"),
          provider: ProviderDriverKind.make("claudeAgent"),
          usage: usage(300, 2),
        },
        {
          providerInstanceId: ProviderInstanceId.make("codex-removed"),
          provider: ProviderDriverKind.make("codex"),
          usage: usage(100),
        },
      ],
      [
        {
          instanceId: ProviderInstanceId.make("claude-work"),
          displayName: "Claude (work)",
        } as unknown as ServerProvider,
      ],
    );
    expect(rows.map((row) => [row.label, row.tokens, row.fraction])).toEqual([
      ["Claude (work)", 300, 0.75],
      ["Codex", 100, 0.25],
    ]);
  });
});

describe("formatting", () => {
  it("formats sizes, token counts, and dollars compactly", () => {
    expect([0, 980, 12_700, 327_155_712, 1_954_210_119, 1_048_575].map(formatByteSize)).toEqual([
      "0 B",
      "980 B",
      "12.4 KB",
      "312 MB",
      "1.82 GB",
      "1 MB",
    ]);
    expect([0, 950, 12_340, 4_561_000, 999_950, 1_200_000_000].map(formatTokenCount)).toEqual([
      "0",
      "950",
      "12.3K",
      "4.56M",
      "1M",
      "1.2B",
    ]);
    expect([0, 0.004, 1.5, 12_345.6].map(formatUsdAmount)).toEqual([
      "$0.00",
      "<$0.01",
      "$1.50",
      "$12,346",
    ]);
  });

  it("describes token tracking without naming a stale subset of providers", () => {
    const initial = tokenTrackingNote(null);
    const tracked = tokenTrackingNote("2026-10-10T00:00:00.000Z");
    expect(initial).toContain("providers that report usage");
    expect(tracked).toContain("providers that report usage");
    expect(initial).not.toContain("Claude");
    expect(tracked).not.toContain("Claude");
  });

  it("formats compact percentages cleanly", () => {
    expect([0, 0.002, 0.046, 0.784, 1].map(formatPercent)).toEqual([
      "0%",
      "<1%",
      "5%",
      "78%",
      "100%",
    ]);
  });
});

describe("advanced usage analytics selectors", () => {
  it("builds project bar segments, category segments, cache efficiency, and ADE injection summary", () => {
    const analyticsWindow = {
      totals: {
        turns: 10,
        inputTokens: 20_000,
        cachedInputTokens: 60_000,
        cacheWriteTokens: 5_000,
        outputTokens: 15_000,
        reasoningTokens: 3_000,
        costUsd: 2.4,
      },
      cache: {
        directInputTokens: 20_000,
        directCachedInputTokens: 60_000,
        directCacheWriteTokens: 5_000,
        directOutputTokens: 15_000,
        estimatedInputTokens: 2_000,
        estimatedCachedInputTokens: 8_000,
        estimatedCacheWriteTokens: 1_000,
        estimatedOutputTokens: 1_000,
        reportedTurns: 10,
        estimatedTurns: 2,
        source: "mixed" as const,
      },
      adeInjection: {
        sessionPolicies: 6_000,
        agentAndSideChatContext: 2_000,
        hostToolsHints: 1_200,
        automatedPrompts: 800,
        totalTokens: 10_000,
        source: "measured" as const,
      },
      byCategory: [
        { category: "projectChats" as const, usage: usage(70_000, 1.5), estimatedTokens: 5_000 },
        { category: "sideChats" as const, usage: usage(20_000, 0.5), estimatedTokens: 0 },
        { category: "automated" as const, usage: usage(10_000, 0.4), estimatedTokens: 7_000 },
      ],
    };

    const merged = mergeUsageAnalytics(
      [
        {
          environmentId,
          result: {
            generatedAt: "2026-10-10T12:00:00.000Z",
            tokenTrackingSince: "2026-10-01T00:00:00.000Z",
            projects: [],
            analytics: { allTime: analyticsWindow, last30Days: analyticsWindow },
          },
          folders: null,
          agentFolders: [],
          error: null,
          isLoading: false,
        },
      ],
      overviews,
      "last30Days",
    );

    const categories = categoryUsageBarSegments(merged);
    expect(categories.map((entry) => [entry.key, entry.tokens])).toEqual([
      ["projectChats", 75_000],
      ["sideChats", 20_000],
      ["automated", 17_000],
    ]);

    const cache = cacheEfficiencySummary(merged);
    expect(cache.sourceLabel).toBe("Reported + est.");
    expect(cache.cachedInputTokens).toBe(68_000);
    expect(cache.totalInputTokens).toBe(96_000);
    expect(Math.round(cache.hitRate * 100)).toBe(71);

    const ade = adeInjectionSummary(merged);
    expect(ade.sourceLabel).toBe("Measured");
    expect(ade.totalTokens).toBe(10_000);
    expect(ade.rows.map((row) => row.key)).toEqual([
      "sessionPolicies",
      "agentAndSideChatContext",
      "hostToolsHints",
      "automatedPrompts",
    ]);

    const projectBar = projectUsageBarSegments(overviews, "last30Days");
    expect(projectBar.map((entry) => [entry.label, entry.tokens])).toEqual([
      ["Custom agents", 9_000],
      ["Alpha", 500],
      ["beta", 50],
    ]);
    expect(projectBar[1]?.projectRef).toEqual({ environmentId, projectId: "alpha" });
    expect(projectBar[0]?.projectRef).toBeNull();
  });

  it("merges per-provider analytics across environments and filters bars and cards by provider", () => {
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const codexDriver = ProviderDriverKind.make("codex");
    const agyDriver = ProviderDriverKind.make("antigravity");

    const claudeSlice = {
      provider: claudeDriver,
      totals: {
        turns: 4,
        inputTokens: 1_000,
        cachedInputTokens: 9_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        costUsd: 0.4,
      },
      cache: {
        directInputTokens: 1_000,
        directCachedInputTokens: 9_000,
        directCacheWriteTokens: 0,
        directOutputTokens: 500,
        estimatedInputTokens: 0,
        estimatedCachedInputTokens: 0,
        estimatedCacheWriteTokens: 0,
        estimatedOutputTokens: 0,
        reportedTurns: 4,
        estimatedTurns: 0,
        source: "direct" as const,
      },
      adeInjection: {
        sessionPolicies: 1_000,
        agentAndSideChatContext: 0,
        hostToolsHints: 0,
        automatedPrompts: 0,
        totalTokens: 1_000,
        source: "measured" as const,
      },
      byCategory: [
        { category: "projectChats" as const, usage: usage(10_500, 0.4), estimatedTokens: 0 },
      ],
    };

    const codexSlice = {
      provider: codexDriver,
      totals: {
        turns: 2,
        inputTokens: 3_000,
        cachedInputTokens: 1_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        costUsd: 0,
      },
      cache: {
        directInputTokens: 3_000,
        directCachedInputTokens: 1_000,
        directCacheWriteTokens: 0,
        directOutputTokens: 500,
        estimatedInputTokens: 0,
        estimatedCachedInputTokens: 0,
        estimatedCacheWriteTokens: 0,
        estimatedOutputTokens: 0,
        reportedTurns: 2,
        estimatedTurns: 0,
        source: "direct" as const,
      },
      adeInjection: {
        sessionPolicies: 400,
        agentAndSideChatContext: 0,
        hostToolsHints: 0,
        automatedPrompts: 0,
        totalTokens: 400,
        source: "measured" as const,
      },
      byCategory: [{ category: "sideChats" as const, usage: usage(4_500, 0), estimatedTokens: 0 }],
    };

    const agySlice = {
      provider: agyDriver,
      totals: usage(0),
      cache: {
        directInputTokens: 0,
        directCachedInputTokens: 0,
        directCacheWriteTokens: 0,
        directOutputTokens: 0,
        estimatedInputTokens: 500,
        estimatedCachedInputTokens: 1_500,
        estimatedCacheWriteTokens: 0,
        estimatedOutputTokens: 500,
        reportedTurns: 0,
        estimatedTurns: 2,
        source: "estimated" as const,
      },
      adeInjection: {
        sessionPolicies: 300,
        agentAndSideChatContext: 0,
        hostToolsHints: 200,
        automatedPrompts: 0,
        totalTokens: 500,
        source: "estimated" as const,
      },
      byCategory: [{ category: "projectChats" as const, usage: usage(0), estimatedTokens: 2_500 }],
    };

    const makeWindow = (byProvider: ReadonlyArray<OrchestrationProviderUsageAnalytics>) => ({
      totals: claudeSlice.totals,
      cache: claudeSlice.cache,
      adeInjection: claudeSlice.adeInjection,
      byCategory: claudeSlice.byCategory,
      byProvider: [...byProvider],
    });

    const alphaWindow = makeWindow([claudeSlice, agySlice]);
    const betaWindow = makeWindow([codexSlice]);
    const envTwo = EnvironmentId.make("env-2");

    const merged = mergeUsageAnalytics(
      [
        {
          environmentId,
          result: {
            generatedAt: "2026-10-10T12:00:00.000Z",
            tokenTrackingSince: "2026-10-01T00:00:00.000Z",
            projects: [],
            analytics: { allTime: alphaWindow, last30Days: alphaWindow },
          },
          folders: null,
          agentFolders: [],
          error: null,
          isLoading: false,
        },
        {
          environmentId: envTwo,
          result: {
            generatedAt: "2026-10-10T12:00:00.000Z",
            tokenTrackingSince: "2026-10-01T00:00:00.000Z",
            projects: [],
            analytics: { allTime: betaWindow, last30Days: betaWindow },
          },
          folders: null,
          agentFolders: [],
          error: null,
          isLoading: false,
        },
      ],
      [],
      "last30Days",
    );

    const segments = providerUsageBarSegments(merged);
    expect(segments.map((entry) => [entry.provider, entry.label, entry.tokens])).toEqual([
      ["claudeAgent", "Claude", 10_500],
      ["codex", "Codex", 4_500],
      ["antigravity", "Antigravity", 2_500],
    ]);
    expect(Math.round(segments[0]!.hitRate * 100)).toBe(90);
    expect(Math.round(segments[1]!.hitRate * 100)).toBe(25);
    expect(Math.round(segments[2]!.hitRate * 100)).toBe(75);

    const codexScoped = selectProviderUsageAnalytics(merged, codexDriver);
    expect(cacheEfficiencySummary(codexScoped).cachedInputTokens).toBe(1_000);
    expect(adeInjectionSummary(codexScoped).totalTokens).toBe(400);
    expect(categoryUsageBarSegments(codexScoped).map((entry) => entry.key)).toEqual(["sideChats"]);

    const missingScoped = selectProviderUsageAnalytics(merged, ProviderDriverKind.make("grok"));
    expect(cacheEfficiencySummary(missingScoped).totalTokens).toBe(0);

    const projectOverviews = joinProjectStatistics(
      [project("alpha", "Alpha"), project("beta", "Beta")],
      [
        {
          environmentId,
          result: {
            generatedAt: "2026-10-10T12:00:00.000Z",
            tokenTrackingSince: "2026-10-01T00:00:00.000Z",
            projects: [
              {
                ...statistics("alpha", { storage: 10, tokens: 10_500, lastActivityAt: null }),
                analytics: { allTime: alphaWindow, last30Days: alphaWindow },
              },
              {
                ...statistics("beta", { storage: 10, tokens: 4_500, lastActivityAt: null }),
                analytics: { allTime: betaWindow, last30Days: betaWindow },
              },
            ],
          },
          folders: null,
          agentFolders: [],
          error: null,
          isLoading: false,
        },
      ],
    );

    expect(
      projectUsageBarSegments(projectOverviews, "last30Days", 5, codexDriver).map((entry) => [
        entry.label,
        entry.tokens,
      ]),
    ).toEqual([["Beta", 4_500]]);
    expect(
      projectUsageBarSegments(projectOverviews, "last30Days", 5, agyDriver).map((entry) => [
        entry.label,
        entry.tokens,
      ]),
    ).toEqual([["Alpha", 2_500]]);
  });

  it("breaks Custom agents usage down by each agent and filters by provider", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const zeroStorage = { historyBytes: 0, attachmentBytes: 0, artifactBytes: 0, worktrees: 0 };
    const zeroTotals = {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      turns: 0,
    };
    const makeWindow = (entries: ReadonlyArray<[ProviderDriverKind, number]>) => {
      const total = entries.reduce((sum, [, tokens]) => sum + tokens, 0);
      return {
        totals: { ...zeroTotals, inputTokens: total, turns: entries.length },
        cache: {
          directInputTokens: total,
          directCachedInputTokens: 0,
          directCacheWriteTokens: 0,
          directOutputTokens: 0,
          estimatedInputTokens: 0,
          estimatedCachedInputTokens: 0,
          estimatedCacheWriteTokens: 0,
          estimatedOutputTokens: 0,
          reportedTurns: entries.length,
          estimatedTurns: 0,
          source: "direct" as const,
        },
        adeInjection: {
          sessionPolicies: 0,
          agentAndSideChatContext: 0,
          hostToolsHints: 0,
          automatedPrompts: 0,
          totalTokens: 0,
          source: "none" as const,
        },
        byCategory: [],
        byProvider: entries.map(([provider, tokens]) => ({
          provider,
          totals: { ...zeroTotals, inputTokens: tokens, turns: 1 },
          cache: {
            directInputTokens: tokens,
            directCachedInputTokens: 0,
            directCacheWriteTokens: 0,
            directOutputTokens: 0,
            estimatedInputTokens: 0,
            estimatedCachedInputTokens: 0,
            estimatedCacheWriteTokens: 0,
            estimatedOutputTokens: 0,
            reportedTurns: 1,
            estimatedTurns: 0,
            source: "direct" as const,
          },
          adeInjection: {
            sessionPolicies: 0,
            agentAndSideChatContext: 0,
            hostToolsHints: 0,
            automatedPrompts: 0,
            totalTokens: 0,
            source: "none" as const,
          },
          byCategory: [],
        })),
      };
    };

    const environments: ReadonlyArray<ProjectStatisticsEnvironmentState> = [
      {
        environmentId: EnvironmentId.make("env-1"),
        result: {
          generatedAt: "2026-12-01T12:00:00.000Z",
          tokenTrackingSince: "2026-11-01T00:00:00.000Z",
          projects: [],
          agents: [
            {
              threadId: ThreadId.make("agent-1"),
              name: "Nova",
              activeThreads: 1,
              archivedThreads: 0,
              lastActivityAt: "2026-12-01T11:00:00.000Z",
              storage: zeroStorage,
              tokensLast30Days: { ...zeroTotals, inputTokens: 8_000, turns: 2 },
              tokensAllTime: { ...zeroTotals, inputTokens: 8_000, turns: 2 },
              analytics: {
                allTime: makeWindow([
                  [claudeDriver, 6_000],
                  [codexDriver, 2_000],
                ]),
                last30Days: makeWindow([
                  [claudeDriver, 6_000],
                  [codexDriver, 2_000],
                ]),
              },
            },
            {
              threadId: ThreadId.make("agent-2"),
              name: "Scout",
              activeThreads: 1,
              archivedThreads: 0,
              lastActivityAt: "2026-12-01T11:00:00.000Z",
              storage: zeroStorage,
              tokensLast30Days: { ...zeroTotals, inputTokens: 4_000, turns: 1 },
              tokensAllTime: { ...zeroTotals, inputTokens: 4_000, turns: 1 },
              analytics: {
                allTime: makeWindow([[codexDriver, 4_000]]),
                last30Days: makeWindow([[codexDriver, 4_000]]),
              },
            },
          ],
        },
        folders: null,
        agentFolders: [],
        error: null,
        isLoading: false,
      },
    ];

    expect(
      agentUsageBarSegments(environments, "last30Days").map((entry) => [entry.label, entry.tokens]),
    ).toEqual([
      ["Nova", 8_000],
      ["Scout", 4_000],
    ]);
    expect(
      agentUsageBarSegments(environments, "last30Days", 5, claudeDriver).map((entry) => [
        entry.label,
        entry.tokens,
      ]),
    ).toEqual([["Nova", 6_000]]);
    expect(
      agentUsageBarSegments(environments, "last30Days", 5, codexDriver).map((entry) => [
        entry.label,
        entry.tokens,
      ]),
    ).toEqual([
      ["Scout", 4_000],
      ["Nova", 2_000],
    ]);
  });

  it("reconciles summarizeProjectOverviews and sorting with estimated-only 30-day usage analytics", () => {
    const estimatedWindow = {
      totals: usage(0),
      cache: {
        directInputTokens: 0,
        directCachedInputTokens: 0,
        directCacheWriteTokens: 0,
        directOutputTokens: 0,
        estimatedInputTokens: 1_200,
        estimatedCachedInputTokens: 800,
        estimatedCacheWriteTokens: 0,
        estimatedOutputTokens: 410,
        reportedTurns: 0,
        estimatedTurns: 2,
        source: "estimated" as const,
      },
      adeInjection: {
        sessionPolicies: 0,
        agentAndSideChatContext: 0,
        hostToolsHints: 0,
        automatedPrompts: 0,
        totalTokens: 0,
        source: "none" as const,
      },
      byCategory: [{ category: "projectChats" as const, usage: usage(0), estimatedTokens: 2_410 }],
    };

    const estimatedOverviews = joinProjectStatistics(
      [project("alpha", "Alpha"), project("beta", "Beta")],
      [
        {
          environmentId,
          result: {
            generatedAt: "2026-10-10T12:00:00.000Z",
            tokenTrackingSince: "2026-10-01T00:00:00.000Z",
            projects: [
              {
                ...statistics("alpha", { storage: 10, tokens: 0, lastActivityAt: null }),
                analytics: { allTime: estimatedWindow, last30Days: estimatedWindow },
              },
              statistics("beta", { storage: 10, tokens: 500, lastActivityAt: null }),
            ],
          },
          folders: null,
          agentFolders: [],
          error: null,
          isLoading: false,
        },
      ],
    );

    const summary = summarizeProjectOverviews(estimatedOverviews);
    const barSegments = projectUsageBarSegments(estimatedOverviews, "last30Days");
    const barTotal = barSegments.reduce((sum, segment) => sum + segment.tokens, 0);

    expect(summary.tokensLast30Days).toBe(2_910);
    expect(summary.tokensLast30Days).toBe(barTotal);
    expect(summary.tokensLast30DaysIncludesEstimate).toBe(true);
    expect(projectWindowTokens(estimatedOverviews[0]!.statistics!, "last30Days")).toEqual({
      reported: 0,
      estimated: 2_410,
      total: 2_410,
    });
    expect(projectWindowTotalTokens(estimatedOverviews[0]!.statistics!, "last30Days")).toBe(2_410);
    expect(
      sortProjectOverviews(estimatedOverviews, "tokens").map((entry) => entry.project.title),
    ).toEqual(["Alpha", "Beta"]);
  });
});
