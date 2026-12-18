import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import * as DateTime from "effect/DateTime";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationAdeInjectionSource,
  type OrchestrationAdeInjectionTotals,
  type OrchestrationCacheUsageBreakdown,
  type OrchestrationGetProjectStatisticsResult,
  type OrchestrationProjectStatistics,
  type OrchestrationProviderUsageAnalytics,
  type OrchestrationTokenUsageTotals,
  type OrchestrationUsageAnalytics,
  type OrchestrationUsageAnalyticsWindow,
  type OrchestrationUsageCategoryBreakdown,
  type OrchestrationUsageCategoryKey,
  type OrchestrationUsageSource,
} from "@t3tools/contracts";
import { ADE_BASELINE_INJECTION_CHARS, estimateTokensFromChars } from "@t3tools/shared/turnUsage";
import {
  getProviderOrchestrationCapabilities,
  KNOWN_PROVIDER_DRIVERS,
} from "../provider/providerCapabilities.ts";

/** One live thread, as the statistics query reads it. */
export interface ProjectStatisticsThreadRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
  readonly worktreePath: string | null;
  /** Set on a side chat, which belongs to whoever owns this chat. */
  readonly sideChatParentThreadId?: string | null;
  readonly historyBytes: number;
  readonly messages: number;
  readonly turns: number;
  readonly artifactBytes: number;
}

/** A thread's recorded turn usage for one provider instance on one UTC day. */
export interface ProjectStatisticsUsageRow {
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly provider: string;
  readonly day: string;
  readonly turns: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
  /** 1 when initiated by Solla automatically (auto-continue, project check, scheduled task, etc.). */
  readonly isAutomated?: number;
  /** Turns in this bucket that carried dispatch-measured ADE injection metrics. */
  readonly adeMeasuredTurns?: number;
  readonly adeSessionPolicies?: number;
  readonly adeAgentContext?: number;
  readonly adeHostTools?: number;
  readonly adeAutomatedPrompts?: number;
  /** Persisted prompt chars of automated turns that lacked dispatch-measured ADE metrics. */
  readonly unmeasuredAutomatedChars?: number;
}

/** Completed turns without a `turn.usage` activity, grouped by thread, UTC day, and origin. */
export interface ProjectStatisticsUnmeasuredTurnRow {
  readonly threadId: string;
  readonly day: string;
  /** Optional driver kind or providerInstanceId hint extracted from thread model_selection_json. */
  readonly providerHint?: string | null;
  readonly isAutomated: number;
  readonly turns: number;
  readonly userChars: number;
  readonly assistantChars: number;
}

