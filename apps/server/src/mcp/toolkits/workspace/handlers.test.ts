import { makeRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ORCHESTRATOR_CALLER_ID } from "@t3tools/shared/orchestratorCaller";
import {
  AGENT_BUILDER_THREAD_ID,
  AGENTS_PROJECT_ID,
  EnvironmentId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TerminalSessionLookupError,
  ThreadId,
  TurnId,
  type IsoDateTime,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ServerProvider,
  type TerminalSessionSnapshot,
  type TerminalSummary,
  type TerminalWriteInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationListenerCallbackError,
  type OrchestrationDispatchError,
} from "../../../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { AgentCalls } from "../../../vm/AgentCalls.ts";
import { TerminalManager } from "../../../terminal/Manager.ts";
import { waitingBoard } from "../../../vibe/testing/waitingBoard.ts";
import type { BuilderMessage } from "../../../vibe/waits.ts";
import { handleWorkspaceOrchestration, summarizeThread } from "./handlers.ts";
import { WorkspaceOrchestrationInput } from "./types.ts";

const createdAt = "2026-08-16T12:00:00.000Z" as IsoDateTime;
const projectId = ProjectId.make("project-workspace-test");
const codexInstanceId = ProviderInstanceId.make("codex");

const workingThreadId = ThreadId.make("thread-working");
const blockedThreadId = ThreadId.make("thread-blocked");
const settledThreadId = ThreadId.make("thread-settled");
const sideChatThreadId = ThreadId.make("thread-side");

