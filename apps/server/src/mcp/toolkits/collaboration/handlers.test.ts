import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type IsoDateTime,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
  type RuntimeMode,
  type ServerProvider,
  VmAgentId,
  VmAgentTaskId,
  VmAgentTaskRunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/unstable/ai";

import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { VmAgentCollaborationStore } from "../../../persistence/Services/VmAgentCollaborations.ts";
import {
  type RecordVmAgentScheduledSideChatInput,
  VmAgentScheduledSideChatStore,
} from "../../../persistence/Services/VmAgentScheduledSideChats.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import * as ThreadHistoryQuery from "../history/ThreadHistoryQuery.ts";
import { waitingBoard } from "../../../vibe/testing/waitingBoard.ts";
import type { BuilderMessage } from "../../../vibe/waits.ts";

const createdAt = "2026-08-03T12:00:00.000Z" as IsoDateTime;
const projectId = ProjectId.make("project-collaboration-test");
const mainThreadId = ThreadId.make("thread-main");
const sideThreadId = ThreadId.make("thread-side");
const siblingThreadId = ThreadId.make("thread-sibling");
const unrelatedThreadId = ThreadId.make("thread-unrelated");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

const makeThread = (
  id: ThreadId,
  title: string,
  options: {
    readonly isSideChat?: boolean;
    readonly parentThreadId?: ThreadId | null;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: "default" | "plan" | "agent";
    readonly browserProfileThreadId?: ThreadId;
  } = {},
): OrchestrationThreadShell => ({
  id,
  projectId,
  title,
  ...(options.browserProfileThreadId
    ? { browserProfileThreadId: options.browserProfileThreadId }
    : {}),
  isSideChat: options.isSideChat ?? false,
  sideChatParentThreadId: options.parentThreadId ?? null,
  modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
  runtimeMode: options.runtimeMode ?? "full-access",
  interactionMode: options.interactionMode ?? "default",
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
});

const provider: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: createdAt,
  availability: "available",
  models: [
    {
      slug: "gpt-5.6-sol",
      name: "GPT-5.6 Sol",
      isCustom: false,
      capabilities: null,
    },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const claudeProvider: ServerProvider = {
  ...provider,
  instanceId: claudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  models: [
    {
      slug: "claude-fable-5",
      name: "Claude Fable 5",
      isCustom: false,
      capabilities: null,
    },
  ],
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  initializePayload: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "collaboration-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const invocationFor = (
  threadId: ThreadId,
  capabilities = new Set<McpInvocationContext.McpCapability>(["collaboration"]),
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-collaboration-test"),
  threadId,
  providerSessionId: `provider-session-${threadId}`,
  providerInstanceId: codexInstanceId,
  capabilities,
  issuedAt: 1,
});

