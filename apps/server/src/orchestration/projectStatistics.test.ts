import { describe, expect, it } from "vite-plus/test";

import {
  assembleProjectStatistics,
  attachmentBytesByThreadSegment,
  type ProjectStatisticsRows,
  type ProjectStatisticsUsageRow,
} from "./projectStatistics.ts";

const now = Date.parse("2026-10-11T12:00:00.000Z");

const usage = (
  input: Partial<ProjectStatisticsUsageRow> & Pick<ProjectStatisticsUsageRow, "threadId" | "day">,
): ProjectStatisticsUsageRow => ({
  providerInstanceId: "claudeAgent",
  provider: "claudeAgent",
  turns: 1,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
  ...input,
});

const rows: ProjectStatisticsRows = {
  projectIds: ["project-busy", "project-empty"],
  threads: [
    {
      threadId: "thread-big",
      projectId: "project-busy",
      title: "Big thread",
      archivedAt: null,
      updatedAt: "2026-10-11T10:00:00.000Z",
      worktreePath: "/worktrees/a",
      historyBytes: 5_000,
      messages: 12,
      turns: 4,
      artifactBytes: 2_000,
    },
    {
      threadId: "thread-small",
      projectId: "project-busy",
      title: "Small thread",
      archivedAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
      worktreePath: "/worktrees/a",
      historyBytes: 100,
      messages: 2,
      turns: 1,
      artifactBytes: 0,
    },
  ],
  usage: [
    usage({
      threadId: "thread-big",
      day: "2026-10-11",
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.5,
    }),
    usage({
      threadId: "thread-big",
      day: "2026-10-10",
      providerInstanceId: "codex",
      provider: "codex",
      turns: 2,
      inputTokens: 300,
      cachedInputTokens: 700,
      outputTokens: 50,
      reasoningTokens: 30,
    }),
    // Outside the 30-day window: all-time only.
    usage({ threadId: "thread-small", day: "2026-08-01", inputTokens: 1_000, outputTokens: 1 }),
  ],
};

describe("agent statistics", () => {
  const thread = rows.threads[0]!;
  const result = assembleProjectStatistics({
    rows: {
      projectIds: ["solla-agents"],
      threads: [
        { ...thread, threadId: "agent-a", projectId: "solla-agents", historyBytes: 100 },
        {
          ...thread,
          threadId: "side-a",
          projectId: "solla-agents",
          historyBytes: 20,
          sideChatParentThreadId: "agent-a",
        },
        {
          ...thread,
          threadId: "side-of-side-a",
          projectId: "solla-agents",
          historyBytes: 3,
          sideChatParentThreadId: "side-a",
        },
        { ...thread, threadId: "agent-b", projectId: "solla-agents", historyBytes: 7 },
        { ...thread, threadId: "builder", projectId: "solla-agents", historyBytes: 1000 },
      ],
      usage: [],
      agents: [
        { threadId: "agent-a", name: "Acme Engineer" },
        { threadId: "agent-b", name: "Writer" },
      ],
    },
    attachmentBytes: () => 0,
    nowEpochMs: now,
  });

  it("gives each agent its main chat and every side chat under it", () => {
    const [first, second] = result.agents ?? [];
    expect(first?.name).toBe("Acme Engineer");
    expect(first?.storage.historyBytes).toBe(123);
    expect(first?.activeThreads).toBe(3);
    expect(second?.storage.historyBytes).toBe(7);
  });

  it("leaves chats that belong to no agent out of every agent", () => {
    expect(result.projects[0]?.storage.historyBytes).toBe(1130);
    expect(result.agents?.length).toBe(2);
  });
});

