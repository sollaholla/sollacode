import { makeRemoteThreadId, parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import { PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX } from "@t3tools/shared/userQuestionPrompt";
import { assert, it } from "@effect/vitest";
import {
  ApprovalRequestId,
  EnvironmentId,
  MessageId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  TurnId,
  type RelayedEnvironmentSource,
  VmAgent,
  VmAgentDelegationId,
  VmAgentId,
  VmId,
  type OrchestrationCommand,
  type OrchestrationEvent,
} from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/unstable/ai";
import { directReplyKey } from "./context.ts";
import { WorkspaceConsultToolkit } from "./tools.ts";
import { WorkspaceConsultToolkitHandlersLive } from "./handlers.ts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";

import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { RelayedEnvironments } from "../../../relay/RelayedEnvironments.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import {
  type ThreadHistoryQueryRequest,
  ThreadHistoryQuery,
} from "../history/ThreadHistoryQuery.ts";
import {
  type ConsultAskLog,
  type ConsultDirectReplyRegistry,
  type ConsultWaitRegistry,
  consultAs,
  handleRemoteConsult,
  handleWorkspaceConsult,
} from "./handlers.ts";
import {
  REMOTE_CONSULT_PATH,
  type RemoteConsultCaller,
  RemoteConsultRequest,
  RemoteConsultResponse,
  WorkspaceConsultRefusedError,
  type WorkspaceConsultInput,
  type WorkspaceConsultResult,
} from "./types.ts";
import { waitingBoard } from "../../../vibe/testing/waitingBoard.ts";
import type { BuilderMessage } from "../../../vibe/waits.ts";
import { findChat } from "./findChat.ts";

const encodeContent = Schema.encodeEffect(Schema.UnknownFromJsonString);

const hereEnvironmentId = EnvironmentId.make("env-consult-test");
const windowsEnvironmentId = EnvironmentId.make("env-windows");
const windows: RelayedEnvironmentSource = {
  environmentId: windowsEnvironmentId,
  label: "Windows PC",
  httpBaseUrl: "http://windows.test:3773",
  bearerToken: "windows-token",
};
const agentThreadId = ThreadId.make("thread-scout");
const inheritedBrowserProfileThreadId = ThreadId.make("thread-browser-root");
const medicalThreadId = ThreadId.make("thread-medical");
const notesThreadId = ThreadId.make("thread-notes");
const medicalProjectId = ProjectId.make("project-medical");
const agentsProjectId = ProjectId.make("solla-agents");

const invocation = (
  threadId: ThreadId,
  capabilities: Set<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: hereEnvironmentId,
  threadId,
  providerSessionId: "provider-session-consult",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  capabilities,
  issuedAt: 1,
});

const agent: VmAgent = {
  vmAgentId: VmAgentId.make("agent-scout"),
  name: "Scout",
  handle: "scout",
  purpose: "answer email",
  vmId: VmId.make("vm-scout"),
  threadId: agentThreadId,
  status: "running",
  controlMode: "agent",
  icon: null,
  guestIp: "127.0.0.1",
  lastError: null,
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
};

const iso = "2026-08-21T00:00:00.000Z";
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };

const readyProvider: ServerProvider = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: iso,
  availability: "available",
  models: [],
  slashCommands: [],
  skills: [],
};

const projectShell = {
  id: medicalProjectId,
  title: "Example Studio",
  workspaceRoot: "/repos/example-studio",
  defaultModelSelection: modelSelection,
  scripts: [],
  createdAt: iso,
  updatedAt: iso,
};

const threadShell = (overrides: Record<string, unknown> = {}) => ({
  id: medicalThreadId,
  projectId: medicalProjectId,
  title: "Export review",
  modelSelection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: iso,
  updatedAt: iso,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  session: null,
  latestUserMessageAt: iso,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  ...overrides,
});

const agentThreadShell = threadShell({
  id: agentThreadId,
  projectId: agentsProjectId,
  title: "Scout",
});

const notesThreadShell = threadShell({ id: notesThreadId, title: "Release notes" });

const turn = (turnId: string, state: string) => ({
  turnId: TurnId.make(turnId),
  state,
  requestedAt: iso,
  startedAt: iso,
  completedAt: state === "running" ? null : iso,
  assistantMessageId: null,
});

const completedTurn = turn("turn-1", "completed");

const assistantMessage = (id: string, text: string, turnId: string, createdAt = iso) => ({
  id: MessageId.make(id),
  role: "assistant",
  text,
  turnId: TurnId.make(turnId),
  streaming: false,
  createdAt,
  updatedAt: createdAt,
});

const makeHarness = (options: {
  /** Custom agents, by their own chat. Defaults to Scout on its own thread. */
  readonly agents?: ReadonlyArray<VmAgent>;
  readonly threads?: ReadonlyArray<unknown>;
  /** What the asked thread looks like while `ask` waits for its reply. */
  readonly shellById?: unknown;
  readonly receipt?: { failed: boolean; turnId: TurnId | null };
  readonly unrelated?: boolean;
  /** Every chat's last event is the person's Stop. */
  readonly stoppedByPerson?: boolean;
  readonly registryDown?: boolean;
  readonly messages?: ReadonlyArray<unknown>;
  readonly activities?: ReadonlyArray<unknown>;
  /** The chats whose messages reached each thread's current work, oldest first. */
  readonly senders?: Readonly<Record<string, ThreadId | ReadonlyArray<ThreadId>>>;
  /** Threads whose current work a delegation reached. */
  readonly delegatedThreads?: ReadonlyArray<ThreadId>;
  readonly events?: PubSub.PubSub<OrchestrationEvent>;
  /** Runs on every read of the asked thread's shell while waiting. */
  readonly onReplyCheck?: Effect.Effect<void>;
  /** Computers this host's desktop app connected to. */
  readonly computers?: ReadonlyArray<RelayedEnvironmentSource>;
  /** Provider snapshots visible to usage-limit checks. */
  readonly providers?: ReadonlyArray<ServerProvider>;
  /** How those computers answer; defaults to failing the test's network. */
  readonly remote?: (request: HttpClientRequest.HttpClientRequest) => Response;
  /** Each conversation's messages as history pages see them, and the cursor they end on. */
  readonly history?: Readonly<
    Record<string, { readonly texts: ReadonlyArray<string>; readonly nextCursor?: string }>
  >;
}) => {
  const commands: OrchestrationCommand[] = [];
  const remoteRequests: Array<HttpClientRequest.HttpClientRequest> = [];
  const renewedTokens: Array<string> = [];
  const computers = options.computers ?? [];
  const historyQueries: Array<ThreadHistoryQueryRequest> = [];
  const historyLayer = Layer.mock(ThreadHistoryQuery)({
    query: (request) => {
      historyQueries.push(request);
      const page = options.history?.[request.threadId];
      return Effect.succeed({
        entries: (page?.texts ?? []).map((text, index) => {
          const max = request.maxTextChars;
          const textTruncated = max !== undefined && text.length > max;
          return {
            entryType: "message",
            id: `${request.threadId}-${index}`,
            turnId: null,
            text: textTruncated ? text.slice(0, max) : text,
            textChars: text.length,
            textTruncated,
            createdAt: iso,
            role: "assistant",
            isStreaming: false,
            updatedAt: iso,
          };
        }),
        pagination: { nextCursor: page?.nextCursor ?? null },
      } as never);
    },
  });
  const relaysLayer = Layer.mock(RelayedEnvironments)({
    get: (environmentId) =>
      Effect.succeed(
        Option.fromNullishOr(computers.find((entry) => entry.environmentId === environmentId)),
      ),
    sources: Effect.succeed(computers),
    renewToken: (_environmentId, _previous, next) =>
      Effect.sync(() => {
        renewedTokens.push(next);
      }),
  });
  const environmentLayer = Layer.mock(ServerEnvironment)({
    getEnvironmentId: Effect.succeed(hereEnvironmentId),
    getDescriptor: Effect.succeed({ label: "Mac" } as never),
  });
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        remoteRequests.push(request);
        return HttpClientResponse.fromWeb(
          request,
          options.remote?.(request) ?? new Response(null, { status: 500 }),
        );
      }),
    ),
  );
  const detailReads: Array<{ activityLimit?: number; messageLimit?: number } | undefined> = [];
  const threads = options.threads ?? [threadShell(), agentThreadShell];
  const state = {
    receipt: options.receipt,
    shellById: options.shellById,
    messages: options.messages ?? [],
  };
  const agents = options.agents ?? [agent];
  const storeLayer = Layer.mock(VmAgentStore)({
    list: () => Effect.succeed(agents),
    getByThreadId: (threadId) =>
      Effect.succeed(Option.fromNullishOr(agents.find((entry) => entry.threadId === threadId))),
  });
  const providerRegistryLayer = Layer.mock(ProviderRegistry)({
    getProviders: options.registryDown
      ? Effect.die("internal provider diagnostic")
      : Effect.sync(
          () =>
            options.providers ?? [
              readyProvider,
              {
                ...readyProvider,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                driver: ProviderDriverKind.make("claudeAgent"),
              },
            ],
        ),
  });
  const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [projectShell],
        threads,
        updatedAt: iso,
      } as never),
    getThreadShellById: (threadId) =>
      Effect.gen(function* () {
        const waited = state.shellById as { readonly id?: string } | undefined;
        if (waited !== undefined && waited.id === threadId) {
          if (options.onReplyCheck) yield* options.onReplyCheck;
          return Option.some(state.shellById as never);
        }
        const known = threads.find((thread) => (thread as { id: string }).id === threadId);
        return Option.fromNullishOr(known as never);
      }),
    getThreadDetailById: (_threadId, readOptions) =>
      Effect.sync(() => {
        detailReads.push(readOptions);
        return Option.some({
          messages: state.messages,
          activities: options.activities ?? [],
          proposedPlans: [],
          taskTitle: null,
        } as never);
      }),
    getThreadMessageById: (_threadId, messageId) =>
      Effect.sync(() => {
        const match = (state.messages as ReadonlyArray<{ id?: string }>).find(
          (message) => message.id === messageId,
        );
        return Option.fromNullishOr(match as never);
      }),
    getMessageDeliveryReceipt: () => Effect.succeed(state.receipt ?? null),
    getThreadProviderTurnForMessage: () =>
      Effect.succeed(
        Option.fromNullishOr(
          (options.unrelated || state.receipt
            ? null
            : (state.shellById as { latestTurn?: unknown })?.latestTurn) as never,
        ),
      ),
    getThreadProviderTurnById: (_threadId, id) => {
      const current = (state.shellById as { latestTurn?: { turnId: string } })?.latestTurn;
      return Effect.succeed(
        Option.fromNullishOr((current?.turnId === id ? current : null) as never),
      );
    },
    isThreadStoppedByPerson: () => Effect.succeed(options.stoppedByPerson === true),
    getTurnTrigger: (threadId) =>
      Effect.sync(() => {
        const sender = options.senders?.[threadId];
        const delegated = options.delegatedThreads?.includes(threadId) === true;
        if (sender === undefined && !delegated) return Option.none();
        const senderThreadIds =
          sender === undefined ? [] : typeof sender === "string" ? [sender] : sender;
        return Option.some({
          senderThreadId: senderThreadIds[0] ?? null,
          delegationId: delegated ? VmAgentDelegationId.make("delegation-consult") : null,
          senderThreadIds,
        });
      }),
  });
  const engineLayer = Layer.mock(OrchestrationEngineService)({
    dispatch: (command: OrchestrationCommand) =>
      Effect.sync(() => {
        commands.push(command);
      }) as never,
    streamDomainEvents: options.events ? Stream.fromPubSub(options.events) : Stream.never,
  });
  // Deterministic bytes: ids only need to be well-formed and unique-per-call
  // here, and a fixed source keeps failures reproducible.
  let seed = 0;
  const cryptoLayer = Layer.succeed(
    Crypto.Crypto,
    Crypto.make({
      randomBytes: (size) => Uint8Array.from({ length: size }, () => (seed++ * 7 + 13) % 256),
      digest: (_algorithm, data) => Effect.succeed(data),
    }),
  );
  return {
    commands,
    detailReads,
    historyQueries,
    remoteRequests,
    renewedTokens,
    state,
    layer: Layer.mergeAll(
      storeLayer,
      providerRegistryLayer,
      projectionLayer,
      engineLayer,
      cryptoLayer,
      relaysLayer,
      environmentLayer,
      httpLayer,
      historyLayer,
    ),
  };
};

type ConsultServices =
  | VmAgentStore
  | ProviderRegistry
  | ProjectionSnapshotQuery
  | OrchestrationEngineService
  | Crypto.Crypto
  | RelayedEnvironments
  | ServerEnvironment
  | HttpClient.HttpClient
  | ThreadHistoryQuery;

const consult = (
  input: WorkspaceConsultInput,
  layer: Layer.Layer<ConsultServices>,
  options: {
    readonly caller?: ThreadId;
    readonly capabilities?: Set<McpInvocationContext.McpCapability>;
    readonly askLog?: ConsultAskLog;
    /** Chats blocked in a waiting ask right now; defaults to nobody waiting. */
    readonly waits?: ConsultWaitRegistry;
    readonly directReplies?: ConsultDirectReplyRegistry;
    /** Where the calling chat's MCP client ends every tool call. */
    readonly toolCallLimitMs?: number;
  } = {},
) =>
  handleWorkspaceConsult(
    input,
    options.askLog ?? new Map(),
    options.waits ?? new Map(),
    options.directReplies ?? new Map(),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      ...invocation(
        options.caller ?? agentThreadId,
        options.capabilities ?? new Set(["collaboration"]),
      ),
      ...(options.toolCallLimitMs ? { toolCallLimitMs: options.toolCallLimitMs } : {}),
    }),
    Effect.provide(layer),
  );

