import type {
  EnvironmentId,
  OrchestrationAdeInjectionSource,
  OrchestrationUsageAnalyticsWindow,
  OrchestrationUsageCategoryKey,
  OrchestrationUsageSource,
  ProjectId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";

import { estimatedTokensOfWindow } from "./analyticsMerge.ts";
import { shares, totalTokens } from "./formatting.ts";
import { isStorageCleanupProject, projectWindowTokens } from "./overviews.ts";
import type {
  AdeInjectionBucketKey,
  AdeInjectionRow,
  AdeInjectionSummary,
  AgentUsageBarSegment,
  CacheEfficiencySummary,
  CategoryUsageBarSegment,
  ProjectOverview,
  ProjectStatisticsEnvironmentState,
  ProjectUsageBarSegment,
  ProviderUsageBarSegment,
  TokenSegmentKey,
  UsageAnalyticsWindowKey,
  UsageColorSlot,
} from "./types.ts";

const USAGE_CATEGORY_META: Record<
  OrchestrationUsageCategoryKey,
  {
    readonly label: string;
    readonly description: string;
    readonly colorSlot: UsageColorSlot;
  }
> = {
  projectChats: {
    label: "Project chats",
    description: "Direct turns in your project chats",
    colorSlot: 0,
  },
  sideChats: {
    label: "Side chats",
    description: "Branched and delegated side conversations",
    colorSlot: 1,
  },
  agents: {
    label: "Custom agents",
    description: "Always-on agents and their chats",
    colorSlot: 2,
  },
  orchestrator: {
    label: "Orchestrator",
    description: "Voice and text orchestrator sessions",
    colorSlot: 3,
  },
  automated: {
    label: "Automated turns",
    description: "Auto-continues, project checks, schedules and cleanup",
    colorSlot: 4,
  },
};

const CACHE_SOURCE_LABELS: Record<OrchestrationUsageSource, string> = {
  direct: "Reported",
  mixed: "Reported + est.",
  estimated: "Estimated",
  none: "No data",
};

const ADE_SOURCE_LABELS: Record<OrchestrationAdeInjectionSource, string> = {
  measured: "Measured",
  mixed: "Measured + est.",
  estimated: "Estimated",
  none: "No data",
};

const ADE_BUCKET_META: ReadonlyArray<{
  readonly key: AdeInjectionBucketKey;
  readonly label: string;
  readonly detail: string;
}> = [
  {
    key: "sessionPolicies",
    label: "System rules & policies",
    detail: "MCP server context, Agent mode rules, local server & browser policies",
  },
  {
    key: "agentAndSideChatContext",
    label: "Agent & side-chat context",
    detail: "Custom agent identity and side-chat guardrails",
  },
  {
    key: "hostToolsHints",
    label: "Host tools hints",
    detail: "Per-turn shell bridge instructions for non-native MCP providers",
  },
  {
    key: "automatedPrompts",
    label: "Automated prompts",
    detail: "Auto-continues, project checks, resumes and scheduled task prompts",
  },
];

export function cacheEfficiencySummary(
  analytics: Pick<OrchestrationUsageAnalyticsWindow, "cache">,
): CacheEfficiencySummary {
  const { cache } = analytics;
  const freshInputTokens = cache.directInputTokens + cache.estimatedInputTokens;
  const cachedInputTokens = cache.directCachedInputTokens + cache.estimatedCachedInputTokens;
  const cacheWriteTokens = cache.directCacheWriteTokens + cache.estimatedCacheWriteTokens;
  const outputTokens = cache.directOutputTokens + cache.estimatedOutputTokens;
  const totalInputTokens = freshInputTokens + cachedInputTokens + cacheWriteTokens;
  const total = totalInputTokens + outputTokens;
  const hitRate = totalInputTokens > 0 ? cachedInputTokens / totalInputTokens : 0;

  return {
    totalTokens: total,
    totalInputTokens,
    freshInputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    directCachedInputTokens: cache.directCachedInputTokens,
    directCacheWriteTokens: cache.directCacheWriteTokens,
    estimatedCachedInputTokens: cache.estimatedCachedInputTokens,
    estimatedCacheWriteTokens: cache.estimatedCacheWriteTokens,
    reportedTurns: cache.reportedTurns,
    estimatedTurns: cache.estimatedTurns,
    hitRate,
    source: cache.source,
    sourceLabel: CACHE_SOURCE_LABELS[cache.source],
    segments: shares<TokenSegmentKey>([
      { key: "input", label: "Fresh input", value: freshInputTokens },
      { key: "cached", label: "Cached reads", value: cachedInputTokens },
      { key: "cacheWrite", label: "Cache writes", value: cacheWriteTokens },
      { key: "output", label: "Output", value: outputTokens },
    ]),
  };
}

export function adeInjectionSummary(
  analytics: Pick<OrchestrationUsageAnalyticsWindow, "adeInjection" | "cache">,
): AdeInjectionSummary {
  const { adeInjection, cache } = analytics;
  const totalInputTokens =
    cache.directInputTokens +
    cache.directCachedInputTokens +
    cache.directCacheWriteTokens +
    cache.estimatedInputTokens +
    cache.estimatedCachedInputTokens +
    cache.estimatedCacheWriteTokens;
  const totalTokensCount = adeInjection.totalTokens;
  const shareOfInput = totalInputTokens > 0 ? Math.min(1, totalTokensCount / totalInputTokens) : 0;

  const rows: Array<AdeInjectionRow> = ADE_BUCKET_META.map((meta) => {
    const tokens = adeInjection[meta.key];
    return {
      key: meta.key,
      label: meta.label,
      detail: meta.detail,
      tokens,
      shareOfAde: totalTokensCount > 0 ? tokens / totalTokensCount : 0,
      shareOfInput: totalInputTokens > 0 ? Math.min(1, tokens / totalInputTokens) : 0,
    };
  }).toSorted((left, right) => right.tokens - left.tokens);

  return {
    totalTokens: totalTokensCount,
    totalInputTokens,
    shareOfInput,
    source: adeInjection.source,
    sourceLabel: ADE_SOURCE_LABELS[adeInjection.source],
    rows,
  };
}

/** Segments and per-provider summaries for the "By provider" bar and provider filter buttons. */
export function providerUsageBarSegments(
  analytics: OrchestrationUsageAnalyticsWindow,
): ReadonlyArray<ProviderUsageBarSegment> {
  const entries = analytics.byProvider ?? [];
  const computed = entries
    .map((entry) => {
      const cache = cacheEfficiencySummary(entry);
      const ade = adeInjectionSummary(entry);
      return {
        provider: entry.provider,
        label: providerDisplayLabel(undefined, entry.provider),
        tokens: cache.totalTokens,
        reportedTokens: totalTokens(entry.totals),
        estimatedTokens: estimatedTokensOfWindow(entry),
        costUsd: entry.totals.costUsd,
        turns: cache.reportedTurns + cache.estimatedTurns,
        hitRate: cache.hitRate,
        cachedInputTokens: cache.cachedInputTokens,
        totalInputTokens: cache.totalInputTokens,
        adeTokens: ade.totalTokens,
        adeShareOfInput: ade.shareOfInput,
      };
    })
    .filter((entry) => entry.tokens > 0)
    .toSorted((left, right) => right.tokens - left.tokens || left.label.localeCompare(right.label));

  const whole = computed.reduce((sum, entry) => sum + entry.tokens, 0);
  return computed.map((entry, index) => ({
    key: entry.provider,
    ...entry,
    fraction: whole > 0 ? entry.tokens / whole : 0,
    colorSlot: Math.min(5, index) as UsageColorSlot,
  }));
}

/**
 * Segments for the macOS-storage-style "By project" bar: top projects by token
 * consumption (plus built-in Agents and Orchestrator when non-empty), folding
 * any long tail into a single neutral "Other" slice.
 */
export function projectUsageBarSegments(
  overviews: ReadonlyArray<ProjectOverview>,
  window: UsageAnalyticsWindowKey,
  maxNamedSlices = 5,
  selectedProvider: ProviderDriverKind | null = null,
): ReadonlyArray<ProjectUsageBarSegment> {
  interface RawSlice {
    readonly key: string;
    readonly label: string;
    readonly reportedTokens: number;
    readonly estimatedTokens: number;
    readonly costUsd: number;
    readonly kind: "project" | "agents" | "orchestrator" | "other";
    readonly projectRef: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    } | null;
  }

  const slices: Array<RawSlice> = [];
  let agentsReported = 0;
  let agentsEstimated = 0;
  let agentsCost = 0;
  let orchestratorReported = 0;
  let orchestratorEstimated = 0;
  let orchestratorCost = 0;
  let maintenanceReported = 0;
  let maintenanceEstimated = 0;
  let maintenanceCost = 0;

  for (const entry of overviews) {
    if (entry.statistics === null) continue;
    let reported = 0;
    let estimated = 0;
    let costUsd = 0;
    if (selectedProvider === null) {
      const windowTokens = projectWindowTokens(entry.statistics, window);
      reported = windowTokens.reported;
      estimated = windowTokens.estimated;
      costUsd = entry.statistics.tokens[window].costUsd;
    } else {
      const providerSlice = entry.statistics.analytics?.[window]?.byProvider?.find(
        (candidate) => candidate.provider === selectedProvider,
      );
      if (providerSlice) {
        reported = totalTokens(providerSlice.totals);
        estimated = estimatedTokensOfWindow(providerSlice);
        costUsd = providerSlice.totals.costUsd;
      } else if (entry.statistics.analytics === undefined && window === "allTime") {
        for (const providerRow of entry.statistics.tokens.byProvider) {
          if (providerRow.provider !== selectedProvider) continue;
          reported += totalTokens(providerRow.usage);
          costUsd += providerRow.usage.costUsd;
        }
      }
    }
    if (reported + estimated <= 0) continue;

    if (isAgentsProjectId(entry.project.id)) {
      agentsReported += reported;
      agentsEstimated += estimated;
      agentsCost += costUsd;
      continue;
    }
    if (isOrchestratorProjectId(entry.project.id)) {
      orchestratorReported += reported;
      orchestratorEstimated += estimated;
      orchestratorCost += costUsd;
      continue;
    }
    if (isStorageCleanupProject(entry.project)) {
      maintenanceReported += reported;
      maintenanceEstimated += estimated;
      maintenanceCost += costUsd;
      continue;
    }

    slices.push({
      key: `${entry.project.environmentId}:${entry.project.id}`,
      label: entry.project.title,
      reportedTokens: reported,
      estimatedTokens: estimated,
      costUsd,
      kind: "project",
      projectRef: {
        environmentId: entry.project.environmentId,
        projectId: entry.project.id,
      },
    });
  }

  if (agentsReported + agentsEstimated > 0) {
    slices.push({
      key: "built-in:agents",
      label: "Custom agents",
      reportedTokens: agentsReported,
      estimatedTokens: agentsEstimated,
      costUsd: agentsCost,
      kind: "agents",
      projectRef: null,
    });
  }
  if (orchestratorReported + orchestratorEstimated > 0) {
    slices.push({
      key: "built-in:orchestrator",
      label: "Orchestrator",
      reportedTokens: orchestratorReported,
      estimatedTokens: orchestratorEstimated,
      costUsd: orchestratorCost,
      kind: "orchestrator",
      projectRef: null,
    });
  }

  const sorted = slices.toSorted(
    (left, right) =>
      right.reportedTokens + right.estimatedTokens - (left.reportedTokens + left.estimatedTokens) ||
      left.label.localeCompare(right.label),
  );

  const primary = sorted.slice(0, maxNamedSlices);
  const overflow = sorted.slice(maxNamedSlices);

  const otherReported =
    maintenanceReported + overflow.reduce((sum, slice) => sum + slice.reportedTokens, 0);
  const otherEstimated =
    maintenanceEstimated + overflow.reduce((sum, slice) => sum + slice.estimatedTokens, 0);
  const otherCost = maintenanceCost + overflow.reduce((sum, slice) => sum + slice.costUsd, 0);

  const combined: Array<RawSlice> = [
    ...primary,
    ...(otherReported + otherEstimated > 0
      ? [
          {
            key: "other",
            label:
              overflow.length > 0
                ? `Other (${overflow.length + (maintenanceReported + maintenanceEstimated > 0 ? 1 : 0)})`
                : "Maintenance",
            reportedTokens: otherReported,
            estimatedTokens: otherEstimated,
            costUsd: otherCost,
            kind: "other" as const,
            projectRef: null,
          },
        ]
      : []),
  ];

  const whole = combined.reduce(
    (sum, slice) => sum + slice.reportedTokens + slice.estimatedTokens,
    0,
  );
  return combined.map((slice, index) => {
    const tokens = slice.reportedTokens + slice.estimatedTokens;
    const colorSlot: UsageColorSlot =
      slice.kind === "other" ? 5 : (Math.min(4, index) as UsageColorSlot);
    return {
      key: slice.key,
      label: slice.label,
      tokens,
      reportedTokens: slice.reportedTokens,
      estimatedTokens: slice.estimatedTokens,
      costUsd: Math.round(slice.costUsd * 100) / 100,
      fraction: whole > 0 ? tokens / whole : 0,
      colorSlot,
      kind: slice.kind,
      projectRef: slice.projectRef,
    };
  });
}