export interface ProjectStatisticsRows {
  readonly projectIds: ReadonlyArray<string>;
  /** Workspace root by project id, used to recognize built-in maintenance workspaces. */
  readonly projectWorkspaceRoots?: Readonly<Record<string, string>>;
  readonly threads: ReadonlyArray<ProjectStatisticsThreadRow>;
  readonly usage: ReadonlyArray<ProjectStatisticsUsageRow>;
  /** Turns without provider-reported usage, used for transparent token & cache estimates. */
  readonly unmeasuredTurns?: ReadonlyArray<ProjectStatisticsUnmeasuredTurnRow>;
  /** Every agent, by its main chat. */
  readonly agents?: ReadonlyArray<{ readonly threadId: string; readonly name: string }>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days of daily usage a project reports, today included. */
export const PROJECT_STATISTICS_DAYS = 30;
/** Threads a project lists, largest first, so one busy project cannot bloat the response. */
export const PROJECT_STATISTICS_THREAD_LIMIT = 50;

/** Conservative upper bound for per-turn carried-over context when estimating cache reads. */
const MAX_ESTIMATED_CONTEXT_WINDOW = 180_000;
/** Typical prompt-cache hit ratio on carried-over prefix for multi-turn sessions. */
const ESTIMATED_CACHE_HIT_RATIO = 0.75;

const USAGE_CATEGORIES: ReadonlyArray<OrchestrationUsageCategoryKey> = [
  "projectChats",
  "sideChats",
  "agents",
  "orchestrator",
  "automated",
];

type MutableTotals = { -readonly [K in keyof OrchestrationTokenUsageTotals]: number };

const emptyTotals = (): MutableTotals => ({
  turns: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
});

interface MutableAdeAccumulator {
  sessionPolicies: number;
  agentAndSideChatContext: number;
  hostToolsHints: number;
  automatedPrompts: number;
  measuredTurns: number;
  estimatedTurns: number;
}

const emptyAde = (): MutableAdeAccumulator => ({
  sessionPolicies: 0,
  agentAndSideChatContext: 0,
  hostToolsHints: 0,
  automatedPrompts: 0,
  measuredTurns: 0,
  estimatedTurns: 0,
});

interface MutableCacheAccumulator {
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
}

const emptyCache = (): MutableCacheAccumulator => ({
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
});

interface MutableCategoryBucket {
  readonly usage: MutableTotals;
  estimatedTokens: number;
}

interface MutableAnalyticsSlice {
  readonly totals: MutableTotals;
  readonly cache: MutableCacheAccumulator;
  readonly ade: MutableAdeAccumulator;
  readonly categories: Record<OrchestrationUsageCategoryKey, MutableCategoryBucket>;
}

interface MutableAnalyticsWindow extends MutableAnalyticsSlice {
  readonly providers: Map<string, MutableAnalyticsSlice>;
}

const emptyAnalyticsSlice = (): MutableAnalyticsSlice => ({
  totals: emptyTotals(),
  cache: emptyCache(),
  ade: emptyAde(),
  categories: {
    projectChats: { usage: emptyTotals(), estimatedTokens: 0 },
    sideChats: { usage: emptyTotals(), estimatedTokens: 0 },
    agents: { usage: emptyTotals(), estimatedTokens: 0 },
    orchestrator: { usage: emptyTotals(), estimatedTokens: 0 },
    automated: { usage: emptyTotals(), estimatedTokens: 0 },
  },
});

const emptyAnalyticsWindow = (): MutableAnalyticsWindow => ({
  ...emptyAnalyticsSlice(),
  providers: new Map(),
});

function getOrCreateProviderSlice(
  window: MutableAnalyticsWindow,
  provider: string,
): MutableAnalyticsSlice {
  const existing = window.providers.get(provider);
  if (existing) return existing;
  const created = emptyAnalyticsSlice();
  window.providers.set(provider, created);
  return created;
}

function resolveKnownProviderDriver(
  hint: string | null | undefined,
  instanceIdToDriver: ReadonlyMap<string, string>,
): string | null {
  if (typeof hint !== "string") return null;
  const trimmed = hint.trim();
  if (trimmed.length === 0) return null;
  const mapped = instanceIdToDriver.get(trimmed);
  if (mapped) return mapped;
  for (const driver of KNOWN_PROVIDER_DRIVERS) {
    if (
      trimmed === driver ||
      trimmed.startsWith(`${driver}:`) ||
      trimmed.startsWith(`${driver}-`)
    ) {
      return driver;
    }
  }
  return null;
}

const safe = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

function isStorageCleanupWorkspaceRoot(workspaceRoot: string | undefined): boolean {
  return (
    workspaceRoot !== undefined &&
    /[\\/]maintenance[\\/]storage-cleanup[\\/]?$/u.test(workspaceRoot)
  );
}

function addUsage(totals: MutableTotals, row: ProjectStatisticsUsageRow): void {
  totals.turns += safe(row.turns);
  totals.inputTokens += safe(row.inputTokens);
  totals.cachedInputTokens += safe(row.cachedInputTokens);
  totals.cacheWriteTokens += safe(row.cacheWriteTokens);
  totals.outputTokens += safe(row.outputTokens);
  totals.reasoningTokens += safe(row.reasoningTokens);
  totals.costUsd += Number.isFinite(row.costUsd) && row.costUsd > 0 ? row.costUsd : 0;
}

const tokensOf = (row: ProjectStatisticsUsageRow) =>
  safe(row.inputTokens) +
  safe(row.cachedInputTokens) +
  safe(row.cacheWriteTokens) +
  safe(row.outputTokens);

const finishTotals = (totals: MutableTotals): OrchestrationTokenUsageTotals => ({
  ...totals,
  costUsd: Math.round(totals.costUsd * 100) / 100,
});

function resolveCacheSource(cache: MutableCacheAccumulator): OrchestrationUsageSource {
  const hasDirect = cache.reportedTurns > 0;
  const hasEstimated =
    cache.estimatedTurns > 0 ||
    cache.estimatedCachedInputTokens > 0 ||
    cache.estimatedCacheWriteTokens > 0 ||
    cache.estimatedInputTokens > 0 ||
    cache.estimatedOutputTokens > 0;
  if (!hasDirect && !hasEstimated) return "none";
  if (hasDirect && !hasEstimated) return "direct";
  if (!hasDirect && hasEstimated) return "estimated";
  return "mixed";
}

function resolveAdeSource(ade: MutableAdeAccumulator): OrchestrationAdeInjectionSource {
  const total =
    ade.sessionPolicies + ade.agentAndSideChatContext + ade.hostToolsHints + ade.automatedPrompts;
  if (total === 0) return "none";
  if (ade.measuredTurns > 0 && ade.estimatedTurns === 0) return "measured";
  if (ade.measuredTurns === 0 && ade.estimatedTurns > 0) return "estimated";
  if (ade.measuredTurns > 0 && ade.estimatedTurns > 0) return "mixed";
  return "estimated";
}

function cacheTotalTokens(cache: OrchestrationCacheUsageBreakdown): number {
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

function finishAnalyticsSlice(
  slice: MutableAnalyticsSlice,
): Omit<OrchestrationUsageAnalyticsWindow, "byProvider"> {
  const cache: OrchestrationCacheUsageBreakdown = {
    directInputTokens: slice.cache.directInputTokens,
    directCachedInputTokens: slice.cache.directCachedInputTokens,
    directCacheWriteTokens: slice.cache.directCacheWriteTokens,
    directOutputTokens: slice.cache.directOutputTokens,
    estimatedInputTokens: slice.cache.estimatedInputTokens,
    estimatedCachedInputTokens: slice.cache.estimatedCachedInputTokens,
    estimatedCacheWriteTokens: slice.cache.estimatedCacheWriteTokens,
    estimatedOutputTokens: slice.cache.estimatedOutputTokens,
    reportedTurns: slice.cache.reportedTurns,
    estimatedTurns: slice.cache.estimatedTurns,
    source: resolveCacheSource(slice.cache),
  };

  const totalInputAvailable =
    cache.directInputTokens +
    cache.directCachedInputTokens +
    cache.directCacheWriteTokens +
    cache.estimatedInputTokens +
    cache.estimatedCachedInputTokens +
    cache.estimatedCacheWriteTokens;

  const rawAdeTotal =
    slice.ade.sessionPolicies +
    slice.ade.agentAndSideChatContext +
    slice.ade.hostToolsHints +
    slice.ade.automatedPrompts;

  // ADE injections are a subset of input tokens; scale proportionally if structural
  // fallback estimates ever exceed actual reported input volume on tiny test fixtures.
  const adeScale =
    totalInputAvailable > 0 && rawAdeTotal > totalInputAvailable
      ? totalInputAvailable / rawAdeTotal
      : 1;
  const sessionPolicies = Math.round(slice.ade.sessionPolicies * adeScale);
  const agentAndSideChatContext = Math.round(slice.ade.agentAndSideChatContext * adeScale);
  const hostToolsHints = Math.round(slice.ade.hostToolsHints * adeScale);
  const automatedPrompts = Math.round(slice.ade.automatedPrompts * adeScale);

  const adeInjection: OrchestrationAdeInjectionTotals = {
    sessionPolicies,
    agentAndSideChatContext,
    hostToolsHints,
    automatedPrompts,
    totalTokens: sessionPolicies + agentAndSideChatContext + hostToolsHints + automatedPrompts,
    source: resolveAdeSource(slice.ade),
  };

  const byCategory: Array<OrchestrationUsageCategoryBreakdown> = USAGE_CATEGORIES.map(
    (category) => {
      const bucket = slice.categories[category];
      return {
        category,
        usage: finishTotals(bucket.usage),
        estimatedTokens: bucket.estimatedTokens,
      };
    },
  )
    .filter((entry) => {
      const direct =
        entry.usage.inputTokens +
        entry.usage.cachedInputTokens +
        entry.usage.cacheWriteTokens +
        entry.usage.outputTokens;
      return direct + entry.estimatedTokens > 0;
    })
    .toSorted((left, right) => {
      const rightTotal =
        right.usage.inputTokens +
        right.usage.cachedInputTokens +
        right.usage.cacheWriteTokens +
        right.usage.outputTokens +
        right.estimatedTokens;
      const leftTotal =
        left.usage.inputTokens +
        left.usage.cachedInputTokens +
        left.usage.cacheWriteTokens +
        left.usage.outputTokens +
        left.estimatedTokens;
      return rightTotal - leftTotal;
    });

  return {
    totals: finishTotals(slice.totals),
    cache,
    adeInjection,
    byCategory,
  };
}

function finishAnalyticsWindow(window: MutableAnalyticsWindow): OrchestrationUsageAnalyticsWindow {
  const byProvider: Array<OrchestrationProviderUsageAnalytics> = [...window.providers.entries()]
    .map(([provider, slice]) => ({
      provider: ProviderDriverKind.make(provider),
      ...finishAnalyticsSlice(slice),
    }))
    .filter((entry) => cacheTotalTokens(entry.cache) > 0)
    .toSorted(
      (left, right) =>
        cacheTotalTokens(right.cache) - cacheTotalTokens(left.cache) ||
        String(left.provider).localeCompare(String(right.provider)),
    );

  return {
    ...finishAnalyticsSlice(window),
    byProvider,
  };
}

function classifyCategory(input: {
  readonly projectId: string;
  readonly workspaceRoot: string | undefined;
  readonly isSideChat: boolean;
  readonly ownedByAgent: boolean;
  readonly isAutomated: boolean;
}): OrchestrationUsageCategoryKey {
  if (input.isAutomated || isStorageCleanupWorkspaceRoot(input.workspaceRoot)) {
    return "automated";
  }
  if (isOrchestratorProjectId(input.projectId)) return "orchestrator";
  if (isAgentsProjectId(input.projectId) || input.ownedByAgent) return "agents";
  if (input.isSideChat) return "sideChats";
  return "projectChats";
}

function recordReportedRowIntoSlice(
  target: MutableAnalyticsSlice,
  row: ProjectStatisticsUsageRow,
  context: {
    readonly category: OrchestrationUsageCategoryKey;
    readonly isSideChat: boolean;
    readonly ownedByAgent: boolean;
  },
): void {
  addUsage(target.totals, row);
  addUsage(target.categories[context.category].usage, row);

  const turns = safe(row.turns);
  const inputTokens = safe(row.inputTokens);
  const cachedInputTokens = safe(row.cachedInputTokens);
  const cacheWriteTokens = safe(row.cacheWriteTokens);
  const outputTokens = safe(row.outputTokens);

  // When a driver that does not report cache breakdown still reports multi-turn
  // prompt tokens with zero cache counts, split the estimated cached share out
  // of reported inputTokens so totals and cache hit rate stay consistent.
  const estCachedFromReported =
    !getProviderOrchestrationCapabilities(row.provider).reportsCacheUsage &&
    cachedInputTokens === 0 &&
    cacheWriteTokens === 0 &&
    inputTokens > 0 &&
    turns > 1
      ? Math.round(inputTokens * 0.6)
      : 0;

  target.cache.directInputTokens += inputTokens - estCachedFromReported;
  target.cache.directCachedInputTokens += cachedInputTokens;
  target.cache.directCacheWriteTokens += cacheWriteTokens;
  target.cache.directOutputTokens += outputTokens;
  target.cache.reportedTurns += turns;
  if (estCachedFromReported > 0) {
    target.cache.estimatedCachedInputTokens += estCachedFromReported;
  }

  const measuredTurns = Math.min(turns, safe(row.adeMeasuredTurns));
  const fallbackTurns = Math.max(0, turns - measuredTurns);

  if (measuredTurns > 0) {
    target.ade.measuredTurns += measuredTurns;
    target.ade.sessionPolicies += safe(row.adeSessionPolicies);
    target.ade.agentAndSideChatContext += safe(row.adeAgentContext);
    target.ade.hostToolsHints += safe(row.adeHostTools);
    target.ade.automatedPrompts += safe(row.adeAutomatedPrompts);
  }

  if (fallbackTurns > 0) {
    const hasNativeHostTools = getProviderOrchestrationCapabilities(
      row.provider,
    ).supportsNativeHostTools;
    const policyCharsPerTurn = hasNativeHostTools
      ? ADE_BASELINE_INJECTION_CHARS.sessionPolicies
      : Math.round(ADE_BASELINE_INJECTION_CHARS.sessionPolicies * 0.5);
    const contextCharsPerTurn =
      context.isSideChat || context.ownedByAgent
        ? ADE_BASELINE_INJECTION_CHARS.agentAndSideChatContext
        : 0;
    const hostToolsCharsPerTurn = hasNativeHostTools
      ? 0
      : ADE_BASELINE_INJECTION_CHARS.hostToolsHintsPerTurn;

    const estSessionPolicies = estimateTokensFromChars(policyCharsPerTurn) * fallbackTurns;
    const estAgentContext = estimateTokensFromChars(contextCharsPerTurn) * fallbackTurns;
    const estHostTools = estimateTokensFromChars(hostToolsCharsPerTurn) * fallbackTurns;
    const estAutomatedPrompts = estimateTokensFromChars(safe(row.unmeasuredAutomatedChars));

    const rowInputBudget = inputTokens + cachedInputTokens + cacheWriteTokens;
    const estSum = estSessionPolicies + estAgentContext + estHostTools + estAutomatedPrompts;
    const scale = rowInputBudget > 0 && estSum > rowInputBudget ? rowInputBudget / estSum : 1;

    target.ade.estimatedTurns += fallbackTurns;
    target.ade.sessionPolicies += Math.round(estSessionPolicies * scale);
    target.ade.agentAndSideChatContext += Math.round(estAgentContext * scale);
    target.ade.hostToolsHints += Math.round(estHostTools * scale);
    target.ade.automatedPrompts += Math.round(estAutomatedPrompts * scale);
  }
}

function recordReportedRowIntoAnalytics(
  target: MutableAnalyticsWindow,
  row: ProjectStatisticsUsageRow,
  context: {
    readonly category: OrchestrationUsageCategoryKey;
    readonly isSideChat: boolean;
    readonly ownedByAgent: boolean;
  },
): void {
  recordReportedRowIntoSlice(target, row, context);
  const provider = row.provider.trim();
  if (provider.length > 0) {
    recordReportedRowIntoSlice(getOrCreateProviderSlice(target, provider), row, context);
  }
}

interface UnmeasuredEstimate {
  readonly turns: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly adeSessionPolicies: number;
  readonly adeAgentContext: number;
  readonly adeHostTools: number;
  readonly adeAutomatedPrompts: number;
}

function recordUnmeasuredIntoSlice(
  target: MutableAnalyticsSlice,
  estimate: UnmeasuredEstimate,
  category: OrchestrationUsageCategoryKey,
): void {
  const totalEst =
    estimate.inputTokens +
    estimate.cachedInputTokens +
    estimate.cacheWriteTokens +
    estimate.outputTokens;
  if (totalEst <= 0 && estimate.turns <= 0) return;

  target.cache.estimatedInputTokens += estimate.inputTokens;
  target.cache.estimatedCachedInputTokens += estimate.cachedInputTokens;
  target.cache.estimatedCacheWriteTokens += estimate.cacheWriteTokens;
  target.cache.estimatedOutputTokens += estimate.outputTokens;
  target.cache.estimatedTurns += estimate.turns;
  target.categories[category].estimatedTokens += totalEst;

  target.ade.estimatedTurns += estimate.turns;
  target.ade.sessionPolicies += estimate.adeSessionPolicies;
  target.ade.agentAndSideChatContext += estimate.adeAgentContext;
  target.ade.hostToolsHints += estimate.adeHostTools;
  target.ade.automatedPrompts += estimate.adeAutomatedPrompts;
}

function recordUnmeasuredIntoAnalytics(
  target: MutableAnalyticsWindow,
  estimate: UnmeasuredEstimate,
  category: OrchestrationUsageCategoryKey,
  provider: string | null,
): void {
  recordUnmeasuredIntoSlice(target, estimate, category);
  if (provider !== null) {
    recordUnmeasuredIntoSlice(getOrCreateProviderSlice(target, provider), estimate, category);
  }
}

const isoAt = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));
const utcDay = (epochMs: number) => isoAt(epochMs).slice(0, 10);

