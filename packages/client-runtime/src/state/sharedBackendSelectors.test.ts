import {
  AGENT_BUILDER_THREAD_PREFIX,
  AGENTS_PROJECT_ID,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SHARED_BACKEND_CONCURRENCY,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  SharedBackendPoolId,
  ORCHESTRATOR_THREAD_ID,
  ThreadId,
  TurnId,
  VIBE_ADVISOR_THREAD_ID_PREFIX,
  VIBE_DEPLOY_THREAD_ID_PREFIX,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  VIBE_WORKER_THREAD_ID_PREFIX,
  type ModelAccessPolicy,
  type ModelCapabilities,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings,
  type SharedBackendPoolStatus,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applySharedBackendDraft,
  buildSharedBackendDraftPatch,
  describeSharedBackendAffectedChats,
  discardSharedBackendInstanceDraft,
  EMPTY_SHARED_BACKEND_DRAFT,
  findSharedBackendPolicyConflicts,
  pageSharedBackendAffectedChats,
  selectSharedBackendAffectedChats,
  selectSharedBackendDraftChanges,
  SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT,
  SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE,
  stageSharedBackendDefaults,
  stageSharedBackendInstanceDraft,
  type SharedBackendAffectedThreadLike,
  describeSharedBackendUnsupportedReason,
  isProviderSharedBackendSupported,
  describeSharedBackendPooledRuntimeModes,
  isSharedBackendChatMode,
  isSharedBackendPoolThread,
  resolveSharedBackendConcurrency,
  resolveSharedBackendModelSelection,
  selectInstanceSharedBackendSummary,
  selectThreadSharedBackendState,
  sharedBackendSettingsForThread,
} from "./sharedBackendSelectors.ts";

const agyInstance = ProviderInstanceId.make("antigravity");
const codexInstance = ProviderInstanceId.make("codex");

const EFFORT_CAPABILITIES: ModelCapabilities = {
  optionDescriptors: [
    {
      id: "effort",
      label: "Effort",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    },
    {
      id: "serviceTier",
      label: "Tier",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "fast", label: "Fast" },
      ],
    },
  ],
};

function makeProvider(
  instanceId: ProviderInstanceId,
  options: {
    readonly driver?: string;
    readonly sharedBackend?: boolean;
    readonly omitCapabilities?: boolean;
    readonly models?: ServerProvider["models"];
  } = {},
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(options.driver ?? "antigravity"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-01T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: options.models ?? [
      {
        slug: "gemini-default",
        name: "Gemini Default",
        isCustom: false,
        isDefault: true,
        capabilities: EFFORT_CAPABILITIES,
      },
      {
        slug: "gemini-pro",
        name: "Gemini Pro",
        isCustom: false,
        capabilities: EFFORT_CAPABILITIES,
      },
    ],
    ...(options.omitCapabilities
      ? {}
      : {
          runtimeCapabilities: {
            taskStop: true,
            textGeneration: true,
            threadRollback: true,
            threadFork: true,
            modelSwitchRequiresNewThread: false,
            ...(options.sharedBackend === undefined
              ? {}
              : { sharedBackend: options.sharedBackend }),
          },
        }),
  };
}

function makePool(overrides: Partial<SharedBackendPoolStatus> = {}): SharedBackendPoolStatus {
  return {
    poolId: SharedBackendPoolId.make("pool-acme-1"),
    instanceId: agyInstance,
    trustBoundaryKey: "acme:full-access",
    modelSelection: {
      instanceId: agyInstance,
      model: "gemini-pro",
      options: [{ id: "effort", value: "high" }],
    },
    state: "active",
    maxActiveThreads: 4,
    activeThreadIds: [ThreadId.make("thread-1"), ThreadId.make("thread-2")],
    queuedThreadIds: [],
    completedTurns: 12,
    contextTokens: 120_000,
    contextLimitTokens: 300_000,
    cacheHitRate: 0.85,
    anchorCwd: "/Users/me/acme",
    activeWorktreeCount: 2,
    startedAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:05:00.000Z",
    lastError: null,
    ...overrides,
  };
}

function makeSettings(
  overrides: Partial<Pick<ServerSettings, "chatMode" | "sharedBackend">> = {},
): Pick<ServerSettings, "chatMode" | "sharedBackend"> {
  return {
    chatMode: overrides.chatMode ?? DEFAULT_SERVER_SETTINGS.chatMode,
    sharedBackend: overrides.sharedBackend ?? DEFAULT_SERVER_SETTINGS.sharedBackend,
  };
}