const makeHarness = (
  initialThreads: ReadonlyArray<OrchestrationThreadShell> = [
    makeThread(mainThreadId, "Main"),
    makeThread(sideThreadId, "Side", {
      isSideChat: true,
      parentThreadId: mainThreadId,
      browserProfileThreadId: mainThreadId,
    }),
    makeThread(siblingThreadId, "Sibling", {
      isSideChat: true,
      parentThreadId: mainThreadId,
    }),
    makeThread(unrelatedThreadId, "Unrelated"),
  ],
  options: {
    readonly lagCreatedSideChatProjection?: boolean;
    readonly delegatedThreadIds?: ReadonlySet<ThreadId>;
    readonly vmAgentThreadIds?: ReadonlySet<ThreadId>;
    readonly stoppedAgentThreadIds?: ReadonlySet<ThreadId>;
    /** Custom provider snapshots for usage-limit tests. */
    readonly providers?: ReadonlyArray<ServerProvider>;
    /** The person's "Start chats in Agent mode" switch; on unless a test turns it off. */
    readonly startChatsInAgentMode?: boolean;
  } = {},
) => {
  let threads = [...initialThreads];
  let laggingCreatedSideChat: OrchestrationThreadShell | undefined;
  const commands: Array<OrchestrationCommand> = [];
  const queriedThreadIds: Array<ThreadId> = [];
  let sequence = 0;

  const replaceThread = (
    threadId: ThreadId,
    update: (thread: OrchestrationThreadShell) => OrchestrationThreadShell,
  ) => {
    threads = threads.map((thread) => (thread.id === threadId ? update(thread) : thread));
  };

  const dispatch = (command: OrchestrationCommand) =>
    Effect.sync(() => {
      commands.push(command);
      sequence += 1;
      switch (command.type) {
        case "thread.fork": {
          const source = threads.find((thread) => thread.id === command.sourceThreadId)!;
          const createdThread: OrchestrationThreadShell = {
            ...source,
            id: command.threadId,
            title: command.title ?? `${source.title} (fork)`,
            ...(command.createdByThreadId ? { createdByThreadId: command.createdByThreadId } : {}),
            ...(command.browserProfileThreadId
              ? { browserProfileThreadId: command.browserProfileThreadId }
              : {}),
            modelSelection: command.modelSelection ?? source.modelSelection,
            runtimeMode: command.runtimeMode ?? source.runtimeMode,
            interactionMode: command.interactionMode ?? source.interactionMode,
            isSideChat: command.isSideChat === true,
            sideChatParentThreadId:
              command.isSideChat === true ? (command.sideChatParentThreadId ?? source.id) : null,
            latestTurn: null,
            session: null,
            latestUserMessageAt: null,
            createdAt: command.createdAt,
            updatedAt: command.createdAt,
          };
          threads.push(createdThread);
          if (options.lagCreatedSideChatProjection === true && command.isSideChat === true) {
            laggingCreatedSideChat = createdThread;
          }
          break;
        }
        case "thread.meta.update":
          replaceThread(command.threadId, (thread) => ({
            ...thread,
            ...(command.modelSelection ? { modelSelection: command.modelSelection } : {}),
          }));
          break;
        case "thread.runtime-mode.set":
          replaceThread(command.threadId, (thread) => ({
            ...thread,
            runtimeMode: command.runtimeMode,
          }));
          break;
        case "thread.interaction-mode.set":
          replaceThread(command.threadId, (thread) => ({
            ...thread,
            interactionMode: command.interactionMode,
          }));
          break;
        case "thread.turn.start":
          replaceThread(command.threadId, (thread) => ({
            ...thread,
            latestTurn: {
              turnId: TurnId.make(`turn-${sequence}`),
              state: "running",
              requestedAt: command.createdAt,
              startedAt: null,
              completedAt: null,
              assistantMessageId: null,
            },
            latestUserMessageAt: command.createdAt,
          }));
          break;
        default:
          break;
      }
      return { sequence };
    });

  const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
    getShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: sequence,
        projects: [],
        threads,
        updatedAt: createdAt,
      })),
    getThreadShellById: (threadId) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          laggingCreatedSideChat?.id === threadId
            ? laggingCreatedSideChat
            : threads.find((thread) => thread.id === threadId),
        ),
      ),
  });
  const engineLayer = Layer.mock(OrchestrationEngineService)({
    dispatch,
    readEvents: () => Stream.empty,
    streamDomainEvents: Stream.empty,
    latestSequence: Effect.sync(() => sequence),
  });
  const providerLayer = Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed(options.providers ?? [provider, claudeProvider]),
  });
  const historyLayer = Layer.succeed(ThreadHistoryQuery.ThreadHistoryQuery, {
    query: (request) =>
      Effect.sync(() => {
        queriedThreadIds.push(request.threadId);
        const thread = threads.find((entry) => entry.id === request.threadId)!;
        return {
          thread: {
            threadId: thread.id,
            title: thread.title,
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            updatedAt: thread.updatedAt,
            session: null,
          },
          resolvedThreadIdFromInvocation: request.resolvedThreadIdFromInvocation,
          entries: [],
          resumeContext: {
            latestUserMessage: null,
            latestAssistantMessage: null,
            latestActivity: null,
            activeTurn: null,
          },
          pagination: {
            pageSize: request.pageSize ?? 40,
            returned: 0,
            scanned: 0,
            hasMore: false,
            nextCursor: null,
            scanLimitReached: false,
          },
          query: {
            text: request.query ?? null,
            matchMode: request.matchMode ?? "literal",
            regexFlags: request.matchMode === "regex" ? (request.regexFlags ?? "i") : null,
            sources: request.sources ?? ["messages", "activities"],
            roles: request.roles ?? [],
            activityKinds: request.activityKinds ?? [],
            turnIds: request.turnIds ?? [],
            since: request.since ?? null,
            until: request.until ?? null,
            order: request.order ?? "desc",
          },
        };
      }),
  });
  const agentCollaborationLayer = Layer.mock(VmAgentCollaborationStore)({
    hasActiveTargetThread: (threadId) =>
      Effect.succeed(options.delegatedThreadIds?.has(ThreadId.make(threadId)) === true),
  });
  const vmAgentLayer = Layer.mock(VmAgentStore)({
    getByThreadId: (threadId) =>
      Effect.succeed(
        options.stoppedAgentThreadIds?.has(ThreadId.make(threadId)) === true
          ? Option.some({ name: "Scout", status: "stopped" } as never)
          : options.vmAgentThreadIds?.has(ThreadId.make(threadId)) === true
            ? Option.some({ vmAgentId: VmAgentId.make(`agent:${threadId}`) } as never)
            : Option.none(),
      ),
  });

  const layer = McpHttpServer.ThreadCollaborationToolkitRegistration.pipe(
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provide(projectionLayer),
    Layer.provide(engineLayer),
    Layer.provide(providerLayer),
    Layer.provide(historyLayer),
    Layer.provide(agentCollaborationLayer),
    Layer.provide(vmAgentLayer),
    Layer.provide(
      ServerSettingsService.layerTest({
        startChatsInAgentMode: options.startChatsInAgentMode ?? true,
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
  return { layer, commands, queriedThreadIds, readThreads: () => threads };
};

const callTool = (
  arguments_: Record<string, unknown>,
  invocation: McpInvocationContext.McpInvocationScope,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name: "thread_collaboration", arguments: arguments_ })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

it.effect("registers one non-destructive thread collaboration MCP tool", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tool = server.tools.find(({ tool }) => tool.name === "thread_collaboration");
    expect(tool?.tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(tool?.tool._meta).toMatchObject({ "anthropic/alwaysLoad": true });
    expect(tool?.tool.inputSchema).toMatchObject({ type: "object" });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("changes only the credential-bound chat model without sending a message", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const result = yield* callTool(
      {
        action: "set_model",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      },
      invocationFor(sideThreadId),
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      action: "set_model",
      threadId: sideThreadId,
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      effectiveOn: "next_turn",
    });
    expect(harness.commands).toHaveLength(1);
    expect(harness.commands[0]).toMatchObject({
      type: "thread.meta.update",
      threadId: sideThreadId,
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "applies access and interaction modes instead of discarding set_model wire fields",
  () => {
    const harness = makeHarness([
      makeThread(sideThreadId, "Side", {
        isSideChat: true,
        parentThreadId: mainThreadId,
        runtimeMode: "full-access",
        interactionMode: "agent",
      }),
    ]);
    return Effect.gen(function* () {
      const result = yield* callTool(
        {
          action: "set_model",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
          runtimeMode: "approval-required",
          interactionMode: "default",
        },
        invocationFor(sideThreadId),
      );
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        action: "set_model",
        threadId: sideThreadId,
        previousRuntimeMode: "full-access",
        runtimeMode: "approval-required",
        previousInteractionMode: "agent",
        interactionMode: "default",
      });
      expect(harness.commands).toHaveLength(2);
      expect(harness.commands[0]).toMatchObject({
        type: "thread.runtime-mode.set",
        threadId: sideThreadId,
        runtimeMode: "approval-required",
      });
      expect(harness.commands[1]).toMatchObject({
        type: "thread.interaction-mode.set",
        threadId: sideThreadId,
        interactionMode: "default",
      });
      expect(harness.readThreads()[0]).toMatchObject({
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("refuses privilege escalation via set_model and create_side_chat", () => {
  const restricted = makeThread(mainThreadId, "Restricted", {
    runtimeMode: "approval-required",
    interactionMode: "plan",
  });
  const harness = makeHarness([restricted], { startChatsInAgentMode: true });
  return Effect.gen(function* () {
    const widenRuntime = yield* callTool(
      {
        action: "set_model",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
        runtimeMode: "full-access",
      },
      invocationFor(mainThreadId),
    );
    expect(widenRuntime.isError).toBe(true);

    const widenInteraction = yield* callTool(
      {
        action: "set_model",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
        interactionMode: "agent",
      },
      invocationFor(mainThreadId),
    );
    expect(widenInteraction.isError).toBe(true);

    const sideWiden = yield* callTool(
      {
        action: "create_side_chat",
        title: "Escalate",
        task: "Run commands",
        runtimeMode: "full-access",
      },
      invocationFor(mainThreadId),
    );
    expect(sideWiden.isError).toBe(true);

    const sideAgent = yield* callTool(
      {
        action: "create_side_chat",
        title: "Escalate agent",
        task: "Run commands",
        interactionMode: "agent",
      },
      invocationFor(mainThreadId),
    );
    expect(sideAgent.isError).toBe(true);

    // Default side chat created from an approval-required + plan thread stays clamped.
    const clampedSide = yield* callTool(
      {
        action: "create_side_chat",
        title: "Plan research",
        task: "Inspect docs",
      },
      invocationFor(mainThreadId),
    );
    expect(clampedSide.isError).toBe(false);
    expect(harness.commands[0]).toMatchObject({
      type: "thread.fork",
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("starts side chats in Default mode while Start chats in Agent mode is off", () => {
  const harness = makeHarness(undefined, { startChatsInAgentMode: false });
  return Effect.gen(function* () {
    const result = yield* callTool(
      { action: "create_side_chat", title: "Investigate", task: "Trace it." },
      invocationFor(mainThreadId),
    );
    expect(result.isError).toBe(false);
    expect(harness.commands[0]).toMatchObject({ type: "thread.fork", interactionMode: "default" });
    expect(harness.commands[1]).toMatchObject({
      type: "thread.turn.start",
      interactionMode: "default",
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("creates and starts an Agent side task while leaving the source active", () => {
  const source = {
    ...makeThread(mainThreadId, "Main", { interactionMode: "agent" }),
    latestTurn: {
      turnId: TurnId.make("turn-main-running"),
      state: "running" as const,
      requestedAt: createdAt,
      startedAt: createdAt,
      completedAt: null,
      assistantMessageId: null,
    },
  };
  const harness = makeHarness([source], { lagCreatedSideChatProjection: true });
  return Effect.gen(function* () {
    const result = yield* callTool(
      { action: "create_side_chat", title: "Investigate renderer", task: "Trace the jank." },
      invocationFor(mainThreadId),
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      action: "create_side_chat",
      sourceThreadId: mainThreadId,
      sideChat: {
        title: "Investigate renderer",
        relationship: "child",
        isSideChat: true,
        parentThreadId: mainThreadId,
        interactionMode: "agent",
        isWorking: true,
      },
      taskSubmitted: true,
    });
    expect(harness.commands.map((command) => command.type)).toEqual([
      "thread.fork",
      "thread.turn.start",
    ]);
    expect(harness.commands[0]).toMatchObject({
      type: "thread.fork",
      sourceThreadId: mainThreadId,
      createdByThreadId: mainThreadId,
      browserProfileThreadId: mainThreadId,
      sideChatParentThreadId: mainThreadId,
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
      runtimeMode: "full-access",
      interactionMode: "agent",
    });
    expect(harness.commands[1]).toMatchObject({
      type: "thread.turn.start",
      message: { text: "Trace the jank.", attachments: [] },
      interactionMode: "agent",
      runtimeMode: "full-access",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
    });
    expect(
      harness.readThreads().find((thread) => thread.id === mainThreadId)?.latestTurn?.state,
    ).toBe("running");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("blocks the legacy side-chat bypass for a delegated worker", () => {
  const harness = makeHarness(undefined, {
    delegatedThreadIds: new Set([sideThreadId]),
  });
  return Effect.gen(function* () {
    const result = yield* callTool(
      { action: "create_side_chat", title: "Nested", task: "Create a grandchild." },
      invocationFor(sideThreadId),
    );
    expect(result.isError).toBe(true);
    expect(harness.commands).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("lets a custom agent's chat fork side chats like any other chat", () => {
  const harness = makeHarness(undefined, {
    vmAgentThreadIds: new Set([mainThreadId]),
  });
  return Effect.gen(function* () {
    const result = yield* callTool(
      { action: "create_side_chat", title: "Worker", task: "Do bounded work." },
      invocationFor(mainThreadId),
    );
    expect(result.isError).toBe(false);
    expect(harness.commands.map((command) => command.type)).toEqual([
      "thread.fork",
      "thread.turn.start",
    ]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("binds an explicitly selected provider atomically to the side-chat fork", () => {
  const harness = makeHarness([makeThread(mainThreadId, "Main", { interactionMode: "agent" })]);
  return Effect.gen(function* () {
    const result = yield* callTool(
      {
        action: "create_side_chat",
        title: "Claude verification",
        task: "Call the collaboration tool.",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-fable-5" },
        runtimeMode: "approval-required",
        interactionMode: "agent",
      },
      invocationFor(mainThreadId),
    );

    expect(result.isError).toBe(false);
    expect(harness.commands.map((command) => command.type)).toEqual([
      "thread.fork",
      "thread.turn.start",
    ]);
    expect(harness.commands[0]).toMatchObject({
      type: "thread.fork",
      sourceThreadId: mainThreadId,
      modelSelection: { instanceId: claudeInstanceId, model: "claude-fable-5" },
      runtimeMode: "approval-required",
      interactionMode: "agent",
    });
    expect(harness.commands[1]).toMatchObject({
      type: "thread.turn.start",
      modelSelection: { instanceId: claudeInstanceId, model: "claude-fable-5" },
      runtimeMode: "approval-required",
      interactionMode: "agent",
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("creates side tasks requested by a side agent as visible siblings", () => {
  const harness = makeHarness([
    makeThread(mainThreadId, "Main", { interactionMode: "agent" }),
    makeThread(sideThreadId, "Side", {
      isSideChat: true,
      parentThreadId: mainThreadId,
      browserProfileThreadId: mainThreadId,
      interactionMode: "agent",
    }),
  ]);
  return Effect.gen(function* () {
    const result = yield* callTool(
      { action: "create_side_chat", title: "Sibling task", task: "Investigate independently." },
      invocationFor(sideThreadId),
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      action: "create_side_chat",
      sourceThreadId: sideThreadId,
      sideChat: {
        title: "Sibling task",
        relationship: "sibling",
        parentThreadId: mainThreadId,
        interactionMode: "agent",
        isWorking: true,
      },
    });
    expect(harness.commands[0]).toMatchObject({
      type: "thread.fork",
      sourceThreadId: sideThreadId,
      sideChatParentThreadId: mainThreadId,
      createdByThreadId: sideThreadId,
      browserProfileThreadId: mainThreadId,
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "lets a side chat list and query its parent and siblings but not unrelated threads",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const invocation = invocationFor(sideThreadId);
      const listed = yield* callTool({ action: "list_related_chats" }, invocation);
      expect(listed.isError).toBe(false);
      expect(listed.structuredContent).toMatchObject({
        action: "list_related_chats",
        callerThreadId: sideThreadId,
        relatedChats: [
          { threadId: sideThreadId, relationship: "self" },
          { threadId: mainThreadId, relationship: "parent" },
          { threadId: siblingThreadId, relationship: "sibling" },
        ],
      });

      const queried = yield* callTool(
        {
          action: "query_related_chat",
          threadId: siblingThreadId,
          history: { pageSize: 5 },
        },
        invocation,
      );
      expect(queried.isError).toBe(false);
      expect(queried.structuredContent).toMatchObject({
        action: "query_related_chat",
        target: { threadId: siblingThreadId, relationship: "sibling" },
        history: { pagination: { pageSize: 5 } },
      });
      expect(harness.queriedThreadIds).toEqual([siblingThreadId]);

      const denied = yield* callTool(
        { action: "query_related_chat", threadId: unrelatedThreadId },
        invocation,
      );
      expect(denied.isError).toBe(true);
      expect(denied.content[0]).toMatchObject({
        type: "text",
        text: "The requested thread is not related to this agent's credential-bound chat.",
      });
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "rejects credentials without collaboration capability before reading or dispatching",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const result = yield* callTool(
        { action: "list_related_chats" },
        invocationFor(mainThreadId, new Set(["history"])),
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        type: "text",
        text: "This MCP credential does not grant thread-collaboration access.",
      });
      expect(harness.commands).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "records schedule provenance on create_side_chat only when the calling turn has confirmed scheduled run provenance",
  () => {
    const recorded: RecordVmAgentScheduledSideChatInput[] = [];
    const scheduleTaskId = VmAgentTaskId.make("task-hourly-check");
    const scheduleRunId = VmAgentTaskRunId.make("run-hourly-1");
    const harness = makeHarness([makeThread(mainThreadId, "Acme Agent")]);
    const scheduledStoreLayer = Layer.succeed(VmAgentScheduledSideChatStore, {
      resolveActiveScheduledRunProvenance: (sourceId) =>
        Effect.succeed(
          sourceId === mainThreadId
            ? Option.some({
                vmAgentId: VmAgentId.make("agent-acme"),
                parentThreadId: mainThreadId,
                scheduleTaskId,
                scheduleRunId,
              })
            : Option.none(),
        ),
      record: (entry) =>
        Effect.sync(() => {
          recorded.push(entry);
        }),
      getByThreadId: () => Effect.succeed(Option.none()),
      listCleanupCandidates: () => Effect.succeed([]),
    });
    return Effect.gen(function* () {
      const result = yield* callTool(
        { action: "create_side_chat", title: "Scheduled check", task: "Check service health" },
        invocationFor(mainThreadId),
      );
      expect(result.isError).toBe(false);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        parentThreadId: mainThreadId,
        scheduleTaskId,
        scheduleRunId,
        sourceKind: "side-chat",
        delegationId: null,
      });
    }).pipe(Effect.provide(Layer.merge(harness.layer, scheduledStoreLayer)));
  },
);

it.effect("lets a side chat message its main chat, and the main chat answer, as themselves", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const sent = yield* callTool(
      { action: "message_related_chat", threadId: mainThreadId, message: "Check arrivals first." },
      invocationFor(sideThreadId),
    );
    expect(sent.isError).toBe(false);
    expect(sent.structuredContent).toMatchObject({
      action: "message_related_chat",
      callerThreadId: sideThreadId,
      target: { threadId: mainThreadId, relationship: "parent" },
      delivered: true,
    });
    expect(harness.commands.at(-1)).toMatchObject({
      type: "thread.turn.start",
      threadId: mainThreadId,
      message: {
        role: "user",
        senderThreadId: sideThreadId,
        text: "Check arrivals first.",
      },
    });

    const answered = yield* callTool(
      { action: "message_related_chat", threadId: sideThreadId, message: "Added, thanks." },
      invocationFor(mainThreadId),
    );
    expect(answered.isError).toBe(false);
    expect(harness.commands.at(-1)).toMatchObject({
      threadId: sideThreadId,
      message: { senderThreadId: mainThreadId },
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("keeps a message for a waiting Vibe ticket's Builder until the ticket goes on", () => {
  const builderThreadId = ThreadId.make("vibe-item:item-1:abc");
  const harness = makeHarness([
    makeThread(builderThreadId, "Publish the report"),
    makeThread(sideThreadId, "Side", { isSideChat: true, parentThreadId: builderThreadId }),
  ]);
  const kept: Array<BuilderMessage> = [];
  const board = waitingBoard(kept);
  return Effect.gen(function* () {
    const sent = yield* callTool(
      { action: "message_related_chat", threadId: builderThreadId, message: "Checked, all fine." },
      invocationFor(sideThreadId),
    );
    expect(sent.isError).toBe(false);
    expect(sent.structuredContent).toMatchObject({
      delivered: false,
      detail: expect.stringContaining("do not send it again"),
    });
    expect(harness.commands).toEqual([]);
    expect(kept).toMatchObject([
      { threadId: builderThreadId, senderThreadId: sideThreadId, text: "Checked, all fine." },
    ]);
  }).pipe(Effect.provide(Layer.merge(harness.layer, board)));
});

it.effect("refuses to message an unrelated chat or the calling chat itself", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const unrelated = yield* callTool(
      { action: "message_related_chat", threadId: unrelatedThreadId, message: "Hello." },
      invocationFor(sideThreadId),
    );
    expect(unrelated.isError).toBe(true);
    const self = yield* callTool(
      { action: "message_related_chat", threadId: sideThreadId, message: "Hello." },
      invocationFor(sideThreadId),
    );
    expect(self.isError).toBe(true);
    expect(harness.commands).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not wake a stopped agent through its side chat", () => {
  const harness = makeHarness(undefined, { stoppedAgentThreadIds: new Set([mainThreadId]) });
  return Effect.gen(function* () {
    const result = yield* callTool(
      { action: "message_related_chat", threadId: mainThreadId, message: "Hello." },
      invocationFor(sideThreadId),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: "Scout is stopped, so it cannot be messaged. The person can start it again from its chat.",
    });
    expect(harness.commands).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("caps how often a chat can message related chats, so two can't loop forever", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    for (let index = 0; index < 20; index++) {
      const sent = yield* callTool(
        { action: "message_related_chat", threadId: mainThreadId, message: `Note ${index}` },
        invocationFor(sideThreadId),
      );
      expect(sent.isError).toBe(false);
    }
    const capped = yield* callTool(
      { action: "message_related_chat", threadId: mainThreadId, message: "One more." },
      invocationFor(sideThreadId),
    );
    expect(capped.isError).toBe(true);
    expect(harness.commands).toHaveLength(20);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "refuses message_related_chat on a usage-limit paused chat, refuses create_side_chat on an exhausted provider, and exposes status in list_related_chats",
  () => {
    const resetAt = "2099-08-20T12:00:00.000Z";
    const exhaustedClaude: ServerProvider = {
      ...claudeProvider,
      displayName: "Claude",
      auth: { status: "authenticated", label: "Work" },
      accountUsageReportedAt: createdAt,
      accountUsage: { rate_limits: { seven_day: { utilization: 100, resets_at: resetAt } } },
    };
    const pausedMain: OrchestrationThreadShell = {
      ...makeThread(mainThreadId, "Main chat"),
      modelSelection: { instanceId: claudeProvider.instanceId, model: "claude-fable-5" },
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "error",
        requestedAt: createdAt,
        startedAt: createdAt,
        completedAt: createdAt,
        assistantMessageId: null,
      },
      session: {
        threadId: mainThreadId,
        status: "error",
        providerName: "Claude",
        providerInstanceId: claudeProvider.instanceId,
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "You've hit your usage limit",
        updatedAt: createdAt,
      },
    };
    const activeSide = makeThread(sideThreadId, "Side chat", {
      isSideChat: true,
      parentThreadId: mainThreadId,
    });
    const harness = makeHarness([pausedMain, activeSide], {
      providers: [provider, exhaustedClaude],
    });
    return Effect.gen(function* () {
      const listed = yield* callTool({ action: "list_related_chats" }, invocationFor(sideThreadId));
      expect(listed.isError).toBe(false);
      const related = (listed.structuredContent as { relatedChats: Array<Record<string, unknown>> })
        .relatedChats;
      const parentRow = related.find((entry) => entry.threadId === mainThreadId);
      expect(parentRow).toMatchObject({
        pausedOnUsageLimit: true,
        usageLimit: {
          reason: "usage-limit",
          providerInstanceId: claudeProvider.instanceId,
          resetsAt: resetAt,
        },
      });

      const refusedMsg = yield* callTool(
        { action: "message_related_chat", threadId: mainThreadId, message: "Any update?" },
        invocationFor(sideThreadId),
      );
      expect(refusedMsg.isError).toBe(true);
      const msgText = (refusedMsg.content[0] as { text: string }).text;
      expect(msgText).toContain("paused on a usage limit");
      expect(msgText).toContain("Do not keep retrying");
      expect(msgText).toContain(resetAt);

      const refusedSide = yield* callTool(
        {
          action: "create_side_chat",
          task: "Audit tests",
          modelSelection: { instanceId: claudeProvider.instanceId, model: "claude-fable-5" },
        },
        invocationFor(sideThreadId),
      );
      expect(refusedSide.isError).toBe(true);
      const sideText = (refusedSide.content[0] as { text: string }).text;
      expect(sideText).toContain("out of usage");
      expect(sideText).toContain("Do not keep retrying");
      expect(harness.commands).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "records schedule provenance on create_side_chat only when the calling turn has confirmed scheduled run provenance",
  () => {
    const recorded: RecordVmAgentScheduledSideChatInput[] = [];
    const scheduleTaskId = VmAgentTaskId.make("task-hourly-check");
    const scheduleRunId = VmAgentTaskRunId.make("run-hourly-1");
    const harness = makeHarness([makeThread(mainThreadId, "Acme Agent")]);
    const scheduledStoreLayer = Layer.succeed(VmAgentScheduledSideChatStore, {
      resolveActiveScheduledRunProvenance: (sourceId) =>
        Effect.succeed(
          sourceId === mainThreadId
            ? Option.some({
                vmAgentId: VmAgentId.make("agent-acme"),
                parentThreadId: mainThreadId,
                scheduleTaskId,
                scheduleRunId,
              })
            : Option.none(),
        ),
      record: (entry) =>
        Effect.sync(() => {
          recorded.push(entry);
        }),
      getByThreadId: () => Effect.succeed(Option.none()),
      listCleanupCandidates: () => Effect.succeed([]),
    });
    return Effect.gen(function* () {
      const result = yield* callTool(
        { action: "create_side_chat", title: "Scheduled check", task: "Check service health" },
        invocationFor(mainThreadId),
      );
      expect(result.isError).toBe(false);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        parentThreadId: mainThreadId,
        scheduleTaskId,
        scheduleRunId,
        sourceKind: "side-chat",
        delegationId: null,
      });
    }).pipe(Effect.provide(Layer.merge(harness.layer, scheduledStoreLayer)));
  },
);