/** {@link consult} for an `ask`, narrowed to the ask result. */
const consultAsk = (...args: Parameters<typeof consult>) =>
  consult(...args).pipe(
    Effect.flatMap((result) =>
      result.action === "ask" ? Effect.succeed(result) : Effect.die("expected an ask result"),
    ),
  );

const startedMessage = (commands: ReadonlyArray<OrchestrationCommand>) => {
  const started = commands.find((command) => command.type === "thread.turn.start");
  if (started?.type !== "thread.turn.start") return assert.fail("expected a turn start");
  return started.message;
};

const ask = (threadId: ThreadId, waitMs = 0): WorkspaceConsultInput => ({
  action: "ask",
  threadId,
  question: "Does Example Studio gate exports?",
  waitMs,
});

/** A registry where each of these chats is blocked in one live waiting ask. */
const waiting = (...threadIds: ReadonlyArray<ThreadId>): ConsultWaitRegistry =>
  new Map(threadIds.map((threadId) => [threadId, 1]));

it.effect("refuses a call without the collaboration capability", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({});
    const error = yield* Effect.flip(
      consult({ action: "list_projects" }, layer, { capabilities: new Set(["terminals"]) }),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultUnavailableError");
  }),
);

it.effect("routes two reviews from a custom agent to distinct existing chats only", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({
      threads: [agentThreadShell, threadShell(), notesThreadShell],
    });
    const targets = [medicalThreadId, notesThreadId];
    const denied = yield* Effect.flip(
      consult(ask(medicalThreadId), layer, { capabilities: new Set(["terminals"]) }),
    );
    assert.strictEqual(denied._tag, "WorkspaceConsultUnavailableError");
    assert.isEmpty(commands);
    yield* Effect.forEach(
      targets,
      (threadId, i) => consultAsk({ ...ask(threadId), question: `Review sample ${i}` }, layer),
      { concurrency: 2 },
    );
    const turns = commands.filter((cmd) => cmd.type === "thread.turn.start");
    assert.lengthOf(turns, 2);
    assert.isFalse(commands.some((cmd) => cmd.type === "thread.create"));
    for (const [i, target] of targets.entries()) {
      const turn = turns.find((cmd) => cmd.threadId === target);
      assert.strictEqual(turn?.message.senderThreadId, agentThreadId);
      assert.include(turn!.message.text, `Review sample ${i}`);
      assert.notInclude(turn!.message.text, `Review sample ${1 - i}`);
    }
  }),
);

it.effect("lets any chat with the collaboration capability ask, not only agents", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({
      agents: [],
      threads: [threadShell(), notesThreadShell],
    });
    const result = yield* consult(ask(medicalThreadId), layer, { caller: notesThreadId });
    assert.strictEqual(result.action, "ask");
    const message = startedMessage(commands);
    // The sender is the real calling thread, labelled with its own title.
    assert.strictEqual(message.senderThreadId, notesThreadId);
    assert.strictEqual(message.senderThreadTitle, "Release notes");
  }),
);

it.effect("labels an untitled chat as another chat, and only the orchestrator as itself", () =>
  Effect.gen(function* () {
    const untitled = makeHarness({
      agents: [],
      threads: [threadShell(), threadShell({ id: notesThreadId, title: "  " })],
    });
    yield* consult(ask(medicalThreadId), untitled.layer, { caller: notesThreadId });
    assert.strictEqual(startedMessage(untitled.commands).senderThreadTitle, "Another chat");

    const orchestrator = makeHarness({
      agents: [],
      threads: [threadShell(), threadShell({ id: ORCHESTRATOR_THREAD_ID, title: "Ops" })],
    });
    yield* consult(ask(medicalThreadId), orchestrator.layer, { caller: ORCHESTRATOR_THREAD_ID });
    const message = startedMessage(orchestrator.commands);
    assert.strictEqual(message.senderThreadTitle, "Orchestrator");
    assert.strictEqual(message.senderThreadId, ORCHESTRATOR_THREAD_ID);
  }),
);

it.effect("never labels another chat or agent as the orchestrator", () =>
  Effect.gen(function* () {
    const renamed = makeHarness({
      agents: [],
      threads: [threadShell(), threadShell({ id: notesThreadId, title: " orchestrator " })],
    });
    yield* consult(ask(medicalThreadId), renamed.layer, { caller: notesThreadId });
    const message = startedMessage(renamed.commands);
    assert.strictEqual(message.senderThreadTitle, "Another chat");
    assert.strictEqual(message.senderThreadId, notesThreadId);

    const namedAgent = makeHarness({ agents: [{ ...agent, name: "Orchestrator" }] });
    yield* consult(ask(medicalThreadId), namedAgent.layer);
    assert.strictEqual(startedMessage(namedAgent.commands).senderThreadTitle, "Another chat");
  }),
);

it.effect("speaks as the agent from a side chat forked from the agent's chat", () =>
  Effect.gen(function* () {
    const parentId = ThreadId.make("thread-scout-parent");
    const { commands, layer } = makeHarness({
      agents: [{ ...agent, threadId: parentId }],
      threads: [
        threadShell(),
        threadShell({ id: parentId, projectId: agentsProjectId, title: "Scout" }),
        threadShell({
          id: agentThreadId,
          title: "Side task",
          isSideChat: true,
          sideChatParentThreadId: parentId,
        }),
      ],
    });
    yield* consult(ask(medicalThreadId), layer);
    const message = startedMessage(commands);
    assert.strictEqual(message.senderThreadTitle, "Scout");
    assert.strictEqual(message.senderThreadId, agentThreadId);
    // Its agent's own chat is family, never a conversation to ask.
    const error = yield* Effect.flip(consult(ask(parentId), layer));
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
  }),
);

it.effect("lists projects the chat can consult", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({});
    const result = yield* consult({ action: "list_projects" }, layer);
    assert.deepStrictEqual(
      result.projects?.map((project) => project.title),
      ["Example Studio"],
    );
    assert.strictEqual(result.projects?.[0]?.threadCount, 1);
  }),
);

it.effect("never offers its own family, the orchestrator, Agent Builder or worker chats", () =>
  Effect.gen(function* () {
    const otherAgentThreadId = ThreadId.make("thread-ledger");
    const { layer } = makeHarness({
      agents: [
        agent,
        {
          ...agent,
          vmAgentId: VmAgentId.make("agent-ledger"),
          name: "Ledger",
          threadId: otherAgentThreadId,
        },
      ],
      threads: [
        threadShell(),
        agentThreadShell,
        threadShell({
          id: ThreadId.make("thread-scout-side"),
          isSideChat: true,
          sideChatParentThreadId: agentThreadId,
        }),
        threadShell({ id: ORCHESTRATOR_THREAD_ID }),
        threadShell({ id: ThreadId.make("agent-builder:session") }),
        threadShell({ id: ThreadId.make("delegation-worker:d-1") }),
        threadShell({ id: ThreadId.make("thread-archived"), archivedAt: iso }),
        threadShell({ id: otherAgentThreadId, projectId: agentsProjectId, title: "Ledger" }),
      ],
    });
    const result = yield* consult({ action: "list_threads" }, layer);
    assert.deepStrictEqual(
      result.threads?.map((thread) => [thread.threadId, thread.isAgent]),
      [
        [medicalThreadId, false],
        [otherAgentThreadId, true],
      ],
    );
  }),
);

it.effect("refuses to ask its parent chat, which may be the turn waiting on it", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({
      agents: [],
      threads: [
        threadShell(),
        threadShell({
          id: notesThreadId,
          isSideChat: true,
          sideChatParentThreadId: medicalThreadId,
        }),
      ],
    });
    const error = yield* Effect.flip(
      consult(ask(medicalThreadId), layer, { caller: notesThreadId }),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.deepStrictEqual(commands, []);
  }),
);

it.effect("refuses Agent Builder, delegated-worker and orchestrator targets", () =>
  Effect.gen(function* () {
    const builderId = ThreadId.make("agent-builder:session");
    const workerId = ThreadId.make("delegation-worker:d-1");
    const { commands, layer } = makeHarness({
      threads: [
        threadShell({ id: builderId }),
        threadShell({ id: workerId }),
        threadShell({ id: ORCHESTRATOR_THREAD_ID }),
      ],
    });
    for (const threadId of [builderId, workerId, ORCHESTRATOR_THREAD_ID]) {
      const asked = yield* Effect.flip(consult(ask(threadId), layer));
      assert.strictEqual(asked._tag, "WorkspaceConsultRefusedError");
      const read = yield* Effect.flip(consult({ action: "read_thread", threadId }, layer));
      assert.strictEqual(read._tag, "WorkspaceConsultRefusedError");
    }
    assert.deepStrictEqual(commands, []);
  }),
);

it.effect("refuses to ask back a chat that is waiting on this one", () =>
  Effect.gen(function* () {
    // Export review asked Scout and is blocked on the reply; Scout asking
    // Export review back now would loop.
    const { commands, layer } = makeHarness({ senders: { [agentThreadId]: medicalThreadId } });
    const error = yield* Effect.flip(
      consult(ask(medicalThreadId), layer, { waits: waiting(medicalThreadId) }),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "waiting on this chat's answer");
    assert.deepStrictEqual(commands, []);
  }),
);

it.effect("a sender that is no longer waiting can be asked back", () =>
  Effect.gen(function* () {
    // Export review once messaged Scout (send-only, or its wait has returned):
    // nothing is blocked, so Scout may now put its own question to it.
    const { commands, layer } = makeHarness({ senders: { [agentThreadId]: medicalThreadId } });
    const result = yield* consult(ask(medicalThreadId), layer);
    assert.strictEqual(result.action, "ask");
    assert.strictEqual(startedMessage(commands).senderThreadId, agentThreadId);
  }),
);

it.effect("refuses to ask back a chat whose question was steered into this one's work", () =>
  Effect.gen(function* () {
    // The person started Scout's turn; Release notes then asked Scout, and the
    // question joined that running turn.
    const { commands, layer } = makeHarness({
      threads: [threadShell(), notesThreadShell, agentThreadShell],
      senders: { [agentThreadId]: [ORCHESTRATOR_THREAD_ID, notesThreadId] },
    });
    const waits = waiting(notesThreadId);
    const error = yield* Effect.flip(consult(ask(notesThreadId), layer, { waits }));
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "waiting on this chat's answer");
    assert.deepStrictEqual(commands, []);

    // Any other conversation is still fine.
    yield* consult(ask(medicalThreadId), layer, { waits });
    assert.strictEqual(startedMessage(commands).senderThreadId, agentThreadId);
  }),
);

it.effect("counts depth through every waiting chat that reached this one's work", () =>
  Effect.gen(function* () {
    const first = ThreadId.make("thread-first");
    const second = ThreadId.make("thread-second");
    const third = ThreadId.make("thread-third");
    // The person's own sender is shallow, but a steered question came from
    // a chat that is itself two waiting chats deep.
    const { commands, layer } = makeHarness({
      senders: {
        [agentThreadId]: [ORCHESTRATOR_THREAD_ID, third],
        [third]: second,
        [second]: first,
      },
    });
    const error = yield* Effect.flip(
      consult(ask(medicalThreadId), layer, { waits: waiting(first, second, third) }),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "already 3 chats deep");
    assert.deepStrictEqual(commands, []);
  }),
);

it.effect("refuses a request with three chats still waiting along its chain", () =>
  Effect.gen(function* () {
    const first = ThreadId.make("thread-first");
    const second = ThreadId.make("thread-second");
    const third = ThreadId.make("thread-third");
    const deep = makeHarness({
      senders: { [agentThreadId]: third, [third]: second, [second]: first },
    });
    const error = yield* Effect.flip(
      consult(ask(medicalThreadId), deep.layer, { waits: waiting(first, second, third) }),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "already 3 chats deep");
    assert.deepStrictEqual(deep.commands, []);

    // Two hops is fine, and the orchestrator speaks for the person: it ends the chain.
    const shallow = makeHarness({
      senders: { [agentThreadId]: second, [second]: first, [first]: ORCHESTRATOR_THREAD_ID },
    });
    const result = yield* consult(ask(medicalThreadId), shallow.layer, {
      waits: waiting(first, second),
    });
    assert.strictEqual(result.action, "ask");
  }),
);

it.effect("a chain nobody is waiting on does not count toward the relay limit", () =>
  Effect.gen(function* () {
    const first = ThreadId.make("thread-first");
    const second = ThreadId.make("thread-second");
    const third = ThreadId.make("thread-third");
    // A long-running chat's work was reached by three chats over time, but
    // every wait has returned (or they only ever sent): it may still ask.
    const { commands, layer } = makeHarness({
      senders: { [agentThreadId]: third, [third]: second, [second]: first },
    });
    const result = yield* consult(ask(medicalThreadId), layer);
    assert.strictEqual(result.action, "ask");
    assert.strictEqual(startedMessage(commands).senderThreadId, agentThreadId);
  }),
);

