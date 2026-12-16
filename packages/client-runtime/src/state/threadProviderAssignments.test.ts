import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type OrchestrationSession,
  type ServerProvider,
} from "@t3tools/contracts";
import { isSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { describe, expect, it } from "vite-plus/test";

import {
  applyThreadAssignments,
  assignEffort,
  assignProvider,
  assignableProvider,
  buildBulkThreadAssignments,
  describeThreadAssignmentOutcome,
  isAssignableThread,
  isBulkSwitchableThread,
  pausedOnAnotherInstance,
  type RunningTurnSwitch,
  runningTurnSwitch,
  runsOnAnotherInstance,
} from "./threadProviderAssignments.ts";

const primary = ProviderInstanceId.make("codex");
const alternate = ProviderInstanceId.make("codex-second");
const current: ModelSelection = {
  instanceId: primary,
  model: "existing",
  options: [
    { id: "reasoningEffort", value: "low" },
    { id: "serviceTier", value: "fast" },
  ],
};

const provider: ServerProvider = {
  instanceId: alternate,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-01T00:00:00.000Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "replacement",
      name: "Replacement",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
    {
      slug: "existing",
      name: "Existing",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Effort",
            type: "select",
            options: [
              { id: "low", label: "Low", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "serviceTier",
            label: "Service tier",
            type: "select",
            options: [
              { id: "default", label: "Standard", isDefault: true },
              { id: "fast", label: "Fast" },
            ],
          },
        ],
      },
    },
  ],
};

