import {
  AGENT_BUILDER_THREAD_ID,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  isReasoningStatusPlaceholder,
  isRoutineMusePollingNotice,
  classifyThreadPause,
  describeThreadPause,
  findUsageLockedSwitchTargets,
  formatUsageLockedSwitchChoices,
  groupUsageLockedChoicesByEnvironment,
  isSideChatSessionPreparing,
  isThreadSessionWorking,
  isThreadUsageLocked,
  isUsageLockedPauseReason,
  canResumeFailedThreadSession,
  otherThreadsPausedOn,
  otherUsageLockedThreads,
  describeRunningBackgroundTasks,
  liveBackgroundTasks,
  describeFoldedThought,
  shouldRenderActivityOutputAsMarkdown,
  shouldShowToolOutputPreview,
  stripInlineMarkdownPreview,
  thoughtExcerpt,
} from "./threadActivity.ts";

describe("reasoning status placeholders", () => {
  it.each([undefined, null, {}, { title: "Thinking" }, { detail: " \n " }, { detail: "Thinking" }])(
    "hides generic Thinking receipts with payload %s",
    (payload) => {
      expect(
        isReasoningStatusPlaceholder({ kind: "reasoning.updated", summary: "Thinking", payload }),
      ).toBe(true);
    },
  );

  it("recognizes Generating receipts but preserves actual thoughts and titled status", () => {
    expect(
      isReasoningStatusPlaceholder({
        kind: "reasoning.updated",
        summary: "Generating",
        payload: { title: "Generating", detail: "Generating" },
      }),
    ).toBe(true);
    for (const payload of [
      { detail: "Checking the scene" },
      { title: "Inspecting files" },
      { title: "Thinking", detail: "Checking the scene" },
    ]) {
      expect(
        isReasoningStatusPlaceholder({ kind: "reasoning.updated", summary: "Thinking", payload }),
      ).toBe(false);
    }
    expect(
      isReasoningStatusPlaceholder({ kind: "reasoning.updated", summary: "Inspecting files" }),
    ).toBe(false);
  });

  it("never hides tool, failure, or provider transition receipts", () => {
    for (const kind of ["tool.completed", "runtime.error", "thread.settings.applied"]) {
      expect(isReasoningStatusPlaceholder({ kind, summary: "Thinking" })).toBe(false);
    }
  });
});

describe("side chat session preparation", () => {
  const blank = {
    isSideChat: true,
    session: { status: "starting", activeTurnId: null },
    latestTurn: null,
    pendingWork: null,
  };

  it("keeps a blank fork sendable even when a failed initializer left starting behind", () => {
    expect(isSideChatSessionPreparing(blank)).toBe(true);
    expect(isThreadSessionWorking(blank)).toBe(false);
  });

  it("reports actual queued, starting and running work as busy", () => {
    for (const thread of [
      { ...blank, isSideChat: false },
      { ...blank, latestTurn: { state: "running" } },
      { ...blank, pendingWork: { state: "pending" } },
      { ...blank, session: { status: "starting", activeTurnId: "first-turn" } },
      { ...blank, session: { status: "running", activeTurnId: null } },
    ]) {
      expect(isSideChatSessionPreparing(thread)).toBe(false);
      expect(isThreadSessionWorking(thread)).toBe(true);
    }
  });

  it("leaves disconnected, ready and stopped conversations idle", () => {
    expect(isThreadSessionWorking(undefined)).toBe(false);
    for (const status of ["ready", "error", "stopped", "interrupted"]) {
      expect(isThreadSessionWorking({ ...blank, session: { status } })).toBe(false);
    }
  });
});

describe("background tasks after the turn settled", () => {
  const nowMs = Date.parse("2026-10-10T12:00:00.000Z");
  const busy = {
    session: { status: "ready" },
    backgroundTasks: {
      count: 4,
      startedAt: "2026-10-10T11:40:00.000Z",
      lastActivityAt: "2026-10-10T11:59:30.000Z",
    },
  };

  it("counts work its provider is still reporting", () => {
    expect(liveBackgroundTasks(busy, nowMs)).toEqual({
      count: 4,
      startedAt: "2026-10-10T11:40:00.000Z",
    });
  });

  it("drops work whose process is gone or that has gone quiet", () => {
    expect(liveBackgroundTasks({ ...busy, session: { status: "stopped" } }, nowMs)).toBeNull();
    expect(
      liveBackgroundTasks(
        {
          ...busy,
          backgroundTasks: { ...busy.backgroundTasks, lastActivityAt: "2026-10-10T11:29:00.000Z" },
        },
        nowMs,
      ),
    ).toBeNull();
    expect(liveBackgroundTasks({ session: busy.session, backgroundTasks: null }, nowMs)).toBeNull();
    // Servers predating the summary send nothing at all.
    expect(liveBackgroundTasks({ session: busy.session }, nowMs)).toBeNull();
  });

  it("names the work in the transcript", () => {
    expect(describeRunningBackgroundTasks(1)).toBe("1 background task running");
    expect(describeRunningBackgroundTasks(4)).toBe("4 background tasks running");
  });
});

