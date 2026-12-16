import {
  describeSharedBackendUnsupportedReason,
  findSharedBackendPolicyConflicts,
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendConcurrency,
  selectInstanceSharedBackendSummary,
  type InstanceSharedBackendSummary,
  type SharedBackendPolicyConflict,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type ChatMode,
  type ServerProvider,
  type ServerSettings,
  type SharedBackendConcurrency,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { formatAssignmentProviderName } from "@t3tools/client-runtime/state/thread-provider-assignments";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";

export const CHAT_MODE_SETTINGS_SEARCH_TERMS: ReadonlyArray<string> = [
  "chat mode",
  "shared backend",
  "standard",
  "pool",
  "pools",
  "concurrency",
  "cache",
  "prompt cache",
  "rotate",
  "multiplexer",
  "worktree",
];

export const SHARED_BACKEND_CONCURRENCY_PRESETS: ReadonlyArray<SharedBackendConcurrency> = [
  1, 2, 4, 8, 16,
];

/**
 * Prepares a pool's `lastError` for display. The text comes straight from
 * provider stderr, ACP error detail, or `Cause.pretty`, so emails, IPs, and
 * private hosts are redacted and whitespace runs (stack dumps) are collapsed.
 */
export function formatSharedBackendPoolError(lastError: string | null | undefined): string | null {
  if (!lastError) return null;
  const collapsed = lastError.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? redactSensitiveTextInline(collapsed) : null;
}

/** Clamps a concurrency step cleanly into `[MIN_SHARED_BACKEND_CONCURRENCY, MAX_SHARED_BACKEND_CONCURRENCY]`. */
export function clampSharedBackendConcurrencyStep(
  current: number,
  delta: number,
): SharedBackendConcurrency {
  return Math.min(
    MAX_SHARED_BACKEND_CONCURRENCY,
    Math.max(MIN_SHARED_BACKEND_CONCURRENCY, Math.trunc(current) + Math.trunc(delta)),
  );
}

/** Formats a `[0, 1]` prompt-cache hit rate as a compact percentage label. */
export function formatCacheHitRateLabel(rate: number | null): string | null {
  if (rate === null || !Number.isFinite(rate)) return null;
  const percent = Math.round(Math.min(1, Math.max(0, rate)) * 100);
  return `${percent}% cache hit`;
}

/** Formats token counts compactly (e.g. `120k / 300k ctx`). */
export function formatCompactTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

export function formatContextUsageLabel(
  contextTokens: number | null,
  contextLimitTokens: number | null,
): string | null {
  if (contextTokens === null || !Number.isFinite(contextTokens)) return null;
  if (
    contextLimitTokens !== null &&
    Number.isFinite(contextLimitTokens) &&
    contextLimitTokens > 0
  ) {
    return `${formatCompactTokenCount(contextTokens)} / ${formatCompactTokenCount(contextLimitTokens)} ctx`;
  }
  return `${formatCompactTokenCount(contextTokens)} ctx`;
}

export interface SharedBackendProviderSettingsRow {
  readonly provider: ServerProvider;
  readonly summary: InstanceSharedBackendSummary;
  readonly policyConflicts: ReadonlyArray<SharedBackendPolicyConflict>;
}

export interface SharedBackendEnvironmentSettingsView {
  readonly chatMode: ChatMode;
  readonly sharedBackendEnabled: boolean;
  readonly globalConcurrency: SharedBackendConcurrency;
  readonly supportingProviders: ReadonlyArray<SharedBackendProviderSettingsRow>;
  readonly dedicatedProviders: ReadonlyArray<ServerProvider>;
  readonly totalActiveThreads: number;
  readonly totalQueuedThreads: number;
  readonly totalDrainingThreads: number;
  readonly totalActiveWorktrees: number;
  readonly aggregateCacheHitRate: number | null;
  readonly hasLivePools: boolean;
}

function isConfigurableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    provider.models.length > 0
  );
}

/**
 * Pure presentation projection for one environment's Mobile Settings → Chat Mode
 * panel, delegating all state and conflict derivation to `packages/client-runtime`.
 */
export function buildSharedBackendEnvironmentSettingsView(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly snapshot: SharedBackendStatusSnapshot | null | undefined;
}): SharedBackendEnvironmentSettingsView {
  const { providers, settings, snapshot } = input;
  const sharedBackendEnabled = isSharedBackendChatMode(settings);
  const globalConcurrency = resolveSharedBackendConcurrency(settings);
  const configurable = providers.filter(isConfigurableProvider);

  const supportingProviders: SharedBackendProviderSettingsRow[] = [];
  const dedicatedProviders: ServerProvider[] = [];

  for (const provider of configurable) {
    if (isProviderSharedBackendSupported(provider)) {
      const summary = selectInstanceSharedBackendSummary(snapshot, settings, provider);
      const policyConflicts = findSharedBackendPolicyConflicts(
        settings.threadModelPolicies,
        summary.modelSelection,
      );
      supportingProviders.push({
        provider,
        summary,
        policyConflicts,
      });
    } else {
      dedicatedProviders.push(provider);
    }
  }

  let totalActiveThreads = 0;
  let totalQueuedThreads = 0;
  let totalDrainingThreads = 0;
  let totalActiveWorktrees = 0;
  let weightedCacheSum = 0;
  let weightedCacheTurns = 0;
  let unweightedCacheSum = 0;
  let unweightedCacheCount = 0;

  for (const row of supportingProviders) {
    totalActiveThreads += row.summary.activeThreadCount;
    totalQueuedThreads += row.summary.queuedThreadCount;
    totalDrainingThreads += row.summary.drainingThreadCount;
    totalActiveWorktrees += row.summary.activeWorktreeCount;
    if (row.summary.cacheHitRate !== null) {
      if (row.summary.completedTurns > 0) {
        weightedCacheSum += row.summary.cacheHitRate * row.summary.completedTurns;
        weightedCacheTurns += row.summary.completedTurns;
      }
      unweightedCacheSum += row.summary.cacheHitRate;
      unweightedCacheCount += 1;
    }
  }

  const aggregateCacheHitRate =
    weightedCacheTurns > 0
      ? weightedCacheSum / weightedCacheTurns
      : unweightedCacheCount > 0
        ? unweightedCacheSum / unweightedCacheCount
        : null;

  return {
    chatMode: settings.chatMode,
    sharedBackendEnabled,
    globalConcurrency,
    supportingProviders,
    dedicatedProviders,
    totalActiveThreads,
    totalQueuedThreads,
    totalDrainingThreads,
    totalActiveWorktrees,
    aggregateCacheHitRate,
    hasLivePools: (snapshot?.pools.length ?? 0) > 0,
  };
}

/**
 * Dedicated-only providers grouped by why they stay dedicated, so Settings
 * says each reason once after the provider names it covers.
 */
export function groupDedicatedProvidersByReason(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<{ readonly reason: string; readonly names: ReadonlyArray<string> }> {
  const groups = new Map<string, string[]>();
  for (const provider of providers) {
    const reason = describeSharedBackendUnsupportedReason(provider);
    const name = formatAssignmentProviderName(provider.driver);
    const names = groups.get(reason) ?? [];
    if (!names.includes(name)) names.push(name);
    groups.set(reason, names);
  }
  return [...groups].map(([reason, names]) => ({ reason, names }));
}