describe("sharedBackendSelectors", () => {
  it("detects Shared Backend chat mode strictly", () => {
    expect(isSharedBackendChatMode(null)).toBe(false);
    expect(isSharedBackendChatMode(undefined)).toBe(false);
    expect(isSharedBackendChatMode(makeSettings({ chatMode: "standard" }))).toBe(false);
    expect(isSharedBackendChatMode(makeSettings({ chatMode: "shared-backend" }))).toBe(true);
  });

  it("reads provider runtimeCapabilities.sharedBackend safely across older servers", () => {
    expect(isProviderSharedBackendSupported(null)).toBe(false);
    expect(isProviderSharedBackendSupported(undefined)).toBe(false);
    expect(
      isProviderSharedBackendSupported(makeProvider(codexInstance, { omitCapabilities: true })),
    ).toBe(false);
    expect(isProviderSharedBackendSupported(makeProvider(codexInstance, {}))).toBe(false);
    expect(
      isProviderSharedBackendSupported(makeProvider(codexInstance, { sharedBackend: false })),
    ).toBe(false);
    expect(
      isProviderSharedBackendSupported(makeProvider(agyInstance, { sharedBackend: true })),
    ).toBe(true);
  });

  it("explains why a provider stays on dedicated sessions", () => {
    const extension = makeProvider(codexInstance, { sharedBackend: false });
    const withReason: ServerProvider = {
      ...extension,
      runtimeCapabilities: {
        ...extension.runtimeCapabilities!,
        sharedBackendUnsupportedReason: "extension-provider",
      },
    };
    expect(describeSharedBackendUnsupportedReason(withReason)).toBe(
      "Extension providers run their own sessions, so their chats can't share a pool.",
    );
    // Older servers send no reason.
    expect(describeSharedBackendUnsupportedReason(extension)).toBe(
      "Runs dedicated per-chat sessions even when Shared Backend mode is enabled.",
    );
    expect(describeSharedBackendUnsupportedReason(null)).toBe(
      "Runs dedicated per-chat sessions even when Shared Backend mode is enabled.",
    );
  });

  it("resolves global and per-instance concurrency overrides with clean fallback", () => {
    expect(resolveSharedBackendConcurrency(null)).toBe(DEFAULT_SHARED_BACKEND_CONCURRENCY);
    const settings = makeSettings({
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        maxActiveThreads: 6,
        instances: {
          [agyInstance]: { modelSelection: null, maxActiveThreads: 8 },
          [codexInstance]: { modelSelection: null, maxActiveThreads: null },
        },
      },
    });
    expect(resolveSharedBackendConcurrency(settings)).toBe(6);
    expect(resolveSharedBackendConcurrency(settings, agyInstance)).toBe(8);
    expect(resolveSharedBackendConcurrency(settings, codexInstance)).toBe(6);
  });

  it("resolves shared model selection with capability normalization and default fallback", () => {
    const provider = makeProvider(agyInstance, { sharedBackend: true });
    const configuredSettings = makeSettings({
      chatMode: "shared-backend",
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        instances: {
          [agyInstance]: {
            modelSelection: {
              instanceId: agyInstance,
              model: "gemini-pro",
              options: [
                { id: "effort", value: "high" },
                { id: "unknownOption", value: "ignored" },
              ],
            },
          },
        },
      },
    });

    // Drops stale unknown options while keeping valid effort and filling defaults.
    expect(resolveSharedBackendModelSelection(configuredSettings, [provider], agyInstance)).toEqual(
      {
        instanceId: agyInstance,
        model: "gemini-pro",
        options: [
          { id: "effort", value: "high" },
          { id: "serviceTier", value: "standard" },
        ],
      },
    );

    // Preserves configured selection even while provider catalog is still empty.
    expect(resolveSharedBackendModelSelection(configuredSettings, [], agyInstance)).toEqual({
      instanceId: agyInstance,
      model: "gemini-pro",
      options: [
        { id: "effort", value: "high" },
        { id: "unknownOption", value: "ignored" },
      ],
    });

    // Unset instance config falls back to the provider's default model and default options.
    expect(resolveSharedBackendModelSelection(makeSettings(), [provider], agyInstance)).toEqual({
      instanceId: agyInstance,
      model: "gemini-default",
      options: [
        { id: "effort", value: "medium" },
        { id: "serviceTier", value: "standard" },
      ],
    });

    // Retired configured model falls back to the provider's default model.
    const retiredSettings = makeSettings({
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        instances: {
          [agyInstance]: {
            modelSelection: { instanceId: agyInstance, model: "retired-model" },
          },
        },
      },
    });
    expect(resolveSharedBackendModelSelection(retiredSettings, [provider], agyInstance)).toEqual({
      instanceId: agyInstance,
      model: "gemini-default",
      options: [
        { id: "effort", value: "medium" },
        { id: "serviceTier", value: "standard" },
      ],
    });

    // Missing provider or model-less provider without configuration returns null.
    expect(resolveSharedBackendModelSelection(makeSettings(), [], agyInstance)).toBeNull();
    expect(
      resolveSharedBackendModelSelection(
        makeSettings(),
        [makeProvider(agyInstance, { sharedBackend: true, models: [] })],
        agyInstance,
      ),
    ).toBeNull();
  });

  it("selects per-thread active, queued, draining, and multi-worktree state cleanly", () => {
    const t1 = ThreadId.make("thread-1");
    const t2 = ThreadId.make("thread-2");
    const t3 = ThreadId.make("thread-3");
    const t4 = ThreadId.make("thread-4");
    const t5 = ThreadId.make("thread-5");
    const t6 = ThreadId.make("thread-6");

    const pool = makePool({
      activeThreadIds: [t1, t2],
      queuedThreadIds: [t3, t4, t5],
      anchorCwd: "/Users/me/acme",
      activeWorktreeCount: 2,
    });
    const snapshot: SharedBackendStatusSnapshot = {
      chatMode: "shared-backend",
      pools: [pool],
      threads: [
        {
          threadId: t1,
          poolId: pool.poolId,
          instanceId: agyInstance,
          phase: "active",
          queuePosition: null,
          queueDepth: 3,
          workingDirectory: "/Users/me/acme-wt-alpha",
          worktreePath: "/Users/me/acme-wt-alpha",
          branch: "feat/alpha",
        },
        {
          threadId: t2,
          poolId: pool.poolId,
          instanceId: agyInstance,
          phase: "active",
          queuePosition: null,
          queueDepth: 3,
          workingDirectory: "/Users/me/acme-wt-beta",
          worktreePath: "/Users/me/acme-wt-beta",
          branch: "feat/beta",
        },
        {
          threadId: t4,
          poolId: pool.poolId,
          instanceId: agyInstance,
          phase: "queued",
          queuePosition: 2,
          queueDepth: 3,
          workingDirectory: "/Users/me/acme-wt-gamma",
          worktreePath: "/Users/me/acme-wt-gamma",
          branch: "feat/gamma",
        },
        {
          threadId: t6,
          poolId: pool.poolId,
          instanceId: agyInstance,
          phase: "draining",
          queuePosition: null,
          queueDepth: 3,
          workingDirectory: "/Users/me/acme",
          worktreePath: null,
          branch: "main",
        },
      ],
      updatedAt: "2026-10-01T00:05:00.000Z",
    };

    expect(selectThreadSharedBackendState(null, t1)).toBeNull();
    expect(selectThreadSharedBackendState(snapshot, ThreadId.make("unknown"))).toBeNull();

    // Active thread keeps its own worktree & branch distinct from the pool anchor.
    expect(selectThreadSharedBackendState(snapshot, t1)).toEqual({
      threadId: t1,
      poolId: pool.poolId,
      instanceId: agyInstance,
      phase: "active",
      queuePosition: null,
      queueDepth: 3,
      poolState: "active",
      poolAnchorCwd: "/Users/me/acme",
      poolActiveWorktreeCount: 3,
      workingDirectory: "/Users/me/acme-wt-alpha",
      worktreePath: "/Users/me/acme-wt-alpha",
      branch: "feat/alpha",
      statusLabel: "Active on Shared Backend",
    });

    // Queued thread reports 1-based position, depth, and expected status copy.
    expect(selectThreadSharedBackendState(snapshot, t4)).toMatchObject({
      phase: "queued",
      queuePosition: 2,
      queueDepth: 3,
      worktreePath: "/Users/me/acme-wt-gamma",
      branch: "feat/gamma",
      statusLabel: "Queued #2 of 3 on Shared Backend",
    });

    // Draining thread.
    expect(selectThreadSharedBackendState(snapshot, t6)).toMatchObject({
      phase: "draining",
      queuePosition: null,
      statusLabel: "Draining on Shared Backend",
    });

    // Fallback to pool.queuedThreadIds when a thread has no separate row in snapshot.threads.
    expect(selectThreadSharedBackendState(snapshot, t3)).toMatchObject({
      threadId: t3,
      phase: "queued",
      queuePosition: 1,
      queueDepth: 3,
      statusLabel: "Queued #1 of 3 on Shared Backend",
    });
  });

  it("summarizes instance telemetry, compact badges, and multi-worktree pools accurately", () => {
    const agyProvider = makeProvider(agyInstance, { sharedBackend: true });
    const codexProvider = makeProvider(codexInstance, {
      driver: "codex",
      sharedBackend: false,
    });
    const settings = makeSettings({
      chatMode: "shared-backend",
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        maxActiveThreads: 4,
      },
    });

    // Dedicated-only provider.
    expect(selectInstanceSharedBackendSummary(null, settings, codexProvider)).toMatchObject({
      supported: false,
      sharedBackendActive: false,
      poolState: null,
      badgeText: "Dedicated only",
      modelSelection: null,
    });

    // Supported provider with no active pools yet.
    expect(selectInstanceSharedBackendSummary(null, settings, agyProvider)).toMatchObject({
      supported: true,
      sharedBackendActive: true,
      poolCount: 0,
      maxActiveThreads: 4,
      activeThreadCount: 0,
      queuedThreadCount: 0,
      activeWorktreeCount: 0,
      poolState: "idle",
      badgeText: "Idle",
    });

    // Active pool with 2/4 active across 3 distinct worktrees (never assuming 1 pool == 1 worktree).
    const activeOnlySnapshot: SharedBackendStatusSnapshot = {
      chatMode: "shared-backend",
      pools: [
        makePool({
          activeThreadIds: [ThreadId.make("t-1"), ThreadId.make("t-2")],
          queuedThreadIds: [],
          activeWorktreeCount: 3,
          anchorCwd: "/Users/me/acme",
        }),
      ],
      threads: [],
      updatedAt: "2026-10-01T00:05:00.000Z",
    };
    expect(
      selectInstanceSharedBackendSummary(activeOnlySnapshot, settings, agyProvider),
    ).toMatchObject({
      poolCount: 1,
      activeThreadCount: 2,
      queuedThreadCount: 0,
      activeWorktreeCount: 3,
      anchorCwds: ["/Users/me/acme"],
      contextTokens: 120_000,
      contextLimitTokens: 300_000,
      contextUsageRatio: 0.4,
      cacheHitRate: 0.85,
      badgeText: "2/4 active",
    });

    // Active + queued badge ("2/4 · 1 queued").
    const queuedSnapshot: SharedBackendStatusSnapshot = {
      chatMode: "shared-backend",
      pools: [
        makePool({
          activeThreadIds: [ThreadId.make("t-1"), ThreadId.make("t-2")],
          queuedThreadIds: [ThreadId.make("t-3")],
        }),
      ],
      threads: [],
      updatedAt: "2026-10-01T00:05:00.000Z",
    };
    expect(selectInstanceSharedBackendSummary(queuedSnapshot, settings, agyProvider)).toMatchObject(
      {
        activeThreadCount: 2,
        queuedThreadCount: 1,
        badgeText: "2/4 · 1 queued",
      },
    );

    // Multi-pool aggregation: turn-weighted cache hit rate, peak context usage, highest-priority state.
    const multiPoolSnapshot: SharedBackendStatusSnapshot = {
      chatMode: "shared-backend",
      pools: [
        makePool({
          poolId: SharedBackendPoolId.make("pool-1"),
          state: "active",
          activeThreadIds: [ThreadId.make("t-1")],
          queuedThreadIds: [],
          completedTurns: 10,
          contextTokens: 90_000,
          contextLimitTokens: 300_000,
          cacheHitRate: 0.9,
          anchorCwd: "/Users/me/acme",
          activeWorktreeCount: 2,
        }),
        makePool({
          poolId: SharedBackendPoolId.make("pool-2"),
          state: "rotating",
          activeThreadIds: [ThreadId.make("t-2")],
          queuedThreadIds: [ThreadId.make("t-3")],
          completedTurns: 30,
          contextTokens: 270_000,
          contextLimitTokens: 300_000,
          cacheHitRate: 0.5,
          anchorCwd: "/Users/me/studio",
          activeWorktreeCount: 1,
        }),
      ],
      threads: [],
      updatedAt: "2026-10-01T00:05:00.000Z",
    };
    const multiSummary = selectInstanceSharedBackendSummary(
      multiPoolSnapshot,
      settings,
      agyProvider,
    );
    expect(multiSummary).toMatchObject({
      poolCount: 2,
      activeThreadCount: 2,
      queuedThreadCount: 1,
      completedTurns: 40,
      activeWorktreeCount: 3,
      anchorCwds: ["/Users/me/acme", "/Users/me/studio"],
      poolState: "rotating",
      contextTokens: 270_000,
      contextLimitTokens: 300_000,
      contextUsageRatio: 0.9,
      badgeText: "Rotating",
    });
    expect(multiSummary.cacheHitRate).toBeCloseTo((0.9 * 10 + 0.5 * 30) / 40, 6);
  });

  it("detects ModelAccessPolicy conflicts against the provider's shared model across all policy shapes", () => {
    const sharedSelection = { instanceId: agyInstance, model: "gemini-pro" };

    const policiesByThread: Record<string, ModelAccessPolicy> = {
      "thread-all": { mode: "all", models: [] },
      "thread-allowed": {
        mode: "allow",
        models: [{ instanceId: agyInstance, model: "gemini-pro" }],
      },
      "thread-wrong-allow": {
        mode: "allow",
        models: [{ instanceId: codexInstance, model: "gpt-6-astra" }],
      },
      "thread-empty-allow": {
        mode: "allow",
        models: [],
      },
      "thread-blocked": {
        mode: "block",
        models: [{ instanceId: agyInstance, model: "gemini-pro" }],
      },
      "thread-other-blocked": {
        mode: "block",
        models: [{ instanceId: agyInstance, model: "gemini-default" }],
      },
    };

    const conflicts = findSharedBackendPolicyConflicts(policiesByThread, sharedSelection);
    expect(conflicts.map((entry) => [entry.threadId, entry.reason])).toEqual([
      [ThreadId.make("thread-wrong-allow"), "not-in-allowlist"],
      [ThreadId.make("thread-empty-allow"), "empty-allowlist"],
      [ThreadId.make("thread-blocked"), "explicitly-blocked"],
    ]);
    expect(conflicts[0]?.message).toContain("gemini-pro");

    // Anonymous policy array (e.g. threadModelPolicyChain output).
    const chainConflicts = findSharedBackendPolicyConflicts(
      [policiesByThread["thread-allowed"]!, policiesByThread["thread-blocked"]!],
      sharedSelection,
    );
    expect(chainConflicts).toHaveLength(1);
    expect(chainConflicts[0]).toMatchObject({
      threadId: null,
      reason: "explicitly-blocked",
    });

    // Null/undefined inputs degrade to no conflicts.
    expect(findSharedBackendPolicyConflicts(null, sharedSelection)).toEqual([]);
    expect(findSharedBackendPolicyConflicts(policiesByThread, null)).toEqual([]);
  });

  it("pools only main project chats, matching the server's default eligibility", () => {
    expect(isSharedBackendPoolThread({ id: "thread-1", projectId: "project-acme" })).toBe(true);
    const dedicated = [
      { id: "thread-2", projectId: "project-acme", isSideChat: true },
      { id: "thread-3", projectId: AGENTS_PROJECT_ID },
      { id: "delegation-worker:abc" },
      { id: ORCHESTRATOR_THREAD_ID },
      { id: `${AGENT_BUILDER_THREAD_PREFIX}abc` },
      { id: `${VIBE_WORKER_THREAD_ID_PREFIX}abc` },
      { id: `${VIBE_REVIEW_THREAD_ID_PREFIX}abc` },
      { id: `${VIBE_ADVISOR_THREAD_ID_PREFIX}abc` },
      { id: `${VIBE_RELEASE_THREAD_ID_PREFIX}abc` },
      { id: `${VIBE_DEPLOY_THREAD_ID_PREFIX}abc` },
    ];
    for (const thread of dedicated) {
      expect(isSharedBackendPoolThread(thread), thread.id).toBe(false);
    }
  });

  it("shows dedicated chats Standard mode so they keep their own model", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, chatMode: "shared-backend" as const };
    const mainChat = { id: "thread-1", projectId: "project-acme" };
    const sideChat = { ...mainChat, id: "thread-2", isSideChat: true };

    expect(sharedBackendSettingsForThread(settings, mainChat)).toBe(settings);
    expect(sharedBackendSettingsForThread(settings, null)).toBe(settings);
    const sideSettings = sharedBackendSettingsForThread(settings, sideChat);
    expect(isSharedBackendChatMode(sideSettings)).toBe(false);
    expect(sideSettings.sharedBackend).toBe(settings.sharedBackend);
    // Standard environments are left alone.
    expect(sharedBackendSettingsForThread(DEFAULT_SERVER_SETTINGS, sideChat)).toBe(
      DEFAULT_SERVER_SETTINGS,
    );
  });

  it("pools a chat only in the access modes its provider advertises", () => {
    const capabilities = {
      taskStop: true,
      textGeneration: true,
      threadRollback: true,
      threadFork: true,
      modelSwitchRequiresNewThread: false,
      sharedBackend: true,
    };
    const adapterPool = {
      runtimeCapabilities: { ...capabilities, sharedBackendRuntimeModes: ["full-access" as const] },
    };
    const acpPool = {
      runtimeCapabilities: {
        ...capabilities,
        sharedBackendRuntimeModes: ["full-access" as const, "auto" as const],
      },
    };
    const olderServer = { runtimeCapabilities: capabilities };
    const dedicatedOnly = { runtimeCapabilities: { ...capabilities, sharedBackend: false } };
    const autoChat = { id: "thread-1", projectId: "project-acme", runtimeMode: "auto" as const };
    const fullAccessChat = { ...autoChat, runtimeMode: "full-access" as const };

    expect(isSharedBackendPoolThread(fullAccessChat, adapterPool)).toBe(true);
    expect(isSharedBackendPoolThread(autoChat, adapterPool)).toBe(false);
    expect(isSharedBackendPoolThread(autoChat, acpPool)).toBe(true);
    expect(isSharedBackendPoolThread(autoChat, olderServer)).toBe(true);
    expect(
      isSharedBackendPoolThread({ ...autoChat, runtimeMode: "approval-required" }, olderServer),
    ).toBe(false);
    // A provider that never pools leaves the decision to the caller's support check.
    expect(isSharedBackendPoolThread(autoChat, dedicatedOnly)).toBe(true);

    const settings = { ...DEFAULT_SERVER_SETTINGS, chatMode: "shared-backend" as const };
    expect(
      isSharedBackendChatMode(sharedBackendSettingsForThread(settings, autoChat, adapterPool)),
    ).toBe(false);
    expect(sharedBackendSettingsForThread(settings, fullAccessChat, adapterPool)).toBe(settings);

    expect(describeSharedBackendPooledRuntimeModes(adapterPool)).toBe(
      "Pools Full access chats; other chats keep dedicated sessions.",
    );
    expect(describeSharedBackendPooledRuntimeModes(acpPool)).toBe(
      "Pools Full access and Auto chats; other chats keep dedicated sessions.",
    );
  });
});