describe("assembleProjectStatistics", () => {
  const result = assembleProjectStatistics({
    rows,
    attachmentBytes: (threadId) => (threadId === "thread-big" ? 300 : 0),
    nowEpochMs: now,
  });
  const busy = result.projects[0]!;

  it("totals a project's threads, storage, and tokens", () => {
    expect(busy).toMatchObject({
      projectId: "project-busy",
      activeThreads: 1,
      archivedThreads: 1,
      turns: 5,
      messages: 14,
      lastActivityAt: "2026-10-11T10:00:00.000Z",
      storage: { historyBytes: 5_100, attachmentBytes: 300, artifactBytes: 2_000, worktrees: 1 },
    });
    expect(busy.tokens.allTime).toEqual({
      turns: 4,
      inputTokens: 1_400,
      cachedInputTokens: 700,
      cacheWriteTokens: 0,
      outputTokens: 71,
      reasoningTokens: 30,
      costUsd: 0.5,
    });
    expect(busy.tokens.last30Days.turns).toBe(3);
    expect(busy.tokens.daily).toEqual([
      { day: "2026-10-10", tokens: 1_050 },
      { day: "2026-10-11", tokens: 120 },
    ]);
    expect(busy.tokens.byProvider.map((entry) => entry.providerInstanceId)).toEqual([
      "claudeAgent",
      "codex",
    ]);
  });

  it("lists threads largest first with their own share", () => {
    expect(
      busy.threads.map((thread) => [thread.threadId, thread.fileBytes, thread.tokens]),
    ).toEqual([
      ["thread-big", 2_300, 1_170],
      ["thread-small", 0, 1_001],
    ]);
  });

  it("lists at most the 50 largest threads while counting every one", () => {
    const many = assembleProjectStatistics({
      rows: {
        projectIds: ["project-busy"],
        threads: Array.from({ length: 60 }, (_, index) => ({
          ...rows.threads[0]!,
          threadId: `thread-${index}`,
          historyBytes: index,
        })),
        usage: [],
      },
      attachmentBytes: () => 0,
      nowEpochMs: now,
    }).projects[0]!;
    expect(many.activeThreads).toBe(60);
    expect(many.threads).toHaveLength(50);
    expect(many.threads[0]?.threadId).toBe("thread-59");
  });

  it("keeps projects with nothing in them, and dates tracking from the first usage", () => {
    expect(result.projects[1]).toMatchObject({
      projectId: "project-empty",
      activeThreads: 0,
      lastActivityAt: null,
      threads: [],
    });
    expect(result.tokenTrackingSince).toBe("2026-08-01T00:00:00.000Z");
    expect(result.generatedAt).toBe("2026-10-11T12:00:00.000Z");
  });
});

