import {
  DEFAULT_SERVER_SETTINGS,
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  ProviderDriverKind,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  type ServerProvider,
  type ServerSettings,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSharedBackendEnvironmentSettingsView,
  clampSharedBackendConcurrencyStep,
  formatCacheHitRateLabel,
  formatContextUsageLabel,
  formatSharedBackendPoolError,
  groupDedicatedProvidersByReason,
} from "./sharedBackendSettingsModel";

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly sharedBackend: boolean;
  readonly modelSlug: string;
  readonly modelName: string;
}): ServerProvider {
  return {
    driver: ProviderDriverKind.make(input.driver),
    instanceId: ProviderInstanceId.make(input.instanceId),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [
      {
        slug: input.modelSlug,
        name: input.modelName,
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    runtimeCapabilities: {
      taskStop: false,
      textGeneration: true,
      threadRollback: false,
      threadFork: false,
      modelSwitchRequiresNewThread: false,
      sharedBackend: input.sharedBackend,
    },
    slashCommands: [],
    skills: [],
  };
}

describe("mobile sharedBackendSettingsModel", () => {
  it("clamps backend concurrency steps strictly within 1..32", () => {
    expect(clampSharedBackendConcurrencyStep(1, -1)).toBe(MIN_SHARED_BACKEND_CONCURRENCY);
    expect(clampSharedBackendConcurrencyStep(4, 1)).toBe(5);
    expect(clampSharedBackendConcurrencyStep(32, 5)).toBe(MAX_SHARED_BACKEND_CONCURRENCY);
  });

  it("formats cache hit rate and compact context usage labels", () => {
    expect(formatCacheHitRateLabel(0.876)).toBe("88% cache hit");
    expect(formatCacheHitRateLabel(null)).toBeNull();
    expect(formatContextUsageLabel(120_400, 300_000)).toBe("120k / 300k ctx");
    expect(formatContextUsageLabel(1_200_000, 2_000_000)).toBe("1.2M / 2M ctx");
    expect(formatContextUsageLabel(null, 300_000)).toBeNull();
  });

  it("redacts hosts, IPs, and emails in pool errors and collapses stack dumps", () => {
    const raw =
      "agy exited: connect ECONNREFUSED 10.0.0.12:8443 via build-proxy.internal:3128\n" +
      "    at Socket.connect (net.js:1)\n  auth failed for work@example.com";
    const formatted = formatSharedBackendPoolError(raw);
    expect(formatted).not.toBeNull();
    expect(formatted).not.toContain("10.0.0.12");
    expect(formatted).not.toContain("build-proxy.internal");
    expect(formatted).not.toContain("work@example.com");
    expect(formatted).not.toContain("\n");
    expect(formatted).toContain("agy exited: connect ECONNREFUSED");
    expect(formatSharedBackendPoolError(null)).toBeNull();
    expect(formatSharedBackendPoolError("   \n ")).toBeNull();
  });

  it("aggregates supporting vs dedicated providers, multi-worktree telemetry, cache hit rate, and policy conflicts", () => {
    const agy = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      sharedBackend: true,
      modelSlug: "gemini-pro",
      modelName: "Gemini Pro",
    });
    const claude = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      sharedBackend: false,
      modelSlug: "claude-sonnet",
      modelName: "Claude Sonnet",
    });
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      chatMode: "shared-backend",
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        maxActiveThreads: 6,
      },
      threadModelPolicies: {
        "thread-restricted": {
          mode: "block",
          models: [{ instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-pro" }],
        },
      },
    };
    const snapshot: SharedBackendStatusSnapshot = {
      chatMode: "shared-backend",
      pools: [
        {
          poolId: SharedBackendPoolId.make("pool-1"),
          instanceId: ProviderInstanceId.make("antigravity"),
          trustBoundaryKey: "interactive:chat:full-access:default:proj-1",
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-pro",
          },
          state: "active",
          maxActiveThreads: 6,
          activeThreadIds: [ThreadId.make("t-1"), ThreadId.make("t-2")],
          queuedThreadIds: [ThreadId.make("t-3")],
          completedTurns: 10,
          contextTokens: 150_000,
          contextLimitTokens: 300_000,
          cacheHitRate: 0.91,
          anchorCwd: "/Users/me/acme",
          activeWorktreeCount: 2,
          startedAt: "2026-12-15T12:00:00.000Z",
          updatedAt: "2026-12-15T12:10:00.000Z",
          lastError: null,
        },
      ],
      threads: [],
      updatedAt: "2026-12-15T12:10:00.000Z",
    };

    const view = buildSharedBackendEnvironmentSettingsView({
      settings,
      providers: [agy, claude],
      snapshot,
    });

    expect(view.sharedBackendEnabled).toBe(true);
    expect(view.globalConcurrency).toBe(6);
    expect(view.supportingProviders).toHaveLength(1);
    expect(view.dedicatedProviders).toHaveLength(1);
    expect(view.totalActiveThreads).toBe(2);
    expect(view.totalQueuedThreads).toBe(1);
    expect(view.totalActiveWorktrees).toBe(2);
    expect(view.aggregateCacheHitRate).toBeCloseTo(0.91);
    expect(view.hasLivePools).toBe(true);
    expect(view.supportingProviders[0]?.policyConflicts).toHaveLength(1);
  });

  it("groups dedicated-only providers under the reason they stay dedicated", () => {
    const bridge = makeProvider({
      instanceId: "bridge-acme",
      driver: "mcpBridge",
      sharedBackend: false,
      modelSlug: "acme-default",
      modelName: "Acme Default",
    });
    const extension: ServerProvider = {
      ...bridge,
      runtimeCapabilities: {
        ...bridge.runtimeCapabilities!,
        sharedBackendUnsupportedReason: "extension-provider",
      },
    };
    const secondExtension: ServerProvider = {
      ...extension,
      instanceId: ProviderInstanceId.make("bridge-beta"),
    };
    const legacy = makeProvider({
      instanceId: "codex",
      driver: "codex",
      sharedBackend: false,
      modelSlug: "gpt-5",
      modelName: "GPT-5",
    });

    const groups = groupDedicatedProvidersByReason([extension, secondExtension, legacy]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.reason).toBe(
      "Extension providers run their own sessions, so their chats can't share a pool.",
    );
    // Two instances of one driver are named once.
    expect(groups[0]?.names).toHaveLength(1);
    expect(groups[1]?.reason).toBe(
      "Runs dedicated per-chat sessions even when Shared Backend mode is enabled.",
    );
  });
});
