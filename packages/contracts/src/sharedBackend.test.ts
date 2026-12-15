import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ChatMode,
  DEFAULT_CHAT_MODE,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SHARED_BACKEND_CONCURRENCY,
  DEFAULT_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS,
  MAX_SHARED_BACKEND_CONCURRENCY,
  MAX_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS,
  MIN_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS,
  ProjectId,
  ProviderInstanceId,
  ServerProviderRuntimeCapabilities,
  ServerSettings,
  ServerSettingsPatch,
  SharedBackendConcurrency,
  SharedBackendContextRotationTokens,
  SharedBackendPoolId,
  SharedBackendPoolStatus,
  SharedBackendRotatePoolInput,
  SharedBackendSetConcurrencyInput,
  SharedBackendSettings,
  SharedBackendStatusSnapshot,
  SharedBackendStopPoolInput,
  SharedBackendThreadQueueState,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "./index.ts";

const decodeChatMode = Schema.decodeUnknownSync(ChatMode);
const decodeConcurrency = Schema.decodeUnknownSync(SharedBackendConcurrency);
const decodeContextRotationTokens = Schema.decodeUnknownSync(SharedBackendContextRotationTokens);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeSharedBackendSettings = Schema.decodeUnknownSync(SharedBackendSettings);
const decodePoolStatus = Schema.decodeUnknownSync(SharedBackendPoolStatus);
const decodeThreadQueueState = Schema.decodeUnknownSync(SharedBackendThreadQueueState);
const decodeSnapshot = Schema.decodeUnknownSync(SharedBackendStatusSnapshot);
const decodeSetConcurrencyInput = Schema.decodeUnknownSync(SharedBackendSetConcurrencyInput);
const decodeRotatePoolInput = Schema.decodeUnknownSync(SharedBackendRotatePoolInput);
const decodeStopPoolInput = Schema.decodeUnknownSync(SharedBackendStopPoolInput);
const decodeRuntimeCapabilities = Schema.decodeUnknownSync(ServerProviderRuntimeCapabilities);