describe("failed session resume", () => {
  const failed = {
    session: {
      status: "error",
      activeTurnId: null,
      lastError:
        "The provider received your message, but its turn state was lost. Use Resume to continue.",
    },
    pendingWork: null,
  };
  it("offers recovery with no assistant or error activity and a completed predecessor", () => {
    expect(
      canResumeFailedThreadSession({
        ...failed,
        latestTurn: { state: "completed" },
      } as typeof failed),
    ).toBe(true);
  });
  it("offers an explicit Resume when startup stopped a session but retained its error", () => {
    for (const status of ["stopped", "interrupted"])
      expect(
        canResumeFailedThreadSession({ ...failed, session: { ...failed.session, status } }),
      ).toBe(true);
  });
  it("does not duplicate active work or offer error recovery after a clean stop", () => {
    expect(canResumeFailedThreadSession({ ...failed, pendingWork: { state: "pending" } })).toBe(
      false,
    );
    for (const session of [
      { ...failed.session, activeTurnId: "native-turn" },
      { ...failed.session, status: "running" },
      { ...failed.session, status: "stopped", lastError: null },
      { ...failed.session, lastError: null },
    ])
      expect(canResumeFailedThreadSession({ ...failed, session })).toBe(false);
  });
});

describe("routine Muse polling notice", () => {
  const notice =
    "Muse live streaming is unavailable for this saved session. Activity will refresh every five seconds.";
  it("recognizes persisted summary and payload forms", () => {
    expect(isRoutineMusePollingNotice({ kind: "runtime.warning", summary: notice })).toBe(true);
    expect(
      isRoutineMusePollingNotice({
        kind: "runtime.warning",
        summary: "Runtime warning",
        payload: { message: notice },
      }),
    ).toBe(true);
  });
  it("hides only the recovered stale-anchor reattachment warning", () => {
    const summary = "Muse live streaming could not be reattached.";
    expect(
      isRoutineMusePollingNotice({
        kind: "runtime.warning",
        summary,
        payload: { detail: "ProviderAdapterRequestError: muse:notFound: unknown cursor anchor" },
      }),
    ).toBe(true);
    expect(
      isRoutineMusePollingNotice({
        kind: "runtime.warning",
        summary,
        payload: { detail: "authorization denied" },
      }),
    ).toBe(false);
    expect(
      isRoutineMusePollingNotice({
        kind: "runtime.error",
        summary,
        payload: { detail: "unknown cursor anchor" },
      }),
    ).toBe(false);
  });
  it("keeps actual failures and other provider warnings visible", () => {
    expect(isRoutineMusePollingNotice({ kind: "runtime.error", summary: notice })).toBe(false);
    expect(
      isRoutineMusePollingNotice({
        kind: "runtime.warning",
        summary: "Muse request failed: insufficient credits",
      }),
    ).toBe(false);
    expect(
      isRoutineMusePollingNotice({
        kind: "runtime.warning",
        summary: "Provider request is retrying",
      }),
    ).toBe(false);
  });
});

describe("thread pause", () => {
  it("reads why a provider stopped from its own words", () => {
    expect(classifyThreadPause("You've hit your usage limit")).toBe("usage-limit");
    expect(classifyThreadPause("HTTP 429: too many requests")).toBe("usage-limit");
    expect(classifyThreadPause("HTTP 402 Payment Required")).toBe("out-of-credits");
    expect(classifyThreadPause("403 Forbidden")).toBe("access-refused");
    expect(classifyThreadPause("Not logged in · Please run /login")).toBe("signed-out");
    expect(classifyThreadPause("model not found: grok-retired")).toBe("model-unavailable");
    expect(classifyThreadPause("API error: 503 service unavailable")).toBe("provider-unavailable");
    expect(classifyThreadPause("something else went wrong")).toBe("stopped");
  });

  it("says it in one short line", () => {
    expect(describeThreadPause("usage-limit", "Claude")).toBe("Claude is out of usage");
    expect(describeThreadPause("model-unavailable", "Claude")).toBe("This model isn't available");
    expect(describeThreadPause("signed-out", "Claude")).toBe("Claude isn't signed in");
  });
});

