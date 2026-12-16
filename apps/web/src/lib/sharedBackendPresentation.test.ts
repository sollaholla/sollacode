import type {
  InstanceSharedBackendSummary,
  ThreadSharedBackendState,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  IsoDateTime,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  type SharedBackendPoolStatus,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatSharedBackendAggregateCounts,
  formatSharedBackendCacheHitRate,
  formatSharedBackendHeaderBadge,
  formatSharedBackendHeaderBadgeCompact,
  formatSharedBackendPoolError,
  formatSharedBackendSidebarQueueLabel,
  formatSharedBackendThreadQueueLabel,
  formatSharedBackendTriggerBadge,
  formatSharedBackendWorktreeCount,
  formatWorktreeLeafLabel,
  summarizeSharedBackendSnapshot,
} from "./sharedBackendPresentation";

const NOW = IsoDateTime.make("2026-12-15T12:00:00.000Z");

function makePool(
  id: string,
  instanceId: string,
  maxActiveThreads: number,
  active: number,
  queued = 0,
): SharedBackendPoolStatus {
  const instance = ProviderInstanceId.make(instanceId);
  return {
    poolId: SharedBackendPoolId.make(id),
    instanceId: instance,
    trustBoundaryKey: "default",
    modelSelection: { instanceId: instance, model: "m" },
    state: "active",
    maxActiveThreads,
    activeThreadIds: Array.from({ length: active }, (_, i) => ThreadId.make(`${id}-a${i}`)),
    queuedThreadIds: Array.from({ length: queued }, (_, i) => ThreadId.make(`${id}-q${i}`)),
    completedTurns: 0,
    contextTokens: null,
    contextLimitTokens: null,
    cacheHitRate: null,
    anchorCwd: "/Users/me/acme",
    startedAt: NOW,
    updatedAt: NOW,
    lastError: null,
  };
}

function snapshotOf(pools: ReadonlyArray<SharedBackendPoolStatus>): SharedBackendStatusSnapshot {
  return { chatMode: "shared-backend", updatedAt: NOW, pools: [...pools], threads: [] };
}