describe("Shared Backend contracts", () => {
  it("defaults legacy ServerSettings without chatMode or sharedBackend safely", () => {
    const legacy = decodeServerSettings({});
    expect(legacy.chatMode).toBe("standard");
    expect(legacy.chatMode).toBe(DEFAULT_CHAT_MODE);
    expect(legacy.sharedBackend).toEqual({
      maxActiveThreads: 4,
      contextRotationTokens: 300_000,
      defaultInstanceId: null,
      instances: {},
    });
    expect(DEFAULT_SERVER_SETTINGS.chatMode).toBe("standard");
    expect(DEFAULT_SERVER_SETTINGS.sharedBackend.maxActiveThreads).toBe(
      DEFAULT_SHARED_BACKEND_CONCURRENCY,
    );
    expect(DEFAULT_SERVER_SETTINGS.sharedBackend.contextRotationTokens).toBe(
      DEFAULT_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS,
    );
  });

  it("validates ChatMode, concurrency bounds, and context rotation bounds", () => {
    expect(decodeChatMode("standard")).toBe("standard");
    expect(decodeChatMode("shared-backend")).toBe("shared-backend");
    expect(() => decodeChatMode("vibe-only")).toThrow();

    expect(decodeConcurrency(MIN_SHARED_BACKEND_CONCURRENCY)).toBe(1);
    expect(decodeConcurrency(MAX_SHARED_BACKEND_CONCURRENCY)).toBe(32);
    expect(() => decodeConcurrency(0)).toThrow();
    expect(() => decodeConcurrency(33)).toThrow();
    expect(() => decodeConcurrency(4.5)).toThrow();

    expect(decodeContextRotationTokens(MIN_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS)).toBe(50_000);
    expect(decodeContextRotationTokens(MAX_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS)).toBe(1_000_000);
    expect(() => decodeContextRotationTokens(49_999)).toThrow();
    expect(() => decodeContextRotationTokens(1_000_001)).toThrow();
  });

  it("decodes driver-agnostic SharedBackendSettings and ServerSettingsPatch", () => {
    const settings = decodeSharedBackendSettings({
      maxActiveThreads: 6,
      contextRotationTokens: 250_000,
      defaultInstanceId: "antigravity",
      instances: {
        antigravity: {
          modelSelection: {
            instanceId: "antigravity",
            model: "gemini-4-neon",
            options: [{ id: "effort", value: "medium" }],
          },
          maxActiveThreads: 8,
        },
        custom_provider: {
          maxActiveThreads: null,
        },
      },
    });
    expect(settings.maxActiveThreads).toBe(6);
    expect(settings.defaultInstanceId).toBe(ProviderInstanceId.make("antigravity"));
    expect(settings.instances[ProviderInstanceId.make("antigravity")]).toEqual({
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "medium" }],
      },
      maxActiveThreads: 8,
    });
    expect(settings.instances[ProviderInstanceId.make("custom_provider")]).toEqual({
      modelSelection: null,
      maxActiveThreads: null,
    });

    const patch = decodeServerSettingsPatch({
      chatMode: "shared-backend",
      sharedBackend: {
        maxActiveThreads: 12,
        instances: {
          antigravity: { maxActiveThreads: null },
          removed_instance: null,
        },
      },
    });
    expect(patch.chatMode).toBe("shared-backend");
    expect(patch.sharedBackend?.maxActiveThreads).toBe(12);
    expect(
      patch.sharedBackend?.instances?.[ProviderInstanceId.make("removed_instance")],
    ).toBeNull();
  });

  it("represents one multi-worktree shared pool across distinct thread directories and extensible app-wide scope", () => {
    const pool = decodePoolStatus({
      poolId: "pool-antigravity-acme-1",
      instanceId: "antigravity",
      trustBoundaryKey: "workspace:/Users/me/acme:full-access",
      modelSelection: {
        instanceId: "antigravity",
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "medium" }],
      },
      state: "active",
      maxActiveThreads: 6,
      activeThreadIds: ["thread-1", "thread-2"],
      queuedThreadIds: ["thread-3"],
      completedTurns: 14,
      contextTokens: 88_504,
      contextLimitTokens: 1_048_576,
      cacheHitRate: 0.861,
      anchorCwd: "/Users/me/acme",
      activeWorktreeCount: 3,
      scope: {
        lane: "interactive",
        surface: "chat",
        runtimeMode: "full-access",
        projectId: "proj-acme",
      },
      startedAt: "2026-12-15T12:00:00.000Z",
      updatedAt: "2026-12-15T12:05:00.000Z",
      lastError: null,
    });
    expect(pool.poolId).toBe(SharedBackendPoolId.make("pool-antigravity-acme-1"));
    expect(pool.anchorCwd).toBe("/Users/me/acme");
    expect(pool.activeWorktreeCount).toBe(3);
    expect(pool.scope).toEqual({
      lane: "interactive",
      surface: "chat",
      runtimeMode: "full-access",
      projectId: ProjectId.make("proj-acme"),
    });

    const queuedThread = decodeThreadQueueState({
      threadId: "thread-3",
      poolId: "pool-antigravity-acme-1",
      instanceId: "antigravity",
      phase: "queued",
      queuePosition: 1,
      queueDepth: 1,
      workingDirectory: "/Users/me/.worktrees/acme/feature-alpha",
      worktreePath: "/Users/me/.worktrees/acme/feature-alpha",
      branch: "feat/alpha",
    });
    expect(queuedThread.threadId).toBe(ThreadId.make("thread-3"));
    expect(queuedThread.worktreePath).toBe("/Users/me/.worktrees/acme/feature-alpha");
    expect(queuedThread.branch).toBe("feat/alpha");

    const snapshot = decodeSnapshot({
      chatMode: "shared-backend",
      pools: [pool],
      threads: [queuedThread],
      updatedAt: "2026-12-15T12:05:00.000Z",
    });
    expect(snapshot.chatMode).toBe("shared-backend");
    expect(snapshot.pools).toHaveLength(1);
    expect(snapshot.threads).toHaveLength(1);

    expect(() =>
      decodePoolStatus({
        ...pool,
        cacheHitRate: 1.5,
      }),
    ).toThrow();
    expect(() =>
      decodeThreadQueueState({
        ...queuedThread,
        queuePosition: 0,
      }),
    ).toThrow();
  });

  it("validates sharedBackend RPC inputs and registers all sharedBackend.* RPCs", () => {
    expect(decodeSetConcurrencyInput({ maxActiveThreads: 6 })).toEqual({ maxActiveThreads: 6 });
    expect(decodeSetConcurrencyInput({ instanceId: "antigravity", maxActiveThreads: 8 })).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      maxActiveThreads: 8,
    });
    expect(
      decodeSetConcurrencyInput({ instanceId: "antigravity", maxActiveThreads: null }),
    ).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      maxActiveThreads: null,
    });
    expect(() => decodeSetConcurrencyInput({ maxActiveThreads: null })).toThrow();
    expect(() => decodeSetConcurrencyInput({ instanceId: null, maxActiveThreads: null })).toThrow();
    expect(() => decodeSetConcurrencyInput({ maxActiveThreads: 0 })).toThrow();
    expect(() => decodeSetConcurrencyInput({ maxActiveThreads: 33 })).toThrow();

    expect(decodeRotatePoolInput({})).toEqual({});
    expect(
      decodeRotatePoolInput({
        poolId: "pool-1",
        instanceId: "antigravity",
        reason: "Manual rotation",
      }),
    ).toEqual({
      poolId: SharedBackendPoolId.make("pool-1"),
      instanceId: ProviderInstanceId.make("antigravity"),
      reason: "Manual rotation",
    });
    expect(decodeStopPoolInput({ instanceId: "antigravity" })).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
    });

    for (const method of [
      WS_METHODS.sharedBackendGetStatus,
      WS_METHODS.sharedBackendSubscribe,
      WS_METHODS.sharedBackendSetConcurrency,
      WS_METHODS.sharedBackendRotatePool,
      WS_METHODS.sharedBackendStopPool,
    ]) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
    }
  });

  it("keeps ServerProviderRuntimeCapabilities.sharedBackend optional for backwards compatibility", () => {
    const legacyCaps = decodeRuntimeCapabilities({
      taskStop: true,
      textGeneration: true,
      threadRollback: false,
      threadFork: false,
      modelSwitchRequiresNewThread: false,
    });
    expect(legacyCaps.sharedBackend).toBeUndefined();

    const sharedCaps = decodeRuntimeCapabilities({
      taskStop: true,
      textGeneration: true,
      threadRollback: false,
      threadFork: false,
      modelSwitchRequiresNewThread: false,
      sharedBackend: true,
    });
    expect(sharedCaps.sharedBackend).toBe(true);
  });
});