describe("otherThreadsPausedOn", () => {
  const paused = { threadId: "here", instanceId: "claude", model: "opus" };
  const thread = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    archivedAt: null,
    modelSelection: { instanceId: "claude", model: "opus" },
    session: { status: "error", activeTurnId: null, lastError: "You hit your limit" },
    pendingWork: null,
    ...overrides,
  });

  it("finds the other chats the same fix brings back", () => {
    expect(
      otherThreadsPausedOn([thread("here"), thread("a"), thread("b")], paused).map(({ id }) => id),
    ).toEqual(["a", "b"]);
  });

  it("leaves out other models, archives, queued work, and chats still running", () => {
    expect(
      otherThreadsPausedOn(
        [
          thread("model", { modelSelection: { instanceId: "claude", model: "sonnet" } }),
          thread("account", { modelSelection: { instanceId: "claude_work", model: "opus" } }),
          thread("archived", { archivedAt: "2026-11-01T00:00:00.000Z" }),
          thread("queued", { pendingWork: {} }),
          thread("running", { session: { status: "running", activeTurnId: "t", lastError: null } }),
        ],
        paused,
      ),
    ).toEqual([]);
  });

  it("leaves a chat the person stopped cleanly while still including reaped paused chats", () => {
    expect(
      otherThreadsPausedOn(
        [
          thread("clean-stop", {
            session: { status: "stopped", activeTurnId: null, lastError: null },
          }),
          thread("reaped-pause", {
            session: { status: "stopped", activeTurnId: null, lastError: "You hit your limit" },
          }),
        ],
        paused,
      ).map(({ id }) => id),
    ).toEqual(["reaped-pause"]);
  });

  it("leaves out the orchestrator, Agent Builder, and side chats whose main chat is gone", () => {
    expect(
      otherThreadsPausedOn(
        [
          thread(ORCHESTRATOR_THREAD_ID),
          thread(AGENT_BUILDER_THREAD_ID),
          thread("orphan-side", { isSideChat: true, sideChatParentThreadId: "gone" }),
          thread("archived-parent", { archivedAt: "2026-11-01T00:00:00.000Z" }),
          thread("side-of-archived", {
            isSideChat: true,
            sideChatParentThreadId: "archived-parent",
          }),
          thread("listed-side", { isSideChat: true, sideChatParentThreadId: "a" }),
          thread("a"),
        ],
        paused,
      ).map(({ id }) => id),
    ).toEqual(["listed-side", "a"]);
  });

  it("matches every paused model on the same provider instance when model is omitted", () => {
    expect(
      otherThreadsPausedOn(
        [
          thread("here"),
          thread("sonnet", { modelSelection: { instanceId: "claude", model: "sonnet" } }),
          thread("reaped-haiku", {
            modelSelection: { instanceId: "claude", model: "haiku" },
            session: { status: "stopped", activeTurnId: null, lastError: "You hit your limit" },
          }),
          thread("other-account", { modelSelection: { instanceId: "claude_2", model: "opus" } }),
        ],
        { threadId: "here", instanceId: "claude" },
      ).map(({ id }) => id),
    ).toEqual(["sonnet", "reaped-haiku"]);
  });
});

describe("otherUsageLockedThreads", () => {
  const thread = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    archivedAt: null,
    modelSelection: { instanceId: "claude_2", model: "claude-opus-5-5" },
    session: {
      status: "error",
      activeTurnId: null,
      lastError: "You've hit your usage limit",
      providerInstanceId: "claude_2",
    },
    pendingWork: null,
    ...overrides,
  });

  it("identifies usage-limit and out-of-credits pauses as usage locked, including reaped sessions", () => {
    expect(isUsageLockedPauseReason("usage-limit")).toBe(true);
    expect(isUsageLockedPauseReason("out-of-credits")).toBe(true);
    expect(isUsageLockedPauseReason("provider-unavailable")).toBe(false);
    expect(isUsageLockedPauseReason("signed-out")).toBe(false);
    expect(isThreadUsageLocked(thread("a"))).toBe(true);
    expect(
      isThreadUsageLocked(
        thread("reaped", {
          session: {
            status: "stopped",
            activeTurnId: null,
            lastError: "You've hit your weekly limit · resets Dec 5 · out of usage credits",
          },
        }),
      ),
    ).toBe(true);
    expect(
      isThreadUsageLocked(
        thread("clean-stop", {
          session: { status: "stopped", activeTurnId: null, lastError: null },
        }),
      ),
    ).toBe(false);
    expect(
      isThreadUsageLocked(
        thread("billing", {
          session: { status: "error", activeTurnId: null, lastError: "HTTP 402 Payment Required" },
        }),
      ),
    ).toBe(true);
    expect(
      isThreadUsageLocked(
        thread("outage", {
          session: { status: "error", activeTurnId: null, lastError: "API error: 503 overloaded" },
        }),
      ),
    ).toBe(false);
    expect(
      isThreadUsageLocked(
        thread("acp-dump", {
          session: {
            status: "stopped",
            activeTurnId: null,
            lastError:
              'logout":{}},"_meta":{"antigravity":{"tier":true,"turnUsage":true}}},"agentInfo":{"name":"Antigravity ACP Server"},"authMethods":[]}\nI1214 22:43:51.655360 84 auth.go:322] applyAuthResult: email=work@example.com, quotaProject=',
          },
        }),
      ),
    ).toBe(false);
  });

  it("suppresses pause resumption and usage-locked state for Vibe-managed and settled threads", () => {
    for (const id of [
      "vibe-item:abc:worker",
      "vibe-review:abc:1",
      "vibe-advisor:abc:start",
      "vibe-release:project-1",
      "vibe-deploy:release-1",
    ]) {
      const vibeThread = thread(id);
      expect(canResumeFailedThreadSession(vibeThread), id).toBe(false);
      expect(isThreadUsageLocked(vibeThread), id).toBe(false);
    }

    const settledThread = thread("settled-chat", { settledOverride: "settled" });
    expect(canResumeFailedThreadSession(settledThread)).toBe(false);
    expect(isThreadUsageLocked(settledThread)).toBe(false);

    const unsettledThread = thread("active-chat", { settledOverride: "active" });
    expect(canResumeFailedThreadSession(unsettledThread)).toBe(true);
    expect(isThreadUsageLocked(unsettledThread)).toBe(true);
  });

  it("finds other usage-locked chats across models/providers and puts the source provider first", () => {
    const result = otherUsageLockedThreads(
      [
        thread("here"),
        thread("other-provider", {
          modelSelection: { instanceId: "codex", model: "gpt-6" },
          session: {
            status: "error",
            activeTurnId: null,
            lastError: "HTTP 429 rate limit exceeded",
            providerInstanceId: "codex",
          },
        }),
        thread("same-provider-other-model", {
          modelSelection: { instanceId: "claude_2", model: "claude-fable-5-2" },
        }),
        thread("same-provider-reaped", {
          session: {
            status: "stopped",
            activeTurnId: null,
            lastError: "You've hit your weekly limit · out of usage credits",
            providerInstanceId: "claude_2",
          },
        }),
      ],
      {
        excludeThreadId: "here",
        targetInstanceId: "antigravity",
        targetModel: "gemini-4-neon-xhigh",
        preferredInstanceId: "claude_2",
      },
    );

    expect(result.map(({ id }) => id)).toEqual([
      "same-provider-other-model",
      "same-provider-reaped",
      "other-provider",
    ]);
  });

  it("excludes chats already on the target model, non-usage errors, archives, queued, running, and cleanly stopped chats", () => {
    const result = otherUsageLockedThreads(
      [
        thread("already-target", {
          modelSelection: { instanceId: "antigravity", model: "gemini-4-neon-xhigh" },
          session: {
            status: "error",
            activeTurnId: null,
            lastError: "quota exceeded",
            providerInstanceId: "antigravity",
          },
        }),
        thread("outage", {
          session: {
            status: "error",
            activeTurnId: null,
            lastError: "API error: 503 service unavailable",
            providerInstanceId: "claude_2",
          },
        }),
        thread("archived", { archivedAt: "2026-11-01T00:00:00.000Z" }),
        thread("queued", { pendingWork: {} }),
        thread("running", {
          session: { status: "running", activeTurnId: "t", lastError: null },
        }),
        thread("cleanly-stopped", {
          session: { status: "stopped", activeTurnId: null, lastError: null },
        }),
      ],
      {
        excludeThreadId: "here",
        targetInstanceId: "antigravity",
        targetModel: "gemini-4-neon-xhigh",
      },
    );

    expect(result).toEqual([]);
  });

  it("can restrict matches to a single provider instance", () => {
    const result = otherUsageLockedThreads(
      [
        thread("claude-locked"),
        thread("codex-locked", {
          modelSelection: { instanceId: "codex", model: "gpt-6" },
          session: {
            status: "error",
            activeTurnId: null,
            lastError: "rate limit",
            providerInstanceId: "codex",
          },
        }),
      ],
      {
        excludeThreadId: "here",
        targetInstanceId: "antigravity",
        targetModel: "gemini-4-neon-xhigh",
        restrictToInstanceId: "claude_2",
      },
    );

    expect(result.map(({ id }) => id)).toEqual(["claude-locked"]);
  });
});