describe("chat provider assignments", () => {
  it("preserves the existing model and its options when switching accounts", () => {
    expect(assignProvider(current, provider)).toEqual({ ...current, instanceId: alternate });
  });

  it("uses the target default and resets incompatible options when the previous model is absent", () => {
    expect(assignProvider(current, { ...provider, models: provider.models.slice(0, 1) })).toEqual({
      instanceId: alternate,
      model: "replacement",
    });
  });

  it("edits one supported option without overwriting the rest", () => {
    expect(assignEffort(current, provider, "high").options).toEqual([
      { id: "serviceTier", value: "fast" },
      { id: "reasoningEffort", value: "high" },
    ]);
    expect(assignEffort(current, provider, "unsupported")).toBe(current);
  });

  it("excludes disabled, signed-out, and model-less accounts", () => {
    expect(assignableProvider(provider)).toBe(true);
    expect(assignableProvider({ ...provider, enabled: false })).toBe(false);
    expect(assignableProvider({ ...provider, auth: { status: "unauthenticated" } })).toBe(false);
    expect(assignableProvider({ ...provider, models: [] })).toBe(false);
  });

  it("can stage a model by itself and leave incompatible rows alone", () => {
    const claude: ServerProvider = {
      ...provider,
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      models: provider.models.slice(0, 1),
    };
    const first = { id: "first", modelSelection: { ...current, instanceId: alternate } };
    const second = {
      id: "second",
      modelSelection: { instanceId: claude.instanceId, model: "replacement" },
    };
    const plan = buildBulkThreadAssignments(
      [first, second],
      [provider, claude],
      (_row, account) => account,
      { model: "existing" },
    );
    expect(plan.models.map(({ id }) => id)).toEqual(["replacement", "existing"]);
    expect(plan.efforts.map(({ id }) => id)).toEqual(["low", "high"]);
    expect(plan.changes).toEqual([]);
    const changed = buildBulkThreadAssignments(
      [first, second],
      [provider, claude],
      (_row, account) => account,
      { model: "replacement" },
    );
    expect(changed.changes).toEqual([
      { row: first, selection: { instanceId: alternate, model: "replacement" } },
    ]);
  });

  it("applies provider, account, model, and effort as one compatible selection", () => {
    const first = { id: "first", modelSelection: { ...current, model: "other" } };
    const second = { id: "second", modelSelection: { ...current, model: "other" } };
    const plan = buildBulkThreadAssignments(
      [first, second],
      [provider],
      (row, account) =>
        row === second ? { ...account, models: account.models.slice(0, 1) } : account,
      { provider: "codex", account: alternate, model: "existing", effort: "low" },
    );
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0]).toMatchObject({
      row: first,
      selection: {
        instanceId: alternate,
        model: "existing",
        options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
      },
    });
  });

  const session = (
    status: OrchestrationSession["status"],
    activeTurnId: string | null,
    instanceId = primary,
    lastError: string | null = null,
  ): OrchestrationSession => ({
    threadId: ThreadId.make("thread"),
    status,
    providerName: "codex",
    providerInstanceId: instanceId,
    runtimeMode: "full-access",
    activeTurnId: activeTurnId === null ? null : TurnId.make(activeTurnId),
    lastError,
    updatedAt: "2026-11-29T23:12:00.000Z",
  });
  const chat = (
    id: string,
    state: OrchestrationSession | null,
    modelSelection: ModelSelection = current,
    backgroundTasks: { count: number; startedAt: string; lastActivityAt: string } | null = null,
    pendingWork: {
      readonly kind: string;
      readonly state: string;
      readonly since: string;
    } | null = null,
  ) => ({
    id,
    modelSelection,
    session: state,
    backgroundTasks,
    pendingWork,
    runtimeMode: "approval-required" as const,
    interactionMode: "agent" as const,
  });
  const target: ModelSelection = {
    instanceId: alternate,
    model: "replacement",
    options: [{ id: "reasoningEffort", value: "high" }],
  };

  /** Runs Apply against chats that can change while it works through them. */
  async function apply(
    rows: ReadonlyArray<ReturnType<typeof chat>>,
    options: {
      readonly serverGuardsRunningTurn?: boolean;
      readonly selection?: ModelSelection;
      readonly afterSave?: (id: string) => ReturnType<typeof chat> | undefined;
      readonly save?: (id: string) => Promise<boolean>;
      readonly resumePaused?: (
        paused: ReadonlyArray<{
          readonly row: ReturnType<typeof chat>;
          readonly selection: ModelSelection;
        }>,
      ) => Promise<number>;
    } = {},
  ) {
    const live = new Map(rows.map((row) => [row.id, row]));
    const saved: string[] = [];
    const switched: Array<{ id: string; request: RunningTurnSwitch }> = [];
    const resumed: Array<{ id: string; selection: ModelSelection }> = [];
    let next = 0;
    const outcome = await applyThreadAssignments(
      rows.map((row) => ({ row, selection: options.selection ?? target })),
      {
        save: async (row) => {
          const accepted = (await options.save?.(row.id)) ?? true;
          if (accepted) saved.push(row.id);
          const changed = options.afterSave?.(row.id);
          if (changed) live.set(row.id, changed);
          return accepted;
        },
        switchRunningTurn: async (row, request) => {
          switched.push({ id: row.id, request });
          return true;
        },
        resumePaused: async (paused) => {
          for (const entry of paused)
            resumed.push({ id: entry.row.id, selection: entry.selection });
          return options.resumePaused ? options.resumePaused(paused) : paused.length;
        },
        latest: (row) => live.get(row.id),
        newId: () => `id-${(next += 1)}`,
        serverGuardsRunningTurn: options.serverGuardsRunningTurn ?? true,
      },
    );
    return { outcome, saved, switched, resumed };
  }

  it("hands a working chat to its new assignment, resumes paused or failed chats, and only saves the others", async () => {
    // 2026-11-29: a chat mid-turn kept running on its old provider for six
    // minutes after Apply, because Apply only saved the assignment.
    const { outcome, saved, switched, resumed } = await apply([
      chat("working", session("running", "turn-1")),
      chat("stopped", session("stopped", null)),
      chat("ready", session("ready", null)),
      chat("interrupted", session("interrupted", null)),
      chat("error-no-message", session("error", null)),
      chat("usage-paused", session("error", null, primary, "You hit your usage limit")),
      chat("failed-resumable", session("error", null, primary, "Provider crashed")),
      chat("reaped-paused", session("stopped", null, primary, "Rate limit exceeded")),
      chat(
        "already-retrying",
        session("error", null, primary, "You hit your usage limit"),
        current,
        null,
        { kind: "startup-resume", state: "waiting", since: "2026-11-29T23:12:00.000Z" },
      ),
      chat("stale-turn-id", session("stopped", "turn-9")),
      chat("never-started", null),
    ]);
    expect(saved).toHaveLength(11);
    expect(switched.map(({ id }) => id)).toEqual(["working"]);
    expect(resumed.map(({ id }) => id)).toEqual([
      "usage-paused",
      "failed-resumable",
      "reaped-paused",
    ]);
    expect(resumed.map(({ selection }) => selection)).toEqual([target, target, target]);
    const request = switched[0]!.request;
    expect(request).toMatchObject({
      messageId: "id-1",
      modelSelection: target,
      runtimeMode: "approval-required",
      interactionMode: "agent",
      expectedActiveTurnId: "turn-1",
    });
    expect(isSettingsUpdatePrompt(request.text)).toBe(true);
    expect(request.text).toContain("replacement with high effort");
    expect(outcome).toEqual({ saved: 11, failed: 0, switching: 1, resuming: 3 });
    expect(describeThreadAssignmentOutcome(outcome, 2)).toBe(
      "11 chats updated. 1 working chat is switching now. 3 paused chats are resuming. 2 unchanged.",
    );
  });

  it("resumes a paused chat whose assignment was saved earlier on another instance", async () => {
    const row = chat(
      "saved-earlier",
      session("error", null, primary, "You hit your usage limit"),
      target,
    );
    expect(pausedOnAnotherInstance(row, target)).toBe(true);
    expect(pausedOnAnotherInstance(chat("idle", session("ready", null), target), target)).toBe(
      false,
    );
    const plan = buildBulkThreadAssignments([row], [provider], (_row, account) => account, {
      account: alternate,
    });
    expect(plan.changes).toEqual([{ row, selection: target }]);
    const { outcome, saved, resumed } = await apply([row]);
    expect(saved).toEqual([]);
    expect(resumed).toEqual([{ id: "saved-earlier", selection: target }]);
    expect(describeThreadAssignmentOutcome(outcome)).toBe("1 paused chat is resuming.");
  });

  it("does not resume a paused chat when saving its assignment fails", async () => {
    const { outcome, resumed } = await apply(
      [chat("offline-paused", session("error", null, primary, "You hit your usage limit"))],
      { save: async () => false },
    );
    expect(resumed).toEqual([]);
    expect(outcome).toEqual({ saved: 0, failed: 1, switching: 0, resuming: 0 });
  });

  it("aims the hand-off at the turn running after the save, not the one seen at Apply", async () => {
    const { switched } = await apply([chat("agent", session("running", "turn-1"))], {
      afterSave: () => chat("agent", session("running", "turn-2")),
    });
    expect(switched.map(({ request }) => request.expectedActiveTurnId)).toEqual(["turn-2"]);
  });

  it("starts nothing for a chat that stopped while its assignment was being saved", async () => {
    const { outcome, switched } = await apply([chat("finished", session("running", "turn-1"))], {
      afterSave: () => chat("finished", session("ready", null)),
    });
    expect(switched).toEqual([]);
    expect(outcome).toEqual({ saved: 1, failed: 0, switching: 0, resuming: 0 });
  });

  it("restarts a running turn for a new model on the same account, unless the turn began from it", async () => {
    const sameAccount: ModelSelection = { instanceId: primary, model: "replacement" };
    const running = await apply([chat("model-change", session("running", "turn-1"))], {
      selection: sameAccount,
    });
    expect(running.switched.map(({ id }) => id)).toEqual(["model-change"]);
    const rolled = await apply([chat("rolled", session("running", "turn-1"))], {
      selection: sameAccount,
      afterSave: () => chat("rolled", session("running", "turn-2")),
    });
    expect(rolled.switched).toEqual([]);
  });

  it("moves a chat whose assignment was saved earlier but whose turn still runs elsewhere", async () => {
    const row = chat("left-behind", session("running", "turn-1"), target);
    expect(runsOnAnotherInstance(row, target)).toBe(true);
    expect(runsOnAnotherInstance(chat("idle", session("ready", null), target), target)).toBe(false);
    const plan = buildBulkThreadAssignments([row], [provider], (_row, account) => account, {
      account: alternate,
    });
    expect(plan.changes).toEqual([{ row, selection: target }]);
    const { outcome, saved, switched } = await apply([row]);
    expect(saved).toEqual([]);
    expect(switched.map(({ id }) => id)).toEqual(["left-behind"]);
    expect(describeThreadAssignmentOutcome(outcome)).toBe("1 working chat is switching now.");
  });

  it("holds the hand-off behind background work instead of cutting it short", () => {
    const tasks = {
      count: 1,
      startedAt: "2026-11-29T23:00:00.000Z",
      lastActivityAt: "2026-11-29T23:11:00.000Z",
    };
    const held = runningTurnSwitch(
      chat("building", session("running", "turn-1"), current, tasks),
      target,
      () => "id",
    );
    expect(held?.messageId).toBe("held-user-message:background:selection:id");
    expect(
      runningTurnSwitch(chat("plain", session("running", "turn-1")), target, () => "id")?.messageId,
    ).toBe("id");
  });

  it("leaves running chats for their next turn on a server that cannot guard the hand-off", async () => {
    const { outcome, saved, switched } = await apply(
      [chat("working", session("running", "turn-1"))],
      {
        serverGuardsRunningTurn: false,
      },
    );
    expect(saved).toEqual(["working"]);
    expect(switched).toEqual([]);
    expect(describeThreadAssignmentOutcome(outcome)).toBe("1 chat updated.");
  });

  it("reports a chat it could not save and does not move it", async () => {
    const { outcome, switched } = await apply([chat("offline", session("running", "turn-1"))], {
      save: async () => false,
    });
    expect(switched).toEqual([]);
    expect(describeThreadAssignmentOutcome(outcome)).toBe("1 could not be updated.");
  });
});