const makeThread = (
  id: ThreadId,
  title: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell => ({
  id,
  projectId,
  title,
  isSideChat: false,
  sideChatParentThreadId: null,
  modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: "main",
  worktreePath: null,
  latestTurn: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  session: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  ...overrides,
});

const createdAtMs = Date.parse(createdAt);
const isWorkspaceInput = Schema.is(WorkspaceOrchestrationInput);
const summarize = (shell: OrchestrationThreadShell) =>
  summarizeThread(shell, { nowMs: createdAtMs });

const completedTurn = {
  turnId: "turn-1" as never,
  state: "completed" as const,
  requestedAt: createdAt,
  startedAt: createdAt,
  completedAt: createdAt,
  assistantMessageId: null,
};

const readySession = (threadId: ThreadId) => ({
  threadId,
  status: "ready" as const,
  providerName: "claudeAgent",
  runtimeMode: "full-access" as const,
  activeTurnId: null,
  lastError: null,
  updatedAt: createdAt,
});

const makeProject = (title: string): OrchestrationProjectShell => ({
  id: projectId,
  title,
  workspaceRoot: `/tmp/${title}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt,
  updatedAt: createdAt,
});

const DEFAULT_THREADS: ReadonlyArray<OrchestrationThreadShell> = [
  makeThread(ORCHESTRATOR_THREAD_ID, "Orchestrator"),
  makeThread(workingThreadId, "Working", {
    latestTurn: {
      turnId: "turn-1" as never,
      state: "running",
      requestedAt: createdAt,
      startedAt: createdAt,
      completedAt: null,
      assistantMessageId: null,
    },
  }),
  makeThread(blockedThreadId, "Blocked", { hasPendingApprovals: true }),
  makeThread(settledThreadId, "Settled", { settledAt: createdAt }),
  makeThread(sideChatThreadId, "Side", {
    isSideChat: true,
    sideChatParentThreadId: workingThreadId,
  }),
];

const invocationFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-workspace-test"),
  threadId,
  providerSessionId: `provider-session-${threadId}`,
  providerInstanceId: codexInstanceId,
  capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration"]),
  issuedAt: 1,
});

const makeTerminalSummary = (overrides: Partial<TerminalSummary> = {}): TerminalSummary => ({
  threadId: workingThreadId,
  terminalId: "term-1",
  cwd: "/tmp/rover",
  worktreePath: null,
  status: "running",
  pid: 42,
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess: true,
  label: "claude",
  updatedAt: createdAt,
  ...overrides,
});

const effortCapabilities = (id: string, levels: ReadonlyArray<string>, defaultLevel: string) => ({
  optionDescriptors: [
    {
      id,
      label: "Reasoning",
      type: "select" as const,
      options: levels.map((level) => ({
        id: level,
        label: level,
        ...(level === defaultLevel ? { isDefault: true } : {}),
      })),
      ...(id === "effort" ? { promptInjectedValues: ["ultrathink"] } : {}),
    },
  ],
});

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
// 35% of the session, 100% of the week: out until the weekly reset.
const weeklyResetAt = "2026-08-18T12:00:00.000Z";
const exhaustedClaude: ServerProvider = {
  instanceId: claudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "2.1.0",
  status: "ready",
  auth: { status: "authenticated", email: "work@example.com" },
  checkedAt: createdAt,
  availability: "available",
  accountUsage: {
    rate_limits: {
      five_hour: { utilization: 35, resets_at: "2026-08-16T15:00:00.000Z" },
      seven_day: { utilization: 100, resets_at: weeklyResetAt },
      seven_day_fable: { utilization: 20, resets_at: weeklyResetAt },
    },
  },
  accountUsageReportedAt: createdAt,
  models: [
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: effortCapabilities(
        "effort",
        ["low", "medium", "high", "xhigh", "max", "ultrathink"],
        "high",
      ),
    },
  ],
  slashCommands: [],
  skills: [],
};
const codexWithHeadroom: ServerProvider = {
  ...exhaustedClaude,
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  accountUsage: {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 59, windowDurationMins: 10080, resetsAt: 1_755_600_000 },
      secondary: null,
      credits: { balance: "0", hasCredits: false, unlimited: false },
    },
  },
  models: [
    {
      slug: "gpt-5.6-sol",
      name: "GPT-5.6 Sol",
      isCustom: false,
      capabilities: effortCapabilities(
        "reasoningEffort",
        ["low", "medium", "high", "xhigh"],
        "medium",
      ),
    },
  ],
};
const signedOutGrok: ServerProvider = {
  ...exhaustedClaude,
  instanceId: ProviderInstanceId.make("grok"),
  driver: ProviderDriverKind.make("grok"),
  displayName: "Grok",
  auth: { status: "unauthenticated" },
  accountUsage: undefined,
  accountUsageReportedAt: undefined,
  models: [{ slug: "grok-build", name: "Grok Build", isCustom: false, capabilities: null }],
};
const DEFAULT_PROVIDERS = [exhaustedClaude, codexWithHeadroom, signedOutGrok];

const makeHarness = (
  threads: ReadonlyArray<OrchestrationThreadShell> = DEFAULT_THREADS,
  options: {
    readonly events?: Stream.Stream<OrchestrationEvent>;
    readonly terminals?: ReadonlyArray<TerminalSummary>;
    readonly snapshots?: ReadonlyArray<TerminalSessionSnapshot>;
    readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
    /** The chats whose messages started the caller's current work. */
    readonly senders?: ReadonlyArray<ThreadId>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** Fail activity appends, as when the notice cannot be written. */
    readonly failNotices?: boolean;
    /** Runs before a command is recorded; failing it rejects the command. */
    readonly onDispatch?: (
      command: OrchestrationCommand,
    ) => Effect.Effect<void, OrchestrationDispatchError>;
  } = {},
) => {
  const commands: Array<OrchestrationCommand> = [];
  const writes: Array<TerminalWriteInput> = [];
  const closedTerminals: Array<string> = [];
  const terminals = [...(options.terminals ?? [])];
  const snapshots = new Map(
    (options.snapshots ?? []).map((snapshot) => [
      `${snapshot.threadId}:${snapshot.terminalId}`,
      snapshot,
    ]),
  );

  const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
    getShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: 0,
        projects: [...(options.projects ?? [])],
        threads: [...threads],
        updatedAt: createdAt,
      })),
    getThreadShellById: (threadId) =>
      Effect.sync(() => Option.fromNullishOr(threads.find((thread) => thread.id === threadId))),
    getTurnTrigger: () =>
      Effect.succeed(
        options.senders === undefined
          ? Option.none()
          : Option.some({
              senderThreadId: options.senders[0] ?? null,
              delegationId: null,
              senderThreadIds: options.senders,
            }),
      ),
  });

  const engineLayer = Layer.mock(OrchestrationEngineService)({
    dispatch: (command: OrchestrationCommand) =>
      options.failNotices === true && command.type === "thread.activity.append"
        ? Effect.die("activity store unavailable")
        : (options.onDispatch?.(command) ?? Effect.void).pipe(
            Effect.map(() => {
              commands.push(command);
              return { sequence: commands.length };
            }),
          ),
    readEvents: () => Stream.empty,
    streamDomainEvents: options.events ?? Stream.empty,
    latestSequence: Effect.sync(() => commands.length),
  });

  const terminalLayer = Layer.succeed(TerminalManager, {
    open: () => Effect.die("unused"),
    attachStream: () => Effect.die("unused"),
    list: (input) =>
      Effect.succeed(
        input.threadId === undefined
          ? terminals
          : terminals.filter((terminal) => terminal.threadId === input.threadId),
      ),
    read: (input) => {
      const snapshot = snapshots.get(`${input.threadId}:${input.terminalId}`);
      if (snapshot === undefined) {
        return Effect.fail(
          new TerminalSessionLookupError({
            threadId: input.threadId,
            terminalId: input.terminalId,
          }),
        );
      }
      return Effect.succeed(snapshot);
    },
    write: (input) =>
      Effect.sync(() => {
        writes.push(input);
      }),
    resize: () => Effect.void,
    clear: () => Effect.void,
    restart: () => Effect.die("unused"),
    close: (input) =>
      Effect.sync(() => {
        closedTerminals.push(input.threadId);
      }),
    subscribe: () => Effect.succeed(() => undefined),
    subscribeMetadata: () => Effect.succeed(() => undefined),
    getLayout: () => Effect.succeed({ layout: null }),
    setLayout: () => Effect.die("unused"),
    subscribeLayouts: () => Effect.succeed(() => undefined),
  });

  const rings: Array<Parameters<AgentCalls["Service"]["ring"]>[0]> = [];
  const callsLayer = Layer.mock(AgentCalls)({
    ring: (input) =>
      Effect.sync(() => {
        rings.push(input);
        return { status: "disabled" } as const;
      }),
  });

  return {
    commands,
    writes,
    rings,
    closedTerminals,
    layer: Layer.mergeAll(
      projectionLayer,
      engineLayer,
      terminalLayer,
      callsLayer,
      Layer.mock(ProviderRegistry)({
        getProviders: Effect.succeed(options.providers ?? DEFAULT_PROVIDERS),
        refreshStale: () => Effect.succeed(options.providers ?? DEFAULT_PROVIDERS),
      }),
      ServerSettings.layerTest(options.settings ?? {}),
    ),
  };
};

type HandlerEffect = ReturnType<typeof handleWorkspaceOrchestration>;

const runAs = (
  threadId: ThreadId,
  harness: ReturnType<typeof makeHarness>,
  effect: HandlerEffect,
) =>
  effect.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocationFor(threadId)),
    Effect.provide(harness.layer),
  );

it.layer(NodeServices.layer)("workspace orchestration toolkit", (it) => {
  it.effect("opens the read actions to every chat, never listing the caller itself", () =>
    Effect.gen(function* () {
      const terminal = makeTerminalSummary({ threadId: blockedThreadId });
      const harness = makeHarness(DEFAULT_THREADS, {
        terminals: [terminal],
        snapshots: [
          {
            threadId: blockedThreadId,
            terminalId: "term-1",
            cwd: "/tmp/rover",
            worktreePath: null,
            status: "running",
            pid: 42,
            history: "ready\n",
            exitCode: null,
            exitSignal: null,
            label: "claude",
            updatedAt: createdAt,
          },
        ],
      });
      const listed = (yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({ action: "list_threads" }),
      )) as { readonly threads: ReadonlyArray<{ readonly threadId: string }> };
      // Neither the caller nor the orchestrator: listing itself invites a chat
      // to message itself and loop.
      expect(listed.threads.map((thread) => thread.threadId)).toEqual([blockedThreadId]);

      const described = (yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({ action: "describe_thread", threadId: blockedThreadId }),
      )) as { readonly thread: { readonly waitingOn?: string } };
      expect(described.thread.waitingOn).toBe("approval");

      const terminals = (yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({ action: "list_terminals" }),
      )) as { readonly totalCount: number };
      expect(terminals.totalCount).toBe(1);

      const read = (yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({
          action: "read_terminal",
          threadId: blockedThreadId,
          terminalId: "term-1",
        }),
      )) as { readonly output: string };
      expect(read.output).toContain("ready");
      expect(harness.commands).toHaveLength(0);
    }),
  );

  it.effect("keeps send, interrupt and terminal writes orchestrator-only", () =>
    Effect.gen(function* () {
      const harness = makeHarness(DEFAULT_THREADS, { terminals: [makeTerminalSummary()] });
      const attempts = [
        { action: "send_to_thread", threadId: blockedThreadId, message: "hello" },
        { action: "interrupt_thread", threadId: blockedThreadId },
        {
          action: "write_to_terminal",
          threadId: workingThreadId,
          terminalId: "term-1",
          data: "ls",
        },
      ] as const;
      for (const attempt of attempts) {
        const error = yield* Effect.flip(
          runAs(workingThreadId, harness, handleWorkspaceOrchestration(attempt)),
        );
        // Gated on identity rather than a capability flag, so widening a
        // capability set elsewhere can never hand an ordinary thread write
        // access. The refusal points at the open message door instead.
        expect((error as { readonly _tag: string })._tag).toBe("WorkspaceOrchestrationScopeError");
        expect(error.message).toContain(attempt.action);
        expect(error.message).toContain("workspace_consult ask");
      }
      expect(harness.commands).toHaveLength(0);
      expect(harness.writes).toHaveLength(0);
    }),
  );

  const commandTypes = (harness: ReturnType<typeof makeHarness>) =>
    harness.commands.map((command) => command.type);

  it.effect(
    "lets any chat close a side chat via thread.archive without duplicate stop or terminal close",
    () =>
      Effect.gen(function* () {
        const live = DEFAULT_THREADS.map((thread) =>
          thread.id === sideChatThreadId
            ? { ...thread, session: readySession(sideChatThreadId) }
            : thread,
        );
        for (const caller of [ORCHESTRATOR_THREAD_ID, blockedThreadId]) {
          const harness = makeHarness(live);
          const result = yield* runAs(
            caller,
            harness,
            handleWorkspaceOrchestration({ action: "close_side_chat", threadId: sideChatThreadId }),
          );
          expect(result).toEqual({
            action: "close_side_chat",
            threadId: sideChatThreadId,
            closed: "archived",
          });
          expect(commandTypes(harness)).toEqual(["thread.archive"]);
          expect(harness.closedTerminals).toEqual([]);
        }
      }),
  );

  it.effect("lets one side chat close another", () =>
    Effect.gen(function* () {
      const otherSide = ThreadId.make("side-other");
      const harness = makeHarness([
        ...DEFAULT_THREADS,
        makeThread(otherSide, "Other side", { isSideChat: true }),
      ]);
      yield* runAs(
        otherSide,
        harness,
        handleWorkspaceOrchestration({ action: "close_side_chat", threadId: sideChatThreadId }),
      );
      expect(commandTypes(harness)).toEqual(["thread.archive"]);
    }),
  );

  it.effect("never closes a main chat", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const error = yield* Effect.flip(
        runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({ action: "close_side_chat", threadId: blockedThreadId }),
        ),
      );
      expect((error as { readonly _tag: string })._tag).toBe("WorkspaceOrchestrationRefusedError");
      expect(harness.commands).toHaveLength(0);
    }),
  );

  it.effect("won't cut off a side chat that is still working", () =>
    Effect.gen(function* () {
      const working = DEFAULT_THREADS.map((thread) =>
        thread.id === sideChatThreadId
          ? {
              ...thread,
              session: {
                ...readySession(sideChatThreadId),
                status: "running" as const,
                activeTurnId: TurnId.make("turn-side"),
              },
            }
          : thread,
      );
      const harness = makeHarness(working);
      const error = yield* Effect.flip(
        runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({ action: "close_side_chat", threadId: sideChatThreadId }),
        ),
      );
      expect((error as { readonly _tag: string })._tag).toBe("WorkspaceOrchestrationRefusedError");
      expect(error.message).toContain("still working");
      expect(harness.commands).toHaveLength(0);
    }),
  );

  it.effect("closes a side chat that closed itself only once its turn ends", () =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<OrchestrationEvent>();
      const harness = makeHarness(DEFAULT_THREADS, { events: Stream.fromPubSub(events) });
      const settle = Effect.gen(function* () {
        for (let tick = 0; tick < 40; tick += 1) yield* Effect.yieldNow;
      });
      const result = yield* runAs(
        sideChatThreadId,
        harness,
        handleWorkspaceOrchestration({ action: "close_side_chat", threadId: sideChatThreadId }),
      );
      expect(result).toMatchObject({ closed: "after_this_turn" });
      yield* settle;
      expect(harness.commands).toHaveLength(0);

      const sessionSet = (threadId: ThreadId, activeTurnId: string | null) =>
        ({
          type: "thread.session-set",
          aggregateId: threadId,
          payload: { session: { activeTurnId } },
        }) as unknown as OrchestrationEvent;
      yield* PubSub.publish(events, sessionSet(sideChatThreadId, "turn-1"));
      yield* PubSub.publish(events, sessionSet(blockedThreadId, null));
      yield* settle;
      expect(harness.commands).toHaveLength(0);

      yield* PubSub.publish(events, sessionSet(sideChatThreadId, null));
      yield* settle;
      expect(commandTypes(harness)).toEqual(["thread.archive"]);
    }),
  );

  it.effect("refuses the read actions to a credential without collaboration", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const error = yield* Effect.flip(
        handleWorkspaceOrchestration({ action: "list_threads" }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...invocationFor(workingThreadId),
            capabilities: new Set<McpInvocationContext.McpCapability>(["history"]),
          }),
          Effect.provide(harness.layer),
        ),
      );
      expect((error as { readonly _tag: string })._tag).toBe("WorkspaceOrchestrationScopeError");
    }),
  );

  it.effect("lists every thread except itself, side chats and settled work", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({ action: "list_threads" }),
      )) as unknown as {
        readonly threads: ReadonlyArray<{ threadId: string; waitingOn?: string }>;
      };

      expect(result.threads.map((thread) => thread.threadId)).toEqual([
        workingThreadId,
        blockedThreadId,
      ]);
      // Listing itself would invite the model to message itself and loop.
      expect(result.threads.some((thread) => thread.threadId === ORCHESTRATOR_THREAD_ID)).toBe(
        false,
      );
    }),
  );

  it.effect("reports what each thread is blocked on", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({ action: "list_threads" }),
      )) as unknown as {
        readonly threads: ReadonlyArray<{
          threadId: string;
          waitingOn?: string;
          isWorking: boolean;
        }>;
      };

      const working = result.threads.find((thread) => thread.threadId === workingThreadId);
      const blocked = result.threads.find((thread) => thread.threadId === blockedThreadId);
      expect(working?.isWorking).toBe(true);
      expect(working?.waitingOn).toBe("nothing");
      expect(blocked?.waitingOn).toBe("approval");
      expect(blocked?.isWorking).toBe(false);
    }),
  );

  it("does not call a working thread blocked on the plan it is carrying out", () => {
    // The plan record stays actionable until the work it describes finishes, so
    // a thread that was approved and is now building still carries the flag.
    const building = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: true,
        latestTurn: {
          turnId: "turn-1" as never,
          state: "running",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: null,
          assistantMessageId: null,
        },
      }),
    );
    expect(building.isWorking).toBe(true);
    expect(building.waitingOn).toBe("nothing");

    const stopped = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: true,
        interactionMode: "plan",
        latestTurn: {
          turnId: "turn-1" as never,
          state: "completed",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          assistantMessageId: null,
        },
      }),
    );
    expect(stopped.waitingOn).toBe("proposed-plan");

    const leftover = summarize(
      makeThread(workingThreadId, "Working", { hasActionableProposedPlan: true }),
    );
    expect(leftover.waitingOn).toBe("nothing");

    const planModeWithoutSettledTurn = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: true,
        interactionMode: "plan",
      }),
    );
    expect(planModeWithoutSettledTurn.waitingOn).toBe("nothing");
  });

  it("waits on an open plan an agent proposed outside Plan mode", () => {
    // The flag is the newest plan that is neither implemented nor closed, and a
    // plan is implemented as soon as the person answers in Build or Agent - so an
    // open plan in those modes is one the agent proposed on its own (Claude can
    // enter plan mode by itself) and is still waiting for an answer.
    const leftoverDefault = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: true,
        interactionMode: "default",
        latestTurn: {
          turnId: "turn-1" as never,
          state: "completed",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          assistantMessageId: null,
        },
      }),
    );
    expect(leftoverDefault.waitingOn).toBe("proposed-plan");

    const leftoverAgent = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: true,
        interactionMode: "agent",
        latestTurn: {
          turnId: "turn-1" as never,
          state: "completed",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          assistantMessageId: null,
        },
      }),
    );
    expect(leftoverAgent.waitingOn).toBe("proposed-plan");
  });

  it("reports proposed-plan only for a settled plan-mode turn with an unimplemented plan", () => {
    const stopped = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: true,
        interactionMode: "plan",
        latestTurn: {
          turnId: "turn-1" as never,
          state: "completed",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          assistantMessageId: null,
        },
      }),
    );
    expect(stopped.waitingOn).toBe("proposed-plan");
  });

  it("does not treat a working plan-mode thread as waiting on a plan", () => {
    const building = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: true,
        interactionMode: "plan",
        latestTurn: {
          turnId: "turn-1" as never,
          state: "running",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: null,
          assistantMessageId: null,
        },
      }),
    );
    expect(building.isWorking).toBe(true);
    expect(building.waitingOn).toBe("nothing");
  });

  it("does not treat an old unimplemented plan as a wait on a later turn", () => {
    const laterTurn = summarize(
      makeThread(workingThreadId, "Working", {
        hasActionableProposedPlan: false,
        interactionMode: "plan",
        latestTurn: {
          turnId: "turn-2" as never,
          state: "completed",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          assistantMessageId: null,
        },
      }),
    );
    expect(laterTurn.waitingOn).toBe("nothing");
  });

  it.effect("names the conversation a side chat hangs off", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({ action: "describe_thread", threadId: sideChatThreadId }),
      )) as unknown as {
        readonly thread: { readonly isSideChat: boolean; readonly sideChatOf?: string };
      };

      expect(result.thread.isSideChat).toBe(true);
      // "It is a side chat" on its own sends the user looking in the sidebar,
      // which is the one place side chats never appear.
      expect(result.thread.sideChatOf).toBe("Working");
    }),
  );

  it.effect("leaves sideChatOf off an ordinary thread", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({ action: "describe_thread", threadId: workingThreadId }),
      )) as unknown as {
        readonly thread: { readonly isSideChat: boolean; readonly sideChatOf?: string };
      };

      expect(result.thread.isSideChat).toBe(false);
      expect(result.thread.sideChatOf).toBeUndefined();
    }),
  );

  it("counts background tasks a finished turn left running as working", () => {
    const backgroundTasks = { count: 2, startedAt: createdAt, lastActivityAt: createdAt };
    const running = summarize(
      makeThread(sideChatThreadId, "Facial hair pass", {
        latestTurn: completedTurn,
        session: readySession(sideChatThreadId),
        backgroundTasks,
      }),
    );
    expect(running).toMatchObject({ status: "ready", isWorking: true, backgroundTaskCount: 2 });

    // A task that stopped reporting half an hour ago is not still running.
    const stale = summarizeThread(
      makeThread(sideChatThreadId, "Facial hair pass", {
        latestTurn: completedTurn,
        session: readySession(sideChatThreadId),
        backgroundTasks,
      }),
      { nowMs: createdAtMs + 31 * 60 * 1000 },
    );
    expect(stale.isWorking).toBe(false);
    expect(stale.backgroundTaskCount).toBeUndefined();
  });

  it("counts a scheduled continuation as working and says what it waits on", () => {
    const sleeping = summarize(
      makeThread(workingThreadId, "Agent", {
        latestTurn: completedTurn,
        session: readySession(workingThreadId),
        pendingWork: { kind: "agent-continuation", state: "sleeping", since: createdAt },
      }),
    );
    expect(sleeping).toMatchObject({
      isWorking: true,
      pendingWork: { kind: "agent-continuation", state: "sleeping" },
    });

    const waitingForSlot = summarize(
      makeThread(workingThreadId, "Agent", {
        latestTurn: completedTurn,
        session: readySession(workingThreadId),
        pendingWork: {
          kind: "active-turn-recovery",
          state: "pending",
          since: createdAt,
          waitingFor: "provider-capacity",
        },
      }),
    );
    expect(waitingForSlot).toMatchObject({
      isWorking: true,
      pendingWork: { state: "pending", waitingFor: "provider-capacity" },
    });

    // Held for a sign-in, nothing runs until a person acts.
    const blocked = summarize(
      makeThread(workingThreadId, "Agent", {
        latestTurn: completedTurn,
        session: readySession(workingThreadId),
        pendingWork: { kind: "startup-resume", state: "blocked-authentication", since: createdAt },
      }),
    );
    expect(blocked.isWorking).toBe(false);
    expect(blocked.pendingWork).toEqual({
      kind: "startup-resume",
      state: "blocked-authentication",
    });
  });

  it.effect("finds a side chat by its project and reports its background work", () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("thread-makehuman");
      const harness = makeHarness(
        [
          makeThread(ORCHESTRATOR_THREAD_ID, "Orchestrator"),
          makeThread(parentId, "AAA MakeHuman skin/hair + WebGPU demo", {
            latestTurn: completedTurn,
            session: readySession(parentId),
          }),
          makeThread(sideChatThreadId, "Facial Hair Quality Falls Short of MetaHuman", {
            isSideChat: true,
            sideChatParentThreadId: parentId,
            latestTurn: completedTurn,
            session: readySession(sideChatThreadId),
            backgroundTasks: { count: 2, startedAt: createdAt, lastActivityAt: createdAt },
          }),
        ],
        { projects: [makeProject("OpenWorldGame")] },
      );
      const result = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "list_threads",
          includeSettled: true,
          includeSideChats: true,
        }),
      )) as unknown as {
        readonly threads: ReadonlyArray<{
          readonly threadId: string;
          readonly projectTitle?: string;
          readonly isWorking: boolean;
          readonly backgroundTaskCount?: number;
          readonly sideChatOf?: string;
        }>;
      };

      // Neither title mentions the project; only projectTitle connects them
      // to "Open World Game" (2026-10-12).
      expect(result.threads.find((thread) => thread.threadId === sideChatThreadId)).toMatchObject({
        projectTitle: "OpenWorldGame",
        isWorking: true,
        backgroundTaskCount: 2,
        sideChatOf: "AAA MakeHuman skin/hair + WebGPU demo",
      });
      expect(result.threads.find((thread) => thread.threadId === parentId)).toMatchObject({
        projectTitle: "OpenWorldGame",
        isWorking: false,
      });
    }),
  );

  it.effect("opts settled threads and side chats back in on request", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "list_threads",
          includeSettled: true,
          includeSideChats: true,
        }),
      )) as unknown as { readonly threads: ReadonlyArray<{ threadId: string }> };

      expect(result.threads.map((thread) => thread.threadId)).toEqual([
        workingThreadId,
        blockedThreadId,
        settledThreadId,
        sideChatThreadId,
      ]);
    }),
  );

  it.effect("sends a message into another thread as a real user turn", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "send_to_thread",
          threadId: workingThreadId,
          message: "status please",
        }),
      );

      expect(harness.commands).toHaveLength(1);
      const command = harness.commands[0] as Extract<
        OrchestrationCommand,
        { type: "thread.turn.start" }
      >;
      expect(command.type).toBe("thread.turn.start");
      expect(command.threadId).toBe(workingThreadId);
      expect(command.message.text).toBe("status please");
      expect(command.message.role).toBe("user");
      expect(command.message.senderThreadId).toBe(ORCHESTRATOR_THREAD_ID);
      expect(command.message.senderThreadTitle).toBe("Orchestrator");
    }),
  );

  it.effect("keeps a message for a waiting Vibe ticket's Builder, and says so", () =>
    Effect.gen(function* () {
      const builderThreadId = ThreadId.make("vibe-item:item-1:abc");
      const harness = makeHarness([
        ...DEFAULT_THREADS,
        makeThread(builderThreadId, "Publish the report"),
      ]);
      const kept: Array<BuilderMessage> = [];
      const send = (threadId: ThreadId) =>
        runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({
            action: "send_to_thread",
            threadId,
            message: "All ten passed.",
          }),
        ).pipe(Effect.provide(waitingBoard(kept)));

      expect(yield* send(builderThreadId)).toMatchObject({
        delivered: false,
        detail: expect.stringContaining("do not send it again"),
      });
      expect(harness.commands).toHaveLength(0);
      expect(kept).toMatchObject([
        {
          threadId: builderThreadId,
          senderThreadId: ORCHESTRATOR_THREAD_ID,
          writtenBy: ORCHESTRATOR_THREAD_ID,
          forPerson: true,
          text: "All ten passed.",
        },
      ]);

      // A chat that is no Builder gets its message at once.
      expect(yield* send(workingThreadId)).toEqual({
        action: "send_to_thread",
        threadId: workingThreadId,
        delivered: true,
      });
      expect(harness.commands).toHaveLength(1);
      expect(kept).toHaveLength(1);
    }),
  );

  it.effect("lets the orchestrator ring the person, as itself", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "call_user",
          callReason: "The release build is waiting on your approval.",
        }),
      );
      expect(harness.rings).toHaveLength(1);
      expect(harness.rings[0]?.vmAgentId).toBe(ORCHESTRATOR_CALLER_ID);
      expect(harness.rings[0]?.topic).toBe("The release build is waiting on your approval.");
      expect(result).toMatchObject({ action: "call_user" });

      // Another chat may not ring the person as the orchestrator.
      const refused = yield* Effect.flip(
        runAs(
          ThreadId.make("thread-other"),
          harness,
          handleWorkspaceOrchestration({ action: "call_user", callReason: "Hello" }),
        ),
      );
      expect(refused._tag).toBe("WorkspaceOrchestrationScopeError");
      expect(harness.rings).toHaveLength(1);
    }),
  );

  it.effect("keeps the sender of a request that came from another computer", () =>
    Effect.gen(function* () {
      const farOrchestrator = makeRemoteThreadId(
        EnvironmentId.make("environment-far"),
        ORCHESTRATOR_THREAD_ID,
      );
      const harness = makeHarness(DEFAULT_THREADS, { senders: [farOrchestrator] });
      yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "send_to_thread",
          threadId: workingThreadId,
          message: "status please",
        }),
      );
      const command = harness.commands[0] as Extract<
        OrchestrationCommand,
        { type: "thread.turn.start" }
      >;
      // Recorded as the orchestrator, it would pass for the person and skip approvals.
      expect(command.message.senderThreadId).toBe(farOrchestrator);
      expect(command.message.senderThreadTitle).toBe("Orchestrator");
    }),
  );

  it.effect("refuses to send to itself, which would recurse", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.flip(
        runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({
            action: "send_to_thread",
            threadId: ORCHESTRATOR_THREAD_ID,
            message: "loop",
          }),
        ),
      );
      expect(harness.commands).toHaveLength(0);
    }),
  );

  it.effect("fails cleanly for an unknown thread instead of dispatching", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const error = yield* Effect.flip(
        runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({
            action: "send_to_thread",
            threadId: ThreadId.make("thread-does-not-exist"),
            message: "hello",
          }),
        ),
      );
      expect((error as { readonly _tag: string })._tag).toBe(
        "WorkspaceOrchestrationThreadNotFoundError",
      );
      expect(harness.commands).toHaveLength(0);
    }),
  );

  it.effect("interrupts an in-flight turn", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "interrupt_thread",
          threadId: workingThreadId,
        }),
      );

      expect(harness.commands).toHaveLength(1);
      expect(harness.commands[0]?.type).toBe("thread.turn.interrupt");
    }),
  );

  it.effect("refuses to interrupt its own turn", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const error = yield* Effect.flip(
        runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({
            action: "interrupt_thread",
            threadId: ORCHESTRATOR_THREAD_ID,
          }),
        ),
      );
      expect((error as { readonly _tag: string })._tag).toBe(
        "WorkspaceOrchestrationThreadNotFoundError",
      );
      expect(harness.commands).toHaveLength(0);
    }),
  );

  it.effect("lists live terminals and attaches them to the owning thread", () =>
    Effect.gen(function* () {
      const terminal = makeTerminalSummary();
      const harness = makeHarness(DEFAULT_THREADS, { terminals: [terminal] });
      const listed = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({ action: "list_terminals" }),
      )) as {
        readonly terminals: ReadonlyArray<{
          readonly threadId: string;
          readonly threadTitle: string;
          readonly label: string;
        }>;
      };
      expect(listed.terminals).toEqual([
        {
          threadId: workingThreadId,
          threadTitle: "Working",
          terminalId: "term-1",
          label: "claude",
          status: "running",
          hasRunningSubprocess: true,
          cwd: "/tmp/rover",
        },
      ]);

      const threads = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({ action: "list_threads" }),
      )) as {
        readonly threads: ReadonlyArray<{
          readonly threadId: string;
          readonly terminals: ReadonlyArray<{ readonly label: string }>;
        }>;
      };
      expect(
        threads.threads.find((thread) => thread.threadId === workingThreadId)?.terminals,
      ).toEqual([
        { terminalId: "term-1", label: "claude", status: "running", hasRunningSubprocess: true },
      ]);
    }),
  );

  it.effect("reads a terminal's visible output without spawning", () =>
    Effect.gen(function* () {
      const harness = makeHarness(DEFAULT_THREADS, {
        terminals: [makeTerminalSummary()],
        snapshots: [
          {
            threadId: workingThreadId,
            terminalId: "term-1",
            cwd: "/tmp/rover",
            worktreePath: null,
            status: "running",
            pid: 42,
            history: "\u001b[32mclaude\u001b[0m ready\n",
            exitCode: null,
            exitSignal: null,
            label: "claude",
            updatedAt: createdAt,
          },
        ],
      });
      const result = (yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "read_terminal",
          threadId: workingThreadId,
          terminalId: "term-1",
        }),
      )) as { readonly output: string; readonly terminal: { readonly label: string } };
      expect(result.output).toBe("claude ready\n");
      expect(result.terminal.label).toBe("claude");
    }),
  );

  it.effect("types into a running terminal and submits by default", () =>
    Effect.gen(function* () {
      const harness = makeHarness(DEFAULT_THREADS, {
        snapshots: [
          {
            threadId: workingThreadId,
            terminalId: "term-1",
            cwd: "/tmp/rover",
            worktreePath: null,
            status: "running",
            pid: 42,
            history: "",
            exitCode: null,
            exitSignal: null,
            label: "claude",
            updatedAt: createdAt,
          },
        ],
      });
      yield* runAs(
        ORCHESTRATOR_THREAD_ID,
        harness,
        handleWorkspaceOrchestration({
          action: "write_to_terminal",
          threadId: workingThreadId,
          terminalId: "term-1",
          data: "continue",
        }),
      );
      expect(harness.writes).toEqual([
        { threadId: workingThreadId, terminalId: "term-1", data: "continue\r" },
      ]);
    }),
  );

  it.effect("fails a write to a terminal that is not running", () =>
    Effect.gen(function* () {
      const harness = makeHarness(DEFAULT_THREADS, {
        snapshots: [
          {
            threadId: workingThreadId,
            terminalId: "term-1",
            cwd: "/tmp/rover",
            worktreePath: null,
            status: "exited",
            pid: null,
            history: "",
            exitCode: 0,
            exitSignal: null,
            label: "claude",
            updatedAt: createdAt,
          },
        ],
      });
      const error = yield* Effect.flip(
        runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({
            action: "write_to_terminal",
            threadId: workingThreadId,
            terminalId: "term-1",
            data: "ls",
          }),
        ),
      );
      expect((error as { readonly _tag: string })._tag).toBe(
        "WorkspaceOrchestrationOperationFailedError",
      );
      expect(harness.writes).toHaveLength(0);
    }),
  );
  it.effect("reports each account's usage as the usage bar reads it", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({ action: "provider_usage" }),
      );
      if (result.action !== "provider_usage") throw new Error("wrong action");
      const claude = result.providers.find((provider) => provider.instanceId === claudeInstanceId)!;
      expect(claude.status).toBe("exhausted");
      expect(claude.account).toBe("work@example.com");
      expect(claude.usableAgainAt).toBe(weeklyResetAt);
      expect(claude.windows.map((window) => [window.label, window.usedPercent])).toEqual([
        ["Current session", 35],
        ["Weekly", 100],
        ["Fable", 20],
      ]);
      expect(claude.windows.find((window) => window.label === "Fable")?.appliesTo).toBe(
        "Fable models",
      );
      // ultrathink rides on the prompt, so it is not a level to switch to.
      expect(claude.models[0]?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);

      const codex = result.providers.find((provider) => provider.instanceId === codexInstanceId)!;
      expect(codex.status).toBe("ok");
      expect(codex.highestUsedPercent).toBe(59);
      expect(codex.windows[0]?.label).toBe("Weekly");

      const grok = result.providers.find((provider) => provider.driver === "grok")!;
      expect(grok.status).toBe("unknown");
      expect(grok.usable).toBe(false);
    }),
  );

  it.effect("moves another chat to a model and effort, leaving a notice and its modes alone", () =>
    Effect.gen(function* () {
      const onClaude = makeThread(blockedThreadId, "On Claude", {
        modelSelection: {
          instanceId: claudeInstanceId,
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "max" }],
        },
      });
      const harness = makeHarness([
        ...DEFAULT_THREADS.filter((t) => t.id !== blockedThreadId),
        onClaude,
      ]);
      const listed = yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({ action: "list_threads" }),
      );
      if (listed.action !== "list_threads") throw new Error("wrong action");
      expect(listed.threads.find((thread) => thread.threadId === blockedThreadId)?.model).toEqual({
        instanceId: claudeInstanceId,
        model: "claude-opus-5-5",
        effort: "max",
      });

      const result = yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({
          action: "set_thread_model",
          threadId: blockedThreadId,
          instanceId: codexInstanceId,
          model: "gpt-5.6-sol",
          effort: "high",
          reason: "Claude is out of usage until Monday",
        }),
      );
      if (result.action !== "set_thread_model") throw new Error("wrong action");
      expect(result.changed).toBe(true);
      expect(result.noticePosted).toBe(true);
      expect(result.previousModelSelection).toEqual(onClaude.modelSelection);
      // Claude's `effort: max` does not travel to Codex.
      expect(result.modelSelection).toEqual({
        instanceId: codexInstanceId,
        model: "gpt-5.6-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      });
      expect(harness.commands.map((command) => command.type)).toEqual([
        "thread.meta.update",
        "thread.activity.append",
      ]);
      const notice = harness.commands[1];
      if (notice?.type !== "thread.activity.append") throw new Error("no notice");
      expect(notice.threadId).toBe(blockedThreadId);
      expect(notice.activity.summary).toBe(
        'Model switched to GPT-5.6 Sol on Codex (high) by "Working": Claude is out of usage until Monday',
      );
    }),
  );

  it.effect(
    "changes only the effort when the model stays, and does nothing when nothing changes",
    () =>
      Effect.gen(function* () {
        const onCodex = makeThread(blockedThreadId, "On Codex", {
          modelSelection: {
            instanceId: codexInstanceId,
            model: "gpt-5.6-sol",
            options: [
              { id: "reasoningEffort", value: "low" },
              { id: "serviceTier", value: "fast" },
            ],
          },
        });
        const harness = makeHarness([onCodex]);
        const result = yield* runAs(
          workingThreadId,
          harness,
          handleWorkspaceOrchestration({
            action: "set_thread_model",
            threadId: blockedThreadId,
            instanceId: codexInstanceId,
            model: "gpt-5.6-sol",
            effort: "xhigh",
          }),
        );
        if (result.action !== "set_thread_model") throw new Error("wrong action");
        expect(result.modelSelection.options).toEqual([
          { id: "serviceTier", value: "fast" },
          { id: "reasoningEffort", value: "xhigh" },
        ]);

        const same = makeHarness([onCodex]);
        const unchanged = yield* runAs(
          workingThreadId,
          same,
          handleWorkspaceOrchestration({
            action: "set_thread_model",
            threadId: blockedThreadId,
            instanceId: codexInstanceId,
            model: "gpt-5.6-sol",
            effort: "low",
          }),
        );
        if (unchanged.action !== "set_thread_model") throw new Error("wrong action");
        expect(unchanged.changed).toBe(false);
        expect(same.commands).toHaveLength(0);
      }),
  );

  it.effect(
    "refuses archived chats, unknown models, unsupported efforts and signed-out accounts",
    () =>
      Effect.gen(function* () {
        const archived = makeThread(settledThreadId, "Archived", { archivedAt: createdAt });
        const harness = makeHarness([
          ...DEFAULT_THREADS.filter((t) => t.id !== settledThreadId),
          archived,
        ]);
        const attempt = (input: Partial<Parameters<typeof handleWorkspaceOrchestration>[0]>) =>
          Effect.flip(
            runAs(
              workingThreadId,
              harness,
              handleWorkspaceOrchestration({
                action: "set_thread_model",
                threadId: blockedThreadId,
                instanceId: codexInstanceId,
                model: "gpt-5.6-sol",
                ...input,
              }),
            ),
          ).pipe(
            Effect.map((error) => error as { readonly _tag: string; readonly message: string }),
          );

        expect((yield* attempt({ threadId: settledThreadId })).message).toContain("archived");
        expect((yield* attempt({ model: "gpt-9" })).message).toContain("not a model");
        expect((yield* attempt({ effort: "max" })).message).toContain(
          "Supported: low, medium, high, xhigh",
        );
        expect(
          (yield* attempt({
            instanceId: claudeInstanceId,
            model: "claude-opus-5-5",
            effort: "ultrathink",
          })).message,
        ).toContain("does not support effort");
        expect(
          (yield* attempt({ instanceId: ProviderInstanceId.make("grok"), model: "grok-build" }))
            .message,
        ).toContain("signed out");
        expect((yield* attempt({ instanceId: ProviderInstanceId.make("nope") }))._tag).toBe(
          "WorkspaceOrchestrationRefusedError",
        );
        expect((yield* attempt({ threadId: ORCHESTRATOR_THREAD_ID }))._tag).toBe(
          "WorkspaceOrchestrationRefusedError",
        );
        expect((yield* attempt({ model: undefined }))._tag).toBe(
          "WorkspaceOrchestrationInvalidInputError",
        );
        expect(harness.commands).toHaveLength(0);
      }),
  );
  it.effect("honours model restrictions and providers that cannot switch mid-session", () =>
    Effect.gen(function* () {
      const restricted = makeHarness(DEFAULT_THREADS, {
        settings: {
          threadModelPolicies: {
            [blockedThreadId]: {
              mode: "block",
              models: [{ instanceId: codexInstanceId, model: "gpt-5.6-sol" }],
            },
          },
        },
      });
      const blocked = yield* Effect.flip(
        runAs(
          workingThreadId,
          restricted,
          handleWorkspaceOrchestration({
            action: "set_thread_model",
            threadId: blockedThreadId,
            instanceId: codexInstanceId,
            model: "gpt-5.6-sol",
          }),
        ),
      );
      expect((blocked as { readonly message: string }).message).toContain("Model restrictions");
      expect(restricted.commands).toHaveLength(0);

      const bridge: ServerProvider = {
        ...codexWithHeadroom,
        requiresNewThreadForModelChange: true,
        models: [
          ...codexWithHeadroom.models,
          { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
        ],
      };
      const running = makeThread(blockedThreadId, "Bridged", {
        session: { ...readySession(blockedThreadId), providerInstanceId: codexInstanceId },
      });
      const bridged = makeHarness([running], { providers: [bridge] });
      const refused = yield* Effect.flip(
        runAs(
          workingThreadId,
          bridged,
          handleWorkspaceOrchestration({
            action: "set_thread_model",
            threadId: blockedThreadId,
            instanceId: codexInstanceId,
            model: "gpt-5.4",
          }),
        ),
      );
      expect((refused as { readonly message: string }).message).toContain("new chat");
    }),
  );

  it.effect("still switches when the notice cannot be posted, and says so", () =>
    Effect.gen(function* () {
      const harness = makeHarness(DEFAULT_THREADS, { failNotices: true });
      const result = yield* runAs(
        workingThreadId,
        harness,
        handleWorkspaceOrchestration({
          action: "set_thread_model",
          threadId: blockedThreadId,
          instanceId: claudeInstanceId,
          model: "claude-opus-5-5",
        }),
      );
      if (result.action !== "set_thread_model") throw new Error("wrong action");
      expect(result.changed).toBe(true);
      expect(result.noticePosted).toBe(false);
      // A new model starts from its own defaults.
      expect(result.modelSelection.options).toEqual([{ id: "effort", value: "high" }]);
      expect(harness.commands.map((command) => command.type)).toEqual(["thread.meta.update"]);
    }),
  );

  it.effect(
    "refuses send_to_thread on a usage-limit paused chat and exposes usageLimit in list_threads and describe_thread",
    () =>
      Effect.gen(function* () {
        const pausedThread = makeThread(blockedThreadId, "Paused worker", {
          modelSelection: { instanceId: claudeInstanceId, model: "claude-opus-5-5" },
          latestTurn: {
            turnId: TurnId.make("turn-paused"),
            state: "error",
            requestedAt: "2026-08-21T00:00:00.000Z",
            startedAt: "2026-08-21T00:00:00.000Z",
            completedAt: "2026-08-21T00:01:00.000Z",
            assistantMessageId: null,
          },
          session: {
            threadId: blockedThreadId,
            status: "error",
            providerName: "Claude",
            providerInstanceId: claudeInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "You've hit your usage limit",
            updatedAt: "2026-08-21T00:01:00.000Z",
          },
        });
        const harness = makeHarness([pausedThread]);

        const listed = yield* runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({ action: "list_threads" }),
        );
        if (listed.action !== "list_threads") throw new Error("wrong action");
        expect(listed.threads[0]?.pausedOnUsageLimit).toBe(true);
        expect(listed.threads[0]?.usageLimit?.reason).toBe("usage-limit");

        const described = yield* runAs(
          ORCHESTRATOR_THREAD_ID,
          harness,
          handleWorkspaceOrchestration({ action: "describe_thread", threadId: blockedThreadId }),
        );
        if (described.action !== "describe_thread") throw new Error("wrong action");
        expect(described.thread.pausedOnUsageLimit).toBe(true);
        expect(described.thread.usageLimit?.reason).toBe("usage-limit");

        const refused = yield* Effect.flip(
          runAs(
            ORCHESTRATOR_THREAD_ID,
            harness,
            handleWorkspaceOrchestration({
              action: "send_to_thread",
              threadId: blockedThreadId,
              message: "Try again",
            }),
          ),
        );
        expect(refused._tag).toBe("WorkspaceOrchestrationRefusedError");
        expect((refused as { message: string }).message).toContain("Do not keep retrying");
        expect((refused as { message: string }).message).toContain("set_thread_model");
        expect(harness.commands).toHaveLength(0);
      }),
  );
});

it.layer(NodeServices.layer)("settling chats", (it) => {
  const callerId = ThreadId.make("thread-caller");
  const idleId = ThreadId.make("thread-idle");
  const otherIdleId = ThreadId.make("thread-idle-2");
  const steerId = ThreadId.make("vibe-steer:project:abc");
  const caller = makeThread(callerId, "Caller");

  const change = Effect.fn("test.change")(function* (
    harness: ReturnType<typeof makeHarness>,
    threadIds: ReadonlyArray<ThreadId>,
    options: {
      readonly action?: "settle_threads" | "unsettle_threads";
      readonly minIdleMinutes?: number;
      readonly as?: ThreadId;
    } = {},
  ) {
    const { action = "settle_threads", as = callerId, ...rest } = options;
    const result = yield* runAs(
      as,
      harness,
      handleWorkspaceOrchestration({ action, threadIds, ...rest }),
    );
    if (result.action !== "settle_threads" && result.action !== "unsettle_threads") {
      throw new Error("wrong action");
    }
    return result;
  });

  it.effect("settles idle main chats and idle Vibe steering chats", () =>
    Effect.gen(function* () {
      const harness = makeHarness([
        caller,
        makeThread(idleId, "Idle"),
        makeThread(steerId, "Steering chat"),
      ]);
      const result = yield* change(harness, [idleId, steerId]);
      expect(result).toEqual({
        action: "settle_threads",
        results: [
          { threadId: idleId, title: "Idle", outcome: "settled" },
          { threadId: steerId, title: "Steering chat", outcome: "settled" },
        ],
        changedCount: 2,
        skippedCount: 0,
      });
      expect(harness.commands).toMatchObject([
        { type: "thread.settle", threadId: idleId },
        { type: "thread.settle", threadId: steerId },
      ]);
    }),
  );

  const session = (status: "running" | "error", lastError: string | null = null) => ({
    ...readySession(idleId),
    status,
    lastError,
  });
  const refusals: ReadonlyArray<
    readonly [string, Partial<OrchestrationThreadShell>, reason: string]
  > = [
    ["a side chat", { isSideChat: true, sideChatParentThreadId: callerId }, "close_side_chat"],
    ["the orchestrator", { id: ORCHESTRATOR_THREAD_ID }, "permanent"],
    ["Agent Builder", { id: AGENT_BUILDER_THREAD_ID }, "permanent"],
    ["a custom agent", { projectId: AGENTS_PROJECT_ID }, "permanent"],
    ["the chat making the call", { id: callerId }, "making the call"],
    ["a Vibe builder", { id: ThreadId.make("vibe-item:i:1") }, "Vibe manages"],
    ["a Vibe reviewer", { id: ThreadId.make("vibe-review:i:1") }, "Vibe manages"],
    ["a Vibe advisor", { id: ThreadId.make("vibe-advisor:i:1") }, "Vibe manages"],
    ["a Vibe release chat", { id: ThreadId.make("vibe-release:i:1") }, "Vibe manages"],
    ["a Vibe deploy chat", { id: ThreadId.make("vibe-deploy:i:1") }, "Vibe manages"],
    ["a running chat", { session: session("running") }, "still working"],
    [
      "a chat with scheduled work",
      { pendingWork: { kind: "provider-retry", state: "sleeping", since: createdAt } },
      "still working",
    ],
    [
      "a chat with background tasks running",
      {
        session: readySession(idleId),
        backgroundTasks: { count: 1, startedAt: createdAt, lastActivityAt: createdAt },
      },
      "still working",
    ],
    ["a chat waiting for approval", { hasPendingApprovals: true }, "approval"],
    ["a chat waiting for an answer", { hasPendingUserInput: true }, "question"],
    [
      "a chat with an open plan",
      { hasActionableProposedPlan: true, latestTurn: completedTurn },
      "plan",
    ],
    [
      "a chat paused on a usage limit",
      { session: session("error", "You've hit your usage limit") },
      "usage limit",
    ],
    ["a pinned chat", { pinnedAt: createdAt }, "pinned"],
    ["a chat marked active", { settledOverride: "active" }, "marked active"],
  ];
  for (const [name, overrides, reason] of refusals) {
    it.effect(`leaves ${name} alone`, () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(createdAtMs);
        const target = makeThread(idleId, "Target", overrides);
        const harness = makeHarness([...(target.id === callerId ? [] : [caller]), target]);
        const result = yield* change(harness, [target.id]);
        expect(result).toMatchObject({
          results: [{ threadId: target.id, outcome: "refused" }],
          changedCount: 0,
          skippedCount: 1,
        });
        expect(result.results[0]?.reason).toContain(reason);
        expect(harness.commands).toEqual([]);
      }),
    );
  }

  it.effect("applies minIdleMinutes to the time each chat was last active", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(createdAtMs + 120 * 60_000);
      const harness = makeHarness([
        caller,
        makeThread(idleId, "Two hours"),
        makeThread(otherIdleId, "Just under", { updatedAt: "2026-08-16T12:00:01.000Z" }),
        makeThread(steerId, "Unreadable", { updatedAt: "not a date" }),
      ]);
      const result = yield* change(harness, [idleId, otherIdleId, steerId], {
        minIdleMinutes: 120,
      });
      expect(result.results.map((entry) => entry.outcome)).toEqual([
        "settled",
        "refused",
        "refused",
      ]);
      expect(result.results[1]?.reason).toContain("last 120 minutes");
      expect(harness.commands).toHaveLength(1);
    }),
  );

  it.effect("reports each chat of a mixed batch and handles repeats once", () =>
    Effect.gen(function* () {
      const missingId = ThreadId.make("thread-missing");
      const archivedId = ThreadId.make("thread-archived");
      const harness = makeHarness([
        caller,
        makeThread(idleId, "Idle"),
        makeThread(settledThreadId, "Settled", {
          settledOverride: "settled",
          settledAt: createdAt,
        }),
        makeThread(blockedThreadId, "Blocked", { hasPendingApprovals: true }),
        makeThread(archivedId, "Archived", { archivedAt: createdAt }),
      ]);
      const result = yield* change(harness, [
        blockedThreadId,
        settledThreadId,
        missingId,
        archivedId,
        idleId,
        idleId,
      ]);
      expect(result.results.map((entry) => [entry.threadId, entry.outcome])).toEqual([
        [blockedThreadId, "refused"],
        [settledThreadId, "already_settled"],
        [missingId, "not_found"],
        [archivedId, "not_found"],
        [idleId, "settled"],
      ]);
      expect(result).toMatchObject({ changedCount: 1, skippedCount: 3 });
      expect(harness.commands).toHaveLength(1);
    }),
  );

  it.effect("sees a chat that starts working while the batch runs", () =>
    Effect.gen(function* () {
      const threads = [caller, makeThread(idleId, "First"), makeThread(otherIdleId, "Second")];
      const harness = makeHarness(threads, {
        onDispatch: () =>
          Effect.sync(() => {
            threads[2] = makeThread(otherIdleId, "Second", { session: session("running") });
          }),
      });
      const result = yield* change(harness, [idleId, otherIdleId]);
      expect(result.results.map((entry) => entry.outcome)).toEqual(["settled", "refused"]);
      expect(harness.commands).toHaveLength(1);
    }),
  );

  it.effect("carries on past a chat the server rejects or fails on", () =>
    Effect.gen(function* () {
      const harness = makeHarness(
        [
          caller,
          makeThread(idleId, "Rejected"),
          makeThread(otherIdleId, "Failed"),
          makeThread(steerId, "Fine"),
        ],
        {
          onDispatch: (command) => {
            if (command.type !== "thread.settle" || command.threadId === steerId) {
              return Effect.void;
            }
            return Effect.fail(
              command.threadId === idleId
                ? new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "has a queued turn start",
                  })
                : new OrchestrationListenerCallbackError({
                    listener: "read-model",
                    detail: "internal detail",
                  }),
            );
          },
        },
      );
      const result = yield* change(harness, [idleId, otherIdleId, steerId]);
      expect(result.results.map((entry) => entry.outcome)).toEqual([
        "refused",
        "refused",
        "settled",
      ]);
      expect(result.results[0]?.reason).toBe("has a queued turn start");
      expect(result.results[1]?.reason).not.toContain("internal detail");
    }),
  );

  it.effect("un-settles, and leaves alone what it could not have settled", () =>
    Effect.gen(function* () {
      const harness = makeHarness([
        caller,
        makeThread(settledThreadId, "Settled", {
          settledOverride: "settled",
          settledAt: createdAt,
        }),
        makeThread(idleId, "Active", { settledOverride: "active" }),
        makeThread(sideChatThreadId, "Side", { isSideChat: true }),
      ]);
      const result = yield* change(harness, [settledThreadId, idleId, sideChatThreadId], {
        action: "unsettle_threads",
      });
      expect(result.results.map((entry) => entry.outcome)).toEqual([
        "unsettled",
        "already_active",
        "refused",
      ]);
      expect(result).toMatchObject({ changedCount: 1, skippedCount: 1 });
      expect(harness.commands).toMatchObject([
        { type: "thread.unsettle", threadId: settledThreadId, reason: "user" },
      ]);
    }),
  );

  it.effect("lets the orchestrator settle whatever its access mode", () =>
    Effect.gen(function* () {
      const harness = makeHarness([
        makeThread(ORCHESTRATOR_THREAD_ID, "Orchestrator", { runtimeMode: "approval-required" }),
        makeThread(idleId, "Idle"),
      ]);
      const result = yield* change(harness, [idleId], { as: ORCHESTRATOR_THREAD_ID });
      expect(result.changedCount).toBe(1);
    }),
  );

  const outsiders: ReadonlyArray<readonly [string, Partial<OrchestrationThreadShell> | null]> = [
    ["a chat that asks for approval", { runtimeMode: "approval-required" }],
    ["a chat in auto mode", { runtimeMode: "auto" }],
    ["a chat that auto-accepts edits", { runtimeMode: "auto-accept-edits" }],
    ["a Vibe builder", { id: ThreadId.make("vibe-item:i:1") }],
    ["a delegated worker", { id: ThreadId.make("delegation-worker:1") }],
    ["a chat the server does not know", null],
  ];
  for (const [name, overrides] of outsiders) {
    it.effect(`refuses ${name} as the caller`, () =>
      Effect.gen(function* () {
        const outsider = makeThread(callerId, "Outsider", overrides ?? {});
        const harness = makeHarness([
          ...(overrides === null ? [] : [outsider]),
          makeThread(idleId, "Idle"),
          makeThread(settledThreadId, "Settled", { settledOverride: "settled" }),
        ]);
        for (const [action, target] of [
          ["settle_threads", idleId],
          ["unsettle_threads", settledThreadId],
        ] as const) {
          const error = yield* Effect.flip(change(harness, [target], { action, as: outsider.id }));
          expect(error).toMatchObject({ _tag: "WorkspaceOrchestrationRefusedError" });
        }
        expect(harness.commands).toEqual([]);
      }),
    );
  }

  it.effect("needs between 1 and 100 thread ids", () =>
    Effect.gen(function* () {
      const harness = makeHarness([caller]);
      const missing = yield* Effect.flip(
        runAs(callerId, harness, handleWorkspaceOrchestration({ action: "settle_threads" })),
      );
      expect(missing).toMatchObject({
        _tag: "WorkspaceOrchestrationInvalidInputError",
        missing: "threadIds",
      });
      const accepts = (count: number) =>
        isWorkspaceInput({
          action: "settle_threads",
          threadIds: Array.from({ length: count }, (_, index) => ThreadId.make(`thread-${index}`)),
        });
      expect([0, 1, 100, 101].map(accepts)).toEqual([false, true, true, false]);
    }),
  );
});