describe("findUsageLockedSwitchTargets", () => {
  const macEnv = EnvironmentId.make("studio-mac");
  const pcEnv = EnvironmentId.make("studio-pc");
  const makeConfig = (
    envId: EnvironmentId,
    label: string,
    providers: ServerConfig["providers"],
    threadModelPolicies: ServerConfig["settings"]["threadModelPolicies"] = {},
  ): ServerConfig =>
    ({
      environment: {
        environmentId: envId,
        label,
        capabilities: { pausedThreadBulkResume: true },
      },
      providers,
      settings: { threadModelPolicies },
    }) as unknown as ServerConfig;

  const makeProvider = (
    instanceId: string,
    driver: string,
    models: ReadonlyArray<string>,
  ): ServerConfig["providers"][number] =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      displayName: driver,
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: models.map((slug) => ({ slug, name: slug, isDefault: slug === models[0] })),
    }) as unknown as ServerConfig["providers"][number];

  const makeShell = (
    envId: EnvironmentId,
    id: string,
    overrides: Partial<EnvironmentThreadShell> = {},
  ): EnvironmentThreadShell => ({
    environmentId: envId,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: id,
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude_2"),
      model: "claude-opus-5-5",
    },
    runtimeMode: "full-access",
    interactionMode: "agent",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: {
      threadId: ThreadId.make(id),
      status: "stopped",
      providerName: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claude_2"),
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: "You've hit your weekly limit · resets Dec 5 · out of usage credits",
      updatedAt: "2026-11-30T06:15:00.000Z",
    },
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  });

  it("finds reaped, cross-provider, and remote usage-locked chats while honoring policies", () => {
    const restrictedId = ThreadId.make("restricted");
    const configs = new Map<EnvironmentId, ServerConfig>([
      [
        macEnv,
        makeConfig(
          macEnv,
          "Studio Mac",
          [
            makeProvider("claude_2", "claudeAgent", ["claude-opus-5-5"]),
            makeProvider("antigravity", "antigravity", ["gemini-4-neon-xhigh"]),
          ],
          {
            [restrictedId]: {
              mode: "allow",
              models: [
                {
                  instanceId: ProviderInstanceId.make("claude_2"),
                  model: "claude-opus-5-5",
                },
              ],
            },
          },
        ),
      ],
      [
        pcEnv,
        makeConfig(pcEnv, "Studio PC", [
          makeProvider("agy_pc", "antigravity", ["gemini-4-neon-xhigh"]),
        ]),
      ],
    ]);

    const targets = findUsageLockedSwitchTargets({
      sourceEnvironmentId: macEnv,
      excludeThreadId: ThreadId.make("current"),
      preferredInstanceId: "claude_2",
      targetSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon-xhigh",
      },
      threads: [
        makeShell(macEnv, "current"),
        makeShell(macEnv, "other-provider-locked", {
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
          session: {
            threadId: ThreadId.make("other-provider-locked"),
            status: "error",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "HTTP 429 rate limit exceeded",
            updatedAt: "2026-11-30T06:20:00.000Z",
          },
        }),
        makeShell(macEnv, "reaped-same-provider"),
        makeShell(macEnv, restrictedId),
        makeShell(pcEnv, "pc-locked"),
      ],
      configsByEnvironment: configs,
    });

    expect(
      targets.map((target) => ({
        env: target.environmentId,
        id: target.thread.id,
        targetInstance: target.targetSelection.instanceId,
        label: target.environmentLabel,
      })),
    ).toEqual([
      {
        env: macEnv,
        id: "reaped-same-provider",
        targetInstance: "antigravity",
        label: null,
      },
      {
        env: macEnv,
        id: "other-provider-locked",
        targetInstance: "antigravity",
        label: null,
      },
      {
        env: pcEnv,
        id: "pc-locked",
        targetInstance: "agy_pc",
        label: "Studio PC",
      },
    ]);
  });

  it("offers every chat on the same provider kind and model class, whatever its state", () => {
    const configs = new Map<EnvironmentId, ServerConfig>([
      [
        macEnv,
        makeConfig(macEnv, "Studio Mac", [
          makeProvider("claude_2", "claudeAgent", ["claude-opus-5-5", "claude-sonnet-5-5"]),
          makeProvider("claude_3", "claudeAgent", ["claude-opus-4-1", "claude-opus-5-5"]),
          makeProvider("codex", "codex", ["gpt-6"]),
        ]),
      ],
    ]);
    const session = (
      id: string,
      instanceId: string,
      status: NonNullable<EnvironmentThreadShell["session"]>["status"],
      overrides: Partial<NonNullable<EnvironmentThreadShell["session"]>> = {},
    ) => ({
      threadId: ThreadId.make(id),
      status,
      providerName: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make(instanceId),
      runtimeMode: "full-access" as const,
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-11-30T06:20:00.000Z",
      ...overrides,
    });

    const targets = findUsageLockedSwitchTargets({
      sourceEnvironmentId: macEnv,
      excludeThreadId: ThreadId.make("current"),
      targetSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
      threads: [
        makeShell(macEnv, "current"),
        makeShell(macEnv, "paused-opus"),
        makeShell(macEnv, "working-old-opus", {
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude_3"),
            model: "claude-opus-4-1",
          },
          session: session("working-old-opus", "claude_3", "running", {
            activeTurnId: TurnId.make("turn-1"),
          }),
        }),
        makeShell(macEnv, "idle-opus", {
          session: session("idle-opus", "claude_2", "ready"),
        }),
        makeShell(macEnv, "sonnet", {
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude_2"),
            model: "claude-sonnet-5-5",
          },
          session: session("sonnet", "claude_2", "ready"),
        }),
        makeShell(macEnv, "archived-opus", { archivedAt: "2026-11-30T07:00:00.000Z" }),
        makeShell(macEnv, ORCHESTRATOR_THREAD_ID, {
          session: session(ORCHESTRATOR_THREAD_ID, "claude_2", "ready"),
        }),
        makeShell(macEnv, "orphan-side-opus", {
          isSideChat: true,
          sideChatParentThreadId: ThreadId.make("deleted-main"),
          session: session("orphan-side-opus", "claude_2", "ready"),
        }),
        makeShell(macEnv, "already-codex", {
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
          session: session("already-codex", "codex", "ready"),
        }),
      ],
      configsByEnvironment: configs,
      match: { kind: "similar-config", driver: "claudeAgent", modelClass: "claude-opus" },
    });

    expect(targets.map((target) => [target.thread.id, target.status])).toEqual([
      ["paused-opus", "paused"],
      ["working-old-opus", "working"],
      ["idle-opus", "idle"],
    ]);
  });

  it("reads a chat Settings already moved by its saved assignment, not its idle session", () => {
    const configs = new Map<EnvironmentId, ServerConfig>([
      [
        macEnv,
        makeConfig(macEnv, "Studio Mac", [
          makeProvider("claude_2", "claudeAgent", ["claude-opus-5-5"]),
          makeProvider("claude_3", "claudeAgent", ["claude-opus-5-5"]),
        ]),
      ],
    ]);
    const onClaude3 = (
      id: string,
      status: NonNullable<EnvironmentThreadShell["session"]>["status"],
    ) => ({
      threadId: ThreadId.make(id),
      status,
      providerName: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claude_3"),
      runtimeMode: "full-access" as const,
      activeTurnId: status === "running" ? TurnId.make(`turn-${id}`) : null,
      lastError: null,
      updatedAt: "2026-12-09T20:55:00.000Z",
    });
    const claude2 = { instanceId: ProviderInstanceId.make("claude_2"), model: "claude-opus-5-5" };

    const targets = findUsageLockedSwitchTargets({
      sourceEnvironmentId: macEnv,
      excludeThreadId: ThreadId.make("current"),
      targetSelection: claude2,
      threads: [
        makeShell(macEnv, "current", { session: onClaude3("current", "ready") }),
        // Moved by Settings, still holding an idle Claude 3 session: its next
        // turn runs on Claude 2, so it is not offered again.
        makeShell(macEnv, "moved-idle", {
          modelSelection: claude2,
          session: onClaude3("moved-idle", "ready"),
        }),
        // Moved, but its running turn is still on Claude 3.
        makeShell(macEnv, "moved-working", {
          modelSelection: claude2,
          session: onClaude3("moved-working", "running"),
        }),
        // Paused on Claude 3's usage limit after being moved: saving the
        // assignment did not resume it, so it is still offered.
        makeShell(macEnv, "moved-paused", {
          modelSelection: claude2,
          session: {
            ...onClaude3("moved-paused", "error"),
            lastError: "You've hit your usage limit",
          },
        }),
        makeShell(macEnv, "still-claude-3", {
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude_3"),
            model: "claude-opus-5-5",
          },
          session: onClaude3("still-claude-3", "ready"),
        }),
      ],
      configsByEnvironment: configs,
      match: { kind: "similar-config", driver: "claudeAgent", modelClass: "claude-opus" },
    });

    expect(targets.map((target) => [target.thread.id, target.status])).toEqual([
      ["moved-working", "working"],
      ["moved-paused", "paused"],
      ["still-claude-3", "idle"],
    ]);
  });

  it("routes bulk usage-locked switches to each environment's Shared Backend model on supporting providers", () => {
    const agyId = ProviderInstanceId.make("antigravity");
    const codexId = ProviderInstanceId.make("codex");
    const sharedProvider = (models: ReadonlyArray<string>): ServerProvider => ({
      ...makeProvider(agyId, "antigravity", models),
      runtimeCapabilities: {
        taskStop: true,
        textGeneration: true,
        threadRollback: true,
        threadFork: true,
        modelSwitchRequiresNewThread: false,
        sharedBackend: true,
      },
    });
    const localConfig: ServerConfig = {
      ...makeConfig(macEnv, "Studio Mac", [
        makeProvider(codexId, "codex", ["gpt-5"]),
        sharedProvider(["gemini-default", "gemini-local-shared"]),
      ]),
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        chatMode: "shared-backend",
        sharedBackend: {
          ...DEFAULT_SERVER_SETTINGS.sharedBackend,
          instances: {
            [agyId]: {
              modelSelection: { instanceId: agyId, model: "gemini-local-shared" },
            },
          },
        },
      },
    };
    const remoteConfig: ServerConfig = {
      ...makeConfig(pcEnv, "Studio PC", [
        makeProvider(codexId, "codex", ["gpt-5"]),
        sharedProvider(["gemini-default", "gemini-remote-shared"]),
      ]),
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        chatMode: "shared-backend",
        sharedBackend: {
          ...DEFAULT_SERVER_SETTINGS.sharedBackend,
          instances: {
            [agyId]: {
              modelSelection: { instanceId: agyId, model: "gemini-remote-shared" },
            },
          },
        },
      },
    };
    const pausedCodex = (env: EnvironmentId, id: string) =>
      makeShell(env, id, {
        modelSelection: { instanceId: codexId, model: "gpt-5" },
        session: {
          threadId: ThreadId.make(id),
          status: "error",
          providerName: "codex",
          providerInstanceId: codexId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "You've hit your usage limit",
          updatedAt: "2026-12-09T20:55:00.000Z",
        },
      });

    const targets = findUsageLockedSwitchTargets({
      sourceEnvironmentId: macEnv,
      excludeThreadId: ThreadId.make("current"),
      targetSelection: { instanceId: agyId, model: "gemini-default" },
      threads: [
        pausedCodex(macEnv, "current"),
        pausedCodex(macEnv, "local-paused"),
        pausedCodex(pcEnv, "remote-paused"),
      ],
      configsByEnvironment: new Map([
        [macEnv, localConfig],
        [pcEnv, remoteConfig],
      ]),
    });

    expect(
      targets.map((target) => [
        target.environmentId,
        target.thread.id,
        target.targetSelection.model,
      ]),
    ).toEqual([
      [macEnv, ThreadId.make("local-paused"), "gemini-local-shared"],
      [pcEnv, ThreadId.make("remote-paused"), "gemini-remote-shared"],
    ]);
  });
});