it.effect("a break in the waiting chain stops the count there", () =>
  Effect.gen(function* () {
    const first = ThreadId.make("thread-first");
    const second = ThreadId.make("thread-second");
    const third = ThreadId.make("thread-third");
    // first and second are blocked, but third's own wait has returned, so
    // nothing upstream of third hangs on this chat's answer.
    const { layer } = makeHarness({
      senders: { [agentThreadId]: third, [third]: second, [second]: first },
    });
    const result = yield* consult(ask(medicalThreadId), layer, {
      waits: waiting(first, second),
    });
    assert.strictEqual(result.action, "ask");
  }),
);

it.effect("allows twenty asks per ten minutes from one chat", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({});
    const askLog: ConsultAskLog = new Map();
    for (let index = 0; index < 20; index++) {
      yield* consult(ask(medicalThreadId), layer, { askLog });
    }
    const error = yield* Effect.flip(consult(ask(medicalThreadId), layer, { askLog }));
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "Wait a few minutes");
    assert.strictEqual(commands.length, 20);

    yield* TestClock.adjust("10 minutes");
    yield* consult(ask(medicalThreadId), layer, { askLog });
    assert.strictEqual(commands.length, 21);
  }),
);

const askProject: WorkspaceConsultInput = {
  action: "ask",
  projectId: medicalProjectId,
  question: "Anything?",
  waitMs: 0,
};

it.effect("lets delegated work ask existing threads but not open new ones", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({ delegatedThreads: [agentThreadId] });
    const error = yield* Effect.flip(consult(askProject, layer));
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "Delegated work cannot open new conversations");
    assert.deepStrictEqual(commands, []);

    yield* consult(ask(medicalThreadId), layer);
    assert.strictEqual(startedMessage(commands).senderThreadId, agentThreadId);

    // A worker's chat is delegated work whatever its current turn reads as.
    const workerId = ThreadId.make("delegation-worker:d-1");
    const worker = makeHarness({ threads: [threadShell(), threadShell({ id: workerId })] });
    const workerError = yield* Effect.flip(consult(askProject, worker.layer, { caller: workerId }));
    assert.strictEqual(workerError._tag, "WorkspaceConsultRefusedError");
    assert.deepStrictEqual(worker.commands, []);
  }),
);

it.effect("lets an agent's own chat open threads on the person's turn", () =>
  Effect.gen(function* () {
    // A delegation to Scout may still be queued; this turn is the person's.
    const { commands, layer } = makeHarness({});
    const result = yield* consultAsk(askProject, layer);
    assert.strictEqual(result.answered, false);
    assert.isDefined(commands.find((command) => command.type === "thread.create"));
  }),
);

it.effect("refuses to wake a stopped agent", () =>
  Effect.gen(function* () {
    const ledgerThreadId = ThreadId.make("thread-ledger");
    const { commands, layer } = makeHarness({
      agents: [
        agent,
        {
          ...agent,
          vmAgentId: VmAgentId.make("agent-ledger"),
          name: "Ledger",
          threadId: ledgerThreadId,
          status: "stopped",
        },
      ],
      threads: [threadShell({ id: ledgerThreadId, projectId: agentsProjectId }), agentThreadShell],
    });
    const error = yield* Effect.flip(consult(ask(ledgerThreadId), layer));
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "Ledger is stopped");
    assert.deepStrictEqual(commands, []);
  }),
);

it.effect("refuses to wake a stopped agent through one of its side chats", () =>
  Effect.gen(function* () {
    const ledgerThreadId = ThreadId.make("thread-ledger");
    const ledgerSideId = ThreadId.make("thread-ledger-side");
    const { commands, layer } = makeHarness({
      agents: [
        agent,
        {
          ...agent,
          vmAgentId: VmAgentId.make("agent-ledger"),
          name: "Ledger",
          threadId: ledgerThreadId,
          status: "stopped",
        },
      ],
      threads: [
        threadShell({ id: ledgerThreadId, projectId: agentsProjectId, title: "Ledger" }),
        threadShell({
          id: ledgerSideId,
          projectId: agentsProjectId,
          title: "Side task",
          isSideChat: true,
          sideChatParentThreadId: ledgerThreadId,
        }),
        agentThreadShell,
      ],
    });
    const error = yield* Effect.flip(consult(ask(ledgerSideId), layer));
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "Ledger is stopped");
    assert.deepStrictEqual(commands, []);

    // Only the agent's own chat is marked as the agent.
    const listed = yield* consult({ action: "list_threads" }, layer);
    assert.deepStrictEqual(
      listed.threads?.map((thread) => [thread.threadId, thread.isAgent]),
      [
        [ledgerThreadId, true],
        [ledgerSideId, false],
      ],
    );
  }),
);

it.effect("caps the open conversations one chat has opened", () =>
  Effect.gen(function* () {
    const opened = Array.from({ length: 10 }, (_, index) =>
      threadShell({
        id: ThreadId.make(`thread-opened-${index}`),
        createdByThreadId: agentThreadId,
      }),
    );
    const { commands, layer } = makeHarness({ threads: [...opened, agentThreadShell] });
    const error = yield* Effect.flip(consult(askProject, layer));
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.deepStrictEqual(commands, []);
  }),
);

it.effect("does not count side chats or delegated workers toward the cap", () =>
  Effect.gen(function* () {
    // Ten side chats and workers record Scout as their creator, but ask
    // opened none of them, plus nine threads it did open.
    const forks = Array.from({ length: 10 }, (_, index) =>
      threadShell({
        id: ThreadId.make(
          index % 2 === 0 ? `thread-side-${index}` : `delegation-worker:d-${index}`,
        ),
        projectId: agentsProjectId,
        createdByThreadId: agentThreadId,
        isSideChat: true,
        sideChatParentThreadId: agentThreadId,
      }),
    );
    const opened = Array.from({ length: 9 }, (_, index) =>
      threadShell({
        id: ThreadId.make(`thread-opened-${index}`),
        createdByThreadId: agentThreadId,
      }),
    );
    const { commands, layer } = makeHarness({
      threads: [...forks, ...opened, agentThreadShell],
    });
    yield* consult(askProject, layer);
    assert.isDefined(commands.find((command) => command.type === "thread.create"));
  }),
);

it.effect("opens a thread in the project and asks the question there", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({
      threads: [
        threadShell(),
        { ...agentThreadShell, browserProfileThreadId: inheritedBrowserProfileThreadId },
      ],
    });
    const result = yield* consult(
      {
        action: "ask",
        projectId: medicalProjectId,
        question: "Does Example Studio gate exports behind a licence check?",
        waitMs: 0,
      },
      layer,
    );

    if (result.action !== "ask") return assert.fail("expected an ask result");
    const created = commands.find((command) => command.type === "thread.create");
    assert.isDefined(created);
    // The new conversation belongs to the consulted project, not the caller's.
    assert.strictEqual(created.projectId, medicalProjectId);
    assert.strictEqual(created.createdByThreadId, agentThreadId);
    assert.strictEqual(created.browserProfileThreadId, inheritedBrowserProfileThreadId);
    assert.strictEqual(
      startedMessage(commands).text,
      "Does Example Studio gate exports behind a licence check?",
    );
    // Nothing answered yet, so the caller is handed the thread to poll.
    assert.strictEqual(result.answered, false);
    assert.isDefined(result.threadId);
  }),
);

it.effect("returns the reply once the consulted thread has answered", () =>
  Effect.gen(function* () {
    const { layer, detailReads } = makeHarness({
      shellById: threadShell({ latestTurn: completedTurn }),
      messages: [
        {
          id: MessageId.make("m-1"),
          role: "user",
          text: "Does Example Studio gate exports?",
          turnId: TurnId.make("turn-1"),
          streaming: false,
          createdAt: iso,
          updatedAt: iso,
        },
        assistantMessage("m-2", "Yes — exports check the licence flag before rendering.", "turn-1"),
      ],
    });
    const result = yield* consult(ask(medicalThreadId, 5_000), layer);
    if (result.action !== "ask") return assert.fail("expected an ask result");
    assert.strictEqual(result.answered, true);
    assert.strictEqual(result.delivery, "answered");
    assert.strictEqual(result.answer, "Yes — exports check the licence flag before rendering.");
    assert.deepStrictEqual(detailReads, [{ messageLimit: 20, activityLimit: 0 }]);
  }),
);

it.effect("reads conversation messages through a bounded read", () =>
  Effect.gen(function* () {
    const { layer, detailReads } = makeHarness({
      messages: [
        { role: "user", text: "First", createdAt: iso },
        { role: "assistant", text: "", createdAt: iso },
        { role: "assistant", text: "Latest answer", createdAt: iso },
      ],
    });
    const result = yield* consultAnywhere(
      { action: "read_thread", threadId: medicalThreadId, limit: 1 },
      layer,
    );
    assert.deepStrictEqual(result.messages, [
      { role: "assistant", text: "Latest answer", createdAt: iso },
    ]);
    assert.deepStrictEqual(detailReads, [{ messageLimit: 2, activityLimit: 0 }]);
  }),
);

it.effect("does not mistake a previous turn's reply for an answer", () =>
  Effect.gen(function* () {
    // The thread already carries a settled turn and an assistant message from a
    // question nobody just asked. Waiting must not hand that back as the answer.
    const { layer } = makeHarness({
      unrelated: true,
      threads: [threadShell({ latestTurn: completedTurn }), agentThreadShell],
      shellById: threadShell({ latestTurn: completedTurn }),
      messages: [assistantMessage("m-2", "An older answer about something else.", "turn-1")],
    });
    const result = yield* consult(ask(medicalThreadId), layer);
    if (result.action !== "ask") return assert.fail("expected an ask result");
    assert.strictEqual(result.answered, false);
    assert.isUndefined(result.answer);
  }),
);

it.effect("takes the reply from a running turn the question was steered into", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(
      DateTime.toEpochMillis(DateTime.makeUnsafe("2026-08-21T00:00:05.000Z")),
    );
    // The thread was busy when asked, so the question joined turn-1 rather
    // than starting a turn of its own.
    const { layer, state } = makeHarness({
      threads: [threadShell({ latestTurn: turn("turn-1", "running") }), agentThreadShell],
      shellById: threadShell({ latestTurn: turn("turn-1", "running") }),
      receipt: { failed: false, turnId: TurnId.make("turn-1") },
      messages: [
        assistantMessage("m-before", "Working on the person's task.", "turn-1"),
        assistantMessage(
          "m-reply",
          "Yes, exports are gated.",
          "turn-1",
          "2026-08-21T00:00:09.000Z",
        ),
      ],
    });
    const stillRunning = yield* consultAsk(ask(medicalThreadId), layer);
    assert.strictEqual(stillRunning.answered, false);

    state.shellById = threadShell({ latestTurn: completedTurn });
    const settled = yield* consultAsk(ask(medicalThreadId), layer);
    assert.strictEqual(settled.answered, true);
    assert.strictEqual(settled.answer, "Yes, exports are gated.");
  }),
);

it.effect("wakes on the asked thread's events instead of polling", () =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<OrchestrationEvent>();
    const firstCheck = yield* Deferred.make<void>();
    const { layer, state } = makeHarness({
      events,
      shellById: threadShell(),
      onReplyCheck: Deferred.succeed(firstCheck, undefined).pipe(Effect.asVoid),
    });
    const asking = yield* Effect.forkChild(consultAsk(ask(medicalThreadId, 60_000), layer));
    yield* Deferred.await(firstCheck);

    state.shellById = threadShell({ latestTurn: turn("turn-2", "completed") });
    state.messages = [assistantMessage("m-3", "Exports are gated.", "turn-2")];
    yield* PubSub.publish(events, {
      aggregateKind: "thread",
      aggregateId: medicalThreadId,
      type: "thread.session-set",
      payload: {},
    } as never);

    const result = yield* Fiber.join(asking);
    assert.strictEqual(result.answered, true);
    assert.strictEqual(result.answer, "Exports are gated.");
  }),
);

it.effect("hands back the thread to poll once the wait runs out", () =>
  Effect.gen(function* () {
    const firstCheck = yield* Deferred.make<void>();
    const { layer } = makeHarness({
      shellById: threadShell({ latestTurn: turn("turn-2", "running") }),
      onReplyCheck: Deferred.succeed(firstCheck, undefined).pipe(Effect.asVoid),
    });
    const asking = yield* Effect.forkChild(consultAsk(ask(medicalThreadId, 5_000), layer));
    yield* Deferred.await(firstCheck);
    yield* TestClock.adjust("5 seconds");
    const result = yield* Fiber.join(asking);
    assert.strictEqual(result.answered, false);
    assert.strictEqual(result.threadId, medicalThreadId);
  }),
);

it.effect("hands back the thread before a client whose limit is fixed gives up", () =>
  Effect.gen(function* () {
    const firstCheck = yield* Deferred.make<void>();
    const { layer } = makeHarness({
      shellById: threadShell({ latestTurn: turn("turn-2", "running") }),
      onReplyCheck: Deferred.succeed(firstCheck, undefined).pipe(Effect.asVoid),
    });
    // No waitMs: the tool's own default is as long as this client's limit.
    const { waitMs: _, ...input } = ask(medicalThreadId);
    const asking = yield* Effect.forkChild(consultAsk(input, layer, { toolCallLimitMs: 60_000 }));
    yield* Deferred.await(firstCheck);
    yield* TestClock.adjust("39 seconds");
    assert.isUndefined(asking.pollUnsafe());
    yield* TestClock.adjust("1 second");
    const result = yield* Fiber.join(asking);
    assert.strictEqual(result.answered, false);
    assert.strictEqual(result.threadId, medicalThreadId);
  }),
);