/**
 * Folds the statistics query's rows into one entry per live project,
 * plus per-project and environment-wide category, cache, and ADE analytics.
 *
 * `attachmentBytes` reports what each thread keeps in the attachments folder;
 * the database only remembers what was attached, and the retention sweep
 * deletes the files themselves.
 */
export function assembleProjectStatistics(input: {
  readonly rows: ProjectStatisticsRows;
  readonly attachmentBytes: (threadId: string) => number;
  readonly projectExtraAttachmentBytes?: (projectId: string) => number;
  readonly nowEpochMs: number;
}): OrchestrationGetProjectStatisticsResult {
  const firstRecentDay = utcDay(input.nowEpochMs - (PROJECT_STATISTICS_DAYS - 1) * DAY_MS);
  const threadsByProject = new Map<string, Array<ProjectStatisticsThreadRow>>();
  for (const thread of input.rows.threads) {
    const list = threadsByProject.get(thread.projectId) ?? [];
    list.push(thread);
    threadsByProject.set(thread.projectId, list);
  }
  const usageByThread = new Map<string, Array<ProjectStatisticsUsageRow>>();
  const instanceIdToDriver = new Map<string, string>();
  let tokenTrackingSince: string | null = null;
  for (const row of input.rows.usage) {
    const list = usageByThread.get(row.threadId) ?? [];
    list.push(row);
    usageByThread.set(row.threadId, list);
    if (row.providerInstanceId.trim().length > 0 && row.provider.trim().length > 0) {
      instanceIdToDriver.set(row.providerInstanceId.trim(), row.provider.trim());
    }
    if (tokenTrackingSince === null || row.day < tokenTrackingSince) tokenTrackingSince = row.day;
  }
  const threadPrimaryProvider = new Map<string, string>();
  const directCacheTotalsByProvider = new Map<
    string,
    { inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number }
  >();
  for (const [threadId, threadUsageRows] of usageByThread) {
    const tokensByDriver = new Map<string, number>();
    for (const row of threadUsageRows) {
      const driver = row.provider.trim();
      if (driver.length === 0) continue;
      tokensByDriver.set(driver, (tokensByDriver.get(driver) ?? 0) + tokensOf(row));
      if (getProviderOrchestrationCapabilities(driver).reportsCacheUsage) {
        const totals = directCacheTotalsByProvider.get(driver) ?? {
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
        };
        totals.inputTokens += safe(row.inputTokens);
        totals.cachedInputTokens += safe(row.cachedInputTokens);
        totals.cacheWriteTokens += safe(row.cacheWriteTokens);
        directCacheTotalsByProvider.set(driver, totals);
      }
    }
    let bestDriver: string | null = null;
    let bestTokens = -1;
    for (const [driver, count] of tokensByDriver) {
      if (count > bestTokens) {
        bestDriver = driver;
        bestTokens = count;
      }
    }
    if (bestDriver !== null) {
      threadPrimaryProvider.set(threadId, bestDriver);
    }
  }
  const observedCacheHitRatioByProvider = new Map<string, number>();
  for (const [driver, totals] of directCacheTotalsByProvider) {
    const totalInput = totals.inputTokens + totals.cachedInputTokens + totals.cacheWriteTokens;
    if (totalInput > 0 && totals.cachedInputTokens > 0) {
      const ratio = totals.cachedInputTokens / totalInput;
      observedCacheHitRatioByProvider.set(driver, Math.min(0.99, Math.max(0.5, ratio)));
    }
  }
  const unmeasuredByThread = new Map<string, Array<ProjectStatisticsUnmeasuredTurnRow>>();
  for (const row of input.rows.unmeasuredTurns ?? []) {
    const list = unmeasuredByThread.get(row.threadId) ?? [];
    list.push(row);
    unmeasuredByThread.set(row.threadId, list);
  }

  const threadsByAgent = groupThreadsByAgent(input.rows);
  const agentOwnedThreadIds = new Set<string>();
  for (const agentThreads of threadsByAgent.values()) {
    for (const thread of agentThreads) agentOwnedThreadIds.add(thread.threadId);
  }

  const envAnalyticsAllTime = emptyAnalyticsWindow();
  const envAnalyticsLast30 = emptyAnalyticsWindow();

  const foldThreads = (
    threads: ReadonlyArray<ProjectStatisticsThreadRow>,
    options: {
      readonly includeInEnvironmentAnalytics: boolean;
      readonly projectWorkspaceRoot?: string;
      readonly extraAttachmentBytes?: number;
    },
  ): Omit<OrchestrationProjectStatistics, "projectId"> & {
    readonly analytics: OrchestrationUsageAnalytics;
  } => {
    const allTime = emptyTotals();
    const last30Days = emptyTotals();
    const daily = new Map<string, number>();
    const byProvider = new Map<string, { provider: string; usage: MutableTotals }>();
    const projectAnalyticsAllTime = emptyAnalyticsWindow();
    const projectAnalyticsLast30 = emptyAnalyticsWindow();
    const worktrees = new Set<string>();
    let historyBytes = 0;
    let attachmentBytes = safe(options.extraAttachmentBytes);
    let artifactBytes = 0;
    let turns = 0;
    let messages = 0;
    let lastActivityAt: string | null = null;

    const threadStatistics = threads.map((thread) => {
      const threadAttachmentBytes = safe(input.attachmentBytes(thread.threadId));
      historyBytes += safe(thread.historyBytes);
      attachmentBytes += threadAttachmentBytes;
      artifactBytes += safe(thread.artifactBytes);
      turns += safe(thread.turns);
      messages += safe(thread.messages);
      if (thread.worktreePath !== null) worktrees.add(thread.worktreePath);
      if (lastActivityAt === null || thread.updatedAt > lastActivityAt) {
        lastActivityAt = thread.updatedAt;
      }

      const isSideChat = thread.sideChatParentThreadId != null;
      const ownedByAgent = agentOwnedThreadIds.has(thread.threadId);
      let threadTokens = 0;

      for (const row of usageByThread.get(thread.threadId) ?? []) {
        addUsage(allTime, row);
        threadTokens += tokensOf(row);
        const provider = byProvider.get(row.providerInstanceId) ?? {
          provider: row.provider,
          usage: emptyTotals(),
        };
        addUsage(provider.usage, row);
        byProvider.set(row.providerInstanceId, provider);

        const category = classifyCategory({
          projectId: thread.projectId,
          workspaceRoot: options.projectWorkspaceRoot,
          isSideChat,
          ownedByAgent,
          isAutomated: (row.isAutomated ?? 0) > 0,
        });
        const rowContext = { category, isSideChat, ownedByAgent };
        recordReportedRowIntoAnalytics(projectAnalyticsAllTime, row, rowContext);
        if (options.includeInEnvironmentAnalytics) {
          recordReportedRowIntoAnalytics(envAnalyticsAllTime, row, rowContext);
        }
        if (row.day >= firstRecentDay) {
          addUsage(last30Days, row);
          daily.set(row.day, (daily.get(row.day) ?? 0) + tokensOf(row));
          recordReportedRowIntoAnalytics(projectAnalyticsLast30, row, rowContext);
          if (options.includeInEnvironmentAnalytics) {
            recordReportedRowIntoAnalytics(envAnalyticsLast30, row, rowContext);
          }
        }
      }

      // Estimate token & prompt-cache usage for turns that have no provider report.
      const unmeasuredRows = (unmeasuredByThread.get(thread.threadId) ?? []).toSorted((a, b) =>
        a.day.localeCompare(b.day),
      );
      let priorContextTokens = 0;
      const sessionPolicyTokensPerTurn = estimateTokensFromChars(
        Math.round(ADE_BASELINE_INJECTION_CHARS.sessionPolicies * 0.6),
      );
      const agentContextTokensPerTurn =
        isSideChat || ownedByAgent
          ? estimateTokensFromChars(ADE_BASELINE_INJECTION_CHARS.agentAndSideChatContext)
          : 0;
      const hostToolsTokensPerTurn = estimateTokensFromChars(
        ADE_BASELINE_INJECTION_CHARS.hostToolsHintsPerTurn,
      );

      for (const row of unmeasuredRows) {
        const turnCount = safe(row.turns);
        if (turnCount <= 0) continue;
        const unmeasuredProvider =
          resolveKnownProviderDriver(row.providerHint, instanceIdToDriver) ??
          threadPrimaryProvider.get(thread.threadId) ??
          null;
        const cacheHitRatio =
          unmeasuredProvider !== null
            ? (observedCacheHitRatioByProvider.get(unmeasuredProvider) ?? ESTIMATED_CACHE_HIT_RATIO)
            : ESTIMATED_CACHE_HIT_RATIO;
        const userTokens = estimateTokensFromChars(safe(row.userChars));
        const outputTokens = estimateTokensFromChars(safe(row.assistantChars));
        const isAutomated = row.isAutomated > 0;
        const adeSessionPolicies = sessionPolicyTokensPerTurn * turnCount;
        const adeAgentContext = agentContextTokensPerTurn * turnCount;
        const adeHostTools = hostToolsTokensPerTurn * turnCount;
        const adeAutomatedPrompts = isAutomated ? userTokens : 0;

        let estimatedInput = 0;
        let estimatedCached = 0;
        let estimatedCacheWrite = 0;

        const userPerTurn = Math.ceil(userTokens / turnCount);
        const outputPerTurn = Math.ceil(outputTokens / turnCount);
        const adeFixedPerTurn =
          sessionPolicyTokensPerTurn + agentContextTokensPerTurn + hostToolsTokensPerTurn;

        for (let i = 0; i < turnCount; i += 1) {
          if (priorContextTokens === 0) {
            // First turn seeds the prompt cache with system/ADE instructions while
            // the user's opening prompt counts once as fresh input.
            estimatedCacheWrite += adeFixedPerTurn;
            estimatedInput += userPerTurn;
            priorContextTokens = Math.min(
              MAX_ESTIMATED_CONTEXT_WINDOW,
              adeFixedPerTurn + userPerTurn + outputPerTurn,
            );
          } else {
            const cachedRead = Math.round(priorContextTokens * cacheHitRatio);
            const uncachedCarry = priorContextTokens - cachedRead;
            estimatedCached += cachedRead;
            estimatedInput += uncachedCarry + userPerTurn + hostToolsTokensPerTurn;
            priorContextTokens = Math.min(
              MAX_ESTIMATED_CONTEXT_WINDOW,
              priorContextTokens + userPerTurn + outputPerTurn,
            );
          }
        }

        const estimate: UnmeasuredEstimate = {
          turns: turnCount,
          inputTokens: estimatedInput,
          cachedInputTokens: estimatedCached,
          cacheWriteTokens: estimatedCacheWrite,
          outputTokens,
          adeSessionPolicies,
          adeAgentContext,
          adeHostTools,
          adeAutomatedPrompts,
        };
        const category = classifyCategory({
          projectId: thread.projectId,
          workspaceRoot: options.projectWorkspaceRoot,
          isSideChat,
          ownedByAgent,
          isAutomated,
        });
        recordUnmeasuredIntoAnalytics(
          projectAnalyticsAllTime,
          estimate,
          category,
          unmeasuredProvider,
        );
        if (options.includeInEnvironmentAnalytics) {
          recordUnmeasuredIntoAnalytics(
            envAnalyticsAllTime,
            estimate,
            category,
            unmeasuredProvider,
          );
        }
        if (row.day >= firstRecentDay) {
          recordUnmeasuredIntoAnalytics(
            projectAnalyticsLast30,
            estimate,
            category,
            unmeasuredProvider,
          );
          if (options.includeInEnvironmentAnalytics) {
            recordUnmeasuredIntoAnalytics(
              envAnalyticsLast30,
              estimate,
              category,
              unmeasuredProvider,
            );
          }
        }
      }

      return {
        threadId: ThreadId.make(thread.threadId),
        title: thread.title,
        archived: thread.archivedAt !== null,
        lastActivityAt: thread.updatedAt,
        turns: safe(thread.turns),
        historyBytes: safe(thread.historyBytes),
        fileBytes: threadAttachmentBytes + safe(thread.artifactBytes),
        tokens: threadTokens,
      };
    });

    return {
      activeThreads: threads.filter((thread) => thread.archivedAt === null).length,
      archivedThreads: threads.filter((thread) => thread.archivedAt !== null).length,
      turns,
      messages,
      lastActivityAt,
      storage: { historyBytes, attachmentBytes, artifactBytes, worktrees: worktrees.size },
      tokens: {
        allTime: finishTotals(allTime),
        last30Days: finishTotals(last30Days),
        daily: [...daily.entries()]
          .toSorted(([left], [right]) => left.localeCompare(right))
          .map(([day, tokens]) => ({ day, tokens })),
        byProvider: [...byProvider.entries()]
          .map(([providerInstanceId, entry]) => ({
            providerInstanceId: ProviderInstanceId.make(providerInstanceId),
            provider: ProviderDriverKind.make(entry.provider),
            usage: finishTotals(entry.usage),
          }))
          .toSorted(
            (left, right) =>
              right.usage.inputTokens +
              right.usage.cachedInputTokens +
              right.usage.cacheWriteTokens +
              right.usage.outputTokens -
              (left.usage.inputTokens +
                left.usage.cachedInputTokens +
                left.usage.cacheWriteTokens +
                left.usage.outputTokens),
          ),
      },
      threads: threadStatistics
        .toSorted(
          (left, right) =>
            right.historyBytes + right.fileBytes - (left.historyBytes + left.fileBytes) ||
            right.lastActivityAt.localeCompare(left.lastActivityAt),
        )
        .slice(0, PROJECT_STATISTICS_THREAD_LIMIT),
      analytics: {
        allTime: finishAnalyticsWindow(projectAnalyticsAllTime),
        last30Days: finishAnalyticsWindow(projectAnalyticsLast30),
      },
    };
  };

  const projects: Array<OrchestrationProjectStatistics> = input.rows.projectIds.map(
    (projectId) => ({
      projectId: ProjectId.make(projectId),
      ...foldThreads(threadsByProject.get(projectId) ?? [], {
        includeInEnvironmentAnalytics: true,
        ...(input.rows.projectWorkspaceRoots?.[projectId] !== undefined
          ? { projectWorkspaceRoot: input.rows.projectWorkspaceRoots[projectId] }
          : {}),
        ...(input.projectExtraAttachmentBytes !== undefined
          ? { extraAttachmentBytes: input.projectExtraAttachmentBytes(projectId) }
          : {}),
      }),
    }),
  );

  const agents = (input.rows.agents ?? []).map(({ threadId, name }) => {
    const folded = foldThreads(threadsByAgent.get(threadId) ?? [], {
      includeInEnvironmentAnalytics: false,
    });
    return {
      threadId: ThreadId.make(threadId),
      name,
      activeThreads: folded.activeThreads,
      archivedThreads: folded.archivedThreads,
      lastActivityAt: folded.lastActivityAt,
      storage: folded.storage,
      tokensLast30Days: folded.tokens.last30Days,
      tokensAllTime: folded.tokens.allTime,
      analytics: folded.analytics,
    };
  });

  return {
    generatedAt: isoAt(input.nowEpochMs),
    tokenTrackingSince: tokenTrackingSince === null ? null : `${tokenTrackingSince}T00:00:00.000Z`,
    projects,
    agents,
    analytics: {
      allTime: finishAnalyticsWindow(envAnalyticsAllTime),
      last30Days: finishAnalyticsWindow(envAnalyticsLast30),
    },
  };
}