describe("thoughtExcerpt", () => {
  it("previews a folded thought by its first line of prose", () => {
    expect(thoughtExcerpt("**Reading the build log**\n\nThe linker step fails.")).toBe(
      "Reading the build log",
    );
    expect(thoughtExcerpt("\n\n## Plan\nmore")).toBe("Plan");
    expect(thoughtExcerpt("- `checking` the *cache*")).toBe("checking the cache");
    expect(thoughtExcerpt("x".repeat(200))).toBe(`${"x".repeat(160)}…`);
    expect(thoughtExcerpt("   ")).toBe("");
  });

  it("marks short single-line thoughts as having no hidden content to expand", () => {
    expect(describeFoldedThought("I'm thinking through how to approach this.")).toEqual({
      excerpt: "I'm thinking through how to approach this.",
      hasHiddenContent: false,
    });
    expect(describeFoldedThought("**Checking the config.**")).toEqual({
      excerpt: "Checking the config.",
      hasHiddenContent: false,
    });
    expect(describeFoldedThought("   ")).toEqual({
      excerpt: "",
      hasHiddenContent: false,
    });
  });

  it("keeps multi-line, long, linked, and fenced thoughts expandable", () => {
    expect(
      describeFoldedThought("I'm thinking through how to approach this.\n\nFirst, check the logs."),
    ).toEqual({
      excerpt: "I'm thinking through how to approach this.",
      hasHiddenContent: true,
    });
    expect(describeFoldedThought("x".repeat(200))).toEqual({
      excerpt: `${"x".repeat(160)}…`,
      hasHiddenContent: true,
    });
    expect(describeFoldedThought("See [the guide](https://example.com) first.")).toEqual({
      excerpt: "See [the guide](https://example.com) first.",
      hasHiddenContent: true,
    });
    expect(describeFoldedThought("```\nstep\n```")).toEqual({
      excerpt: "step",
      hasHiddenContent: true,
    });
  });
});