describe("isAssignableThread", () => {
  it("hides archived chats, legacy Agent Builder threads, deleted-agent threads, and orphaned side chats", () => {
    const activeProject = {
      id: ThreadId.make("project-chat"),
      projectId: ProjectId.make("project-acme"),
      archivedAt: null,
      isSideChat: false,
      sideChatParentThreadId: null,
    };
    const archivedProject = {
      ...activeProject,
      id: ThreadId.make("archived-chat"),
      archivedAt: "2026-11-01T00:00:00.000Z",
    };
    const liveAgent = {
      id: ThreadId.make("agent-live-thread"),
      projectId: ProjectId.make("solla-agents"),
      archivedAt: null,
      isSideChat: false,
      sideChatParentThreadId: null,
    };
    const deletedAgent = {
      id: ThreadId.make("agent-deleted-thread"),
      projectId: ProjectId.make("solla-agents"),
      archivedAt: null,
      isSideChat: false,
      sideChatParentThreadId: null,
    };
    const legacyBuilder = {
      id: ThreadId.make("agent-builder:legacy-1"),
      projectId: ProjectId.make("solla-agents"),
      archivedAt: null,
      isSideChat: false,
      sideChatParentThreadId: null,
    };
    const liveSide = {
      id: ThreadId.make("side-live"),
      projectId: ProjectId.make("project-acme"),
      archivedAt: null,
      isSideChat: true,
      sideChatParentThreadId: activeProject.id,
    };
    const orphanSide = {
      id: ThreadId.make("side-orphan"),
      projectId: ProjectId.make("project-acme"),
      archivedAt: null,
      isSideChat: true,
      sideChatParentThreadId: ThreadId.make("deleted-parent"),
    };
    const archivedParentSide = {
      id: ThreadId.make("side-archived-parent"),
      projectId: ProjectId.make("project-acme"),
      archivedAt: null,
      isSideChat: true,
      sideChatParentThreadId: archivedProject.id,
    };
    const deletedAgentSide = {
      id: ThreadId.make("side-deleted-agent"),
      projectId: ProjectId.make("solla-agents"),
      archivedAt: null,
      isSideChat: true,
      sideChatParentThreadId: deletedAgent.id,
    };

    const all = [
      activeProject,
      archivedProject,
      liveAgent,
      deletedAgent,
      legacyBuilder,
      liveSide,
      orphanSide,
      archivedParentSide,
      deletedAgentSide,
    ];
    const byId = new Map(all.map((row) => [String(row.id), row]));
    const liveAgentThreadIds = new Set([String(liveAgent.id)]);

    const kept = all
      .filter((row) =>
        isAssignableThread(row, {
          getThread: (id) => byId.get(id),
          liveAgentThreadIds,
        }),
      )
      .map((row) => row.id);

    expect(kept).toEqual([activeProject.id, liveAgent.id, liveSide.id]);

    const vibeDeploy = {
      id: ThreadId.make("vibe-deploy:release-1"),
      projectId: ProjectId.make("project-acme"),
      archivedAt: null,
    };
    expect(
      isBulkSwitchableThread(vibeDeploy, {
        getThread: (id) => byId.get(id),
        liveAgentThreadIds,
      }),
    ).toBe(false);
    expect(
      pausedOnAnotherInstance(
        {
          id: "vibe-item:item-1:worker",
          session: {
            status: "stopped",
            activeTurnId: null,
            providerInstanceId: primary,
            lastError: "You've hit your usage limit",
          },
          pendingWork: null,
        },
        { instanceId: alternate, model: "replacement" },
      ),
    ).toBe(false);
    expect(
      pausedOnAnotherInstance(
        {
          id: "thread-settled",
          settledOverride: "settled",
          session: {
            status: "stopped",
            activeTurnId: null,
            providerInstanceId: primary,
            lastError: "You've hit your usage limit",
          },
          pendingWork: null,
        },
        { instanceId: alternate, model: "replacement" },
      ),
    ).toBe(false);
  });

  it("routes supporting providers to their shared backend model in Shared Backend mode while leaving dedicated providers and Standard mode unchanged", () => {
    const sharedInstance = ProviderInstanceId.make("antigravity");
    const sharedProvider: ServerProvider = {
      ...provider,
      instanceId: sharedInstance,
      driver: ProviderDriverKind.make("antigravity"),
      runtimeCapabilities: {
        taskStop: true,
        textGeneration: true,
        threadRollback: true,
        threadFork: true,
        modelSwitchRequiresNewThread: false,
        sharedBackend: true,
      },
    };
    const dedicatedProvider: ServerProvider = {
      ...provider,
      instanceId: alternate,
      driver: ProviderDriverKind.make("codex"),
      runtimeCapabilities: {
        taskStop: true,
        textGeneration: true,
        threadRollback: true,
        threadFork: true,
        modelSwitchRequiresNewThread: false,
        sharedBackend: false,
      },
    };
    const sharedSettings = {
      chatMode: "shared-backend" as const,
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        instances: {
          [sharedInstance]: {
            modelSelection: {
              instanceId: sharedInstance,
              model: "existing",
              options: [
                { id: "reasoningEffort", value: "high" },
                { id: "serviceTier", value: "default" },
              ],
            },
          },
        },
      },
    };
    const standardSettings = { ...sharedSettings, chatMode: "standard" as const };
    const providers = [sharedProvider, dedicatedProvider];

    // Standard mode preserves normal assignProvider and assignEffort behavior.
    expect(
      assignProvider(current, sharedProvider, { settings: standardSettings, providers }),
    ).toEqual({
      ...current,
      instanceId: sharedInstance,
    });

    // Shared Backend mode locks supporting providers to the configured shared model + effort.
    const assignedShared = assignProvider(current, sharedProvider, {
      settings: sharedSettings,
      providers,
    });
    expect(assignedShared).toEqual({
      instanceId: sharedInstance,
      model: "existing",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });
    // Per-chat effort overrides on a supporting provider stay locked to the shared selection.
    expect(
      assignEffort(assignedShared, sharedProvider, "low", {
        settings: sharedSettings,
        providers,
      }),
    ).toBe(assignedShared);

    // Non-supporting providers still allow normal per-chat model/effort overrides.
    expect(
      assignProvider(current, dedicatedProvider, { settings: sharedSettings, providers }),
    ).toEqual({ ...current, instanceId: alternate });
    expect(
      assignEffort(current, dedicatedProvider, "high", {
        settings: sharedSettings,
        providers,
      }).options,
    ).toEqual([
      { id: "serviceTier", value: "fast" },
      { id: "reasoningEffort", value: "high" },
    ]);

    // Bulk assignments route supporting providers to the shared model and respect policy filtering.
    const rowAllowed = { id: "row-allowed", modelSelection: current };
    const rowBlocked = { id: "row-blocked", modelSelection: current };
    const bulkShared = buildBulkThreadAssignments(
      [rowAllowed, rowBlocked],
      providers,
      (row, candidate) =>
        row === rowBlocked
          ? { ...candidate, models: candidate.models.filter((m) => m.slug !== "existing") }
          : candidate,
      { provider: "antigravity" },
      { settings: sharedSettings },
    );
    expect(bulkShared.models).toEqual([{ id: "existing", label: "Existing" }]);
    expect(bulkShared.efforts).toEqual([{ id: "high", label: "High" }]);
    expect(bulkShared.changes).toEqual([{ row: rowAllowed, selection: assignedShared }]);

    // Staging a divergent model on a supporting provider produces no divergent per-chat overrides.
    const bulkDivergent = buildBulkThreadAssignments(
      [rowAllowed],
      providers,
      (_row, candidate) => candidate,
      { provider: "antigravity", model: "replacement" },
      { settings: sharedSettings },
    );
    expect(bulkDivergent.changes).toEqual([]);

    // Side chats run dedicated, so a bulk switch keeps their own model choice.
    const sideChat = { id: "row-side", isSideChat: true, modelSelection: current };
    const bulkSideChat = buildBulkThreadAssignments(
      [sideChat],
      providers,
      (_row, candidate) => candidate,
      { provider: "antigravity", model: "replacement" },
      { settings: sharedSettings },
    );
    expect(bulkSideChat.changes).toEqual([
      {
        row: sideChat,
        selection: expect.objectContaining({ instanceId: sharedInstance, model: "replacement" }),
      },
    ]);
  });
});