describe("sharedBackendPresentation", () => {
  it("never divides a cross-pool active sum by one pool's limit", () => {
    const summary = summarizeSharedBackendSnapshot(
      snapshotOf([makePool("p1", "antigravity", 4, 3), makePool("p2", "codex", 4, 3, 1)]),
    );
    expect(formatSharedBackendHeaderBadge(summary, 4)).toBe("Shared · 6 active · +1q");
    expect(formatSharedBackendAggregateCounts(summary)).toBe("6 active · 1 queued");

    const idle = summarizeSharedBackendSnapshot(
      snapshotOf([makePool("p1", "antigravity", 4, 0), makePool("p2", "codex", 4, 0)]),
    );
    expect(formatSharedBackendHeaderBadge(idle, 4)).toBe("Shared · 2 pools idle");
  });

  it("collapses multi-line pool errors so they can be clamped", () => {
    expect(
      formatSharedBackendPoolError("agy exited: boom\n    at Socket.connect (node:net:1:1)\n"),
    ).toBe("agy exited: boom at Socket.connect (node:net:1:1)");
    expect(formatSharedBackendPoolError(" \n ")).toBeNull();
    expect(formatSharedBackendPoolError(null)).toBeNull();
  });

  it("drops the Shared prefix and separators for the narrow phone header", () => {
    expect(formatSharedBackendHeaderBadgeCompact("Shared · 2/4 · +1q")).toBe("2/4 +1q");
    expect(formatSharedBackendHeaderBadgeCompact("Shared · 6 active · +1q")).toBe("6 active +1q");
    expect(formatSharedBackendHeaderBadgeCompact("Shared · Error")).toBe("Error");
    expect(formatSharedBackendHeaderBadgeCompact("Shared · 0/4")).toBe("0/4");
  });

  it("uses a single pool's own limit, including per-instance overrides", () => {
    // Override 8 with a global default of 4: the pool admits up to 8.
    const summary = summarizeSharedBackendSnapshot(
      snapshotOf([makePool("p1", "antigravity", 8, 6)]),
    );
    expect(formatSharedBackendHeaderBadge(summary, 4)).toBe("Shared · 6/8");
    expect(formatSharedBackendAggregateCounts(summary)).toBe("6/8 active");

    const idle = summarizeSharedBackendSnapshot(snapshotOf([makePool("p1", "antigravity", 8, 0)]));
    expect(formatSharedBackendHeaderBadge(idle, 4)).toBe("Shared · 0/8");
    expect(formatSharedBackendHeaderBadge(summarizeSharedBackendSnapshot(null), 4)).toBe(
      "Shared · 4 slots",
    );
  });

  it("aggregates active, queued, cache hit rate, and distinct worktrees across pools", () => {
    const snapshot: SharedBackendStatusSnapshot = {
      chatMode: "shared-backend",
      updatedAt: NOW,
      pools: [
        {
          poolId: SharedBackendPoolId.make("pool-agy-1"),
          instanceId: ProviderInstanceId.make("antigravity"),
          trustBoundaryKey: "default",
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          state: "active",
          maxActiveThreads: 4,
          activeThreadIds: [ThreadId.make("t1"), ThreadId.make("t2")],
          queuedThreadIds: [ThreadId.make("t3")],
          completedTurns: 10,
          contextTokens: 120_000,
          contextLimitTokens: 300_000,
          cacheHitRate: 0.85,
          anchorCwd: "/Users/me/acme",
          activeWorktreeCount: 2,
          startedAt: NOW,
          updatedAt: NOW,
          lastError: null,
        },
      ],
      threads: [
        {
          threadId: ThreadId.make("t1"),
          poolId: SharedBackendPoolId.make("pool-agy-1"),
          instanceId: ProviderInstanceId.make("antigravity"),
          phase: "active",
          queuePosition: null,
          queueDepth: 1,
          workingDirectory: "/Users/me/acme-wt-a",
          worktreePath: "/Users/me/acme-wt-a",
          branch: "feat/a",
        },
        {
          threadId: ThreadId.make("t2"),
          poolId: SharedBackendPoolId.make("pool-agy-1"),
          instanceId: ProviderInstanceId.make("antigravity"),
          phase: "active",
          queuePosition: null,
          queueDepth: 1,
          workingDirectory: "/Users/me/acme-wt-b",
          worktreePath: "/Users/me/acme-wt-b",
          branch: "feat/b",
        },
        {
          threadId: ThreadId.make("t3"),
          poolId: SharedBackendPoolId.make("pool-agy-1"),
          instanceId: ProviderInstanceId.make("antigravity"),
          phase: "queued",
          queuePosition: 1,
          queueDepth: 1,
          workingDirectory: "/Users/me/acme-wt-c",
          worktreePath: "/Users/me/acme-wt-c",
          branch: "feat/c",
        },
      ],
    };

    const summary = summarizeSharedBackendSnapshot(snapshot);
    expect(summary.activeThreads).toBe(2);
    expect(summary.queuedThreads).toBe(1);
    expect(summary.activeWorktreeCount).toBe(2);
    expect(summary.cacheHitRate).toBeCloseTo(0.85);
    expect(formatSharedBackendHeaderBadge(summary, 4)).toBe("Shared · 2/4 · +1q");
    expect(formatSharedBackendCacheHitRate(summary.cacheHitRate)).toBe("85%");
    expect(formatSharedBackendWorktreeCount(summary.activeWorktreeCount)).toBe("2 worktrees");
  });

  it("formats trigger badges for supporting and dedicated providers", () => {
    const baseSummary: InstanceSharedBackendSummary = {
      instanceId: ProviderInstanceId.make("antigravity"),
      supported: true,
      sharedBackendActive: true,
      poolCount: 1,
      pools: [],
      maxActiveThreads: 4,
      activeThreadCount: 2,
      queuedThreadCount: 0,
      drainingThreadCount: 0,
      completedTurns: 4,
      activeWorktreeCount: 1,
      anchorCwds: [],
      poolState: "active",
      contextTokens: 50_000,
      contextLimitTokens: 300_000,
      contextUsageRatio: 0.16,
      cacheHitRate: 0.72,
      modelSelection: null,
      lastError: null,
      badgeText: "2/4 active",
    };

    expect(formatSharedBackendTriggerBadge(baseSummary)).toBe("Shared · 2/4");
    expect(formatSharedBackendTriggerBadge({ ...baseSummary, queuedThreadCount: 2 })).toBe(
      "Shared · 2/4 · +2q",
    );
    expect(formatSharedBackendTriggerBadge({ ...baseSummary, supported: false })).toBe("Dedicated");
    expect(formatSharedBackendTriggerBadge({ ...baseSummary, poolState: "rotating" })).toBe(
      "Shared · Rotating",
    );
  });

  it("formats honest thread queue labels and worktree leaf labels", () => {
    const queued: ThreadSharedBackendState = {
      threadId: ThreadId.make("t-queued"),
      poolId: SharedBackendPoolId.make("pool-1"),
      instanceId: ProviderInstanceId.make("antigravity"),
      phase: "queued",
      queuePosition: 2,
      queueDepth: 3,
      poolState: "active",
      poolAnchorCwd: "/Users/me/acme",
      poolActiveWorktreeCount: 2,
      workingDirectory: "/Users/me/acme-wt-2",
      worktreePath: "/Users/me/acme-wt-2",
      branch: "feat/demo",
      statusLabel: "Queued #2 of 3 on Shared Backend",
    };

    expect(formatSharedBackendThreadQueueLabel(queued)).toBe("Queued #2 of 3 for Shared Backend");
    expect(formatSharedBackendSidebarQueueLabel(queued)).toBe("Queued #2");
    expect(formatWorktreeLeafLabel("/Users/me/worktrees/feat-demo/")).toBe("feat-demo");
  });
});