describe("tool output display helpers", () => {
  it("strips inline markdown markers for single-line previews", () => {
    expect(
      stripInlineMarkdownPreview(
        "## **Summary:** Read [docs](https://example.com) and `config.ts`",
      ),
    ).toBe("Summary: Read docs and config.ts");
  });

  it("hides duplicate or truncated preview subtitles while keeping distinct command previews", () => {
    const fullReport = [
      "## Review Notes",
      "",
      "1. **Check layout spacing:** Verify alignment across desktop and mobile panels.",
      "2. **Check error states:** Confirm retry actions are clear and accessible.",
    ].join("\n");

    expect(
      shouldShowToolOutputPreview(
        "1. **Check layout spacing:** Verify alignment across...",
        fullReport,
      ),
    ).toBe(false);
    expect(
      shouldShowToolOutputPreview(
        "2. Check error states: Confirm retry actions are clear…",
        fullReport,
      ),
    ).toBe(false);
    expect(shouldShowToolOutputPreview(fullReport, fullReport)).toBe(false);
    expect(shouldShowToolOutputPreview("   ", fullReport)).toBe(false);

    expect(
      shouldShowToolOutputPreview(
        "pnpm exec vp test run src/app.test.ts",
        "PASS src/app.test.ts\n12 tests passed",
      ),
    ).toBe(true);
  });

  it("selects markdown rendering for subagent prose and keeps plain command logs monospace", () => {
    expect(
      shouldRenderActivityOutputAsMarkdown({
        outputFormat: "markdown",
        sourceActivityKind: "task.completed",
        content: "Done.",
      }),
    ).toBe(true);
    expect(
      shouldRenderActivityOutputAsMarkdown({
        outputFormat: "plain",
        sourceActivityKind: "task.completed",
        content: "**Exit 1** in build script",
      }),
    ).toBe(false);
    expect(
      shouldRenderActivityOutputAsMarkdown({
        sourceActivityKind: "task.completed",
        content: "1. **Verify layout:** Check margins on narrow screens.",
      }),
    ).toBe(true);
    expect(
      shouldRenderActivityOutputAsMarkdown({
        sourceActivityKind: "tool.completed",
        content: "1. **Not rendered as markdown for generic tool stdout**",
      }),
    ).toBe(false);
  });
});