it.effect("a waiting ask marks its sender as blocked, and only while it waits", () =>
  Effect.gen(function* () {
    const waits: ConsultWaitRegistry = new Map();
    const openWaitsPerCheck: Array<number> = [];
    const firstWaitedCheck = yield* Deferred.make<void>();
    const { layer } = makeHarness({
      shellById: threadShell({ latestTurn: turn("turn-2", "running") }),
      onReplyCheck: Effect.sync(() => {
        openWaitsPerCheck.push(waits.get(agentThreadId) ?? 0);
      }).pipe(Effect.andThen(Deferred.succeed(firstWaitedCheck, undefined)), Effect.asVoid),
    });
    const asking = yield* Effect.forkChild(
      consultAsk(ask(medicalThreadId, 5_000), layer, { waits }),
    );
    yield* Deferred.await(firstWaitedCheck);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(asking);
    // The reply check inside the wait saw this chat registered as blocked;
    // once the wait ran out, nothing hangs on it any more.
    assert.strictEqual(openWaitsPerCheck.at(-1), 1);
    assert.strictEqual(waits.size, 0);
  }),
);

it.effect("a send-only ask never marks its sender as waiting", () =>
  Effect.gen(function* () {
    const waits: ConsultWaitRegistry = new Map();
    const sizesDuringReplyCheck: Array<number> = [];
    const { layer } = makeHarness({
      shellById: threadShell({ latestTurn: turn("turn-2", "running") }),
      onReplyCheck: Effect.sync(() => {
        sizesDuringReplyCheck.push(waits.size);
      }),
    });
    const result = yield* consultAsk(ask(medicalThreadId, 0), layer, { waits });
    assert.strictEqual(result.answered, false);
    // However often the asked thread was read, nothing was ever registered.
    assert.isAbove(sizesDuringReplyCheck.length, 0);
    assert.isTrue(sizesDuringReplyCheck.every((size) => size === 0));
    assert.strictEqual(waits.size, 0);
  }),
);

// ── Between computers ───────────────────────────────────────────────

const decodeRemoteRequest = Schema.decodeUnknownSync(RemoteConsultRequest);
const decodeRemoteResponse = Schema.decodeUnknownSync(RemoteConsultResponse);
const encodeRemoteResponse = Schema.encodeSync(RemoteConsultResponse);

/** {@link consult} with every optional field of the result in view. */
const consultAnywhere = (...args: Parameters<typeof consult>) =>
  consult(...args).pipe(Effect.map((result): WorkspaceConsultResult => result));

const remoteThreadId = ThreadId.make("thread-on-windows");
const remoteProjectId = ProjectId.make("project-on-windows");

const answerWith = (result: unknown) =>
  new Response(JSON.stringify({ ok: true, result }), {
    headers: { "content-type": "application/json" },
  });

const sentBody = (request: HttpClientRequest.HttpClientRequest) => {
  const body = request.body;
  if (body._tag !== "Uint8Array") return assert.fail("expected a JSON body");
  return decodeRemoteRequest(JSON.parse(new TextDecoder().decode(body.body)));
};

const windowsThreads = {
  action: "list_threads",
  status: "Found 1 conversation(s).",
  threads: [
    {
      threadId: remoteThreadId,
      title: "Windows build",
      projectId: remoteProjectId,
      isWorking: false,
      isAgent: false,
    },
  ],
};

const remoteCaller = (overrides: Partial<RemoteConsultCaller> = {}): RemoteConsultCaller => ({
  environmentId: windowsEnvironmentId,
  computer: "Windows PC",
  threadId: remoteThreadId,
  label: "Windows build",
  upstreamDepth: 0,
  waitingThreadIds: [],
  delegated: false,
  ...overrides,
});

const fromRemote = (
  input: WorkspaceConsultInput,
  caller: RemoteConsultCaller,
  layer: Layer.Layer<ConsultServices>,
  askLog: ConsultAskLog = new Map(),
  waits: ConsultWaitRegistry = new Map(),
) => handleRemoteConsult({ input, caller }, askLog, waits).pipe(Effect.provide(layer));

it.effect("list_threads adds every connected computer's chats, labelled by computer", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({
      computers: [windows],
      remote: () => answerWith(windowsThreads),
    });
    const result = yield* consultAnywhere({ action: "list_threads" }, layer);
    const rows = result.threads ?? [];
    assert.isTrue(rows.some((row) => row.threadId === medicalThreadId && !row.environmentId));
    const remote = rows.find((row) => row.threadId === remoteThreadId);
    assert.strictEqual(remote?.environmentId, windowsEnvironmentId);
    assert.strictEqual(remote?.computer, "Windows PC");
    assert.deepStrictEqual(result.computers, [
      { environmentId: windowsEnvironmentId, computer: "Windows PC", reachable: true },
    ]);
    assert.match(result.status, /1 on Windows PC/);

    const [request] = remoteRequests;
    assert.strictEqual(request?.url, `http://windows.test:3773${REMOTE_CONSULT_PATH}`);
    assert.strictEqual(request?.headers.authorization, "Bearer windows-token");
  }),
);

it.effect("a computer that cannot be reached is reported and the list still answers", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      computers: [windows],
      remote: () => new Response(null, { status: 404 }),
    });
    const result = yield* consultAnywhere({ action: "list_threads" }, layer);
    assert.isTrue((result.threads ?? []).some((row) => row.threadId === medicalThreadId));
    const [computer] = result.computers ?? [];
    assert.strictEqual(computer?.reachable, false);
    assert.match(computer?.detail ?? "", /needs updating/);
    assert.match(result.status, /Could not reach Windows PC/);
  }),
);

it.effect("with no connected computers a list is exactly what it was", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({});
    const result = yield* consultAnywhere({ action: "list_threads" }, layer);
    assert.isUndefined(result.computers);
    assert.lengthOf(remoteRequests, 0);
  }),
);

it.effect("read_thread with an environmentId goes to that computer and says so", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({
      computers: [windows],
      remote: () =>
        answerWith({
          action: "read_thread",
          status: "Read the last 1 message(s).",
          threadId: remoteThreadId,
          messages: [{ role: "assistant", text: "Built.", createdAt: iso }],
        }),
    });
    const result = yield* consultAnywhere(
      { action: "read_thread", threadId: remoteThreadId, environmentId: windowsEnvironmentId },
      layer,
    );
    assert.strictEqual(result.messages?.[0]?.text, "Built.");
    assert.strictEqual(result.environmentId, windowsEnvironmentId);
    assert.strictEqual(result.computer, "Windows PC");
    assert.lengthOf(remoteRequests, 1);
    assert.isUndefined(sentBody(remoteRequests[0]!).input.environmentId);
  }),
);

it.effect("a thread not found here is looked for on the connected computers", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      computers: [windows],
      remote: () =>
        answerWith({
          action: "read_thread",
          status: "Read the last 0 message(s).",
          threadId: remoteThreadId,
          messages: [],
        }),
    });
    const result = yield* consultAnywhere(
      { action: "read_thread", threadId: remoteThreadId },
      layer,
    );
    assert.strictEqual(result.environmentId, windowsEnvironmentId);
  }),
);

it.effect("a thread on no computer is still not found", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      computers: [windows],
      remote: () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: {
              _tag: "WorkspaceConsultNotFoundError",
              kind: "conversation",
              id: remoteThreadId,
            },
          }),
        ),
    });
    const error = yield* Effect.flip(
      consultAnywhere({ action: "read_thread", threadId: remoteThreadId }, layer),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultNotFoundError");
  }),
);

it.effect("shortens a wait on another computer to fit a client whose limit is fixed", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({
      computers: [windows],
      remote: () =>
        answerWith({ action: "ask", status: "Asked.", threadId: remoteThreadId, answered: false }),
    });
    const input = { ...ask(remoteThreadId, 120_000), environmentId: windowsEnvironmentId };
    yield* consult(input, layer, { toolCallLimitMs: 60_000 });
    yield* consult(input, layer);
    assert.deepStrictEqual(
      remoteRequests.map((request) => sentBody(request).input.waitMs),
      [40_000, 120_000],
    );
  }),
);

it.effect("a computer's refusal reaches the asking chat as that refusal", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      computers: [windows],
      remote: () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { _tag: "WorkspaceConsultRefusedError", reason: "That agent is stopped." },
          }),
        ),
    });
    const error = yield* Effect.flip(
      consultAnywhere({ ...ask(remoteThreadId), environmentId: windowsEnvironmentId }, layer),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.strictEqual(error.message, "That agent is stopped.");
  }),
);

it.effect("an unknown computer is not found, and nothing is sent", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({ computers: [windows] });
    const error = yield* Effect.flip(
      consultAnywhere(
        {
          action: "read_thread",
          threadId: remoteThreadId,
          environmentId: EnvironmentId.make("env-gone"),
        },
        layer,
      ),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultNotFoundError");
    assert.lengthOf(remoteRequests, 0);
  }),
);

it.effect("a lapsed credential is renewed once and the call goes through", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests, renewedTokens } = makeHarness({
      computers: [windows],
      remote: (request) => {
        if (request.url.endsWith("/api/auth/renew")) {
          return new Response(JSON.stringify({ credential: "renewed-token" }));
        }
        return request.headers.authorization === "Bearer renewed-token"
          ? answerWith(windowsThreads)
          : new Response(null, { status: 401 });
      },
    });
    const result = yield* consultAnywhere(
      { action: "list_threads", environmentId: windowsEnvironmentId },
      layer,
    );
    assert.lengthOf(result.threads ?? [], 1);
    assert.deepStrictEqual(renewedTokens, ["renewed-token"]);
    assert.lengthOf(remoteRequests, 3);
  }),
);

it.effect("an ask says who is asking and how far the request has come", () =>
  Effect.gen(function* () {
    const senderOnWindows = makeRemoteThreadId(windowsEnvironmentId, remoteThreadId, 1);
    const { layer, remoteRequests } = makeHarness({
      computers: [windows],
      senders: { [agentThreadId]: senderOnWindows },
      remote: () =>
        answerWith({ action: "ask", status: "Asked.", threadId: remoteThreadId, answered: false }),
    });
    const result = yield* consultAnywhere(
      { ...ask(remoteThreadId), environmentId: windowsEnvironmentId },
      layer,
      { waits: waiting(senderOnWindows) },
    );
    assert.strictEqual(result.environmentId, windowsEnvironmentId);
    const { caller } = sentBody(remoteRequests[0]!);
    assert.strictEqual(caller.environmentId, hereEnvironmentId);
    assert.strictEqual(caller.computer, "Mac");
    assert.strictEqual(caller.threadId, agentThreadId);
    assert.strictEqual(caller.label, "Scout");
    // The Windows chat it is answering, plus the one chat already behind that.
    assert.strictEqual(caller.upstreamDepth, 2);
    assert.deepStrictEqual(caller.waitingThreadIds, [remoteThreadId]);

    // Once that chat's wait has returned, the request carries no depth at all.
    yield* consultAnywhere({ ...ask(remoteThreadId), environmentId: windowsEnvironmentId }, layer);
    const settled = sentBody(remoteRequests[1]!).caller;
    assert.strictEqual(settled.upstreamDepth, 0);
    assert.deepStrictEqual(settled.waitingThreadIds, []);
  }),
);

it.effect("a message from another computer is never recorded as a local chat", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({});
    yield* fromRemote(
      ask(medicalThreadId),
      remoteCaller({ threadId: ThreadId.make(ORCHESTRATOR_THREAD_ID), label: "Orchestrator" }),
      layer,
    );
    const message = startedMessage(commands);
    assert.notStrictEqual(message.senderThreadId, ORCHESTRATOR_THREAD_ID);
    assert.strictEqual(message.senderThreadTitle, "Orchestrator (Windows PC)");
    const sender = parseRemoteThreadId(message.senderThreadId ?? "");
    assert.strictEqual(sender?.environmentId, windowsEnvironmentId);
    assert.strictEqual(sender?.threadId, ORCHESTRATOR_THREAD_ID);
  }),
);

const orchestratorRow = (threads: ReadonlyArray<{ readonly threadId: string }> | undefined) =>
  threads?.find((thread) => thread.threadId === ORCHESTRATOR_THREAD_ID);

const orchestratorThreads = () => [threadShell(), threadShell({ id: ORCHESTRATOR_THREAD_ID })];

const managesAgentsCaller = () =>
  remoteCaller({
    threadId: ThreadId.make(ORCHESTRATOR_THREAD_ID),
    label: "Orchestrator",
    managesAgents: true,
  });

it.effect("another computer's orchestrator can reach this one's", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({ threads: orchestratorThreads() });
    const listed = yield* fromRemote({ action: "list_threads" }, managesAgentsCaller(), layer);
    assert.isDefined(orchestratorRow(listed.threads));

    yield* fromRemote(
      { action: "read_thread", threadId: ORCHESTRATOR_THREAD_ID },
      managesAgentsCaller(),
      layer,
    );
    yield* fromRemote(ask(ORCHESTRATOR_THREAD_ID), managesAgentsCaller(), layer);
    const message = startedMessage(commands);
    assert.strictEqual(message.senderThreadTitle, "Orchestrator (Windows PC)");
    // Never the orchestrator's own id, or the request would pass for the person.
    assert.notStrictEqual(message.senderThreadId, ORCHESTRATOR_THREAD_ID);
    assert.strictEqual(
      parseRemoteThreadId(message.senderThreadId ?? "")?.threadId,
      ORCHESTRATOR_THREAD_ID,
    );
  }),
);

