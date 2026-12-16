import {
  AGENTS_PROJECT_ID,
  DEFAULT_SHARED_BACKEND_CONCURRENCY,
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  ThreadId,
  type ModelAccessPolicy,
  type ModelSelection,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type SharedBackendConcurrency,
  type SharedBackendPoolId,
  type SharedBackendPoolState,
  type SharedBackendPoolStatus,
  type SharedBackendStatusSnapshot,
  type SharedBackendThreadPhase,
  type SharedBackendThreadQueueState,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { modelAccessPolicyAllows } from "@t3tools/shared/modelAccessPolicy";
import {
  classifySharedBackendSurface,
  DEFAULT_POOLED_SHARED_BACKEND_SURFACES,
} from "@t3tools/shared/sharedBackendSurface";

export type SharedBackendSettingsLike = Pick<ServerSettings, "chatMode" | "sharedBackend">;
export type SharedBackendChatModeSettingsLike = Pick<ServerSettings, "chatMode">;
export type SharedBackendConfigSettingsLike = Pick<ServerSettings, "sharedBackend">;
export type SharedBackendProviderLike = Pick<
  ServerProvider,
  "instanceId" | "runtimeCapabilities" | "models"
>;

export interface ThreadSharedBackendState {
  readonly threadId: ThreadId;
  readonly poolId: SharedBackendPoolId;
  readonly instanceId: ProviderInstanceId;
  readonly phase: SharedBackendThreadPhase;
  /** 1-based queue position when `phase === "queued"`, else `null`. */
  readonly queuePosition: number | null;
  readonly queueDepth: number;
  /** Lifecycle state of the hosting shared backend pool, if present in the snapshot. */
  readonly poolState: SharedBackendPoolState | null;
  /** Stable anchor directory of the hosting pool (e.g., repo/project root), if present. */
  readonly poolAnchorCwd: string | null;
  /** Distinct worktrees/working directories concurrently active in the hosting pool. */
  readonly poolActiveWorktreeCount: number | null;
  /** Effective working directory for this thread's turn, independent of the pool anchor. */
  readonly workingDirectory: string | null;
  /** Preserved per-thread Git worktree path, when isolated in a worktree. */
  readonly worktreePath: string | null;
  /** Preserved per-thread Git branch name, when bound to a branch. */
  readonly branch: string | null;
  /** Human-readable status copy (e.g. "Queued #2 of 3 on Shared Backend"). */
  readonly statusLabel: string;
}

export interface InstanceSharedBackendSummary {
  readonly instanceId: ProviderInstanceId;
  readonly supported: boolean;
  /** True when the environment is in Shared Backend mode and this instance supports it. */
  readonly sharedBackendActive: boolean;
  readonly poolCount: number;
  readonly pools: ReadonlyArray<SharedBackendPoolStatus>;
  readonly maxActiveThreads: SharedBackendConcurrency;
  readonly activeThreadCount: number;
  readonly queuedThreadCount: number;
  readonly drainingThreadCount: number;
  readonly completedTurns: number;
  /**
   * Distinct active worktrees/working directories served across this instance's
   * live pools. One pool can concurrently serve multiple Git worktrees.
   */
  readonly activeWorktreeCount: number;
  /** Unique anchor directories reported across this instance's live pools. */
  readonly anchorCwds: ReadonlyArray<string>;
  readonly poolState: SharedBackendPoolState | null;
  /** Highest-utilization live pool's context tokens, or `null` when unavailable. */
  readonly contextTokens: number | null;
  readonly contextLimitTokens: number | null;
  /** Context utilization ratio in `[0, 1]` when both tokens and limit are positive. */
  readonly contextUsageRatio: number | null;
  /** Turn-weighted (or arithmetic mean) cache hit rate in `[0, 1]`, or `null`. */
  readonly cacheHitRate: number | null;
  /** Effective shared model selection for this instance when supported, else `null`. */
  readonly modelSelection: ModelSelection | null;
  readonly lastError: string | null;
  /** Compact badge text (e.g. "2/4 active", "2/4 · 1 queued", "Idle", "Dedicated only"). */
  readonly badgeText: string;
}

export type SharedBackendPolicyConflictReason =
  | "empty-allowlist"
  | "not-in-allowlist"
  | "explicitly-blocked";

export interface SharedBackendPolicyConflict {
  /** Thread id owning the conflicting policy, or `null` for an anonymous policy list. */
  readonly threadId: ThreadId | null;
  readonly policy: ModelAccessPolicy;
  readonly sharedModelSelection: Pick<ModelSelection, "instanceId" | "model">;
  readonly reason: SharedBackendPolicyConflictReason;
  readonly message: string;
}

export interface ThreadModelPolicyEntry {
  readonly threadId: ThreadId | string;
  readonly policy: ModelAccessPolicy;
}

export type SharedBackendPolicySource =
  | Readonly<Record<string, ModelAccessPolicy>>
  | ReadonlyArray<ModelAccessPolicy>
  | ReadonlyArray<ThreadModelPolicyEntry>
  | null
  | undefined;

const POOL_STATE_PRIORITY: Readonly<Record<SharedBackendPoolState, number>> = {
  idle: 0,
  starting: 1,
  active: 2,
  draining: 3,
  rotating: 4,
  error: 5,
};

function clampSharedBackendConcurrency(value: number): SharedBackendConcurrency {
  return Math.min(
    MAX_SHARED_BACKEND_CONCURRENCY,
    Math.max(MIN_SHARED_BACKEND_CONCURRENCY, Math.trunc(value)),
  );
}

/** Returns `true` only when the environment is explicitly configured for Shared Backend mode. */
export function isSharedBackendChatMode(
  settings: SharedBackendChatModeSettingsLike | null | undefined,
): boolean {
  return settings?.chatMode === "shared-backend";
}

/** The thread fields that decide whether a chat can join a Shared Backend pool. */
export interface SharedBackendThreadKindLike {
  readonly id: string;
  readonly projectId?: string | null | undefined;
  readonly isSideChat?: boolean | undefined;
  /** The chat's access mode. A pool runs only the modes its provider advertises. */
  readonly runtimeMode?: RuntimeMode | undefined;
}

/** Access modes servers pooled before they advertised `sharedBackendRuntimeModes`. */
const LEGACY_POOLED_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = ["full-access", "auto"];

/** Whether a provider's Shared Backend pool runs chats in this access mode. */
export function isProviderPoolingRuntimeMode(
  provider: Pick<ServerProvider, "runtimeCapabilities"> | null | undefined,
  runtimeMode: RuntimeMode,
): boolean {
  if (!isProviderSharedBackendSupported(provider)) return false;
  const modes = provider?.runtimeCapabilities?.sharedBackendRuntimeModes;
  return (modes ?? LEGACY_POOLED_RUNTIME_MODES).includes(runtimeMode);
}

const POOLED_RUNTIME_MODE_LABELS: Readonly<Record<RuntimeMode, string>> = {
  "full-access": "Full access",
  auto: "Auto",
  "auto-accept-edits": "Auto-accept edits",
  "approval-required": "Approve actions",
};

/**
 * Which chats a supporting provider's pool takes, as one line for its Settings
 * card, e.g. "Pools Full access chats; other chats keep dedicated sessions."
 */
export function describeSharedBackendPooledRuntimeModes(
  provider: Pick<ServerProvider, "runtimeCapabilities"> | null | undefined,
): string {
  const modes =
    provider?.runtimeCapabilities?.sharedBackendRuntimeModes ?? LEGACY_POOLED_RUNTIME_MODES;
  const labels = modes.map((mode) => POOLED_RUNTIME_MODE_LABELS[mode]);
  const list =
    labels.length <= 1
      ? (labels[0] ?? "no")
      : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `Pools ${list} chats; other chats keep dedicated sessions.`;
}

/**
 * Whether nothing about this chat keeps it out of a Shared Backend pool: its
 * kind (the server's own classifier and default policy, from
 * `@t3tools/shared/sharedBackendSurface`) and, when `provider` pools at all,
 * its access mode on that provider. Side chats, delegated workers, Vibe chats,
 * the Orchestrator, Agent Builder, custom agents, and chats outside the
 * provider's pooled access modes run on dedicated sessions and keep their own
 * model and effort. Callers still check `isProviderSharedBackendSupported`.
 */
export function isSharedBackendPoolThread(
  thread: SharedBackendThreadKindLike,
  provider?: Pick<ServerProvider, "runtimeCapabilities"> | null,
): boolean {
  const { surface } = classifySharedBackendSurface({
    threadId: thread.id,
    isSideChat: thread.isSideChat,
    // The server asks its VM agent store; every agent chat lives in the agents project.
    isVmAgent: thread.projectId === AGENTS_PROJECT_ID,
  });
  if (!DEFAULT_POOLED_SHARED_BACKEND_SURFACES.has(surface)) return false;
  if (thread.runtimeMode === undefined || !isProviderSharedBackendSupported(provider)) {
    return true;
  }
  return isProviderPoolingRuntimeMode(provider, thread.runtimeMode);
}

/**
 * Settings as one chat sees them on `provider` (its current provider when
 * given). A chat that never pools there reads Standard mode, so model pickers
 * and assignment helpers leave its own model alone instead of forcing the
 * pool's. Returns the same object when nothing changes, so callers can memoize
 * on it.
 */
export function sharedBackendSettingsForThread<
  S extends SharedBackendChatModeSettingsLike | null | undefined,
>(
  settings: S,
  thread: SharedBackendThreadKindLike | null | undefined,
  provider?: Pick<ServerProvider, "runtimeCapabilities"> | null,
): S {
  if (
    !settings ||
    !thread ||
    !isSharedBackendChatMode(settings) ||
    isSharedBackendPoolThread(thread, provider)
  ) {
    return settings;
  }
  return { ...settings, chatMode: "standard" };
}

/** Returns `true` only when a provider instance advertises Shared Backend runtime support. */
export function isProviderSharedBackendSupported(
  provider: Pick<ServerProvider, "runtimeCapabilities"> | null | undefined,
): boolean {
  return provider?.runtimeCapabilities?.sharedBackend === true;
}

/**
 * Why a provider stays on dedicated per-chat sessions in Shared Backend mode,
 * as one sentence for Settings. Older servers send no reason.
 */
export function describeSharedBackendUnsupportedReason(
  provider: Pick<ServerProvider, "runtimeCapabilities"> | null | undefined,
): string {
  switch (provider?.runtimeCapabilities?.sharedBackendUnsupportedReason) {
    case "extension-provider":
      return "Extension providers run their own sessions, so their chats can't share a pool.";
    default:
      return "Runs dedicated per-chat sessions even when Shared Backend mode is enabled.";
  }
}

/**
 * Resolves the effective concurrency ceiling for Shared Backend execution:
 * a provider-instance override when configured, otherwise the global default.
 */
export function resolveSharedBackendConcurrency(
  settings: SharedBackendConfigSettingsLike | null | undefined,
  instanceId?: ProviderInstanceId | null,
): SharedBackendConcurrency {
  if (instanceId != null) {
    const instanceOverride = settings?.sharedBackend?.instances?.[instanceId]?.maxActiveThreads;
    if (typeof instanceOverride === "number" && Number.isFinite(instanceOverride)) {
      return clampSharedBackendConcurrency(instanceOverride);
    }
  }
  const globalLimit = settings?.sharedBackend?.maxActiveThreads;
  if (typeof globalLimit === "number" && Number.isFinite(globalLimit)) {
    return clampSharedBackendConcurrency(globalLimit);
  }
  return DEFAULT_SHARED_BACKEND_CONCURRENCY;
}

/**
 * Resolves the single effective `ModelSelection` (model + effort/options) used
 * by a provider instance's Shared Backend, falling back cleanly to the
 * provider instance's default model when unset or retired.
 */
export function resolveSharedBackendModelSelection(
  settings: SharedBackendConfigSettingsLike | null | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>,
  instanceId: ProviderInstanceId,
): ModelSelection | null {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  const configured = settings?.sharedBackend?.instances?.[instanceId]?.modelSelection ?? null;

  if (configured !== null) {
    if (!provider || provider.models.length === 0) {
      return {
        instanceId,
        model: configured.model,
        ...(configured.options !== undefined ? { options: configured.options } : {}),
      };
    }
    const matchedModel = provider.models.find((entry) => entry.slug === configured.model);
    if (matchedModel) {
      if (matchedModel.capabilities && configured.options !== undefined) {
        const normalizedOptions = buildProviderOptionSelectionsFromDescriptors(
          getProviderOptionDescriptors({
            caps: matchedModel.capabilities,
            selections: configured.options,
          }),
        );
        return {
          instanceId,
          model: matchedModel.slug,
          ...(normalizedOptions ? { options: normalizedOptions } : {}),
        };
      }
      return {
        instanceId,
        model: matchedModel.slug,
        ...(configured.options !== undefined ? { options: configured.options } : {}),
      };
    }
  }

  if (!provider) {
    return null;
  }
  const defaultModel = provider.models.find((entry) => entry.isDefault) ?? provider.models[0];
  if (!defaultModel) {
    return null;
  }
  if (defaultModel.capabilities) {
    const defaultOptions = buildProviderOptionSelectionsFromDescriptors(
      getProviderOptionDescriptors({ caps: defaultModel.capabilities }),
    );
    return {
      instanceId: provider.instanceId,
      model: defaultModel.slug,
      ...(defaultOptions ? { options: defaultOptions } : {}),
    };
  }
  return {
    instanceId: provider.instanceId,
    model: defaultModel.slug,
  };
}

function threadDirectoryKey(
  entry: Pick<SharedBackendThreadQueueState, "worktreePath" | "workingDirectory">,
): string | null {
  const value = entry.worktreePath ?? entry.workingDirectory ?? null;
  return value && value.trim().length > 0 ? value.trim() : null;
}

function resolvePoolActiveWorktreeCount(
  pool: SharedBackendPoolStatus | null,
  threads: ReadonlyArray<SharedBackendThreadQueueState>,
): number | null {
  if (!pool) return null;
  const directories = new Set<string>();
  for (const thread of threads) {
    if (thread.poolId !== pool.poolId) continue;
    if (thread.phase !== "active" && thread.phase !== "draining") continue;
    const directory = threadDirectoryKey(thread);
    if (directory !== null) directories.add(directory);
  }
  if (pool.activeWorktreeCount !== undefined) {
    return Math.max(pool.activeWorktreeCount, directories.size);
  }
  return directories.size > 0 ? directories.size : null;
}

function formatThreadSharedBackendStatusLabel(input: {
  readonly phase: SharedBackendThreadPhase;
  readonly queuePosition: number | null;
  readonly queueDepth: number;
}): string {
  switch (input.phase) {
    case "active":
      return "Active on Shared Backend";
    case "draining":
      return "Draining on Shared Backend";
    case "queued":
      if (input.queuePosition !== null && input.queueDepth > 0) {
        return `Queued #${input.queuePosition} of ${input.queueDepth} on Shared Backend`;
      }
      if (input.queuePosition !== null) {
        return `Queued #${input.queuePosition} on Shared Backend`;
      }
      return "Queued on Shared Backend";
  }
}

/**
 * Selects structured per-thread Shared Backend status (`active`, `queued` with
 * 1-based position & depth, `draining`, or `null`) plus multi-worktree metadata
 * and human-readable status copy for any chat surface.
 */
export function selectThreadSharedBackendState(
  snapshot: SharedBackendStatusSnapshot | null | undefined,
  threadId: ThreadId | string | null | undefined,
): ThreadSharedBackendState | null {
  if (!snapshot || !threadId) {
    return null;
  }
  const targetThreadId = String(threadId);
  const direct = snapshot.threads.find((entry) => String(entry.threadId) === targetThreadId);

  if (direct) {
    const pool = snapshot.pools.find((candidate) => candidate.poolId === direct.poolId) ?? null;
    const queuePosition = direct.phase === "queued" ? direct.queuePosition : null;
    const queueDepth =
      direct.phase === "queued"
        ? Math.max(direct.queueDepth, queuePosition ?? 0, pool?.queuedThreadIds.length ?? 0)
        : Math.max(direct.queueDepth, pool?.queuedThreadIds.length ?? 0);
    return {
      threadId: direct.threadId,
      poolId: direct.poolId,
      instanceId: direct.instanceId,
      phase: direct.phase,
      queuePosition,
      queueDepth,
      poolState: pool?.state ?? null,
      poolAnchorCwd: pool?.anchorCwd ?? null,
      poolActiveWorktreeCount: resolvePoolActiveWorktreeCount(pool, snapshot.threads),
      workingDirectory: direct.workingDirectory ?? null,
      worktreePath: direct.worktreePath ?? null,
      branch: direct.branch ?? null,
      statusLabel: formatThreadSharedBackendStatusLabel({
        phase: direct.phase,
        queuePosition,
        queueDepth,
      }),
    };
  }

  // Fallback when a pool references a thread id without a separate thread row.
  for (const pool of snapshot.pools) {
    if (pool.activeThreadIds.some((id) => String(id) === targetThreadId)) {
      const queueDepth = pool.queuedThreadIds.length;
      return {
        threadId: ThreadId.make(targetThreadId),
        poolId: pool.poolId,
        instanceId: pool.instanceId,
        phase: "active",
        queuePosition: null,
        queueDepth,
        poolState: pool.state,
        poolAnchorCwd: pool.anchorCwd ?? null,
        poolActiveWorktreeCount: resolvePoolActiveWorktreeCount(pool, snapshot.threads),
        workingDirectory: null,
        worktreePath: null,
        branch: null,
        statusLabel: formatThreadSharedBackendStatusLabel({
          phase: "active",
          queuePosition: null,
          queueDepth,
        }),
      };
    }
    const queueIndex = pool.queuedThreadIds.findIndex((id) => String(id) === targetThreadId);
    if (queueIndex !== -1) {
      const queuePosition = queueIndex + 1;
      const queueDepth = pool.queuedThreadIds.length;
      return {
        threadId: ThreadId.make(targetThreadId),
        poolId: pool.poolId,
        instanceId: pool.instanceId,
        phase: "queued",
        queuePosition,
        queueDepth,
        poolState: pool.state,
        poolAnchorCwd: pool.anchorCwd ?? null,
        poolActiveWorktreeCount: resolvePoolActiveWorktreeCount(pool, snapshot.threads),
        workingDirectory: null,
        worktreePath: null,
        branch: null,
        statusLabel: formatThreadSharedBackendStatusLabel({
          phase: "queued",
          queuePosition,
          queueDepth,
        }),
      };
    }
  }

  return null;
}

function aggregatePoolState(
  pools: ReadonlyArray<SharedBackendPoolStatus>,
  supported: boolean,
): SharedBackendPoolState | null {
  if (!supported) return null;
  if (pools.length === 0) return "idle";
  let highest: SharedBackendPoolState = pools[0]!.state;
  for (let index = 1; index < pools.length; index += 1) {
    const candidate = pools[index]!.state;
    if (POOL_STATE_PRIORITY[candidate] > POOL_STATE_PRIORITY[highest]) {
      highest = candidate;
    }
  }
  return highest;
}

function selectPeakContextUsage(pools: ReadonlyArray<SharedBackendPoolStatus>): {
  readonly contextTokens: number | null;
  readonly contextLimitTokens: number | null;
  readonly contextUsageRatio: number | null;
} {
  let bestTokens: number | null = null;
  let bestLimit: number | null = null;
  let bestRatio: number | null = null;

  for (const pool of pools) {
    if (pool.contextTokens === null) continue;
    const ratio =
      pool.contextLimitTokens !== null && pool.contextLimitTokens > 0
        ? Math.min(1, Math.max(0, pool.contextTokens / pool.contextLimitTokens))
        : null;
    const isHigher =
      bestTokens === null ||
      (ratio !== null && (bestRatio === null || ratio > bestRatio)) ||
      (ratio === bestRatio && pool.contextTokens > bestTokens);
    if (isHigher) {
      bestTokens = pool.contextTokens;
      bestLimit = pool.contextLimitTokens;
      bestRatio = ratio;
    }
  }

  return {
    contextTokens: bestTokens,
    contextLimitTokens: bestLimit,
    contextUsageRatio: bestRatio,
  };
}

function aggregateCacheHitRate(pools: ReadonlyArray<SharedBackendPoolStatus>): number | null {
  const reporting = pools.filter(
    (pool): pool is SharedBackendPoolStatus & { readonly cacheHitRate: number } =>
      pool.cacheHitRate !== null,
  );
  if (reporting.length === 0) return null;

  let weightedSum = 0;
  let totalTurns = 0;
  for (const pool of reporting) {
    if (pool.completedTurns > 0) {
      weightedSum += pool.cacheHitRate * pool.completedTurns;
      totalTurns += pool.completedTurns;
    }
  }
  if (totalTurns > 0) {
    return Math.min(1, Math.max(0, weightedSum / totalTurns));
  }
  const average = reporting.reduce((sum, pool) => sum + pool.cacheHitRate, 0) / reporting.length;
  return Math.min(1, Math.max(0, average));
}

function formatInstanceBadgeText(input: {
  readonly supported: boolean;
  readonly poolState: SharedBackendPoolState | null;
  readonly activeThreadCount: number;
  readonly queuedThreadCount: number;
  readonly drainingThreadCount: number;
  readonly maxActiveThreads: number;
}): string {
  if (!input.supported) {
    return "Dedicated only";
  }
  if (input.poolState === "error") {
    return "Error";
  }
  if (input.poolState === "rotating") {
    return "Rotating";
  }
  if (
    input.poolState === "starting" &&
    input.activeThreadCount === 0 &&
    input.queuedThreadCount === 0
  ) {
    return "Starting";
  }
  if (input.activeThreadCount > 0 && input.queuedThreadCount > 0) {
    return `${input.activeThreadCount}/${input.maxActiveThreads} · ${input.queuedThreadCount} queued`;
  }
  if (input.activeThreadCount > 0) {
    return `${input.activeThreadCount}/${input.maxActiveThreads} active`;
  }
  if (input.queuedThreadCount > 0) {
    return `0/${input.maxActiveThreads} · ${input.queuedThreadCount} queued`;
  }
  if (input.poolState === "draining" || input.drainingThreadCount > 0) {
    return "Draining";
  }
  return "Idle";
}

/**
 * Aggregates live pool telemetry, multi-worktree counts, concurrency ceiling,
 * context usage, cache hit rate, and compact badge text for one provider
 * instance in a given environment.
 */
export function selectInstanceSharedBackendSummary(
  snapshot: SharedBackendStatusSnapshot | null | undefined,
  settings: SharedBackendSettingsLike | null | undefined,
  provider: SharedBackendProviderLike,
): InstanceSharedBackendSummary {
  const supported = isProviderSharedBackendSupported(provider);
  const sharedBackendActive = supported && isSharedBackendChatMode(settings);
  const instancePools =
    snapshot?.pools.filter((pool) => pool.instanceId === provider.instanceId) ?? [];
  const instanceThreads =
    snapshot?.threads.filter((thread) => thread.instanceId === provider.instanceId) ?? [];

  const maxActiveThreads =
    settings != null
      ? resolveSharedBackendConcurrency(settings, provider.instanceId)
      : (instancePools[0]?.maxActiveThreads ?? DEFAULT_SHARED_BACKEND_CONCURRENCY);

  const activeThreadIds = new Set<string>();
  const queuedThreadIds = new Set<string>();
  const drainingThreadIds = new Set<string>();
  const distinctActiveWorktrees = new Set<string>();
  const anchorCwds = new Set<string>();

  let completedTurns = 0;
  let reportedWorktreesSum = 0;
  let hasReportedWorktreeCount = false;
  let lastError: string | null = null;

  for (const pool of instancePools) {
    for (const id of pool.activeThreadIds) activeThreadIds.add(String(id));
    for (const id of pool.queuedThreadIds) queuedThreadIds.add(String(id));
    completedTurns += pool.completedTurns;
    if (pool.activeWorktreeCount !== undefined) {
      reportedWorktreesSum += pool.activeWorktreeCount;
      hasReportedWorktreeCount = true;
    }
    if (pool.anchorCwd && pool.anchorCwd.trim().length > 0) {
      anchorCwds.add(pool.anchorCwd.trim());
    }
    if (pool.lastError && (pool.state === "error" || lastError === null)) {
      lastError = pool.lastError;
    }
  }

  for (const thread of instanceThreads) {
    const id = String(thread.threadId);
    if (thread.phase === "active") {
      activeThreadIds.add(id);
    } else if (thread.phase === "queued") {
      queuedThreadIds.add(id);
    } else if (thread.phase === "draining") {
      drainingThreadIds.add(id);
    }
    if (thread.phase === "active" || thread.phase === "draining") {
      const directory = threadDirectoryKey(thread);
      if (directory !== null) {
        distinctActiveWorktrees.add(directory);
      }
    }
  }

  const activeThreadCount = activeThreadIds.size;
  const queuedThreadCount = queuedThreadIds.size;
  const drainingThreadCount = drainingThreadIds.size;
  const activeWorktreeCount = hasReportedWorktreeCount
    ? Math.max(reportedWorktreesSum, distinctActiveWorktrees.size)
    : distinctActiveWorktrees.size;
  const poolState = aggregatePoolState(instancePools, supported);
  const { contextTokens, contextLimitTokens, contextUsageRatio } =
    selectPeakContextUsage(instancePools);
  const cacheHitRate = aggregateCacheHitRate(instancePools);
  const modelSelection = supported
    ? resolveSharedBackendModelSelection(settings, [provider], provider.instanceId)
    : null;
  const badgeText = formatInstanceBadgeText({
    supported,
    poolState,
    activeThreadCount,
    queuedThreadCount,
    drainingThreadCount,
    maxActiveThreads,
  });

  return {
    instanceId: provider.instanceId,
    supported,
    sharedBackendActive,
    poolCount: instancePools.length,
    pools: instancePools,
    maxActiveThreads,
    activeThreadCount,
    queuedThreadCount,
    drainingThreadCount,
    completedTurns,
    activeWorktreeCount,
    anchorCwds: [...anchorCwds],
    poolState,
    contextTokens,
    contextLimitTokens,
    contextUsageRatio,
    cacheHitRate,
    modelSelection,
    lastError,
    badgeText,
  };
}

function isThreadModelPolicyEntry(
  entry: ModelAccessPolicy | ThreadModelPolicyEntry,
): entry is ThreadModelPolicyEntry {
  return "policy" in entry && "threadId" in entry;
}

function classifyPolicyConflict(
  policy: ModelAccessPolicy,
  sharedModelSelection: Pick<ModelSelection, "instanceId" | "model">,
): { readonly reason: SharedBackendPolicyConflictReason; readonly message: string } {
  if (policy.mode === "allow" && policy.models.length === 0) {
    return {
      reason: "empty-allowlist",
      message: `Thread model policy allows no models, which conflicts with Shared Backend model ${sharedModelSelection.model}.`,
    };
  }
  if (policy.mode === "allow") {
    return {
      reason: "not-in-allowlist",
      message: `Thread model policy does not allow Shared Backend model ${sharedModelSelection.model}.`,
    };
  }
  return {
    reason: "explicitly-blocked",
    message: `Thread model policy blocks Shared Backend model ${sharedModelSelection.model}.`,
  };
}

/**
 * Detects `ModelAccessPolicy` entries that disallow a provider instance's
 * configured Shared Backend model so Web, Desktop, and Mobile can surface
 * consistent conflict warnings across all thread surfaces.
 */
export function findSharedBackendPolicyConflicts(
  policies: SharedBackendPolicySource,
  sharedModelSelection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined,
): ReadonlyArray<SharedBackendPolicyConflict> {
  if (!policies || !sharedModelSelection) {
    return [];
  }

  const normalizedSelection = {
    instanceId: sharedModelSelection.instanceId,
    model: sharedModelSelection.model,
  };
  const conflicts: SharedBackendPolicyConflict[] = [];

  const inspect = (threadId: ThreadId | null, policy: ModelAccessPolicy) => {
    if (modelAccessPolicyAllows(policy, normalizedSelection)) {
      return;
    }
    const { reason, message } = classifyPolicyConflict(policy, normalizedSelection);
    conflicts.push({
      threadId,
      policy,
      sharedModelSelection: normalizedSelection,
      reason,
      message,
    });
  };

  if (Array.isArray(policies)) {
    for (const entry of policies) {
      if (isThreadModelPolicyEntry(entry)) {
        inspect(ThreadId.make(String(entry.threadId)), entry.policy);
      } else {
        inspect(null, entry);
      }
    }
    return conflicts;
  }

  for (const [threadId, policy] of Object.entries(policies)) {
    inspect(ThreadId.make(threadId), policy);
  }
  return conflicts;
}