describe("shared pending approvals and user inputs", () => {
  const question = {
    id: "q1",
    header: "Choice",
    question: "Proceed?",
    options: [{ label: "Yes", description: "Continue" }],
    multiSelect: false,
  };

  it("prioritizes live current-turn user inputs ahead of stale prior-turn questions", () => {
    const activities: ReadonlyArray<OrchestrationThreadActivity> = [
      {
        id: EventId.make("evt-old"),
        tone: "info",
        kind: "user-input.requested",
        summary: "Asked",
        createdAt: "2026-12-05T10:00:00.000Z",
        turnId: TurnId.make("turn-1"),
        sequence: 1,
        payload: { requestId: "req-stale", questions: [question] },
      },
      {
        id: EventId.make("evt-live"),
        tone: "info",
        kind: "user-input.requested",
        summary: "Asked",
        createdAt: "2026-12-05T10:05:00.000Z",
        turnId: TurnId.make("turn-2"),
        sequence: 2,
        payload: { requestId: "req-live", questions: [question] },
      },
    ];

    expect(derivePendingUserInputs(activities).map((entry) => entry.requestId)).toEqual([
      "req-stale",
      "req-live",
    ]);
    expect(
      derivePendingUserInputs(activities, TurnId.make("turn-2")).map((entry) => entry.requestId),
    ).toEqual(["req-live", "req-stale"]);
  });

  it("derives dynamic_tool_call approvals consistently for both web and mobile", () => {
    const activities: ReadonlyArray<OrchestrationThreadActivity> = [
      {
        id: EventId.make("evt-app"),
        tone: "approval",
        kind: "approval.requested",
        summary: "Approval",
        createdAt: "2026-12-05T10:00:00.000Z",
        turnId: TurnId.make("turn-1"),
        sequence: 1,
        payload: { requestId: "req-1", requestType: "dynamic_tool_call" },
      },
    ];
    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-1",
        requestKind: "command",
        createdAt: "2026-12-05T10:00:00.000Z",
      },
    ]);
  });

  it("formats and groups usage-locked bulk switch choices consistently across environments", () => {
    const localEnv = EnvironmentId.make("env-local");
    const remoteEnv = EnvironmentId.make("env-remote");
    const codexInstance = ProviderInstanceId.make("codex-default");
    const claudeInstance = ProviderInstanceId.make("claude-default");
    const makeConfig = (
      envId: EnvironmentId,
      label: string,
      providers: ServerConfig["providers"],
    ): ServerConfig =>
      ({
        environment: {
          id: envId,
          label,
          capabilities: { pausedThreadBulkResume: true },
        },
        providers,
        settings: {},
      }) as unknown as ServerConfig;

    const configsByEnvironment = new Map<EnvironmentId, ServerConfig>([
      [
        localEnv,
        makeConfig(localEnv, "Studio Mac", [
          {
            instanceId: codexInstance,
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          } as unknown as ServerConfig["providers"][number],
        ]),
      ],
      [
        remoteEnv,
        makeConfig(remoteEnv, "Build Box", [
          {
            instanceId: claudeInstance,
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            models: [{ slug: "claude-sonnet-4-6", name: "Sonnet 4.6" }],
          } as unknown as ServerConfig["providers"][number],
        ]),
      ],
    ]);

    const threadA = {
      id: ThreadId.make("thread-a"),
      environmentId: localEnv,
      projectId: ProjectId.make("proj-1"),
      title: "Fix shader",
      modelSelection: { instanceId: codexInstance, model: "gpt-5.4" },
      session: { status: "error", providerInstanceId: codexInstance },
    } as unknown as EnvironmentThreadShell;
    const threadB = {
      id: ThreadId.make("thread-b"),
      environmentId: localEnv,
      projectId: ProjectId.make("proj-1"),
      title: "Fix tests",
      modelSelection: { instanceId: codexInstance, model: "gpt-5.4" },
      session: { status: "error", providerInstanceId: codexInstance },
    } as unknown as EnvironmentThreadShell;
    const threadC = {
      id: ThreadId.make("thread-c"),
      environmentId: remoteEnv,
      projectId: ProjectId.make("proj-2"),
      title: "Remote build",
      modelSelection: { instanceId: claudeInstance, model: "claude-sonnet-4-6" },
      session: { status: "error", providerInstanceId: claudeInstance },
    } as unknown as EnvironmentThreadShell;

    const targetLocal = { instanceId: claudeInstance, model: "claude-opus-4-6" };
    const targetRemote = { instanceId: claudeInstance, model: "claude-opus-4-6" };

    const choices = formatUsageLockedSwitchChoices({
      targets: [
        {
          environmentId: localEnv,
          thread: threadA,
          targetSelection: targetLocal,
          environmentLabel: null,
          status: "paused",
        },
        {
          environmentId: remoteEnv,
          thread: threadC,
          targetSelection: targetRemote,
          environmentLabel: "Build Box",
          status: "paused",
        },
        {
          environmentId: localEnv,
          thread: threadB,
          targetSelection: targetLocal,
          environmentLabel: null,
          status: "paused",
        },
      ],
      configsByEnvironment,
    });

    expect(choices.map((choice) => [choice.status, choice.environmentLabel])).toEqual([
      ["paused", null],
      ["paused", "Build Box"],
      ["paused", null],
    ]);
    expect(choices).toMatchObject([
      {
        id: `${localEnv}:${threadA.id}`,
        environmentId: localEnv,
        threadId: threadA.id,
        targetSelection: targetLocal,
        title: "Fix shader",
        currentModelLabel: "Codex · GPT-5.4",
      },
      {
        id: `${remoteEnv}:${threadC.id}`,
        environmentId: remoteEnv,
        threadId: threadC.id,
        targetSelection: targetRemote,
        title: "Remote build",
        currentModelLabel: "Build Box · Claude · Sonnet 4.6",
      },
      {
        id: `${localEnv}:${threadB.id}`,
        environmentId: localEnv,
        threadId: threadB.id,
        targetSelection: targetLocal,
        title: "Fix tests",
        currentModelLabel: "Codex · GPT-5.4",
      },
    ]);

    expect(groupUsageLockedChoicesByEnvironment(choices)).toEqual([
      {
        environmentId: localEnv,
        targetSelection: targetLocal,
        threadIds: [threadA.id, threadB.id],
      },
      {
        environmentId: remoteEnv,
        targetSelection: targetRemote,
        threadIds: [threadC.id],
      },
    ]);
  });
});