it.effect("other chats on another computer cannot reach this one's orchestrator", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({ threads: orchestratorThreads() });
    // An older computer leaves managesAgents out; the orchestrator's id alone is not enough.
    for (const caller of [
      remoteCaller(),
      remoteCaller({ threadId: ThreadId.make(ORCHESTRATOR_THREAD_ID), label: "Orchestrator" }),
    ]) {
      const listed = yield* fromRemote({ action: "list_threads" }, caller, layer);
      assert.isUndefined(orchestratorRow(listed.threads));
      const error = yield* Effect.flip(fromRemote(ask(ORCHESTRATOR_THREAD_ID), caller, layer));
      assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    }
    assert.lengthOf(commands, 0);
  }),
);

it.effect("a far orchestrator still cannot reach Agent Builder or worker chats", () =>
  Effect.gen(function* () {
    const builderId = ThreadId.make("agent-builder:session");
    const workerId = ThreadId.make("delegation-worker:d-1");
    const { commands, layer } = makeHarness({
      threads: [threadShell({ id: builderId }), threadShell({ id: workerId })],
    });
    for (const threadId of [builderId, workerId]) {
      const error = yield* Effect.flip(fromRemote(ask(threadId), managesAgentsCaller(), layer));
      assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    }
    assert.lengthOf(commands, 0);
  }),
);

it.effect("says whether the caller manages agents when it calls another computer", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({
      computers: [windows],
      remote: () =>
        answerWith({ action: "ask", status: "Sent.", threadId: ORCHESTRATOR_THREAD_ID }),
    });
    const input = { ...ask(ORCHESTRATOR_THREAD_ID), environmentId: windowsEnvironmentId };
    yield* consultAnywhere(input, layer, {
      caller: ThreadId.make(ORCHESTRATOR_THREAD_ID),
      capabilities: new Set(["collaboration", "agent-builder"]),
    });
    yield* consultAnywhere(input, layer);
    assert.deepStrictEqual(
      remoteRequests.map((request) => sentBody(request).caller.managesAgents),
      [true, false],
    );
  }),
);

it.effect("tells an orchestrator asking itself how to reach another computer", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({ threads: orchestratorThreads() });
    const error = yield* Effect.flip(
      consult(ask(ORCHESTRATOR_THREAD_ID), layer, {
        caller: ThreadId.make(ORCHESTRATOR_THREAD_ID),
        capabilities: new Set(["collaboration", "agent-builder"]),
      }),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.include(error.message, "environmentId");
    assert.lengthOf(commands, 0);
  }),
);

it.effect("an orchestrator acting for another computer does not pass for the person", () =>
  Effect.gen(function* () {
    const farOrchestrator = makeRemoteThreadId(
      windowsEnvironmentId,
      ThreadId.make(ORCHESTRATOR_THREAD_ID),
    );
    const { commands, layer } = makeHarness({
      threads: orchestratorThreads(),
      senders: { [ORCHESTRATOR_THREAD_ID]: farOrchestrator },
    });
    yield* consult(ask(medicalThreadId), layer, {
      caller: ThreadId.make(ORCHESTRATOR_THREAD_ID),
      capabilities: new Set(["collaboration", "agent-builder"]),
    });
    const message = startedMessage(commands);
    assert.strictEqual(message.senderThreadId, farOrchestrator);
    assert.strictEqual(message.senderThreadTitle, "Orchestrator");
  }),
);

it.effect("a turn that ended with nothing to say is not reported as still working", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      shellById: threadShell({ latestTurn: turn("turn-2", "error") }),
    });
    const result = yield* consultAsk(ask(medicalThreadId), layer);
    assert.strictEqual(result.answered, false);
    assert.strictEqual(result.delivery, "failed");
    assert.include(result.status, "Do not resend");
  }),
);

it.effect("a chat from another computer may not ask one waiting on it", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({});
    const error = yield* Effect.flip(
      fromRemote(
        ask(medicalThreadId),
        remoteCaller({ waitingThreadIds: [medicalThreadId], upstreamDepth: 1 }),
        layer,
      ),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.match(error.message, /would loop/);
    assert.lengthOf(commands, 0);
  }),
);

it.effect("the relay limit counts chats on the other computer", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({});
    const error = yield* Effect.flip(
      fromRemote(ask(medicalThreadId), remoteCaller({ upstreamDepth: 3 }), layer),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.match(error.message, /3 chats deep/);
    assert.lengthOf(commands, 0);
  }),
);

it.effect("depth carried in by another computer counts while its chat still waits", () =>
  Effect.gen(function* () {
    const senderOnWindows = makeRemoteThreadId(windowsEnvironmentId, remoteThreadId, 2);
    const { layer } = makeHarness({ senders: { [agentThreadId]: senderOnWindows } });
    const error = yield* Effect.flip(
      consult(ask(medicalThreadId), layer, { waits: waiting(senderOnWindows) }),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.match(error.message, /3 chats deep/);

    // Its wait has returned: the chain it carried no longer hangs on this chat.
    const result = yield* consult(ask(medicalThreadId), layer);
    assert.strictEqual(result.action, "ask");
  }),
);

it.effect("a waiting ask from another computer registers its remote sender", () =>
  Effect.gen(function* () {
    const waits: ConsultWaitRegistry = new Map();
    // The sender id its message records, carried depth included, so a walk
    // of the asked thread's senders finds the same key.
    const senderOnWindows = makeRemoteThreadId(windowsEnvironmentId, remoteThreadId, 1);
    const openWaitsPerCheck: Array<number> = [];
    const firstCheck = yield* Deferred.make<void>();
    const { layer } = makeHarness({
      shellById: threadShell({ latestTurn: turn("turn-2", "running") }),
      onReplyCheck: Effect.sync(() => {
        openWaitsPerCheck.push(waits.get(senderOnWindows) ?? 0);
      }).pipe(Effect.andThen(Deferred.succeed(firstCheck, undefined)), Effect.asVoid),
    });
    const asking = yield* Effect.forkChild(
      fromRemote(
        ask(medicalThreadId, 5_000),
        remoteCaller({ upstreamDepth: 1 }),
        layer,
        new Map(),
        waits,
      ),
    );
    yield* Deferred.await(firstCheck);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(asking);
    assert.strictEqual(openWaitsPerCheck.at(-1), 1);
    assert.strictEqual(waits.size, 0);
  }),
);

it.effect("delegated work on another computer may not open a conversation here", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({});
    const error = yield* Effect.flip(
      fromRemote(
        { action: "ask", projectId: medicalProjectId, question: "Hello?", waitMs: 0 },
        remoteCaller({ delegated: true }),
        layer,
      ),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.lengthOf(commands, 0);
  }),
);

it.effect("a conversation another computer opens has no browser of its own and records it", () =>
  Effect.gen(function* () {
    const { commands, layer } = makeHarness({});
    yield* fromRemote(
      { action: "ask", projectId: medicalProjectId, question: "Hello?", waitMs: 0 },
      remoteCaller({ runtimeMode: "full-access" }),
      layer,
    );
    const created = commands.find((command) => command.type === "thread.create");
    if (created?.type !== "thread.create") return assert.fail("expected a new thread");
    assert.isUndefined(created.browserProfileThreadId);
    assert.strictEqual(
      created.createdByThreadId,
      makeRemoteThreadId(windowsEnvironmentId, remoteThreadId),
    );
    assert.strictEqual(created.runtimeMode, "auto");
  }),
);

it.effect(
  "remote consult fails closed when runtimeMode is omitted and propagates caller ceilings",
  () =>
    Effect.gen(function* () {
      const legacy = makeHarness({});
      yield* fromRemote(
        { action: "ask", projectId: medicalProjectId, question: "Legacy peer?", waitMs: 0 },
        remoteCaller(),
        legacy.layer,
      );
      const legacyCreated = legacy.commands.find((c) => c.type === "thread.create");
      if (legacyCreated?.type !== "thread.create") return assert.fail("expected thread.create");
      assert.strictEqual(legacyCreated.runtimeMode, "approval-required");
      assert.strictEqual(legacyCreated.interactionMode, "default");

      const planner = makeHarness({});
      yield* fromRemote(
        { action: "ask", projectId: medicalProjectId, question: "Plan peer?", waitMs: 0 },
        remoteCaller({ runtimeMode: "auto-accept-edits", interactionMode: "plan" }),
        planner.layer,
      );
      const planCreated = planner.commands.find((c) => c.type === "thread.create");
      if (planCreated?.type !== "thread.create") return assert.fail("expected thread.create");
      assert.strictEqual(planCreated.runtimeMode, "auto-accept-edits");
      assert.strictEqual(planCreated.interactionMode, "plan");
    }),
);

it.effect("asks from another computer share one budget, however deep each one is", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({});
    const askLog: ConsultAskLog = new Map();
    for (let index = 0; index < 20; index += 1) {
      yield* fromRemote(
        ask(medicalThreadId),
        remoteCaller({ upstreamDepth: index % 2 }),
        layer,
        askLog,
      );
    }
    const error = yield* Effect.flip(
      fromRemote(ask(medicalThreadId), remoteCaller(), layer, askLog),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
    assert.match(error.message, /20 times/);
  }),
);

it.effect("a connection that leads back here is refused", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({});
    const error = yield* Effect.flip(
      fromRemote(ask(medicalThreadId), remoteCaller({ environmentId: hereEnvironmentId }), layer),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
  }),
);

it.effect("what a computer answers survives the wire", () =>
  Effect.sync(() => {
    const decoded = decodeRemoteResponse({
      ok: false,
      error: { _tag: "WorkspaceConsultFailedError", operation: "x", detail: "y" },
    });
    assert.isFalse(decoded.ok);
    const encoded = encodeRemoteResponse(decoded);
    assert.deepStrictEqual(encoded, {
      ok: false,
      error: { _tag: "WorkspaceConsultFailedError", operation: "x", detail: "y" },
    });
  }),
);

it.effect("read_thread pages through history and hands back the next cursor", () =>
  Effect.gen(function* () {
    const { layer, historyQueries } = makeHarness({
      threads: [agentThreadShell, notesThreadShell],
      history: { [notesThreadId]: { texts: ["Newest", "Older"], nextCursor: "page-2" } },
    });
    const result = yield* consultAnywhere(
      { action: "read_thread", threadId: notesThreadId, paged: true, limit: 2 },
      layer,
    );
    assert.deepStrictEqual(
      result.messages?.map((message) => message.text),
      ["Newest", "Older"],
    );
    assert.strictEqual(result.nextCursor, "page-2");
    assert.strictEqual(historyQueries[0]?.order, "desc");
  }),
);

it.effect("read_thread looks inside a conversation with a query, from a cursor", () =>
  Effect.gen(function* () {
    const { layer, historyQueries } = makeHarness({
      threads: [agentThreadShell, notesThreadShell],
      history: { [notesThreadId]: { texts: ["The deploy passed"] } },
    });
    const result = yield* consultAnywhere(
      { action: "read_thread", threadId: notesThreadId, query: "deploy", cursor: "page-2" },
      layer,
    );
    assert.strictEqual(result.nextCursor, undefined);
    assert.strictEqual(historyQueries[0]?.query, "deploy");
    assert.strictEqual(historyQueries[0]?.cursor, "page-2");
  }),
);

it.effect("search_threads needs something to look for", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({});
    const error = yield* Effect.flip(consultAnywhere({ action: "search_threads" }, layer));
    assert.strictEqual(error._tag, "WorkspaceConsultInvalidInputError");
  }),
);

it.effect("search_threads reports matches with the conversation they came from", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      threads: [agentThreadShell, notesThreadShell],
      history: { [notesThreadId]: { texts: ["The deploy passed"] } },
    });
    const result = yield* consultAnywhere({ action: "search_threads", query: "deploy" }, layer);
    assert.deepStrictEqual(
      result.matches?.map((match) => [match.threadId, match.title, match.text]),
      [[notesThreadId, "Release notes", "The deploy passed"]],
    );
    assert.strictEqual(result.nextCursor, undefined);
  }),
);

it.effect("search_threads adds connected computers and resumes each from its own place", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({
      computers: [windows],
      remote: () =>
        answerWith({
          action: "search_threads",
          status: "Searched 25 of 40 remaining conversation(s).",
          matches: [
            {
              threadId: remoteThreadId,
              title: "Far chat",
              role: "assistant",
              text: "The deploy failed there",
              createdAt: iso,
            },
          ],
          nextCursor: "25",
        }),
    });
    const first = yield* consultAnywhere({ action: "search_threads", query: "deploy" }, layer);
    const far = first.matches?.find((match) => match.threadId === remoteThreadId);
    assert.strictEqual(far?.environmentId, windowsEnvironmentId);
    assert.strictEqual(far?.computer, "Windows PC");

    yield* consultAnywhere(
      { action: "search_threads", query: "deploy", cursor: first.nextCursor! },
      layer,
    );
    assert.strictEqual(remoteRequests.length, 2);
    assert.strictEqual(sentBody(remoteRequests[1]!).input.cursor, "25");
  }),
);