function makeThread(
  id: string,
  overrides: Partial<SharedBackendAffectedThreadLike> = {},
): SharedBackendAffectedThreadLike {
  return {
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-acme"),
    title: `Chat ${id}`,
    modelSelection: { instanceId: agyInstance, model: "gemini-pro" },
    runtimeMode: "full-access",
    archivedAt: null,
    session: null,
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("Shared Backend drafts", () => {
  const providers = [
    makeProvider(agyInstance, { sharedBackend: true }),
    makeProvider(codexInstance, { driver: "codex", sharedBackend: true }),
  ];
  const savedSettings = makeSettings({
    chatMode: "shared-backend",
    sharedBackend: {
      ...DEFAULT_SERVER_SETTINGS.sharedBackend,
      instances: {
        [agyInstance]: {
          modelSelection: {
            instanceId: agyInstance,
            model: "gemini-pro",
            options: [{ id: "effort", value: "high" }],
          },
        },
      },
    },
  });
  const flashHigh: ModelSelection = {
    instanceId: agyInstance,
    model: "gemini-default",
    options: [{ id: "effort", value: "high" }],
  };

  it("stages edits without touching the saved settings and previews them as an overlay", () => {
    const draft = stageSharedBackendInstanceDraft(
      stageSharedBackendInstanceDraft(EMPTY_SHARED_BACKEND_DRAFT, agyInstance, {
        modelSelection: flashHigh,
      }),
      agyInstance,
      { maxActiveThreads: 6 },
    );

    expect(savedSettings.sharedBackend.instances[agyInstance]?.modelSelection?.model).toBe(
      "gemini-pro",
    );
    const staged = applySharedBackendDraft(savedSettings, draft);
    expect(resolveSharedBackendModelSelection(staged, providers, agyInstance)?.model).toBe(
      "gemini-default",
    );
    expect(resolveSharedBackendConcurrency(staged, agyInstance)).toBe(6);
    expect(resolveSharedBackendConcurrency(savedSettings, agyInstance)).toBe(
      DEFAULT_SHARED_BACKEND_CONCURRENCY,
    );

    expect(selectSharedBackendDraftChanges(savedSettings, providers, draft)).toEqual([
      expect.objectContaining({
        instanceId: agyInstance,
        modelChanged: true,
        slotsChanged: true,
        nextMaxActiveThreads: 6,
        nextSlotOverride: 6,
      }),
    ]);
    // Apply sends one patch carrying both staged fields.
    expect(buildSharedBackendDraftPatch(savedSettings, providers, draft)).toEqual({
      instances: { [agyInstance]: { modelSelection: flashHigh, maxActiveThreads: 6 } },
    });
  });

  it("treats an edit back to the saved value, a discard, or an empty draft as no change", () => {
    const sameModel = stageSharedBackendInstanceDraft(EMPTY_SHARED_BACKEND_DRAFT, agyInstance, {
      // Same selection with options in another order is not a change.
      modelSelection: {
        instanceId: agyInstance,
        model: "gemini-pro",
        options: [
          { id: "serviceTier", value: "standard" },
          { id: "effort", value: "high" },
        ],
      },
      maxActiveThreads: null,
    });
    expect(selectSharedBackendDraftChanges(savedSettings, providers, sameModel)).toEqual([]);
    expect(buildSharedBackendDraftPatch(savedSettings, providers, sameModel)).toBeNull();

    const edited = stageSharedBackendInstanceDraft(EMPTY_SHARED_BACKEND_DRAFT, agyInstance, {
      modelSelection: flashHigh,
    });
    const discarded = discardSharedBackendInstanceDraft(edited, agyInstance);
    expect(discarded.instances).toEqual({});
    expect(buildSharedBackendDraftPatch(savedSettings, providers, discarded)).toBeNull();
    expect(buildSharedBackendDraftPatch(savedSettings, providers, EMPTY_SHARED_BACKEND_DRAFT)).toBe(
      null,
    );
  });

  it("stages the explicit default model, so the write matches the preview", () => {
    const draft = stageSharedBackendDefaults(EMPTY_SHARED_BACKEND_DRAFT, providers, [
      agyInstance,
      codexInstance,
    ]);
    const defaultModel: ModelSelection = {
      instanceId: agyInstance,
      model: "gemini-default",
      options: [
        { id: "effort", value: "medium" },
        { id: "serviceTier", value: "standard" },
      ],
    };
    const changes = selectSharedBackendDraftChanges(savedSettings, providers, draft);
    expect(changes).toEqual([
      expect.objectContaining({
        instanceId: agyInstance,
        modelChanged: true,
        slotsChanged: false,
        nextModelSelection: defaultModel,
      }),
    ]);
    // Never `null`: the server would read that as "keep each chat's own model".
    expect(buildSharedBackendDraftPatch(savedSettings, providers, draft)).toEqual({
      instances: { [agyInstance]: { modelSelection: defaultModel } },
    });
  });
});

describe("selectSharedBackendAffectedChats", () => {
  const providers = [
    makeProvider(agyInstance, { sharedBackend: true }),
    makeProvider(codexInstance, { driver: "codex", sharedBackend: false }),
  ];
  const shared = makeSettings({ chatMode: "shared-backend" });

  it("includes chats on the provider or its live pool and orders working, queued, then idle", () => {
    const snapshot: SharedBackendStatusSnapshot = {
      chatMode: "shared-backend",
      pools: [
        makePool({
          activeThreadIds: [ThreadId.make("busy")],
          queuedThreadIds: [ThreadId.make("waiting")],
        }),
      ],
      threads: [],
      updatedAt: "2026-10-01T00:05:00.000Z",
    };
    const affected = selectSharedBackendAffectedChats({
      threads: [
        makeThread("idle-old", { updatedAt: "2026-10-01T00:00:00.000Z" }),
        makeThread("idle-new", { updatedAt: "2026-10-02T00:00:00.000Z" }),
        makeThread("waiting"),
        makeThread("busy"),
        makeThread("archived", { archivedAt: "2026-10-03T00:00:00.000Z" }),
        makeThread("other-provider", {
          modelSelection: { instanceId: codexInstance, model: "gpt" },
        }),
        makeThread("turn-running", {
          session: {
            threadId: ThreadId.make("turn-running"),
            status: "running",
            providerName: "antigravity",
            runtimeMode: "full-access",
            activeTurnId: TurnId.make("turn-1"),
            lastError: null,
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        }),
      ],
      snapshot,
      settings: shared,
      providers,
      instanceId: agyInstance,
    });

    expect(affected.total).toBe(5);
    expect(affected.workingCount).toBe(2);
    expect(affected.queuedCount).toBe(1);
    expect(affected.idleCount).toBe(2);
    expect(affected.chats.map((chat) => [String(chat.threadId), chat.state])).toEqual([
      ["busy", "working"],
      ["turn-running", "working"],
      ["waiting", "queued"],
      ["idle-new", "idle"],
      ["idle-old", "idle"],
    ]);
  });

  it("leaves out chats the server keeps on their own session, unless the pool is serving them", () => {
    const blockedPolicy: ModelAccessPolicy = {
      mode: "block",
      models: [{ instanceId: agyInstance, model: "gemini-default" }],
    };
    const affected = selectSharedBackendAffectedChats({
      threads: [
        makeThread("plain"),
        makeThread("approval", { runtimeMode: "approval-required" }),
        makeThread("edits", { runtimeMode: "auto-accept-edits" }),
        makeThread("agent", { projectId: ProjectId.make(AGENTS_PROJECT_ID) }),
        makeThread("restricted"),
        makeThread("approval-on-pool", { runtimeMode: "approval-required" }),
      ],
      snapshot: {
        chatMode: "shared-backend",
        pools: [
          makePool({ activeThreadIds: [ThreadId.make("approval-on-pool")], queuedThreadIds: [] }),
        ],
        threads: [],
        updatedAt: "2026-10-01T00:05:00.000Z",
      },
      settings: { ...shared, threadModelPolicies: { restricted: blockedPolicy } },
      providers,
      instanceId: agyInstance,
      modelSelection: { instanceId: agyInstance, model: "gemini-default" },
    });
    expect(affected.chats.map((chat) => String(chat.threadId))).toEqual([
      "approval-on-pool",
      "plain",
    ]);
  });

  it("follows the server's pooling rules: chat kind and the provider's pooled access modes", () => {
    const threads = [
      makeThread("main-chat"),
      makeThread("side-chat", { isSideChat: true }),
      makeThread(`${VIBE_WORKER_THREAD_ID_PREFIX}item-1`),
      makeThread("delegation-worker:task-1"),
      makeThread("auto-chat", { runtimeMode: "auto" }),
    ];
    const withModes = (modes: ReadonlyArray<"full-access" | "auto">): ServerProvider => {
      const provider = makeProvider(agyInstance, { sharedBackend: true });
      return {
        ...provider,
        runtimeCapabilities: { ...provider.runtimeCapabilities!, sharedBackendRuntimeModes: modes },
      };
    };
    const listed = (modes: ReadonlyArray<"full-access" | "auto">) =>
      selectSharedBackendAffectedChats({
        threads,
        snapshot: null,
        settings: shared,
        providers: [withModes(modes)],
        instanceId: agyInstance,
      }).chats.map((chat) => String(chat.threadId));

    // Side chats, Vibe workers and delegated workers never pool; Auto pools
    // only where the provider advertises it (Antigravity does, others do not).
    expect(listed(["full-access"])).toEqual(["main-chat"]);
    expect(listed(["full-access", "auto"]).toSorted()).toEqual(["auto-chat", "main-chat"]);
  });

  it("hides emails, addresses and home paths in listed titles", () => {
    const [chat] = selectSharedBackendAffectedChats({
      threads: [makeThread("leaky", { title: "Fix /Users/me/acme/app.ts for work@example.com" })],
      snapshot: null,
      settings: shared,
      providers,
      instanceId: agyInstance,
    }).chats;
    expect(chat?.title).toContain("Fix ");
    expect(chat?.title).not.toContain("/Users/me");
    expect(chat?.title).not.toContain("work@example.com");
  });

  it("excludes everything in Standard mode and for dedicated-only providers", () => {
    const threads = [
      makeThread("a"),
      makeThread("b", { modelSelection: { instanceId: codexInstance, model: "gpt" } }),
    ];
    expect(
      selectSharedBackendAffectedChats({
        threads,
        snapshot: null,
        settings: makeSettings({ chatMode: "standard" }),
        providers,
        instanceId: agyInstance,
      }).total,
    ).toBe(0);
    expect(
      selectSharedBackendAffectedChats({
        threads,
        snapshot: null,
        settings: shared,
        providers,
        instanceId: codexInstance,
      }).total,
    ).toBe(0);
  });

  it("keeps hundreds of chats bounded: a fixed inline slice and fixed-size pages", () => {
    const threads = Array.from({ length: 612 }, (_, index) =>
      makeThread(`bulk-${String(index).padStart(4, "0")}`),
    );
    const affected = selectSharedBackendAffectedChats({
      threads,
      snapshot: null,
      settings: shared,
      providers,
      instanceId: agyInstance,
    });
    expect(affected.total).toBe(612);

    const inline = affected.chats.slice(0, SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT);
    expect(inline).toHaveLength(SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT);

    const first = pageSharedBackendAffectedChats(affected.chats, 0);
    expect(first.chats).toHaveLength(SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE);
    expect(first.pageCount).toBe(Math.ceil(612 / SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE));
    expect(first.firstIndex).toBe(1);

    const last = pageSharedBackendAffectedChats(affected.chats, 999);
    expect(last.page).toBe(first.pageCount - 1);
    expect(last.chats.length).toBeLessThanOrEqual(SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE);
    expect(last.lastIndex).toBe(612);

    const empty = pageSharedBackendAffectedChats([], 3);
    expect(empty).toMatchObject({ chats: [], page: 0, pageCount: 1, firstIndex: 0, lastIndex: 0 });
  });

  it("describes model changes, slot changes and working chats in plain language", () => {
    const model = describeSharedBackendAffectedChats(
      { total: 12, workingCount: 3, queuedCount: 0 },
      { kind: "model", targetLabel: "Gemini 4 Neon · High" },
    );
    expect(model.headline).toBe("12 chats will switch to Gemini 4 Neon · High");
    expect(model.detail).toContain("3 chats mid-turn finish their current turn first");

    const slots = describeSharedBackendAffectedChats(
      { total: 12, workingCount: 3, queuedCount: 1 },
      { kind: "slots", slots: 2 },
    );
    expect(slots.headline).toBe("12 chats will share 2 slots");
    expect(slots.detail).toContain("No chat changes model");

    expect(
      describeSharedBackendAffectedChats(
        { total: 0, workingCount: 0, queuedCount: 0 },
        { kind: "model", targetLabel: "Gemini Pro" },
      ).headline,
    ).toBe("No open chats use this pool. New chats will use Gemini Pro.");
  });
});