describe("advanced usage analytics", () => {
  const baseThread = rows.threads[0]!;

  it("classifies spend by app category, separates direct and estimated cache, and tracks ADE injections", () => {
    const result = assembleProjectStatistics({
      rows: {
        projectIds: ["project-app", "solla-agents", "solla-orchestrator", "project-cleanup"],
        projectWorkspaceRoots: {
          "project-app": "/Users/me/code/acme",
          "solla-agents": "/Users/me/.solla/agents",
          "solla-orchestrator": "/Users/me/.solla/orchestrator",
          "project-cleanup": "/Users/me/.solla/maintenance/storage-cleanup",
        },
        threads: [
          { ...baseThread, threadId: "main-chat", projectId: "project-app" },
          {
            ...baseThread,
            threadId: "side-chat",
            projectId: "project-app",
            sideChatParentThreadId: "main-chat",
          },
          { ...baseThread, threadId: "agent-main", projectId: "solla-agents" },
          { ...baseThread, threadId: "orch-main", projectId: "solla-orchestrator" },
          { ...baseThread, threadId: "cleanup-1", projectId: "project-cleanup" },
        ],
        agents: [{ threadId: "agent-main", name: "Acme Engineer" }],
        usage: [
          // Measured ADE injection on main project chat
          usage({
            threadId: "main-chat",
            day: "2026-10-11",
            turns: 2,
            inputTokens: 2_000,
            cachedInputTokens: 8_000,
            cacheWriteTokens: 1_000,
            outputTokens: 500,
            costUsd: 0.4,
            adeMeasuredTurns: 2,
            adeSessionPolicies: 1_700,
            adeAgentContext: 0,
            adeHostTools: 0,
            adeAutomatedPrompts: 0,
          }),
          // Automated project-check turn in the same project
          usage({
            threadId: "main-chat",
            day: "2026-10-11",
            turns: 1,
            inputTokens: 500,
            cachedInputTokens: 2_500,
            outputTokens: 200,
            isAutomated: 1,
            adeMeasuredTurns: 1,
            adeSessionPolicies: 850,
            adeAutomatedPrompts: 150,
          }),
          // Side chat usage
          usage({
            threadId: "side-chat",
            day: "2026-10-11",
            turns: 1,
            inputTokens: 1_000,
            cachedInputTokens: 3_000,
            outputTokens: 300,
            adeMeasuredTurns: 1,
            adeSessionPolicies: 850,
            adeAgentContext: 300,
          }),
          // Agent usage
          usage({
            threadId: "agent-main",
            day: "2026-10-11",
            turns: 1,
            inputTokens: 1_500,
            cachedInputTokens: 4_500,
            outputTokens: 400,
            adeMeasuredTurns: 1,
            adeSessionPolicies: 850,
            adeAgentContext: 400,
          }),
          // Orchestrator usage
          usage({
            threadId: "orch-main",
            day: "2026-10-11",
            turns: 1,
            inputTokens: 800,
            cachedInputTokens: 1_200,
            outputTokens: 150,
            adeMeasuredTurns: 1,
            adeSessionPolicies: 850,
            adeHostTools: 180,
          }),
        ],
        // Unmeasured turns on a non-reporting provider -> estimated tokens & cache
        unmeasuredTurns: [
          {
            threadId: "cleanup-1",
            day: "2026-10-11",
            isAutomated: 0,
            turns: 3,
            userChars: 2_400,
            assistantChars: 3_600,
          },
        ],
      },
      attachmentBytes: () => 0,
      nowEpochMs: now,
    });

    const analytics = result.analytics?.last30Days;
    expect(analytics).toBeDefined();
    expect(analytics?.cache.source).toBe("mixed");
    expect(analytics?.cache.reportedTurns).toBe(6);
    expect(analytics?.cache.estimatedTurns).toBe(3);
    expect(analytics?.cache.directCachedInputTokens).toBe(19_200);
    expect(analytics?.cache.directCacheWriteTokens).toBe(1_000);
    expect(analytics?.cache.estimatedCachedInputTokens).toBeGreaterThan(0);
    expect(analytics?.cache.estimatedCacheWriteTokens).toBeGreaterThan(0);

    // Every app category appears in the mutually exclusive breakdown
    const categoryKeys = analytics?.byCategory.map((entry) => entry.category);
    expect(categoryKeys).toContain("projectChats");
    expect(categoryKeys).toContain("sideChats");
    expect(categoryKeys).toContain("agents");
    expect(categoryKeys).toContain("orchestrator");
    expect(categoryKeys).toContain("automated");

    // ADE injection sums measured + estimated cleanly
    expect(analytics?.adeInjection.source).toBe("mixed");
    expect(analytics?.adeInjection.sessionPolicies).toBeGreaterThan(0);
    expect(analytics?.adeInjection.agentAndSideChatContext).toBeGreaterThanOrEqual(700);
    expect(analytics?.adeInjection.hostToolsHints).toBeGreaterThan(0);
    expect(analytics?.adeInjection.automatedPrompts).toBeGreaterThanOrEqual(150);

    // Per-project analytics on project-app keeps direct source when all its turns reported
    const appProject = result.projects.find((entry) => entry.projectId === "project-app");
    expect(appProject?.analytics?.last30Days.cache.source).toBe("direct");
    expect(appProject?.analytics?.last30Days.adeInjection.source).toBe("measured");
    expect(appProject?.analytics?.last30Days.byCategory.map((c) => c.category)).toEqual([
      "projectChats",
      "sideChats",
      "automated",
    ]);
  });

  it("reports pure estimated cache source when no provider usage was recorded", () => {
    const result = assembleProjectStatistics({
      rows: {
        projectIds: ["project-est"],
        threads: [{ ...baseThread, threadId: "t-est", projectId: "project-est" }],
        usage: [],
        unmeasuredTurns: [
          {
            threadId: "t-est",
            day: "2026-10-11",
            isAutomated: 0,
            turns: 4,
            userChars: 4_000,
            assistantChars: 8_000,
          },
        ],
      },
      attachmentBytes: () => 0,
      nowEpochMs: now,
    });

    const window = result.analytics?.last30Days;
    expect(window?.cache.source).toBe("estimated");
    expect(window?.cache.reportedTurns).toBe(0);
    expect(window?.cache.estimatedTurns).toBe(4);
    expect(window?.cache.estimatedCachedInputTokens).toBeGreaterThan(0);
    expect(window?.adeInjection.source).toBe("estimated");
    expect(window?.byCategory).toHaveLength(1);
    expect(window?.byCategory[0]?.category).toBe("projectChats");
    expect(window?.byCategory[0]?.estimatedTokens).toBeGreaterThan(0);
  });

  it("splits estimated cache out of reported inputTokens for non-cache-reporting drivers without inflating totals", () => {
    const result = assembleProjectStatistics({
      rows: {
        projectIds: ["project-cursor"],
        threads: [{ ...baseThread, threadId: "t-cursor", projectId: "project-cursor" }],
        usage: [
          {
            threadId: "t-cursor",
            day: "2026-10-11",
            provider: "cursor",
            providerInstanceId: "cursor",
            turns: 3,
            inputTokens: 10_000,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 2_000,
            reasoningTokens: 0,
            costUsd: 0.1,
            isAutomated: 0,
            adeMeasuredTurns: 0,
            adeSessionPolicies: 0,
            adeAgentContext: 0,
            adeHostTools: 0,
            adeAutomatedPrompts: 0,
            unmeasuredAutomatedChars: 0,
          },
        ],
        unmeasuredTurns: [],
      },
      attachmentBytes: () => 0,
      nowEpochMs: now,
    });

    const window = result.analytics?.last30Days;
    expect(window?.cache.source).toBe("mixed");
    expect(window?.cache.reportedTurns).toBe(3);
    expect(window?.cache.estimatedTurns).toBe(0);
    // 60% estimated cache split out of 10,000 reported inputTokens -> 4,000 fresh + 6,000 est cached = 10,000 total input
    expect(window?.cache.directInputTokens).toBe(4_000);
    expect(window?.cache.estimatedCachedInputTokens).toBe(6_000);
    expect(window?.cache.directOutputTokens).toBe(2_000);
    // Category estimatedTokens remains 0 so project/category totals stay at exact 12,000 reported tokens
    expect(window?.byCategory[0]?.estimatedTokens).toBe(0);
  });

  it("populates per-provider cache, ADE injection, and category breakdowns across reported and unmeasured turns", () => {
    const result = assembleProjectStatistics({
      rows: {
        projectIds: ["project-multi"],
        threads: [
          { ...baseThread, threadId: "t-claude", projectId: "project-multi" },
          { ...baseThread, threadId: "t-codex", projectId: "project-multi" },
          { ...baseThread, threadId: "t-agy", projectId: "project-multi" },
        ],
        usage: [
          usage({
            threadId: "t-claude",
            day: "2026-10-11",
            provider: "claudeAgent",
            providerInstanceId: "claudeAgent",
            turns: 2,
            inputTokens: 1_000,
            cachedInputTokens: 9_000,
            cacheWriteTokens: 500,
            outputTokens: 500,
            costUsd: 0.25,
            adeMeasuredTurns: 2,
            adeSessionPolicies: 1_200,
          }),
          usage({
            threadId: "t-codex",
            day: "2026-10-11",
            provider: "codex",
            providerInstanceId: "codex",
            turns: 2,
            inputTokens: 4_000,
            cachedInputTokens: 1_000,
            outputTokens: 600,
            adeMeasuredTurns: 2,
            adeSessionPolicies: 800,
          }),
        ],
        unmeasuredTurns: [
          {
            threadId: "t-agy",
            day: "2026-10-11",
            providerHint: "antigravity:work",
            isAutomated: 0,
            turns: 3,
            userChars: 2_000,
            assistantChars: 4_000,
          },
        ],
      },
      attachmentBytes: () => 0,
      nowEpochMs: now,
    });

    const envByProvider = result.analytics?.last30Days.byProvider ?? [];
    expect(envByProvider.map((entry) => entry.provider)).toEqual([
      "claudeAgent",
      "codex",
      "antigravity",
    ]);

    const claude = envByProvider.find((entry) => entry.provider === "claudeAgent")!;
    expect(claude.cache.directCachedInputTokens).toBe(9_000);
    expect(claude.cache.directInputTokens).toBe(1_000);
    expect(claude.cache.source).toBe("direct");
    expect(claude.adeInjection.sessionPolicies).toBe(1_200);
    expect(claude.byCategory[0]?.category).toBe("projectChats");

    const codex = envByProvider.find((entry) => entry.provider === "codex")!;
    expect(codex.cache.directCachedInputTokens).toBe(1_000);
    expect(codex.cache.directInputTokens).toBe(4_000);
    expect(codex.adeInjection.sessionPolicies).toBe(800);

    const agy = envByProvider.find((entry) => entry.provider === "antigravity")!;
    expect(agy.cache.source).toBe("estimated");
    expect(agy.cache.estimatedTurns).toBe(3);
    expect(agy.cache.estimatedCachedInputTokens).toBeGreaterThan(0);

    // Per-project analytics carries the exact same per-provider breakdown.
    const projectByProvider = result.projects[0]?.analytics?.last30Days.byProvider ?? [];
    expect(projectByProvider.map((entry) => entry.provider)).toEqual([
      "claudeAgent",
      "codex",
      "antigravity",
    ]);
  });

  it("uses a cache-reporting provider's observed direct cache ratio when estimating its unmeasured turns", () => {
    const result = assembleProjectStatistics({
      rows: {
        projectIds: ["project-agy"],
        threads: [
          { ...baseThread, threadId: "t-measured", projectId: "project-agy" },
          { ...baseThread, threadId: "t-unmeasured", projectId: "project-agy" },
        ],
        usage: [
          usage({
            threadId: "t-measured",
            day: "2026-10-11",
            provider: "antigravity",
            providerInstanceId: "antigravity",
            turns: 10,
            inputTokens: 40_000,
            cachedInputTokens: 960_000,
            outputTokens: 10_000,
          }),
        ],
        unmeasuredTurns: [
          {
            threadId: "t-unmeasured",
            day: "2026-10-11",
            providerHint: "antigravity",
            isAutomated: 0,
            turns: 20,
            userChars: 4_000,
            assistantChars: 40_000,
          },
        ],
      },
      attachmentBytes: () => 0,
      nowEpochMs: now,
    });

    const agy = result.analytics?.last30Days.byProvider?.find(
      (entry) => entry.provider === "antigravity",
    );
    expect(agy).toBeDefined();
    const estTotalInput =
      (agy?.cache.estimatedInputTokens ?? 0) +
      (agy?.cache.estimatedCachedInputTokens ?? 0) +
      (agy?.cache.estimatedCacheWriteTokens ?? 0);
    const estHitRate =
      estTotalInput > 0 ? (agy?.cache.estimatedCachedInputTokens ?? 0) / estTotalInput : 0;
    // Observed direct ratio is 96%, so estimated multi-turn cache reuse stays well above the 75% fallback.
    expect(estHitRate).toBeGreaterThan(0.85);
  });
});