it.effect("a computer that cannot be reached leaves the search answering", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      computers: [windows],
      remote: () => new Response(null, { status: 500 }),
      threads: [agentThreadShell, notesThreadShell],
      history: { [notesThreadId]: { texts: ["The deploy passed"] } },
    });
    const result = yield* consultAnywhere({ action: "search_threads", query: "deploy" }, layer);
    assert.strictEqual(result.matches?.length, 1);
    assert.match(result.status, /Could not reach Windows PC/);
  }),
);

it.effect("a voice lookup may read its own chat, which a chat's own consult may not", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      history: { [agentThreadId]: { texts: ["What I said earlier"] } },
    });
    const own = { action: "read_thread" as const, threadId: agentThreadId, paged: true };
    const refused = yield* Effect.flip(consult(own, layer));
    assert.strictEqual(refused._tag, "WorkspaceConsultRefusedError");
    const result = yield* consultAs(
      {
        threadId: agentThreadId,
        environmentId: hereEnvironmentId,
        managesAgents: false,
        readsEverything: true,
      },
      own,
      new Map(),
    ).pipe(
      Effect.provide(layer),
      Effect.map((value): WorkspaceConsultResult => value),
    );
    assert.strictEqual(result.messages?.[0]?.text, "What I said earlier");
  }),
);

it.effect(
  "delivers a waitMs:0 reply straight to a live waiting ask without hitting the loop guard",
  () =>
    Effect.gen(function* () {
      const waits: ConsultWaitRegistry = new Map();
      const directReplies: ConsultDirectReplyRegistry = new Map();
      const { commands, layer } = makeHarness({
        threads: [threadShell({ latestTurn: turn("turn-1", "running") }), agentThreadShell],
        shellById: threadShell({ latestTurn: turn("turn-1", "running") }),
        senders: { [medicalThreadId]: agentThreadId },
      });

      // Scout asks Export review and blocks waiting up to 60s.
      const askFiber = yield* consult(ask(medicalThreadId, 60_000), layer, {
        caller: agentThreadId,
        waits,
        directReplies,
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;

      // A blocking ask-back (waitMs > 0) still hits the loop guard and points to waitMs 0.
      const blockingError = yield* Effect.flip(
        consult(
          {
            action: "ask",
            threadId: agentThreadId,
            question: "Need a counter-question?",
            waitMs: 5_000,
          },
          layer,
          { caller: medicalThreadId, waits, directReplies },
        ),
      );
      assert.strictEqual(blockingError._tag, "WorkspaceConsultRefusedError");
      assert.include(blockingError.message, "waitMs 0");

      // A non-waiting reply (waitMs: 0) resolves Scout's live wait directly, untruncated,
      // without dispatching another turn back into Scout.
      const longReply = `${"A".repeat(18_500)}-END`;
      const replyResult = yield* consult(
        { action: "ask", threadId: agentThreadId, question: longReply, waitMs: 0 },
        layer,
        { caller: medicalThreadId, waits, directReplies },
      );
      assert.strictEqual(replyResult.answered, true);
      assert.include(replyResult.status, "Delivered your reply directly");
      // Only the initial ask turn to Export review was dispatched; nothing interrupted Scout.
      assert.strictEqual(commands.length, 1);

      const askResult = yield* Fiber.join(askFiber);
      assert.strictEqual(askResult.answered, true);
      assert.strictEqual(askResult.answer, longReply);
      assert.strictEqual(waits.size, 0);
      assert.strictEqual(directReplies.size, 0);
    }),
);

it.effect(
  "long persisted replies expose answerMessageId + offset continuation so read_thread reads them in full",
  () =>
    Effect.gen(function* () {
      const fullReply = `${"X".repeat(16_000)}MIDDLE${"Y".repeat(4_000)}TAIL`;
      const replyId = MessageId.make("m-long-reply");
      const { layer } = makeHarness({
        shellById: threadShell({ latestTurn: completedTurn }),
        messages: [assistantMessage("m-long-reply", fullReply, "turn-1")],
      });

      const asked = yield* consult(ask(medicalThreadId, 5_000), layer);
      assert.strictEqual(asked.answered, true);
      assert.strictEqual(asked.answerMessageId, replyId);
      assert.strictEqual(asked.answerTotalChars, fullReply.length);
      assert.strictEqual(asked.answerTruncated, true);
      assert.strictEqual(asked.answerNextCharOffset, 16_000);
      assert.include(asked.answer ?? "", "charOffset 16000");
      assert.include(asked.answer ?? "", replyId);

      // Continue reading from charOffset 16000 by messageId to get the exact remainder.
      const rest = yield* consult(
        {
          action: "read_thread",
          threadId: medicalThreadId,
          messageId: replyId,
          charOffset: asked.answerNextCharOffset,
        },
        layer,
      );
      assert.strictEqual(rest.messages?.length, 1);
      const chunk = rest.messages![0]!;
      assert.strictEqual(chunk.messageId, replyId);
      assert.strictEqual(chunk.text, fullReply.slice(16_000));
      assert.strictEqual(chunk.truncated, false);
      assert.isUndefined(chunk.nextCharOffset);
      assert.strictEqual(chunk.textChars, fullReply.length);

      // Or read the entire reply in one call using maxChars up to 120,000.
      const whole = yield* consult(
        {
          action: "read_thread",
          threadId: medicalThreadId,
          messageId: replyId,
          maxChars: 30_000,
        },
        layer,
      );
      assert.strictEqual(whole.messages?.[0]?.text, fullReply);
      assert.strictEqual(whole.messages?.[0]?.truncated, false);

      // Paged read_thread also exposes messageId + continuation when a message exceeds maxChars.
      const pagedHarness = makeHarness({
        threads: [agentThreadShell, notesThreadShell],
        history: { [notesThreadId]: { texts: [fullReply] } },
      });
      const paged = yield* consult(
        { action: "read_thread", threadId: notesThreadId, paged: true, maxChars: 1_000 },
        pagedHarness.layer,
      );
      const pagedEntry = paged.messages?.[0];
      assert.strictEqual(pagedEntry?.truncated, true);
      assert.strictEqual(pagedEntry?.nextCharOffset, 1_000);
      assert.strictEqual(pagedEntry?.textChars, fullReply.length);
      assert.isDefined(pagedEntry?.messageId);
      assert.include(pagedEntry?.text ?? "", "charOffset 1000");
    }),
);

it.effect(
  "asking a higher-privilege thread clamps dispatched modes and refuses steering while it is running",
  () =>
    Effect.gen(function* () {
      const restrictedCaller = threadShell({
        id: agentThreadId,
        projectId: agentsProjectId,
        title: "Scout",
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      const idleFullAccessTarget = threadShell({
        id: medicalThreadId,
        title: "Full Access Worker",
        runtimeMode: "full-access",
        interactionMode: "agent",
      });
      const idleHarness = makeHarness({
        threads: [restrictedCaller, idleFullAccessTarget],
      });
      yield* consult(ask(medicalThreadId), idleHarness.layer);
      const started = idleHarness.commands.find((c) => c.type === "thread.turn.start");
      if (started?.type !== "thread.turn.start") return assert.fail("expected thread.turn.start");
      assert.strictEqual(started.runtimeMode, "approval-required");
      assert.strictEqual(started.interactionMode, "plan");

      const runningFullAccessTarget = threadShell({
        id: medicalThreadId,
        title: "Full Access Worker",
        runtimeMode: "full-access",
        interactionMode: "agent",
        latestTurn: turn("turn-running", "running"),
      });
      const runningHarness = makeHarness({
        threads: [restrictedCaller, runningFullAccessTarget],
      });
      const refused = yield* Effect.flip(consult(ask(medicalThreadId), runningHarness.layer));
      assert.strictEqual(refused._tag, "WorkspaceConsultRefusedError");
      assert.match(refused.message, /ceiling/);
      assert.lengthOf(runningHarness.commands, 0);
    }),
);

it.effect(
  "refuses messaging an already-paused usage-limited chat immediately with provider, reset time, and do-not-retry guidance",
  () =>
    Effect.gen(function* () {
      const resetAt = "2099-08-20T12:00:00.000Z";
      const pausedTarget = threadShell({
        id: medicalThreadId,
        title: "Export review",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        latestTurn: turn("turn-1", "error"),
        session: {
          threadId: medicalThreadId,
          status: "error",
          providerName: "Claude",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: "You've hit your usage limit. Try again later.",
          updatedAt: iso,
        },
      });
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", label: "Work" },
          checkedAt: iso,
          availability: "available",
          accountUsageReportedAt: iso,
          accountUsage: { rate_limits: { seven_day: { utilization: 100, resets_at: resetAt } } },
          models: [],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: iso,
          availability: "available",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ];
      const harness = makeHarness({ threads: [pausedTarget, agentThreadShell], providers });
      const refused = yield* Effect.flip(consult(ask(medicalThreadId), harness.layer));
      assert.strictEqual(refused._tag, "WorkspaceConsultRefusedError");
      if (refused._tag !== "WorkspaceConsultRefusedError") return;
      assert.strictEqual(refused.code, "usage_limit");
      assert.strictEqual(refused.usageLimit?.providerInstanceId, "claudeAgent");
      assert.strictEqual(refused.usageLimit?.resetsAt, resetAt);
      assert.strictEqual(refused.usageLimit?.source, "session-paused");
      assert.include(refused.message, "paused on a usage limit");
      assert.include(refused.message, "Claude (claudeAgent)");
      assert.include(refused.message, resetAt);
      assert.include(refused.message, "Do not keep retrying");
      assert.include(refused.message, "Codex (codex)");
      assert.lengthOf(harness.commands, 0);
    }),
);

it.effect(
  "refuses starting a new conversation in a project whose default provider/account is out of usage",
  () =>
    Effect.gen(function* () {
      const resetAt = "2099-08-20T12:00:00.000Z";
      const resetSeconds = Date.parse(resetAt) / 1000;
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", label: "Team" },
          checkedAt: iso,
          availability: "available",
          accountUsageReportedAt: iso,
          accountUsage: {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: resetSeconds },
              credits: { balance: "0", hasCredits: false, unlimited: false },
            },
          },
          models: [],
          slashCommands: [],
          skills: [],
        },
      ];
      const harness = makeHarness({ providers });
      const refused = yield* Effect.flip(
        consult(
          { action: "ask", projectId: medicalProjectId, question: "Run checks", waitMs: 0 },
          harness.layer,
        ),
      );
      assert.strictEqual(refused._tag, "WorkspaceConsultRefusedError");
      if (refused._tag !== "WorkspaceConsultRefusedError") return;
      assert.strictEqual(refused.code, "usage_limit");
      assert.strictEqual(refused.usageLimit?.providerInstanceId, "codex");
      assert.strictEqual(refused.usageLimit?.source, "provider-exhausted");
      assert.include(refused.message, "Codex (codex)");
      assert.include(refused.message, "Do not keep retrying");
      assert.lengthOf(harness.commands, 0);
    }),
);

it.effect("wakes a waiting ask immediately when the target chat hits a usage limit mid-wait", () =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<OrchestrationEvent>();
    const firstCheck = yield* Deferred.make<void>();
    const harness = makeHarness({
      events,
      onReplyCheck: Deferred.succeed(firstCheck, undefined).pipe(Effect.asVoid),
      shellById: threadShell({
        id: medicalThreadId,
        latestTurn: turn("turn-1", "running"),
        session: {
          threadId: medicalThreadId,
          status: "running",
          providerName: "Codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: TurnId.make("turn-1"),
          lastError: null,
          updatedAt: iso,
        },
      }),
    });
    const asking = yield* Effect.forkChild(consultAsk(ask(medicalThreadId, 60_000), harness.layer));
    yield* Deferred.await(firstCheck);

    // Target hits a usage limit mid-wait before producing any reply.
    harness.state.shellById = threadShell({
      id: medicalThreadId,
      latestTurn: turn("turn-1", "error"),
      session: {
        threadId: medicalThreadId,
        status: "error",
        providerName: "Codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: "Rate limit reached: weekly usage limit exceeded",
        updatedAt: iso,
      },
    });
    yield* PubSub.publish(events, {
      type: "thread.session-set",
      aggregateKind: "thread",
      aggregateId: medicalThreadId,
    } as unknown as OrchestrationEvent);

    const result = yield* Fiber.join(asking);
    assert.strictEqual(result.answered, false);
    assert.strictEqual(result.pausedOnUsageLimit, true);
    assert.strictEqual(result.usageLimit?.reason, "usage-limit");
    assert.strictEqual(result.usageLimit?.providerInstanceId, "codex");
    assert.include(result.status, "Stopped waiting immediately");
    assert.include(result.status, "Do not keep retrying");
  }),
);

it.effect(
  "wakes a waiting ask immediately when session fails on usage limit before latestTurn is projected",
  () =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<OrchestrationEvent>();
      const firstCheck = yield* Deferred.make<void>();
      const claudeSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus",
      };
      const harness = makeHarness({
        events,
        onReplyCheck: Deferred.succeed(firstCheck, undefined).pipe(Effect.asVoid),
        threads: [
          threadShell({ id: medicalThreadId, modelSelection: claudeSelection }),
          agentThreadShell,
        ],
        shellById: threadShell({
          id: medicalThreadId,
          modelSelection: claudeSelection,
          latestTurn: null,
          session: {
            threadId: medicalThreadId,
            status: "starting",
            providerName: "Claude",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: iso,
          },
        }),
      });
      const asking = yield* Effect.forkChild(
        consultAsk(ask(medicalThreadId, 60_000), harness.layer),
      );
      yield* Deferred.await(firstCheck);

      harness.state.shellById = threadShell({
        id: medicalThreadId,
        modelSelection: claudeSelection,
        latestTurn: null,
        session: {
          threadId: medicalThreadId,
          status: "error",
          providerName: "Claude",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: "429 Too Many Requests: usage limit reached",
          updatedAt: iso,
        },
      });
      yield* PubSub.publish(events, {
        type: "thread.session-set",
        aggregateKind: "thread",
        aggregateId: medicalThreadId,
      } as unknown as OrchestrationEvent);

      const result = yield* Fiber.join(asking);
      assert.strictEqual(result.answered, false);
      assert.strictEqual(result.pausedOnUsageLimit, true);
      assert.strictEqual(result.usageLimit?.reason, "usage-limit");
      assert.strictEqual(result.usageLimit?.providerInstanceId, "claudeAgent");
      assert.include(result.status, "Stopped waiting immediately");
    }),
);