/**
 * Segments for the macOS-storage-style "By custom agent" bar: breaks down
 * Custom agents spend by each live agent (and its side chats), folding any
 * long tail into a single neutral "Other" slice.
 */
export function agentUsageBarSegments(
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>,
  window: UsageAnalyticsWindowKey,
  maxNamedSlices = 5,
  selectedProvider: ProviderDriverKind | null = null,
): ReadonlyArray<AgentUsageBarSegment> {
  interface RawAgentSlice {
    readonly key: string;
    readonly label: string;
    readonly reportedTokens: number;
    readonly estimatedTokens: number;
    readonly costUsd: number;
    readonly turns: number;
    readonly kind: "agent" | "other";
  }

  const slices: Array<RawAgentSlice> = [];
  for (const environment of environments) {
    const agents = environment.result?.agents ?? [];
    for (const agent of agents) {
      let reported = 0;
      let estimated = 0;
      let costUsd = 0;
      let turns = 0;
      const windowAnalytics = agent.analytics?.[window];
      if (selectedProvider === null) {
        if (windowAnalytics !== undefined) {
          reported = totalTokens(windowAnalytics.totals);
          estimated = estimatedTokensOfWindow(windowAnalytics);
          costUsd = windowAnalytics.totals.costUsd;
          turns = windowAnalytics.cache.reportedTurns + windowAnalytics.cache.estimatedTurns;
        } else {
          const fallbackTotals =
            window === "allTime"
              ? (agent.tokensAllTime ?? agent.tokensLast30Days)
              : agent.tokensLast30Days;
          reported = totalTokens(fallbackTotals);
          costUsd = fallbackTotals.costUsd;
          turns = fallbackTotals.turns;
        }
      } else if (windowAnalytics !== undefined) {
        const providerSlice = windowAnalytics.byProvider?.find(
          (candidate) => candidate.provider === selectedProvider,
        );
        if (providerSlice) {
          reported = totalTokens(providerSlice.totals);
          estimated = estimatedTokensOfWindow(providerSlice);
          costUsd = providerSlice.totals.costUsd;
          turns = providerSlice.cache.reportedTurns + providerSlice.cache.estimatedTurns;
        }
      }
      if (reported + estimated <= 0) continue;
      slices.push({
        key: `${environment.environmentId}:${agent.threadId}`,
        label: agent.name,
        reportedTokens: reported,
        estimatedTokens: estimated,
        costUsd,
        turns,
        kind: "agent",
      });
    }
  }

  const sorted = slices.toSorted(
    (left, right) =>
      right.reportedTokens + right.estimatedTokens - (left.reportedTokens + left.estimatedTokens) ||
      left.label.localeCompare(right.label),
  );
  const primary = sorted.slice(0, maxNamedSlices);
  const overflow = sorted.slice(maxNamedSlices);

  const otherReported = overflow.reduce((sum, slice) => sum + slice.reportedTokens, 0);
  const otherEstimated = overflow.reduce((sum, slice) => sum + slice.estimatedTokens, 0);
  const otherCost = overflow.reduce((sum, slice) => sum + slice.costUsd, 0);
  const otherTurns = overflow.reduce((sum, slice) => sum + slice.turns, 0);

  const combined: Array<RawAgentSlice> = [
    ...primary,
    ...(otherReported + otherEstimated > 0
      ? [
          {
            key: "other-agents",
            label: `Other (${overflow.length})`,
            reportedTokens: otherReported,
            estimatedTokens: otherEstimated,
            costUsd: otherCost,
            turns: otherTurns,
            kind: "other" as const,
          },
        ]
      : []),
  ];

  const whole = combined.reduce(
    (sum, slice) => sum + slice.reportedTokens + slice.estimatedTokens,
    0,
  );
  return combined.map((slice, index) => {
    const tokens = slice.reportedTokens + slice.estimatedTokens;
    const colorSlot: UsageColorSlot =
      slice.kind === "other" ? 5 : (Math.min(4, index) as UsageColorSlot);
    return {
      key: slice.key,
      label: slice.label,
      tokens,
      reportedTokens: slice.reportedTokens,
      estimatedTokens: slice.estimatedTokens,
      costUsd: Math.round(slice.costUsd * 100) / 100,
      turns: slice.turns,
      fraction: whole > 0 ? tokens / whole : 0,
      colorSlot,
      kind: slice.kind,
    };
  });
}

/** Segments for the macOS-storage-style "By category" bar across Solla's app aspects. */
export function categoryUsageBarSegments(
  analytics: OrchestrationUsageAnalyticsWindow,
): ReadonlyArray<CategoryUsageBarSegment> {
  const whole = analytics.byCategory.reduce(
    (sum, entry) => sum + totalTokens(entry.usage) + entry.estimatedTokens,
    0,
  );
  return analytics.byCategory
    .map((entry) => {
      const reportedTokens = totalTokens(entry.usage);
      const tokens = reportedTokens + entry.estimatedTokens;
      const meta = USAGE_CATEGORY_META[entry.category];
      return {
        key: entry.category,
        label: meta.label,
        description: meta.description,
        tokens,
        reportedTokens,
        estimatedTokens: entry.estimatedTokens,
        costUsd: entry.usage.costUsd,
        turns: entry.usage.turns,
        fraction: whole > 0 ? tokens / whole : 0,
        colorSlot: meta.colorSlot,
      };
    })
    .filter((segment) => segment.tokens > 0);
}
