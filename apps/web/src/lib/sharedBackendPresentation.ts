import type {
  InstanceSharedBackendSummary,
  ThreadSharedBackendState,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { SharedBackendPoolStatus, SharedBackendStatusSnapshot } from "@t3tools/contracts";

export interface SharedBackendAggregateSummary {
  readonly poolCount: number;
  readonly activeThreads: number;
  readonly queuedThreads: number;
  readonly drainingThreads: number;
  readonly activeWorktreeCount: number;
  readonly cacheHitRate: number | null;
  readonly hasError: boolean;
  readonly isRotating: boolean;
  readonly isDraining: boolean;
  readonly pools: ReadonlyArray<SharedBackendPoolStatus>;
}

/**
 * Aggregates live pool telemetry across all pools in an environment snapshot,
 * including distinct active worktrees/directories across multi-worktree pools.
 */
export function summarizeSharedBackendSnapshot(
  snapshot: SharedBackendStatusSnapshot | null | undefined,
): SharedBackendAggregateSummary {
  if (!snapshot || snapshot.pools.length === 0) {
    const queued = snapshot?.threads.filter((entry) => entry.phase === "queued").length ?? 0;
    return {
      poolCount: 0,
      activeThreads: 0,
      queuedThreads: queued,
      drainingThreads: 0,
      activeWorktreeCount: 0,
      cacheHitRate: null,
      hasError: false,
      isRotating: false,
      isDraining: false,
      pools: [],
    };
  }

  const activeThreadIds = new Set<string>();
  const queuedThreadIds = new Set<string>();
  const drainingThreadIds = new Set<string>();
  const distinctDirectories = new Set<string>();

  let reportedWorktreeSum = 0;
  let hasReportedWorktreeCount = false;
  let weightedCacheSum = 0;
  let weightedTurns = 0;
  let unweightedCacheSum = 0;
  let cacheReportingPools = 0;
  let hasError = false;
  let isRotating = false;
  let isDraining = false;

  for (const pool of snapshot.pools) {
    for (const id of pool.activeThreadIds) activeThreadIds.add(String(id));
    for (const id of pool.queuedThreadIds) queuedThreadIds.add(String(id));
    if (pool.state === "error") hasError = true;
    if (pool.state === "rotating") isRotating = true;
    if (pool.state === "draining") isDraining = true;
    if (pool.activeWorktreeCount !== undefined) {
      reportedWorktreeSum += pool.activeWorktreeCount;
      hasReportedWorktreeCount = true;
    }
    if (pool.cacheHitRate !== null) {
      cacheReportingPools += 1;
      unweightedCacheSum += pool.cacheHitRate;
      if (pool.completedTurns > 0) {
        weightedCacheSum += pool.cacheHitRate * pool.completedTurns;
        weightedTurns += pool.completedTurns;
      }
    }
  }

  for (const thread of snapshot.threads) {
    const id = String(thread.threadId);
    if (thread.phase === "active") activeThreadIds.add(id);
    else if (thread.phase === "queued") queuedThreadIds.add(id);
    else if (thread.phase === "draining") drainingThreadIds.add(id);

    if (thread.phase === "active" || thread.phase === "draining") {
      const dir = thread.worktreePath ?? thread.workingDirectory ?? null;
      if (dir && dir.trim().length > 0) {
        distinctDirectories.add(dir.trim());
      }
    }
  }

  const cacheHitRate =
    weightedTurns > 0
      ? Math.min(1, Math.max(0, weightedCacheSum / weightedTurns))
      : cacheReportingPools > 0
        ? Math.min(1, Math.max(0, unweightedCacheSum / cacheReportingPools))
        : null;

  return {
    poolCount: snapshot.pools.length,
    activeThreads: activeThreadIds.size,
    queuedThreads: queuedThreadIds.size,
    drainingThreads: drainingThreadIds.size,
    activeWorktreeCount: hasReportedWorktreeCount
      ? Math.max(reportedWorktreeSum, distinctDirectories.size)
      : distinctDirectories.size,
    cacheHitRate,
    hasError,
    isRotating,
    isDraining,
    pools: snapshot.pools,
  };
}

/** Compact badge rendered on the chat composer model trigger in Shared Backend mode. */
export function formatSharedBackendTriggerBadge(summary: InstanceSharedBackendSummary): string {
  if (!summary.supported) {
    return "Dedicated";
  }
  if (summary.poolState === "error") {
    return "Shared · Error";
  }
  if (summary.poolState === "rotating") {
    return "Shared · Rotating";
  }
  if (summary.activeThreadCount > 0 && summary.queuedThreadCount > 0) {
    return `Shared · ${summary.activeThreadCount}/${summary.maxActiveThreads} · +${summary.queuedThreadCount}q`;
  }
  if (summary.activeThreadCount > 0) {
    return `Shared · ${summary.activeThreadCount}/${summary.maxActiveThreads}`;
  }
  if (summary.queuedThreadCount > 0) {
    return `Shared · 0/${summary.maxActiveThreads} · +${summary.queuedThreadCount}q`;
  }
  if (summary.poolState === "draining" || summary.drainingThreadCount > 0) {
    return "Shared · Draining";
  }
  if (summary.poolState === "starting") {
    return "Shared · Starting";
  }
  return `Shared · 0/${summary.maxActiveThreads}`;
}

/**
 * Active/queued counts across every pool, without a denominator. Each pool
 * enforces its own `maxActiveThreads`, so a cross-pool sum over one limit
 * would be meaningless (two pools × 3 active is not "6/4").
 */
export function formatSharedBackendAggregateCounts(summary: SharedBackendAggregateSummary): string {
  const pool = summary.pools.length === 1 ? summary.pools[0] : undefined;
  const active = pool
    ? `${pool.activeThreadIds.length}/${pool.maxActiveThreads} active`
    : `${summary.activeThreads} active`;
  return summary.queuedThreads > 0 ? `${active} · ${summary.queuedThreads} queued` : active;
}

/**
 * Compact label for the Chat Header quick pool popover trigger. A single pool
 * shows its own `active/max`; several pools show plain counts.
 * `defaultMaxActiveThreads` is only used before any pool has started.
 */
/**
 * Pool `lastError` text comes straight from provider stderr, ACP error detail
 * or `Cause.pretty` stack dumps. Collapse it to one flowing line so callers can
 * clamp it; redaction of hosts, IPs and emails stays with `RedactedInlineText`.
 */
export function formatSharedBackendPoolError(lastError: string | null | undefined): string | null {
  if (!lastError) return null;
  const collapsed = lastError.replace(/\s+/gu, " ").trim();
  return collapsed.length > 0 ? collapsed : null;
}

/**
 * Narrow-header form of {@link formatSharedBackendHeaderBadge}: the pool icon
 * already says "Shared", so phones show only the counts (`2/4 +1q`, `Error`).
 */
export function formatSharedBackendHeaderBadgeCompact(fullBadge: string): string {
  return fullBadge.replace(/^Shared · /u, "").replaceAll(" · ", " ");
}

export function formatSharedBackendHeaderBadge(
  summary: SharedBackendAggregateSummary,
  defaultMaxActiveThreads: number,
): string {
  if (summary.hasError) {
    return "Shared · Error";
  }
  if (summary.isRotating) {
    return "Shared · Rotating";
  }
  const pool = summary.pools.length === 1 ? summary.pools[0] : undefined;
  const active = pool
    ? `${pool.activeThreadIds.length}/${pool.maxActiveThreads}`
    : `${summary.activeThreads} active`;
  if (summary.queuedThreads > 0) {
    return `Shared · ${active} · +${summary.queuedThreads}q`;
  }
  if (summary.activeThreads > 0) {
    return `Shared · ${active}`;
  }
  if (summary.isDraining || summary.drainingThreads > 0) {
    return "Shared · Draining";
  }
  if (pool) {
    return `Shared · 0/${pool.maxActiveThreads}`;
  }
  return summary.pools.length > 1
    ? `Shared · ${summary.pools.length} pools idle`
    : `Shared · ${defaultMaxActiveThreads} slots`;
}

/** Formats a `[0, 1]` cache hit rate as a whole percentage (e.g. `"84%"`). */
export function formatSharedBackendCacheHitRate(rate: number | null | undefined): string | null {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return null;
  }
  return `${Math.round(Math.min(1, Math.max(0, rate)) * 100)}%`;
}