it.effect("exposes pausedOnUsageLimit and usageLimit in list_threads and read_thread", () =>
  Effect.gen(function* () {
    const pausedTarget = threadShell({
      id: medicalThreadId,
      title: "Export review",
      latestTurn: turn("turn-1", "error"),
      session: {
        threadId: medicalThreadId,
        status: "error",
        providerName: "Codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: "You've hit your usage limit",
        updatedAt: iso,
      },
    });
    const harness = makeHarness({
      threads: [pausedTarget, agentThreadShell],
      messages: [
        {
          id: MessageId.make("m-1"),
          role: "user",
          text: "Please check the export",
          createdAt: iso,
        },
      ],
    });
    const listed = yield* consult({ action: "list_threads" }, harness.layer);
    const row = listed.threads?.find((entry) => entry.threadId === medicalThreadId);
    assert.strictEqual(row?.pausedOnUsageLimit, true);
    assert.strictEqual(row?.usageLimit?.reason, "usage-limit");
    assert.include(listed.status, "1 paused on a usage limit");

    const read = yield* consult(
      { action: "read_thread", threadId: medicalThreadId },
      harness.layer,
    );
    assert.strictEqual(read.pausedOnUsageLimit, true);
    assert.strictEqual(read.usageLimit?.reason, "usage-limit");
    assert.include(read.status, "paused on a usage limit");
    assert.include(read.status, "Do not keep retrying");
  }),
);

const encodeRemoteConsultResponse = Schema.encodeSync(RemoteConsultResponse);

it.effect(
  "propagates usage-limit refusals and inspection fields across remote environments (environmentId)",
  () =>
    Effect.gen(function* () {
      const resetAt = "2099-08-20T12:00:00.000Z";
      const harness = makeHarness({
        computers: [windows],
        remote: (request) => {
          const body = JSON.parse(
            new TextDecoder().decode((request.body as { body: Uint8Array }).body),
          ) as { input: WorkspaceConsultInput };
          if (body.input.action === "list_threads") {
            return Response.json(
              encodeRemoteConsultResponse({
                ok: true,
                result: {
                  action: "list_threads",
                  status: "Found 1 conversation(s) (1 paused on a usage limit).",
                  threads: [
                    {
                      threadId: ThreadId.make("thread-win-paused"),
                      title: "Win task",
                      projectId: ProjectId.make("project-win"),
                      isWorking: false,
                      isAgent: false,
                      pausedOnUsageLimit: true,
                      usageLimit: {
                        reason: "usage-limit",
                        providerInstanceId: "claudeAgent",
                        providerName: "Claude",
                        resetsAt: resetAt,
                        source: "session-paused",
                      },
                    },
                  ],
                },
              }),
            );
          }
          return Response.json(
            encodeRemoteConsultResponse({
              ok: false,
              error: new WorkspaceConsultRefusedError({
                reason:
                  'Cannot message "Win task": it is paused on a usage limit on Claude (claudeAgent). Do not keep retrying this chat or provider while it is out of usage.',
                code: "usage_limit",
                usageLimit: {
                  reason: "usage-limit",
                  providerInstanceId: "claudeAgent",
                  providerName: "Claude",
                  resetsAt: resetAt,
                  source: "session-paused",
                },
              }),
            }),
          );
        },
      });

      const listed = yield* consult(
        { action: "list_threads", environmentId: windowsEnvironmentId },
        harness.layer,
      );
      assert.strictEqual(listed.threads?.[0]?.pausedOnUsageLimit, true);
      assert.strictEqual(listed.threads?.[0]?.usageLimit?.resetsAt, resetAt);
      assert.strictEqual(listed.threads?.[0]?.environmentId, windowsEnvironmentId);

      // Multi-computer list_threads (without environmentId) also includes remote paused counts in status.
      const listedAll = yield* consult({ action: "list_threads" }, harness.layer);
      assert.include(listedAll.status, "1 on Windows PC (1 paused on a usage limit)");

      const refused = yield* Effect.flip(
        consult(
          {
            action: "ask",
            environmentId: windowsEnvironmentId,
            threadId: ThreadId.make("thread-win-paused"),
            question: "Status?",
            waitMs: 0,
          },
          harness.layer,
        ),
      );
      assert.strictEqual(refused._tag, "WorkspaceConsultRefusedError");
      if (refused._tag !== "WorkspaceConsultRefusedError") return;
      assert.strictEqual(refused.code, "usage_limit");
      assert.strictEqual(refused.usageLimit?.resetsAt, resetAt);
      assert.include(refused.message, "Do not keep retrying");
    }),
);

it.effect(
  "Full Access owner chats can switch another thread's runtimeMode, approve pending requests, and answer question cards",
  () =>
    Effect.gen(function* () {
      const reviewerId = ThreadId.make("vibe-review:item-42");
      const workerId = ThreadId.make("vibe-item:item-42:abc");
      const ownerThread = threadShell({
        id: agentThreadId,
        projectId: agentsProjectId,
        title: "Owner chat",
        runtimeMode: "full-access",
      });
      const restrictedCaller = threadShell({
        id: notesThreadId,
        title: "Supervised chat",
        runtimeMode: "approval-required",
      });
      const reviewerThread = threadShell({
        id: reviewerId,
        title: "Reviewer: Fix widget",
        runtimeMode: "approval-required",
        hasPendingApprovals: true,
      });
      const workerThread = threadShell({
        id: workerId,
        title: "Fix widget",
        runtimeMode: "full-access",
        hasPendingUserInput: true,
      });
      const harness = makeHarness({
        threads: [ownerThread, restrictedCaller, reviewerThread, workerThread],
        activities: [
          {
            id: "act-1",
            tone: "approval",
            kind: "approval.requested",
            summary: "Command approval requested",
            payload: { requestId: "req-approve-1", requestKind: "command", detail: "git status" },
            turnId: null,
            createdAt: iso,
          },
          {
            id: "act-2",
            tone: "approval",
            kind: "user-input.requested",
            summary: "Question",
            payload: {
              requestId: "req-input-1",
              questions: [
                {
                  id: "q-next",
                  question: "How should I proceed?",
                  options: [
                    { label: "Wait for config" },
                    { label: "The fix is applied — resubmit now" },
                  ],
                },
              ],
            },
            turnId: null,
            createdAt: iso,
          },
        ],
      });

      // read_thread exposes runtimeMode + open approvals/questions.
      const read = yield* consult({ action: "read_thread", threadId: workerId }, harness.layer);
      assert.strictEqual(read.runtimeMode, "full-access");
      assert.strictEqual(read.pendingUserInputs?.[0]?.requestId, "req-input-1");
      assert.deepStrictEqual(read.pendingUserInputs?.[0]?.questions[0]?.options, [
        "Wait for config",
        "The fix is applied — resubmit now",
      ]);

      // Non-full-access callers and Vibe background callers are refused.
      const supervisedErr = yield* Effect.flip(
        consult(
          { action: "set_runtime_mode", threadId: reviewerId, runtimeMode: "full-access" },
          harness.layer,
          { caller: notesThreadId },
        ),
      );
      assert.strictEqual(supervisedErr._tag, "WorkspaceConsultRefusedError");
      const vibeWorkerErr = yield* Effect.flip(
        consult(
          { action: "set_runtime_mode", threadId: reviewerId, runtimeMode: "full-access" },
          harness.layer,
          { caller: workerId },
        ),
      );
      assert.strictEqual(vibeWorkerErr._tag, "WorkspaceConsultRefusedError");

      // Full Access owner chat switches reviewer to full-access and auto-approves its pending request.
      const upgraded = yield* consult(
        { action: "set_runtime_mode", threadId: reviewerId, runtimeMode: "full-access" },
        harness.layer,
      );
      assert.strictEqual(upgraded.runtimeMode, "full-access");
      assert.deepStrictEqual(upgraded.resolvedRequestIds, [
        ApprovalRequestId.make("req-approve-1"),
      ]);
      assert.isTrue(
        harness.commands.some(
          (cmd) =>
            cmd.type === "thread.approval.respond" &&
            cmd.threadId === reviewerId &&
            cmd.requestId === "req-approve-1" &&
            cmd.decision === "acceptForSession",
        ),
      );
      assert.isTrue(
        harness.commands.some(
          (cmd) =>
            cmd.type === "thread.runtime-mode.set" &&
            cmd.threadId === reviewerId &&
            cmd.runtimeMode === "full-access",
        ),
      );

      // Full Access owner chat answers the worker's open question card by 1-based optionIndex.
      const answered = yield* consult(
        { action: "respond_user_input", threadId: workerId, optionIndex: 2 },
        harness.layer,
      );
      assert.deepStrictEqual(answered.resolvedRequestIds, [ApprovalRequestId.make("req-input-1")]);
      assert.isTrue(
        harness.commands.some(
          (cmd) =>
            cmd.type === "thread.user-input.respond" &&
            cmd.threadId === workerId &&
            cmd.requestId === "req-input-1" &&
            cmd.answers["q-next"] === "The fix is applied — resubmit now",
        ),
      );

      // Remote caller without full-access is refused; with full-access succeeds.
      const remoteRefused = yield* Effect.flip(
        fromRemote(
          { action: "set_runtime_mode", threadId: reviewerId, runtimeMode: "full-access" },
          remoteCaller({ runtimeMode: "approval-required" }),
          harness.layer,
        ),
      );
      assert.strictEqual(remoteRefused._tag, "WorkspaceConsultRefusedError");
      const remoteOk = yield* fromRemote(
        { action: "respond_approval", threadId: reviewerId, decision: "accept" },
        remoteCaller({ runtimeMode: "full-access" }),
        harness.layer,
      );
      assert.deepStrictEqual(remoteOk.resolvedRequestIds, [
        ApprovalRequestId.make("req-approve-1"),
      ]);

      // Credential requests remain strictly refused for agents.
      const credHarness = makeHarness({
        threads: [ownerThread, workerThread],
        activities: [
          {
            id: "act-cred",
            tone: "approval",
            kind: "user-input.requested",
            summary: "Credential request",
            payload: {
              requestId: "req-cred-1",
              credentialRequest: {
                origin: "https://example.com",
                mode: "password",
                reason: "Sign in to Example",
              },
              questions: [{ id: "token", question: "Enter token" }],
            },
            turnId: null,
            createdAt: iso,
          },
        ],
      });
      const credRefused = yield* Effect.flip(
        consult(
          { action: "respond_user_input", threadId: workerId, answerText: "secret" },
          credHarness.layer,
        ),
      );
      assert.strictEqual(credRefused._tag, "WorkspaceConsultRefusedError");

      // So is a question its chat marked for the person only.
      const personOnly = makeHarness({
        threads: [ownerThread, workerThread],
        activities: [
          {
            id: "act-person-only",
            tone: "info",
            kind: "user-input.requested",
            summary: "User input requested",
            payload: {
              requestId: `${PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX}1`,
              questions: [{ id: "delete", question: "Delete the old database?" }],
            },
            turnId: null,
            createdAt: iso,
          },
        ],
      });
      const personOnlyRefused = yield* Effect.flip(
        consult(
          { action: "respond_user_input", threadId: workerId, answerText: "Yes" },
          personOnly.layer,
        ),
      );
      assert.include(personOnlyRefused.message, "for the person only");
      assert.lengthOf(personOnly.commands, 0);
    }),
);