/** Each agent's main chat and every side chat under it, however deep. */
function groupThreadsByAgent(
  rows: ProjectStatisticsRows,
): ReadonlyMap<string, ReadonlyArray<ProjectStatisticsThreadRow>> {
  const agentThreadIds = new Set((rows.agents ?? []).map((agent) => agent.threadId));
  const threadById = new Map(rows.threads.map((thread) => [thread.threadId, thread]));
  const ownerOf = (thread: ProjectStatisticsThreadRow): string | null => {
    const visited = new Set<string>();
    let current: ProjectStatisticsThreadRow | undefined = thread;
    while (current !== undefined && !visited.has(current.threadId)) {
      if (agentThreadIds.has(current.threadId)) return current.threadId;
      visited.add(current.threadId);
      const parent: string | null | undefined = current.sideChatParentThreadId;
      current = parent == null ? undefined : threadById.get(parent);
    }
    return null;
  };
  const grouped = new Map<string, Array<ProjectStatisticsThreadRow>>();
  for (const thread of rows.threads) {
    const owner = ownerOf(thread);
    if (owner === null) continue;
    const list = grouped.get(owner) ?? [];
    list.push(thread);
    grouped.set(owner, list);
  }
  return grouped;
}

/**
 * Attachment files per thread, from their names: an attachment is stored as
 * `<thread segment>-<uuid>.<ext>` directly in the attachments folder.
 */
export function attachmentBytesByThreadSegment(
  files: ReadonlyArray<{ readonly name: string; readonly bytes: number }>,
): ReadonlyMap<string, number> {
  const bytes = new Map<string, number>();
  const pattern =
    /^(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[a-z0-9]+)?$/iu;
  for (const file of files) {
    const segment = pattern.exec(file.name)?.[1]?.toLowerCase();
    if (segment === undefined) continue;
    bytes.set(segment, (bytes.get(segment) ?? 0) + safe(file.bytes));
  }
  return bytes;
}