/** Human-readable multi-worktree indicator for pool popovers and settings. */
export function formatSharedBackendWorktreeCount(count: number | null | undefined): string | null {
  if (count === null || count === undefined || count <= 0) {
    return null;
  }
  return count === 1 ? "1 worktree" : `${count} worktrees`;
}

/**
 * Honest queue status label for ComposerStatusRail and MessagesTimeline when a
 * thread is waiting for a Shared Backend concurrency slot.
 */
export function formatSharedBackendThreadQueueLabel(state: ThreadSharedBackendState): string {
  if (state.phase === "queued") {
    if (state.queuePosition !== null && state.queueDepth > 0) {
      return `Queued #${state.queuePosition} of ${state.queueDepth} for Shared Backend`;
    }
    if (state.queuePosition !== null) {
      return `Queued #${state.queuePosition} for Shared Backend`;
    }
    return "Queued for Shared Backend";
  }
  return state.statusLabel;
}

/** Compact sidebar status pill label for a queued thread. */
export function formatSharedBackendSidebarQueueLabel(state: ThreadSharedBackendState): string {
  if (state.queuePosition !== null) {
    return `Queued #${state.queuePosition}`;
  }
  return "Queued";
}

/** Formats the basename of a worktree or directory path cleanly without leaking full host paths unnecessarily. */
export function formatWorktreeLeafLabel(path: string | null | undefined): string | null {
  if (!path) return null;
  const normalized = path.replace(/[\\/]+$/u, "");
  if (!normalized) return null;
  const parts = normalized.split(/[\\/]/u);
  return parts[parts.length - 1] || normalized;
}
