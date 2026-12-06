import type {
  EnvironmentId,
  OrchestrationAdeInjectionSource,
  OrchestrationProviderUsageAnalytics,
  OrchestrationTokenUsageTotals,
  OrchestrationUsageAnalyticsWindow,
  OrchestrationUsageCategoryKey,
  OrchestrationUsageSource,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";

import { totalTokens } from "./formatting.ts";
import { isStorageCleanupProject } from "./overviews.ts";
import type {
  ProjectOverview,
  ProjectStatisticsEnvironmentState,
  UsageAnalyticsWindowKey,
} from "./types.ts";

const EMPTY_TOTALS: OrchestrationTokenUsageTotals = {
  turns: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
};

function addTokenTotals(
  left: OrchestrationTokenUsageTotals,
  right: OrchestrationTokenUsageTotals,
): OrchestrationTokenUsageTotals {
  return {
    turns: left.turns + right.turns,
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    costUsd: Math.round((left.costUsd + right.costUsd) * 100) / 100,
  };
}

export function estimatedTokensOfWindow(
  window: Pick<OrchestrationUsageAnalyticsWindow, "byCategory"> | undefined,
): number {
  if (window === undefined) return 0;
  // Sum category-level unmeasured estimates rather than raw cache estimated fields,
  // because estimated cache carved out of already-reported input tokens is already
  // included in `reportedTokens`.
  let sum = 0;
  for (const category of window.byCategory) {
    sum += category.estimatedTokens;
  }
  return sum;
}

function mergeUsageSource(
  current: OrchestrationUsageSource,
  next: OrchestrationUsageSource,
): OrchestrationUsageSource {
  if (current === "none") return next;
  if (next === "none" || current === next) return current;
  return "mixed";
}

function mergeAdeSource(
  current: OrchestrationAdeInjectionSource,
  next: OrchestrationAdeInjectionSource,
): OrchestrationAdeInjectionSource {
  if (current === "none") return next;
  if (next === "none" || current === next) return current;
  return "mixed";
}

interface MutableMergedAnalyticsSlice {
  totals: OrchestrationTokenUsageTotals;
  directInputTokens: number;
  directCachedInputTokens: number;
  directCacheWriteTokens: number;
  directOutputTokens: number;
  estimatedInputTokens: number;
  estimatedCachedInputTokens: number;
  estimatedCacheWriteTokens: number;
  estimatedOutputTokens: number;
  reportedTurns: number;
  estimatedTurns: number;
  cacheSource: OrchestrationUsageSource;
  sessionPolicies: number;
  agentAndSideChatContext: number;
  hostToolsHints: number;
  automatedPrompts: number;
  adeSource: OrchestrationAdeInjectionSource;
  readonly categories: Map<
    OrchestrationUsageCategoryKey,
    { usage: OrchestrationTokenUsageTotals; estimatedTokens: number }
  >;
}

function createMutableMergedSlice(): MutableMergedAnalyticsSlice {
  return {
    totals: EMPTY_TOTALS,
    directInputTokens: 0,
    directCachedInputTokens: 0,
    directCacheWriteTokens: 0,
    directOutputTokens: 0,
    estimatedInputTokens: 0,
    estimatedCachedInputTokens: 0,
    estimatedCacheWriteTokens: 0,
    estimatedOutputTokens: 0,
    reportedTurns: 0,
    estimatedTurns: 0,
    cacheSource: "none",
    sessionPolicies: 0,
    agentAndSideChatContext: 0,
    hostToolsHints: 0,
    automatedPrompts: 0,
    adeSource: "none",
    categories: new Map(),
  };
}

function addCategoryToSlice(
  slice: MutableMergedAnalyticsSlice,
  category: OrchestrationUsageCategoryKey,
  usage: OrchestrationTokenUsageTotals,
  estimatedTokens: number,
): void {
  const existing = slice.categories.get(category) ?? { usage: EMPTY_TOTALS, estimatedTokens: 0 };
  slice.categories.set(category, {
    usage: addTokenTotals(existing.usage, usage),
    estimatedTokens: existing.estimatedTokens + estimatedTokens,
  });
}

function foldAnalyticsSlice(
  target: MutableMergedAnalyticsSlice,
  source: Omit<OrchestrationUsageAnalyticsWindow, "byProvider">,
): void {
  target.totals = addTokenTotals(target.totals, source.totals);
  target.directInputTokens += source.cache.directInputTokens;
  target.directCachedInputTokens += source.cache.directCachedInputTokens;
  target.directCacheWriteTokens += source.cache.directCacheWriteTokens;
  target.directOutputTokens += source.cache.directOutputTokens;
  target.estimatedInputTokens += source.cache.estimatedInputTokens;
  target.estimatedCachedInputTokens += source.cache.estimatedCachedInputTokens;
  target.estimatedCacheWriteTokens += source.cache.estimatedCacheWriteTokens;
  target.estimatedOutputTokens += source.cache.estimatedOutputTokens;
  target.reportedTurns += source.cache.reportedTurns;
  target.estimatedTurns += source.cache.estimatedTurns;
  target.cacheSource = mergeUsageSource(target.cacheSource, source.cache.source);

  target.sessionPolicies += source.adeInjection.sessionPolicies;
  target.agentAndSideChatContext += source.adeInjection.agentAndSideChatContext;
  target.hostToolsHints += source.adeInjection.hostToolsHints;
  target.automatedPrompts += source.adeInjection.automatedPrompts;
  target.adeSource = mergeAdeSource(target.adeSource, source.adeInjection.source);

  for (const entry of source.byCategory) {
    addCategoryToSlice(target, entry.category, entry.usage, entry.estimatedTokens);
  }
}

function finishMergedSlice(
  slice: MutableMergedAnalyticsSlice,
): Omit<OrchestrationUsageAnalyticsWindow, "byProvider"> {
  const byCategory = [...slice.categories.entries()]
    .map(([category, bucket]) => ({
      category,
      usage: bucket.usage,
      estimatedTokens: bucket.estimatedTokens,
    }))
    .filter((entry) => totalTokens(entry.usage) + entry.estimatedTokens > 0)
    .toSorted(
      (left, right) =>
        totalTokens(right.usage) +
        right.estimatedTokens -
        (totalTokens(left.usage) + left.estimatedTokens),
    );

  return {
    totals: slice.totals,
    cache: {
      directInputTokens: slice.directInputTokens,
      directCachedInputTokens: slice.directCachedInputTokens,
      directCacheWriteTokens: slice.directCacheWriteTokens,
      directOutputTokens: slice.directOutputTokens,
      estimatedInputTokens: slice.estimatedInputTokens,
      estimatedCachedInputTokens: slice.estimatedCachedInputTokens,
      estimatedCacheWriteTokens: slice.estimatedCacheWriteTokens,
      estimatedOutputTokens: slice.estimatedOutputTokens,
      reportedTurns: slice.reportedTurns,
      estimatedTurns: slice.estimatedTurns,
      source: slice.cacheSource,
    },
    adeInjection: {
      sessionPolicies: slice.sessionPolicies,
      agentAndSideChatContext: slice.agentAndSideChatContext,
      hostToolsHints: slice.hostToolsHints,
      automatedPrompts: slice.automatedPrompts,
      totalTokens:
        slice.sessionPolicies +
        slice.agentAndSideChatContext +
        slice.hostToolsHints +
        slice.automatedPrompts,
      source: slice.adeSource,
    },
    byCategory,
  };
}

function combinedCacheTokens(cache: OrchestrationUsageAnalyticsWindow["cache"]): number {
  return (
    cache.directInputTokens +
    cache.directCachedInputTokens +
    cache.directCacheWriteTokens +
    cache.directOutputTokens +
    cache.estimatedInputTokens +
    cache.estimatedCachedInputTokens +
    cache.estimatedCacheWriteTokens +
    cache.estimatedOutputTokens
  );
}

/**
 * Merges usage analytics across all connected environments for the chosen time window.
 * Falls back gracefully to basic project token totals for older servers that don't
 * yet send `analytics`.
 */
export function mergeUsageAnalytics(
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>,
  overviews: ReadonlyArray<ProjectOverview>,
  window: UsageAnalyticsWindowKey,
): OrchestrationUsageAnalyticsWindow {
  const overall = createMutableMergedSlice();
  const providers = new Map<ProviderDriverKind, MutableMergedAnalyticsSlice>();

  const getOrCreateProvider = (provider: ProviderDriverKind) => {
    const existing = providers.get(provider);
    if (existing) return existing;
    const created = createMutableMergedSlice();
    providers.set(provider, created);
    return created;
  };

  const environmentsWithAnalytics = new Set<EnvironmentId>();
  for (const environment of environments) {
    const analytics = environment.result?.analytics?.[window];
    if (analytics === undefined) continue;
    environmentsWithAnalytics.add(environment.environmentId);
    foldAnalyticsSlice(overall, analytics);
    for (const providerEntry of analytics.byProvider ?? []) {
      foldAnalyticsSlice(getOrCreateProvider(providerEntry.provider), providerEntry);
    }
  }

  // Fallback for connected environments running an older server without `analytics`.
  for (const entry of overviews) {
    if (entry.statistics === null) continue;
    if (environmentsWithAnalytics.has(entry.project.environmentId)) continue;
    const usage = entry.statistics.tokens[window];
    if (totalTokens(usage) === 0) continue;
    const category: OrchestrationUsageCategoryKey = isOrchestratorProjectId(entry.project.id)
      ? "orchestrator"
      : isAgentsProjectId(entry.project.id)
        ? "agents"
        : isStorageCleanupProject(entry.project)
          ? "automated"
          : "projectChats";

    overall.totals = addTokenTotals(overall.totals, usage);
    overall.directInputTokens += usage.inputTokens;
    overall.directCachedInputTokens += usage.cachedInputTokens;
    overall.directCacheWriteTokens += usage.cacheWriteTokens;
    overall.directOutputTokens += usage.outputTokens;
    overall.reportedTurns += usage.turns;
    overall.cacheSource = mergeUsageSource(overall.cacheSource, "direct");
    addCategoryToSlice(overall, category, usage, 0);

    if (window === "allTime") {
      for (const providerRow of entry.statistics.tokens.byProvider) {
        if (totalTokens(providerRow.usage) === 0) continue;
        const target = getOrCreateProvider(providerRow.provider);
        target.totals = addTokenTotals(target.totals, providerRow.usage);
        target.directInputTokens += providerRow.usage.inputTokens;
        target.directCachedInputTokens += providerRow.usage.cachedInputTokens;
        target.directCacheWriteTokens += providerRow.usage.cacheWriteTokens;
        target.directOutputTokens += providerRow.usage.outputTokens;
        target.reportedTurns += providerRow.usage.turns;
        target.cacheSource = mergeUsageSource(target.cacheSource, "direct");
        addCategoryToSlice(target, category, providerRow.usage, 0);
      }
    }
  }

  const byProvider: Array<OrchestrationProviderUsageAnalytics> = [...providers.entries()]
    .map(([provider, slice]) => ({
      provider,
      ...finishMergedSlice(slice),
    }))
    .filter((entry) => combinedCacheTokens(entry.cache) > 0)
    .toSorted(
      (left, right) =>
        combinedCacheTokens(right.cache) - combinedCacheTokens(left.cache) ||
        String(left.provider).localeCompare(String(right.provider)),
    );

  return {
    ...finishMergedSlice(overall),
    ...(byProvider.length > 0 ? { byProvider } : {}),
  };
}

/**
 * Returns either the full analytics window (when `provider` is null) or the slice
 * scoped to a single provider driver so Cache, ADE, and Category components can
 * render per-provider breakdowns without duplicating calculations.
 */
export function selectProviderUsageAnalytics(
  analytics: OrchestrationUsageAnalyticsWindow,
  provider: ProviderDriverKind | null,
): OrchestrationUsageAnalyticsWindow {
  if (provider === null) return analytics;
  const match = analytics.byProvider?.find((entry) => entry.provider === provider);
  if (match) {
    return {
      totals: match.totals,
      cache: match.cache,
      adeInjection: match.adeInjection,
      byCategory: match.byCategory,
      ...(analytics.byProvider ? { byProvider: analytics.byProvider } : {}),
    };
  }
  return {
    ...finishMergedSlice(createMutableMergedSlice()),
    ...(analytics.byProvider ? { byProvider: analytics.byProvider } : {}),
  };
}
