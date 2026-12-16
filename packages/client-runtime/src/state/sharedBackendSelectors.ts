import {
  AGENTS_PROJECT_ID,
  DEFAULT_SHARED_BACKEND_CONCURRENCY,
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  ThreadId,
  type EnvironmentId,
  type ModelAccessPolicy,
  type ModelSelection,
  type OrchestrationThreadShell,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type SharedBackendConcurrency,
  type SharedBackendInstanceConfigPatch,
  type SharedBackendPoolId,
  type SharedBackendPoolState,
  type SharedBackendPoolStatus,
  type SharedBackendSettingsPatch,
  type SharedBackendStatusSnapshot,
  type SharedBackendThreadPhase,
  type SharedBackendThreadQueueState,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { modelAccessPolicyAllows } from "@t3tools/shared/modelAccessPolicy";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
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

// ── Staged (draft) Shared Backend provider settings ──────────────────────────

/**
 * One provider's staged Shared Backend edits. An omitted field is unchanged;
 * `modelSelection: null` returns to the provider default and
 * `maxActiveThreads: null` follows the global concurrency limit.
 */
export interface SharedBackendInstanceDraft {
  readonly modelSelection?: ModelSelection | null;
  readonly maxActiveThreads?: SharedBackendConcurrency | null;
}

/**
 * Unapplied per-provider edits. Held as overrides on top of saved settings, so a
 * write from another device is never clobbered: an override that now matches the
 * saved value simply stops counting as a change.
 */
export interface SharedBackendDraft {
  readonly instances: Readonly<Record<string, SharedBackendInstanceDraft>>;
}

export const EMPTY_SHARED_BACKEND_DRAFT: SharedBackendDraft = Object.freeze({
  instances: Object.freeze({}),
});

/** Merges `change` into `instanceId`'s staged edits. */
export function stageSharedBackendInstanceDraft(
  draft: SharedBackendDraft,
  instanceId: ProviderInstanceId,
  change: SharedBackendInstanceDraft,
): SharedBackendDraft {
  return {
    instances: {
      ...draft.instances,
      [instanceId]: { ...draft.instances[instanceId], ...change },
    },
  };
}

/** Drops one provider's staged edits, or returns `draft` when it has none. */
export function discardSharedBackendInstanceDraft(
  draft: SharedBackendDraft,
  instanceId: ProviderInstanceId,
): SharedBackendDraft {
  if (!Object.hasOwn(draft.instances, instanceId)) return draft;
  const { [instanceId]: _discarded, ...rest } = draft.instances;
  return { instances: rest };
}

/**
 * Stages "back to defaults" for every listed provider: the provider's default
 * model, written explicitly, and the global slot limit. Nothing is written
 * until the draft is applied.
 *
 * The model is never staged as `null`: the server reads a null shared model as
 * "each chat keeps its own model" and leaves the live pool alone, so the write
 * would not match a preview that promises the default model.
 */
export function stageSharedBackendDefaults(
  draft: SharedBackendDraft,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>,
  instanceIds: ReadonlyArray<ProviderInstanceId>,
): SharedBackendDraft {
  let next = draft;
  for (const instanceId of instanceIds) {
    const defaultModel = resolveSharedBackendModelSelection(null, providers, instanceId);
    next = stageSharedBackendInstanceDraft(next, instanceId, {
      ...(defaultModel !== null ? { modelSelection: defaultModel } : {}),
      maxActiveThreads: null,
    });
  }
  return next;
}

/** Returns `settings` with the draft overlaid, for controls that preview staged values. */
export function applySharedBackendDraft<S extends SharedBackendConfigSettingsLike>(
  settings: S,
  draft: SharedBackendDraft,
): S {
  const staged = Object.entries(draft.instances);
  if (staged.length === 0) return settings;
  const instances: Record<
    string,
    ServerSettings["sharedBackend"]["instances"][ProviderInstanceId]
  > = { ...settings.sharedBackend.instances };
  for (const [instanceId, change] of staged) {
    const existing = Object.hasOwn(settings.sharedBackend.instances, instanceId)
      ? settings.sharedBackend.instances[instanceId as ProviderInstanceId]
      : undefined;
    const modelSelection =
      change.modelSelection !== undefined
        ? change.modelSelection
        : (existing?.modelSelection ?? null);
    const maxActiveThreads =
      change.maxActiveThreads !== undefined ? change.maxActiveThreads : existing?.maxActiveThreads;
    instances[instanceId] = {
      modelSelection,
      ...(maxActiveThreads !== undefined ? { maxActiveThreads } : {}),
    };
  }
  return {
    ...settings,
    sharedBackend: {
      ...settings.sharedBackend,
      instances: instances as ServerSettings["sharedBackend"]["instances"],
    },
  };
}

/** Order-insensitive identity of a model selection (model plus option values). */
function sharedModelSelectionKey(selection: ModelSelection | null): string {
  if (selection === null) return "";
  const options = [...(selection.options ?? [])]
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .map((option) => `${option.id}=${String(option.value)}`)
    .join("&");
  return `${selection.instanceId}\u0000${selection.model}\u0000${options}`;
}

function instanceSlotOverride(
  settings: SharedBackendConfigSettingsLike,
  instanceId: ProviderInstanceId,
): SharedBackendConcurrency | null {
  const value = Object.hasOwn(settings.sharedBackend.instances, instanceId)
    ? settings.sharedBackend.instances[instanceId]?.maxActiveThreads
    : undefined;
  return typeof value === "number" && Number.isFinite(value)
    ? clampSharedBackendConcurrency(value)
    : null;
}

/** What one provider's staged edits would change once applied. */
export interface SharedBackendInstanceDraftChange {
  readonly instanceId: ProviderInstanceId;
  readonly modelChanged: boolean;
  readonly slotsChanged: boolean;
  /** Effective shared model after applying (provider default when reset). */
  readonly nextModelSelection: ModelSelection | null;
  /** Effective slot limit after applying. */
  readonly nextMaxActiveThreads: SharedBackendConcurrency;
  /** Slot override after applying; `null` follows the global limit. */
  readonly nextSlotOverride: SharedBackendConcurrency | null;
}

/**
 * Lists the providers whose effective shared model or slot override the draft
 * would change, compared against the saved settings. Providers whose staged
 * values already match are left out, so "dirty" always means a real change.
 */
export function selectSharedBackendDraftChanges(
  settings: SharedBackendConfigSettingsLike,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>,
  draft: SharedBackendDraft,
): ReadonlyArray<SharedBackendInstanceDraftChange> {
  const instanceIds = Object.keys(draft.instances) as ProviderInstanceId[];
  if (instanceIds.length === 0) return [];
  const staged = applySharedBackendDraft(settings, draft);
  const changes: SharedBackendInstanceDraftChange[] = [];
  for (const instanceId of instanceIds) {
    const savedModel = resolveSharedBackendModelSelection(settings, providers, instanceId);
    const nextModel = resolveSharedBackendModelSelection(staged, providers, instanceId);
    const nextSlotOverride = instanceSlotOverride(staged, instanceId);
    const modelChanged = sharedModelSelectionKey(savedModel) !== sharedModelSelectionKey(nextModel);
    const slotsChanged = instanceSlotOverride(settings, instanceId) !== nextSlotOverride;
    if (!modelChanged && !slotsChanged) continue;
    changes.push({
      instanceId,
      modelChanged,
      slotsChanged,
      nextModelSelection: nextModel,
      nextMaxActiveThreads: resolveSharedBackendConcurrency(staged, instanceId),
      nextSlotOverride,
    });
  }
  return changes;
}

/**
 * Builds the single settings patch that applies every staged change, or `null`
 * when nothing differs from the saved settings.
 */
export function buildSharedBackendDraftPatch(
  settings: SharedBackendConfigSettingsLike,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>,
  draft: SharedBackendDraft,
): SharedBackendSettingsPatch | null {
  const changes = selectSharedBackendDraftChanges(settings, providers, draft);
  if (changes.length === 0) return null;
  const instances: Record<ProviderInstanceId, SharedBackendInstanceConfigPatch> = {};
  for (const change of changes) {
    const staged = draft.instances[change.instanceId];
    instances[change.instanceId] = {
      ...(change.modelChanged ? { modelSelection: staged?.modelSelection ?? null } : {}),
      ...(change.slotsChanged ? { maxActiveThreads: change.nextSlotOverride } : {}),
    };
  }
  return { instances };
}

/**
 * Short label for a shared model, such as "Gemini 4 Neon · High": the model's
 * display name plus its primary select option (usually effort).
 */
export function formatSharedBackendModelLabel(
  provider: Pick<ServerProvider, "models"> | null | undefined,
  selection: ModelSelection | null,
): string {
  if (selection === null) return "the provider default";
  const model = provider?.models.find((entry) => entry.slug === selection.model);
  const name = model?.name ?? selection.model;
  if (!model?.capabilities) return name;
  const primary = getProviderOptionDescriptors({
    caps: model.capabilities,
    selections: selection.options,
  }).find((descriptor) => descriptor.type === "select");
  const optionLabel = primary ? getProviderOptionCurrentLabel(primary) : undefined;
  return optionLabel ? `${name} · ${optionLabel}` : name;
}

// ── Chats affected by a Shared Backend change ────────────────────────────────

/** Rows rendered inline before "Show all"; the full list pages in a dialog. */
export const SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT = 10;
/** Rows per page in the "Show all" list. */
export const SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE = 50;

/** Shown beside every preview: what the list can and cannot know ahead of a turn. */
export const SHARED_BACKEND_AFFECTED_CHATS_SCOPE_NOTE =
  "Lists open chats on this provider that run on the shared pool. A turn with attachments or a slash command still runs on its own session.";

export type SharedBackendAffectedChatState = "working" | "queued" | "idle";

export interface SharedBackendAffectedChat {
  readonly threadId: ThreadId;
  /** Chat title with any email, address or home path hidden, safe to render as plain text. */
  readonly title: string;
  readonly state: SharedBackendAffectedChatState;
}

export interface SharedBackendAffectedChats {
  readonly total: number;
  readonly workingCount: number;
  readonly queuedCount: number;
  readonly idleCount: number;
  /** Working first, then queued, then most recently updated. Render a bounded slice. */
  readonly chats: ReadonlyArray<SharedBackendAffectedChat>;
}

export const EMPTY_SHARED_BACKEND_AFFECTED_CHATS: SharedBackendAffectedChats = Object.freeze({
  total: 0,
  workingCount: 0,
  queuedCount: 0,
  idleCount: 0,
  chats: Object.freeze([]),
});

export type SharedBackendAffectedThreadLike = Pick<
  OrchestrationThreadShell,
  | "id"
  | "projectId"
  | "isSideChat"
  | "title"
  | "modelSelection"
  | "runtimeMode"
  | "archivedAt"
  | "session"
  | "updatedAt"
> & { readonly environmentId?: EnvironmentId };

/**
 * Whether a change to `provider`'s pool reaches this chat ahead of a turn: the
 * chat pools there ({@link isSharedBackendPoolThread}, the server's own kind and
 * access-mode rules) and its model restrictions allow the shared model.
 */
export function isChatSharedBackendCandidate(
  thread: Pick<SharedBackendAffectedThreadLike, "id" | "projectId" | "isSideChat" | "runtimeMode">,
  provider: Pick<ServerProvider, "runtimeCapabilities"> | null | undefined,
  restriction?: {
    readonly threadModelPolicies: Readonly<Record<string, ModelAccessPolicy>> | null | undefined;
    readonly modelSelection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined;
  },
): boolean {
  if (!isSharedBackendPoolThread(thread, provider)) return false;
  const policy = restriction?.threadModelPolicies?.[String(thread.id)];
  const selection = restriction?.modelSelection;
  return !(policy && selection && !modelAccessPolicyAllows(policy, selection));
}

/** Home-directory paths (`/Users/<name>/…`, `/home/<name>/…`, `C:\\Users\\<name>\\…`). */
const HOME_PATH_PATTERN = /(?:\/(?:Users|home)\/|\b[A-Za-z]:\\Users\\)[^\s"'`]+/g;

/** A chat title safe to show as plain text: no email, address, or home path. */
function displaySafeChatTitle(title: string): string {
  return redactSensitiveTextInline(title).replace(HOME_PATH_PATTERN, "[path hidden]");
}

const AFFECTED_STATE_ORDER: Readonly<Record<SharedBackendAffectedChatState, number>> = {
  working: 0,
  queued: 1,
  idle: 2,
};

/**
 * Selects the open chats a change to one provider's Shared Backend pool
 * reaches: chats on that provider that may use the pool (see
 * {@link isChatSharedBackendCandidate}), plus any chat the live snapshot places
 * on it. Returns nothing in Standard mode or for a provider that only runs
 * dedicated sessions, because its pool serves no chat.
 */
export function selectSharedBackendAffectedChats(input: {
  readonly threads: ReadonlyArray<SharedBackendAffectedThreadLike>;
  readonly snapshot: SharedBackendStatusSnapshot | null | undefined;
  readonly settings:
    | (SharedBackendChatModeSettingsLike & Partial<Pick<ServerSettings, "threadModelPolicies">>)
    | null
    | undefined;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "runtimeCapabilities">>;
  readonly instanceId: ProviderInstanceId;
  /**
   * Shared model the change leads to. Chats whose model restrictions block it
   * fall back to their own session, so they are left out.
   */
  readonly modelSelection?: Pick<ModelSelection, "instanceId" | "model"> | null | undefined;
  /** When set, threads scoped to another environment are skipped. */
  readonly environmentId?: EnvironmentId | null | undefined;
}): SharedBackendAffectedChats {
  if (!isSharedBackendChatMode(input.settings)) return EMPTY_SHARED_BACKEND_AFFECTED_CHATS;
  const provider = input.providers.find((entry) => entry.instanceId === input.instanceId);
  if (!isProviderSharedBackendSupported(provider)) return EMPTY_SHARED_BACKEND_AFFECTED_CHATS;
  const instanceId: string = input.instanceId;
  const restriction = {
    threadModelPolicies: input.settings?.threadModelPolicies,
    modelSelection: input.modelSelection,
  };

  const livePhase = new Map<string, SharedBackendThreadPhase>();
  for (const pool of input.snapshot?.pools ?? []) {
    if (pool.instanceId !== instanceId) continue;
    for (const id of pool.activeThreadIds) livePhase.set(String(id), "active");
    for (const id of pool.queuedThreadIds) {
      if (!livePhase.has(String(id))) livePhase.set(String(id), "queued");
    }
  }
  for (const thread of input.snapshot?.threads ?? []) {
    if (thread.instanceId === instanceId) livePhase.set(String(thread.threadId), thread.phase);
  }

  const rows: Array<SharedBackendAffectedChat & { readonly updatedAt: string }> = [];
  let workingCount = 0;
  let queuedCount = 0;
  for (const thread of input.threads) {
    if (thread.archivedAt !== null) continue;
    if (
      input.environmentId != null &&
      thread.environmentId !== undefined &&
      thread.environmentId !== input.environmentId
    ) {
      continue;
    }
    // The live pool is authoritative; otherwise go by the chat's provider and rules.
    const phase = livePhase.get(String(thread.id));
    if (
      phase === undefined &&
      (thread.modelSelection.instanceId !== instanceId ||
        !isChatSharedBackendCandidate(thread, provider, restriction))
    ) {
      continue;
    }
    const state: SharedBackendAffectedChatState =
      phase === "active" || phase === "draining" || (thread.session?.activeTurnId ?? null) !== null
        ? "working"
        : phase === "queued"
          ? "queued"
          : "idle";
    if (state === "working") workingCount += 1;
    else if (state === "queued") queuedCount += 1;
    rows.push({
      threadId: thread.id,
      title: displaySafeChatTitle(thread.title),
      state,
      updatedAt: thread.updatedAt,
    });
  }
  if (rows.length === 0) return EMPTY_SHARED_BACKEND_AFFECTED_CHATS;

  rows.sort(
    (left, right) =>
      AFFECTED_STATE_ORDER[left.state] - AFFECTED_STATE_ORDER[right.state] ||
      (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0) ||
      left.title.localeCompare(right.title),
  );
  return {
    total: rows.length,
    workingCount,
    queuedCount,
    idleCount: rows.length - workingCount - queuedCount,
    chats: rows.map(({ threadId, title, state }) => ({ threadId, title, state })),
  };
}

/** One page of an affected-chats list. `page` is clamped into range. */
export function pageSharedBackendAffectedChats(
  chats: ReadonlyArray<SharedBackendAffectedChat>,
  page: number,
  pageSize: number = SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE,
): {
  readonly chats: ReadonlyArray<SharedBackendAffectedChat>;
  readonly page: number;
  readonly pageCount: number;
  /** 1-based index of the first row on the page, `0` when empty. */
  readonly firstIndex: number;
  readonly lastIndex: number;
} {
  const size = Math.max(1, Math.trunc(pageSize));
  const pageCount = Math.max(1, Math.ceil(chats.length / size));
  const clamped = Math.min(pageCount - 1, Math.max(0, Math.trunc(page)));
  const start = clamped * size;
  const slice = chats.slice(start, start + size);
  return {
    chats: slice,
    page: clamped,
    pageCount,
    firstIndex: slice.length > 0 ? start + 1 : 0,
    lastIndex: start + slice.length,
  };
}

/** Kind of change a preview describes. */
export type SharedBackendChangeKind =
  | { readonly kind: "model"; readonly targetLabel: string; readonly slots?: number | null }
  | { readonly kind: "slots"; readonly slots: number }
  | { readonly kind: "rotate" }
  | { readonly kind: "stop" };

function pluralChats(count: number): string {
  return `${count} ${count === 1 ? "chat" : "chats"}`;
}

/**
 * Plain-language headline and consequence for a pending Shared Backend change,
 * shared by web and mobile so both say the same thing about working chats.
 */
export function describeSharedBackendAffectedChats(
  affected: Pick<SharedBackendAffectedChats, "total" | "workingCount" | "queuedCount">,
  change: SharedBackendChangeKind,
): { readonly headline: string; readonly detail: string | null } {
  const { total, workingCount, queuedCount } = affected;
  const working =
    workingCount > 0
      ? `${pluralChats(workingCount)} mid-turn ${workingCount === 1 ? "finishes its" : "finish their"} current turn first`
      : null;
  switch (change.kind) {
    case "model": {
      const slotNote =
        change.slots != null
          ? ` The pool also changes to ${change.slots} ${change.slots === 1 ? "slot" : "slots"}.`
          : "";
      if (total === 0) {
        return {
          headline: `No open chats use this pool. New chats will use ${change.targetLabel}.`,
          detail: slotNote.trim() || null,
        };
      }
      return {
        headline: `${pluralChats(total)} will switch to ${change.targetLabel}`,
        detail: `${working ? `${working}; idle chats` : "Idle chats"} switch on their next turn.${queuedCount > 0 ? ` ${pluralChats(queuedCount)} queued will start on the new model.` : ""}${slotNote}`,
      };
    }
    case "slots":
      return {
        headline:
          total === 0
            ? `No open chats use this pool. It will run up to ${change.slots} ${change.slots === 1 ? "turn" : "turns"} at once.`
            : `${pluralChats(total)} will share ${change.slots} ${change.slots === 1 ? "slot" : "slots"}`,
        detail:
          "No chat changes model. More slots start queued turns now; fewer slots let working turns finish, then queue the rest.",
      };
    case "rotate":
      return {
        headline:
          total === 0
            ? "No open chats use this pool."
            : `${pluralChats(total)} will move to a fresh session`,
        detail: `${working ? `${working} on the current session` : "No turn is running"}; queued and new turns start on the fresh session, which begins without the warm prompt cache.`,
      };
    case "stop":
      return {
        headline:
          total === 0
            ? "No open chats use this pool."
            : `${pluralChats(total)} will lose this warm pool`,
        detail: `${working ? `${working}, then the pool stops` : "The pool stops now"}. Queued and later turns start a new pool.`,
      };
  }
}

/** The preview as one sentence pair, for compact confirmations (in-app chooser, mobile alert). */
export function formatSharedBackendAffectedChatsMessage(
  affected: Pick<SharedBackendAffectedChats, "total" | "workingCount" | "queuedCount">,
  change: SharedBackendChangeKind,
): string {
  const { headline, detail } = describeSharedBackendAffectedChats(affected, change);
  const lead = /[.?!]$/.test(headline) ? headline : `${headline}.`;
  return detail ? `${lead} ${detail}` : lead;
}