describe("attachmentBytesByThreadSegment", () => {
  it("groups stored files by the thread segment their names start with", () => {
    expect(
      attachmentBytesByThreadSegment([
        {
          name: "201537c3-8ea3-424c-b447-b45fee932247-09226d9f-64cc-d5f1-8a33-b32da64b9afa.jpg",
          bytes: 10,
        },
        {
          name: "201537c3-8ea3-424c-b447-b45fee932247-0f3f06ea-08f2-f6a1-89b9-c097a973d567.png",
          bytes: 5,
        },
        { name: "thread-1-11111111-2222-3333-4444-555555555555.wav", bytes: 7 },
        { name: ".DS_Store", bytes: 99 },
      ]),
    ).toEqual(
      new Map([
        ["201537c3-8ea3-424c-b447-b45fee932247", 15],
        ["thread-1", 7],
      ]),
    );
  });

  it("includes projectExtraAttachmentBytes (such as Vibe item attachments) in project storage", () => {
    const result = assembleProjectStatistics({
      rows,
      attachmentBytes: () => 50,
      projectExtraAttachmentBytes: (projectId) => (projectId === "project-busy" ? 1_234 : 0),
      nowEpochMs: now,
    });
    const busy = result.projects.find((p) => p.projectId === "project-busy");
    const empty = result.projects.find((p) => p.projectId === "project-empty");
    // 2 threads * 50 bytes + 1234 extra Vibe item attachment bytes = 1334
    expect(busy?.storage.attachmentBytes).toBe(1_334);
    expect(empty?.storage.attachmentBytes).toBe(0);
  });
});