it.effect("refuses unavailable destinations before dispatch without exposing diagnostics", () =>
  Effect.gen(function* () {
    for (const [providers, session, cause] of [
      [[], null, "missing"],
      [[{ ...readyProvider, enabled: false }], null, "disabled"],
      [[{ ...readyProvider, availability: "unavailable" }], null, "unavailable"],
      [[{ ...readyProvider, installed: false }], null, "not installed"],
      [
        [{ ...readyProvider, auth: { ...readyProvider.auth, status: "unauthenticated" } }],
        null,
        "signed out",
      ],
      [
        [readyProvider],
        { status: "error", lastError: "selected provider unavailable. hidden diagnostic" },
        "paused",
      ],
    ] as const) {
      const { layer, commands } = makeHarness({
        providers,
        threads: [threadShell({ session }), agentThreadShell],
      });
      const error = yield* Effect.flip(consult(ask(medicalThreadId), layer));
      assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
      for (const part of [
        medicalThreadId,
        cause,
        "working model/provider",
        "another existing chat",
      ])
        assert.include(error.message, part);
      assert.notInclude(error.message, "hidden diagnostic");
      assert.lengthOf(commands, 0);
    }
  }),
);
it.effect("wakes an idle chat, but not one the person stopped or whose turn failed", () =>
  Effect.gen(function* () {
    // All of these are parked: no provider process runs and no error is recorded.
    for (const [latestTurn, stoppedByPerson, cause] of [
      [completedTurn, false, null],
      [turn("turn-1", "incomplete"), false, null],
      // A question card ends its turn too, without anyone pressing Stop.
      [turn("turn-1", "interrupted"), false, null],
      [null, false, null],
      [turn("turn-1", "interrupted"), true, "stopped"],
      // A stopped turn can settle as completed.
      [completedTurn, true, "stopped"],
      [turn("turn-1", "error"), false, "failed"],
    ] as const) {
      const { layer, commands } = makeHarness({
        stoppedByPerson,
        threads: [
          threadShell({
            latestTurn,
            session: { status: "stopped", activeTurnId: null, lastError: null },
          }),
          agentThreadShell,
        ],
      });
      if (cause === null) {
        assert.strictEqual((yield* consultAsk(ask(medicalThreadId), layer)).delivery, "queued");
        assert.include(startedMessage(commands).text, "Does Example Studio gate exports?");
      } else {
        const error = yield* Effect.flip(consult(ask(medicalThreadId), layer));
        assert.strictEqual(error._tag, "WorkspaceConsultRefusedError");
        assert.include(error.message, cause);
        assert.lengthOf(commands, 0);
      }
    }
  }),
);
it.effect("ignores a stale pause after switching providers or settling", () =>
  Effect.gen(function* () {
    for (const change of [
      { settledOverride: "settled" },
      { modelSelection: { ...modelSelection, instanceId: ProviderInstanceId.make("claudeAgent") } },
    ]) {
      const { layer } = makeHarness({
        threads: [
          threadShell({
            ...change,
            session: {
              providerInstanceId: modelSelection.instanceId,
              status: "error",
              lastError: "unavailable",
            },
          }),
          agentThreadShell,
        ],
      });
      const result = yield* consultAsk(ask(medicalThreadId), layer);
      assert.strictEqual(result.delivery, "queued");
    }
  }),
);
it.effect("replaying a saved ask leaves a later direct reply waiter untouched", () =>
  Effect.gen(function* () {
    const input = { ...ask(medicalThreadId), retryKey: "original" };
    const { layer, commands, state } = makeHarness({});
    const sent = yield* consultAsk(input, layer);
    // Persisted retries from before the Schema migration must resolve to the same message.
    assert.strictEqual(
      sent.messageId,
      "consult-9d24ec669c5d924db5cef025612b165b186c9b8400e8b0fb04974d58b563bdbe",
    );
    const message = startedMessage(commands);
    state.messages = [{ ...message, id: message.messageId, createdAt: iso }];

    const deferred = yield* Deferred.make<string>();
    const directReplies: ConsultDirectReplyRegistry = new Map([
      [directReplyKey(agentThreadId, medicalThreadId), [{ deferred }]],
    ]);
    for (const delivery of ["queued", "failed"] as const) {
      if (delivery === "failed") state.receipt = { failed: true, turnId: null };
      const replay = yield* consultAsk(input, layer, { directReplies });
      assert.strictEqual(replay.delivery, delivery);
      assert.strictEqual(replay.messageId, sent.messageId);
      assert.isFalse(yield* Deferred.isDone(deferred));
    }

    const fresh = yield* consultAsk(
      { ...ask(medicalThreadId), question: "Here is the new answer." },
      layer,
      { directReplies },
    );
    assert.isTrue(fresh.answered);
    assert.isTrue(yield* Deferred.isDone(deferred));
    assert.strictEqual(yield* Deferred.await(deferred), "Here is the new answer.");
    assert.strictEqual(directReplies.size, 0);
    assert.lengthOf(commands, 1);
  }),
);

it.effect("tracks a saved ask across restart and never dispatches a failed retry twice", () =>
  Effect.gen(function* () {
    const input = { ...ask(medicalThreadId), retryKey: "attempt-one" };
    const first = makeHarness({
      unrelated: true,
      shellById: threadShell({ latestTurn: turn("unrelated", "running") }),
    });
    const queued = yield* consultAsk(input, first.layer);
    assert.strictEqual(queued.delivery, "queued");
    assert.notInclude(queued.status, "still working");
    const message = startedMessage(first.commands);
    assert.strictEqual(queued.messageId, message.messageId);
    const restored = makeHarness({
      messages: [{ ...message, id: message.messageId, createdAt: iso }],
      receipt: { failed: true, turnId: null },
    });
    const read = yield* consult(
      { action: "read_thread", threadId: medicalThreadId, messageId: message.messageId },
      restored.layer,
    );
    assert.strictEqual(read.delivery, "failed");
    assert.include(read.status, "Do not resend");
    const retry = yield* consultAsk(input, restored.layer);
    assert.strictEqual(retry.delivery, "failed");
    assert.strictEqual(retry.messageId, message.messageId);
    assert.lengthOf(restored.commands, 0);
    restored.state.receipt = { failed: false, turnId: completedTurn.turnId };
    restored.state.shellById = threadShell({ latestTurn: completedTurn });
    restored.state.messages = [
      ...restored.state.messages,
      assistantMessage("reply", "done", "turn-1"),
      assistantMessage("other", "unrelated", "turn-2"),
    ];
    const answered = yield* consultAsk(input, restored.layer);
    assert.strictEqual(answered.delivery, "answered");
    assert.strictEqual(answered.answerMessageId, "reply");
    assert.lengthOf(restored.commands, 0);
    restored.state.receipt = { failed: false, turnId: null };
    const repeat = yield* consultAsk({ ...input, retryKey: "intentional-repeat" }, restored.layer);
    assert.notStrictEqual(repeat.messageId, message.messageId);
    assert.strictEqual(repeat.delivery, "accepted");
    assert.lengthOf(restored.commands, 1);
  }),
);
it.effect("reports a start failure without a turn even on send-only calls", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({ receipt: { failed: true, turnId: null } });
    const result = yield* consultAsk(ask(medicalThreadId), layer);
    assert.strictEqual(result.delivery, "failed");
    assert.include(result.status, result.messageId!);
  }),
);

it.effect("returns MCP isError for a refused ask and keeps delivery fields in relay results", () =>
  Effect.gen(function* () {
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      initializePayload: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "consult-test", version: "1" },
      },
      getClient: Effect.die("unused"),
    });
    for (const missing of [true, false]) {
      const { layer, commands } = makeHarness(missing ? { providers: [] } : {});
      const registration = McpServer.toolkit(WorkspaceConsultToolkit).pipe(
        Layer.provide(WorkspaceConsultToolkitHandlersLive),
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(layer),
      );
      const response = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        return yield* server.callTool({
          name: "workspace_consult",
          arguments: { ...ask(medicalThreadId) },
        });
      }).pipe(
        Effect.provide(registration),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          invocation(agentThreadId, new Set(["collaboration"])),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
      assert.strictEqual(response.isError, missing);
      if (missing) {
        assert.lengthOf(commands, 0);
        assert.include(yield* encodeContent(response.content), "provider is missing");
      } else {
        const encoded = decodeRemoteResponse({
          ok: true,
          result: response.structuredContent,
        });
        if (!encoded.ok) return assert.fail("expected success");
        assert.strictEqual(encoded.result.delivery, "queued");
        assert.strictEqual(encoded.result.messageId, startedMessage(commands).messageId);
      }
    }
  }),
);

it.effect("distinguishes a failed registry read from an absent provider", () =>
  Effect.gen(function* () {
    const { layer, commands } = makeHarness({ registryDown: true });
    const refused = yield* Effect.flip(consult(ask(medicalThreadId), layer));
    assert.strictEqual(refused._tag, "WorkspaceConsultRefusedError");
    assert.include(refused.message, "readiness could not be checked");
    assert.notInclude(refused.message, "internal provider diagnostic");
    assert.lengthOf(commands, 0);
  }),
);

it.effect("wakes on delayed start failure even while another turn is active", () =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<OrchestrationEvent>();
    const checked = yield* Deferred.make<void>();
    const { layer, state } = makeHarness({
      events,
      unrelated: true,
      shellById: threadShell({ latestTurn: turn("other", "running") }),
      onReplyCheck: Deferred.succeed(checked, undefined).pipe(Effect.asVoid),
    });
    const waitingAsk = yield* Effect.forkChild(consultAsk(ask(medicalThreadId, 60_000), layer));
    yield* Deferred.await(checked);
    yield* TestClock.adjust(1);
    state.receipt = { failed: true, turnId: null };
    yield* PubSub.publish(events, {
      aggregateKind: "thread",
      aggregateId: medicalThreadId,
      type: "thread.activity-appended",
      payload: {},
    } as never);
    const result = yield* Fiber.join(waitingAsk);
    assert.strictEqual(result.delivery, "failed");
    assert.include(result.status, "Do not resend");
  }),
);

const builderThreadId = ThreadId.make("vibe-item:item-1:abc");
const builderThreadShell = threadShell({ id: builderThreadId, title: "Publish the report" });

it.effect("ask keeps a message for a waiting ticket's Builder and starts nothing", () =>
  Effect.gen(function* () {
    const kept: Array<BuilderMessage> = [];
    const { layer, commands } = makeHarness({ threads: [builderThreadShell, agentThreadShell] });
    // Even a caller that would wait gets its answer at once, since no reply can come now.
    const result = yield* consultAsk(ask(builderThreadId, 60_000), layer).pipe(
      Effect.provide(waitingBoard(kept)),
    );
    assert.deepStrictEqual(commands, []);
    assert.lengthOf(kept, 1);
    assert.strictEqual(kept[0]!.threadId, builderThreadId);
    assert.strictEqual(kept[0]!.senderThreadId, agentThreadId);
    assert.strictEqual(kept[0]!.messageId, result.messageId);
    assert.strictEqual(result.delivery, "queued");
    assert.isFalse(result.answered);
    assert.include(result.status, 'the Vibe ticket "Publish the report"');
    assert.include(result.status, "do not send it again");
  }),
);

it.effect("a kept message says which chat wrote it when that chat acts for another computer", () =>
  Effect.gen(function* () {
    const kept: Array<BuilderMessage> = [];
    const farOrchestrator = makeRemoteThreadId(windowsEnvironmentId, ORCHESTRATOR_THREAD_ID);
    const { layer } = makeHarness({
      threads: [...orchestratorThreads(), builderThreadShell],
      senders: { [ORCHESTRATOR_THREAD_ID]: farOrchestrator },
    });
    yield* consultAsk(ask(builderThreadId), layer, { caller: ORCHESTRATOR_THREAD_ID }).pipe(
      Effect.provide(waitingBoard(kept)),
    );
    assert.strictEqual(kept[0]?.senderThreadId, farOrchestrator);
    assert.strictEqual(kept[0]?.writtenBy, ORCHESTRATOR_THREAD_ID);
  }),
);

it.effect("a kept message still counts toward how often a chat may ask", () =>
  Effect.gen(function* () {
    const kept: Array<BuilderMessage> = [];
    const { layer } = makeHarness({ threads: [builderThreadShell, agentThreadShell] });
    const askLog: ConsultAskLog = new Map();
    const send = consultAsk(ask(builderThreadId), layer, { askLog }).pipe(
      Effect.provide(waitingBoard(kept)),
    );
    for (let sent = 0; sent < 20; sent += 1) yield* send;
    assert.match((yield* Effect.flip(send)).message, /asked other chats 20 times/);
    assert.lengthOf(kept, 20);
  }),
);

it.effect("a chat to wait for is found here or on a connected computer, and only if open", () =>
  Effect.gen(function* () {
    const { layer, remoteRequests } = makeHarness({
      threads: [notesThreadShell],
      shellById: notesThreadShell,
      computers: [windows],
      remote: () => answerWith(windowsThreads),
    });
    const find = (threadId: ThreadId, environmentId?: EnvironmentId) =>
      findChat({ callerThreadId: agentThreadId, threadId, environmentId }).pipe(
        Effect.provide(layer),
      );
    assert.deepStrictEqual(yield* find(notesThreadId), {
      threadId: notesThreadId,
      title: "Release notes",
      environmentId: null,
      computer: null,
    });
    assert.lengthOf(remoteRequests, 0, "a chat on this computer asks no other one");

    const onWindows = {
      threadId: remoteThreadId,
      title: "Windows build",
      environmentId: windowsEnvironmentId,
      computer: "Windows PC",
    };
    assert.deepStrictEqual(yield* find(remoteThreadId, windowsEnvironmentId), onWindows);
    assert.match(
      (yield* Effect.flip(find(ThreadId.make("thread-gone"), windowsEnvironmentId))).message,
      /No such open chat/,
    );
    assert.match(
      (yield* Effect.flip(find(remoteThreadId, EnvironmentId.make("env-unknown")))).message,
      /No such connected computer/,
    );
  }),
);

it.effect("a computer that does not answer is named instead of calling the chat unknown", () =>
  Effect.gen(function* () {
    const { layer } = makeHarness({
      threads: [],
      computers: [windows],
      remote: () => new Response(null, { status: 503 }),
    });
    const error = yield* Effect.flip(
      findChat({ callerThreadId: agentThreadId, threadId: remoteThreadId }).pipe(
        Effect.provide(layer),
      ),
    );
    assert.strictEqual(error._tag, "WorkspaceConsultFailedError");
    assert.include(error.message, "Windows PC could not be reached");
  }),
);
