// @effect-diagnostics nodeBuiltinImport:off
import { BackgroundTaskProcesses } from "../../backgroundTasks/BackgroundTaskProcesses.ts";
import {
  AGENT_CONTINUE_PROMPT,
  AGENT_CONTINUE_PROMPT_WITH_RULES,
  isTerminalProviderRefusal,
} from "@t3tools/shared/agentMode";
import { SHARED_CHAT_POLICY } from "../sharedChatPolicy.ts";
import { getLiveSharedTurn } from "../sharedConversationRegistry.ts";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { parseVibeChatInactiveDetail } from "@t3tools/shared/vibe";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  ProviderApprovalDecision,
  ProviderRuntimeEvent,
  ProviderPendingContextRecovery,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderTurnStartResult,
} from "@t3tools/contracts";
import {
  ApprovalRequestId,
  EnvironmentId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  VibeReleaseId,
  type VibeDeployWorkflowFile,
  ProviderSessionStartInput,
  ORCHESTRATOR_THREAD_ID,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { it, assert, vi } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { HttpServer } from "effect/unstable/http";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderSessionDirectoryPersistenceError,
  ProviderUnsupportedError,
  ProviderValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import {
  CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
  CODEX_CLI_NOT_INSTALLED_MESSAGE,
  MISSING_FOLDER_MESSAGES,
  formatProviderFailureDetail,
} from "../providerFailureMessage.ts";
import type {
  ProviderAdapterSendTurnOptions,
  ProviderAdapterShape,
} from "../Services/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../Services/ProviderAdapterRegistry.ts";
import * as ProviderService from "../Services/ProviderService.ts";
import * as ProviderSessionDirectory from "../Services/ProviderSessionDirectory.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import * as Queue from "effect/Queue";
import { makeProviderServiceLive } from "./ProviderService.ts";
import * as ProviderEventLoggers from "./ProviderEventLoggers.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import { VibeStoreLive } from "../../persistence/Layers/VibeStore.ts";
import { makeInitialReleaseRecord } from "../../vibe/VibeBoards.ts";
import {
  currentSession,
  forgetProcessSession,
  ownedCommand,
  processHost,
  type JobProcess,
} from "../../vibe/processHost.ts";
import { vibeDirectoryIdentity } from "../../vibe/vibeRepository.ts";
import { isProviderRequestValidationFailure } from "../../orchestration/Layers/ProviderCommandReactor.logic.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ServerConfig } from "../../config.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { mcpShellBridgePath } from "../../mcp/McpShellBridge.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import { SOLLA_MCP_SERVER_INSTRUCTIONS } from "../../mcp/McpServerInstructions.ts";
import { T3_BROWSER_CONTROL_POLICY } from "../../browserControlPolicy.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";

const defaultServerSettingsLayer = ServerSettings.ServerSettingsService.layerTest();

const asRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeAgentInstanceId = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

function makeLocalResumeTimeout(): ProviderAdapterRequestError {
  return new ProviderAdapterRequestError({
    provider: String(CODEX_DRIVER),
    method: "thread/resume",
    detail: "simulated local native-resume timeout",
    failureKind: "local-control-timeout",
  });
}

function readPendingContextRecovery(
  binding: ProviderSessionDirectory.ProviderRuntimeBinding,
): ProviderPendingContextRecovery | undefined {
  const payload = binding.runtimePayload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  return "pendingContextRecovery" in payload && payload.pendingContextRecovery !== null
    ? (payload.pendingContextRecovery as ProviderPendingContextRecovery | undefined)
    : undefined;
}

function readSessionGeneration(
  binding: ProviderSessionDirectory.ProviderRuntimeBinding,
): string | undefined {
  const payload = binding.runtimePayload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const generation = "sessionGeneration" in payload ? payload.sessionGeneration : undefined;
  return typeof generation === "string" ? generation : undefined;
}

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderDriverKind;
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function makeFakeCodexAdapter(
  provider: ProviderDriverKind = CODEX_DRIVER,
  options?: {
    readonly messageDeliveryReceipts?: boolean;
    readonly nativeHostTools?: boolean;
    readonly reusesExistingSession?: boolean;
    readonly shellCommandLimitMs?: number;
  },
) {
  const sessions = new Map<ThreadId, ProviderSession>();
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());

  const startSession = vi.fn(
    (input: ProviderSessionStartInput): Effect.Effect<ProviderSession, ProviderAdapterError> =>
      Effect.sync(() => {
        const existing = sessions.get(input.threadId);
        if (options?.reusesExistingSession && existing) return existing;
        const now = "2026-01-01T00:00:00.000Z";
        const session: ProviderSession = {
          provider,
          ...(input.providerInstanceId !== undefined
            ? { providerInstanceId: input.providerInstanceId }
            : {}),
          status: "ready",
          runtimeMode: input.runtimeMode,
          threadId: input.threadId,
          resumeCursor: input.resumeCursor ?? {
            opaque: `resume-${String(input.threadId)}`,
          },
          cwd: input.cwd ?? process.cwd(),
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(session.threadId, session);
        return session;
      }),
  );

  const sendTurn = vi.fn(
    (
      input: ProviderSendTurnInput,
      options?: ProviderAdapterSendTurnOptions,
    ): Effect.Effect<ProviderTurnStartResult, ProviderAdapterError> => {
      if (!sessions.has(input.threadId)) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.threadId,
          }),
        );
      }

      const turn = {
        threadId: input.threadId,
        turnId: TurnId.make(`turn-${String(input.threadId)}`),
      };
      return (options?.onNativeDispatch ?? Effect.void).pipe(
        Effect.andThen(
          input.messageId !== undefined && adapter.capabilities.messageDeliveryReceipts === true
            ? PubSub.publish(runtimeEventPubSub, {
                type: "message.delivered",
                eventId: EventId.make(`fake-delivered:${input.messageId}`),
                provider,
                createdAt: "2026-01-01T00:00:00.000Z",
                threadId: input.threadId,
                turnId: turn.turnId,
                payload: { messageId: input.messageId },
                providerRefs: {},
              }).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.as(turn),
      );
    },
  );

  const interruptTurn = vi.fn(
    (_threadId: ThreadId, _turnId?: TurnId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.void,
  );

  const respondToRequest = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _decision: ProviderApprovalDecision,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const respondToUserInput = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _answers: Record<string, unknown>,
      _options?: { readonly automatic?: boolean | undefined },
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const stopSession = vi.fn(
    (threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.sync(() => {
        sessions.delete(threadId);
      }),
  );

  const listSessions = vi.fn(
    (): Effect.Effect<ReadonlyArray<ProviderSession>> =>
      Effect.sync(() => Array.from(sessions.values())),
  );

  const hasSession = vi.fn(
    (threadId: ThreadId): Effect.Effect<boolean> => Effect.succeed(sessions.has(threadId)),
  );

  const readThread = vi.fn(
    (
      threadId: ThreadId,
    ): Effect.Effect<
      {
        threadId: ThreadId;
        turns: ReadonlyArray<{ id: TurnId; items: readonly [] }>;
      },
      ProviderAdapterError
    > =>
      Effect.succeed({
        threadId,
        turns: [{ id: asTurnId("turn-1"), items: [] }],
      }),
  );

  const rollbackThread = vi.fn(
    (
      threadId: ThreadId,
      _numTurns: number,
    ): Effect.Effect<{ threadId: ThreadId; turns: readonly [] }, ProviderAdapterError> =>
      Effect.succeed({ threadId, turns: [] }),
  );

  const stopAll = vi.fn(
    (): Effect.Effect<void, ProviderAdapterError> =>
      Effect.sync(() => {
        sessions.clear();
      }),
  );

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
      ...(options?.reusesExistingSession ? { reusesExistingSession: true } : {}),
      ...(options?.messageDeliveryReceipts === true ? { messageDeliveryReceipts: true } : {}),
      ...(options?.nativeHostTools === true ? { nativeHostTools: true } : {}),
      ...(options?.shellCommandLimitMs !== undefined
        ? { shellCommandLimitMs: options.shellCommandLimitMs }
        : {}),
    },
    startSession,
    sendTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    stopAll,
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  const updateSession = (
    threadId: ThreadId,
    update: (session: ProviderSession) => ProviderSession,
  ): void => {
    const existing = sessions.get(threadId);
    if (!existing) {
      return;
    }
    sessions.set(threadId, update(existing));
  };

  return {
    adapter,
    emit,
    updateSession,
    startSession,
    sendTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    stopAll,
  };
}

const advanceTestClock = (ms: number) =>
  TestClock.adjust(`${ms} millis`).pipe(Effect.andThen(Effect.yieldNow));

const hasMetricSnapshot = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.some(
    (snapshot) =>
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

function makeProviderServiceLayer(options?: {
  readonly taskNotices?: Pick<BackgroundTaskProcesses["Service"], "notice">;
}) {
  const codex = makeFakeCodexAdapter();
  const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER, {
    messageDeliveryReceipts: true,
    nativeHostTools: true,
  });
  const cursor = makeFakeCodexAdapter(CURSOR_DRIVER, { shellCommandLimitMs: 90_000 });
  const antigravity = makeFakeCodexAdapter(ANTIGRAVITY_DRIVER, { reusesExistingSession: true });
  const registry = makeAdapterRegistryMock({
    [ProviderDriverKind.make("codex")]: codex.adapter,
    [ProviderDriverKind.make("claudeAgent")]: claude.adapter,
    [ProviderDriverKind.make("cursor")]: cursor.adapter,
    [ProviderDriverKind.make("antigravity")]: antigravity.adapter,
  });

  const providerAdapterLayer = Layer.succeed(
    ProviderAdapterRegistry.ProviderAdapterRegistry,
    registry,
  );
  const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

  const vibeLayer = VibeStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));

  const layer = it.layer(
    Layer.mergeAll(
      makeProviderServiceLive().pipe(
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(vibeLayer),
        Layer.provide(
          options?.taskNotices
            ? Layer.mock(BackgroundTaskProcesses)(options.taskNotices)
            : Layer.empty,
        ),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provideMerge(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      ),
      directoryLayer,
      vibeLayer,

      runtimeRepositoryLayer,
      NodeServices.layer,
    ),
  );

  return {
    codex,
    claude,
    cursor,
    antigravity,
    layer,
  };
}

{
  const nativeInstance = makeProviderServiceLayer();
  nativeInstance.layer("ProviderService in Standard mode", (it) => {
    it.effect("keeps native chat sessions, questions, tool items and receipts independent", () =>
      Effect.gen(function* () {
        const { claude } = nativeInstance;
        const provider = yield* ProviderService.ProviderService;
        const a = asThreadId("example-a");
        const b = asThreadId("example-b");
        const delivered: string[] = [];
        const items: ThreadId[] = [];
        const questions: ThreadId[] = [];
        const approvals: ThreadId[] = [];
        const finished = yield* Deferred.make<void>();
        yield* Stream.runForEach(provider.streamEvents, (event) =>
          Effect.gen(function* () {
            if (event.type === "message.delivered") delivered.push(event.payload.messageId);
            if (event.type === "item.started") items.push(event.threadId);
            if (event.type === "user-input.requested") questions.push(event.threadId);
            if (event.type === "request.opened") approvals.push(event.threadId);
            if (event.type === "turn.completed" && event.threadId === b)
              yield* Deferred.succeed(finished, undefined);
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        const sent = [];
        for (const threadId of [a, b]) {
          const cwd = NodePath.resolve("fixture", threadId);
          const modelSelection = { instanceId: claudeAgentInstanceId, model: `model-${threadId}` };
          const session = yield* provider.startSession(threadId, {
            threadId,
            providerInstanceId: claudeAgentInstanceId,
            runtimeMode: "full-access",
            cwd,
            modelSelection,
          });
          assert.equal(session.cwd, cwd);
          assert.deepEqual(session.resumeCursor, { opaque: `resume-${threadId}` });
          const turn = yield* provider.sendTurn({
            threadId,
            messageId: asMessageId(`message-${threadId}`),
            input: `prompt-${threadId}`,
            modelSelection,
          });
          sent.push(turn);
          claude.updateSession(threadId, (existing) => ({
            ...existing,
            status: "running",
            activeTurnId: turn.turnId,
          }));
        }
        const [first, second] = sent;
        if (!first || !second) return yield* Effect.die("missing turn");
        assert.deepEqual(
          claude.sendTurn.mock.calls.map(([input]) => [
            input.threadId,
            input.input,
            input.modelSelection?.model,
          ]),
          [
            [a, `prompt-${a}`, `model-${a}`],
            [b, `prompt-${b}`, `model-${b}`],
          ],
        );
        assert.sameMembers(
          (yield* provider.listSessions()).map((s) => s.threadId),
          [a, b],
        );
        const stamp = { provider: CLAUDE_AGENT_DRIVER, createdAt: "2026-01-01T00:00:00.000Z" };
        const requestId = asRequestId("question-a");
        claude.emit({
          ...stamp,
          ...first,
          type: "user-input.requested",
          eventId: asEventId("ask-a"),
          requestId,
          payload: {
            questions: [
              {
                id: "choice",
                header: "Choice",
                question: "Continue?",
                options: [],
                multiSelect: false,
              },
            ],
          },
        });
        claude.emit({
          ...stamp,
          ...second,
          type: "item.started",
          eventId: asEventId("tool-b"),
          itemId: "tool-b",
          payload: { itemType: "command_execution", title: "Check build" },
        });
        const approvalId = asRequestId("approval-b");
        claude.emit({
          ...stamp,
          ...second,
          type: "request.opened",
          eventId: asEventId("approve-b"),
          requestId: approvalId,
          payload: { requestType: "command_execution_approval" },
        });
        yield* provider.respondToUserInput({ threadId: a, requestId, answers: { choice: "yes" } });
        yield* provider.respondToRequest({
          threadId: b,
          requestId: approvalId,
          decision: "accept",
        });
        assert.deepEqual(claude.respondToRequest.mock.calls, [[b, approvalId, "accept"]]);
        yield* provider.sendTurn({
          threadId: b,
          input: "correction",
          messageId: asMessageId("steer-b"),
          liveSteerTarget: {
            providerInstanceId: claudeAgentInstanceId,
            activeTurnId: second.turnId,
          },
        });
        yield* provider.interruptTurn(first);
        assert.deepEqual(claude.interruptTurn.mock.calls, [[a, first.turnId]]);
        assert.deepEqual(claude.respondToUserInput.mock.calls, [
          [a, requestId, { choice: "yes" }, { automatic: undefined }],
        ]);
        claude.emit({
          ...stamp,
          ...first,
          type: "turn.aborted",
          eventId: asEventId("abort-a"),
          payload: {},
        });
        claude.emit({
          ...stamp,
          ...second,
          type: "turn.completed",
          eventId: asEventId("done-b"),
          payload: { state: "completed" },
        });
        yield* Deferred.await(finished);
        assert.deepEqual(questions, [a]);
        assert.deepEqual(approvals, [b]);
        assert.deepEqual(items, [b]);
        assert.deepEqual(delivered, [`message-${a}`, `message-${b}`, "steer-b"]);
        for (const threadId of [a, b]) yield* provider.stopSession({ threadId });
      }),
    );
  });
}

const encodeFrame = Schema.encodeSync(Schema.UnknownFromJsonString);
const readSharedInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const readReminder = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ pending: Schema.Array(Schema.Struct({ chatId: ThreadId })) }),
  ),
);
const sharedFixture = Effect.fnUntraced(function* (
  driver = CODEX_DRIVER,
  steering = true,
  storage?: Parameters<typeof makeSharedConversation>[4],
  focus?: Parameters<typeof makeSharedConversation>[5],
) {
  const fake = makeFakeCodexAdapter(driver);
  const instance = ProviderInstanceId.make(driver);
  let enabled = true;
  const incoming = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const adapter = yield* makeSharedConversation(
    {
      ...fake.adapter,
      streamEvents: Stream.fromQueue(incoming),
      capabilities: {
        ...fake.adapter.capabilities,
        liveSteering: steering ? "native" : "unsupported",
      },
    },
    instance,
    "/",
    Effect.sync(() => enabled),
    storage,
    focus,
  );
  const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
  yield* Stream.runForEach(adapter.streamEvents, (event) => Queue.offer(queue, event)).pipe(
    Effect.forkScoped({ startImmediately: true }),
  );
  const next = Effect.fnUntraced(function* (type: ProviderRuntimeEvent["type"]) {
    while (true) {
      const event = yield* Queue.take(queue);
      if (event.type === type) return event;
    }
  });
  const a = asThreadId("chat-a");
  const b = asThreadId("chat-b");
  const start = (threadId: ThreadId, model = "example") =>
    adapter.startSession({
      threadId,
      providerInstanceId: instance,
      runtimeMode: "approval-required",
      cwd: "/projects/" + threadId,
      modelSelection: { instanceId: instance, model },
    });
  const send = (threadId: ThreadId) =>
    adapter.sendTurn({
      threadId,
      input: "Request for " + threadId,
      messageId: asMessageId("message-" + threadId),
    });
  const host = () => fake.startSession.mock.calls.at(-1)![0].threadId;
  let sequence = 0;
  const emit = (type: string, payload: unknown, requestId?: string) =>
    Queue.offerUnsafe(incoming, {
      type,
      provider: driver,
      requestId,
      eventId: asEventId("event-" + ++sequence),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: host(),
      turnId: asTurnId("turn-" + host()),
      payload,
    } as ProviderRuntimeEvent);
  const delta = (delta: string) => emit("content.delta", { streamKind: "assistant_text", delta });
  const reply = (chatId: ThreadId, requestId: TurnId, type: string, text = "") =>
    encodeFrame({ chatId, requestId, type, text }) + "\n";
  return {
    fake,
    adapter,
    queue,
    next,
    a,
    b,
    start,
    send,
    host,
    emit,
    delta,
    reply,
    standard: () => {
      enabled = false;
    },
  };
});

for (const kind of [
  "codex",
  "claudeAgent",
  "antigravity",
  "cursor",
  "grok",
  "opencode",
  "muse",
  "mcpBridge",
  "deepcode",
  "kimi",
]) {
  it.effect(`releases native ${kind} prompts without deciding for a shared chat`, () =>
    Effect.gen(function* () {
      const { fake, next, a, b, start, send, host, emit, delta, reply } = yield* sharedFixture(
        ProviderDriverKind.make(kind),
      );
      yield* start(a);
      yield* start(b);
      yield* send(a);
      const sibling = yield* send(b);
      emit("user-input.requested", { questions: [{ id: "first" }, { id: "second" }] }, "question");
      emit("request.opened", { requestType: "command_execution" }, "approval");
      delta(reply(b, sibling.turnId, "final", "done"));
      assert.equal((yield* next("turn.completed")).threadId, b);
      const notice = "You are in shared mode please wait for an answer from the user";
      assert.deepEqual(fake.respondToUserInput.mock.calls, [
        [host(), "question", { first: notice, second: notice }],
      ]);
      assert.deepEqual(fake.respondToRequest.mock.calls, [[host(), "approval", "decline"]]);
    }),
  );
  it.effect(`routes addressed replies in a single ${kind} conversation`, () =>
    Effect.gen(function* () {
      const { fake, adapter, next, a, b, start, send, host, delta, reply } = yield* sharedFixture(
        ProviderDriverKind.make(kind),
      );
      yield* Effect.all([start(a), start(b)], { concurrency: 2 });
      assert.equal(fake.startSession.mock.calls.length, 1);
      const session = fake.startSession.mock.calls[0]![0];
      assert.equal(session.runtimeMode, "full-access");
      assert.equal(session.cwd, "/");
      const first = yield* send(a);
      const second = yield* send(b);
      assert.notEqual(first.turnId, second.turnId);
      assert.deepEqual(
        fake.sendTurn.mock.calls.map(([input]) => input.threadId),
        [host(), host()],
      );
      const secondInput = fake.sendTurn.mock.calls[1]![0];
      assert.include(
        String(readSharedInput(secondInput.input!).protocol),
        "never spawn subagents, delegate to them or open chats",
      );
      assert.include(
        String(readSharedInput(secondInput.input!).protocol),
        "Authorized vibe_board work and automatic Builder/Reviewer/Advisor runs are exempt",
      );
      assert.equal(secondInput.liveSteerTarget?.activeTurnId, "turn-" + host());
      assert.deepInclude(readSharedInput(secondInput.input!), {
        workingDirectory: "/projects/chat-b",
        chatId: b,
        requestId: second.turnId,
      });
      assert.equal((yield* adapter.listSessions()).length, 2);
      delta(
        "unaddressed\n" +
          reply(a, second.turnId, "final", "wrong") +
          reply(a, first.turnId, "working"),
      );
      assert.equal((yield* next("session.state.changed")).threadId, a);
      const out = reply(b, second.turnId, "final", "second\nreply");
      delta(out.slice(0, 10));
      delta(out.slice(10) + out);
      const response = yield* next("content.delta");
      assert.equal(response.threadId, b);
      assert.deepEqual(response.payload, { streamKind: "assistant_text", delta: "second\nreply" });
      assert.equal((yield* next("turn.completed")).threadId, b);
      assert.equal(
        (yield* adapter.listSessions()).find((s) => s.threadId === a)?.status,
        "running",
      );
      delta(reply(a, first.turnId, "final", "first"));
      assert.equal((yield* next("content.delta")).threadId, a);
      assert.equal((yield* next("turn.completed")).threadId, a);
      assert.ok((yield* adapter.listSessions()).every((s) => s.status === "ready"));
    }),
  );
}
it.effect("keeps the independent review role on shared Vibe requests and follow-ups", () =>
  Effect.gen(function* () {
    const { fake, a, start, send } = yield* sharedFixture();
    const review = asThreadId("vibe-review:example");
    yield* start(review);
    yield* start(a);
    yield* send(review);
    yield* send(review);
    yield* send(a);
    const frames = fake.sendTurn.mock.calls.map(([input]) => readSharedInput(input.input!));
    assert.deepEqual(
      frames.map((frame) => frame.type),
      ["request", "followUp", "request"],
    );
    for (const frame of frames) {
      assert.include(String(frame.protocol), SHARED_CHAT_POLICY);
    }
    for (const frame of frames.slice(0, 2)) {
      assert.include(
        String(frame.protocol),
        "Act as the independent Vibe reviewer even if you built",
      );
    }
    assert.notInclude(String(frames[2]!.protocol), "independent Vibe reviewer");
  }),
);
it.effect(
  "withholds shared-host tool and item events from Solla chats while forwarding account and auth updates",
  () =>
    Effect.gen(function* () {
      const { a, b, start, send, emit, delta, reply, queue } = yield* sharedFixture();
      yield* start(a);
      yield* start(b);
      const turnA = yield* send(a);
      const turnB = yield* send(b);

      // Emit host-level tool/item events that could otherwise project stale or leaked latestToolSummary text.
      emit("item.started", {
        itemType: "command_execution",
        title: "Ran command: secret-chat-a-cmd",
        detail: "secret-chat-a-cmd",
      });
      emit("item.updated", {
        itemType: "command_execution",
        title: "Ran command: secret-chat-a-cmd",
        detail: "secret-chat-a-cmd",
      });
      emit("item.completed", {
        itemType: "command_execution",
        title: "Ran command: secret-chat-a-cmd",
        detail: "secret-chat-a-cmd",
      });
      emit("account.rate-limits.updated", {
        planType: "pro",
        windows: [],
      });
      emit("auth.status", {
        status: "authenticated",
      });

      delta(reply(a, turnA.turnId, "final", "ok-a") + reply(b, turnB.turnId, "final", "ok-b"));

      const observed: ProviderRuntimeEvent[] = [];
      while (observed.filter((event) => event.type === "turn.completed").length < 2) {
        observed.push(yield* Queue.take(queue));
      }

      // Zero shared-host tool/command item events ever surface on the adapter stream or leak onto chat a / chat b.
      const leakedToolItemEvents = observed.filter(
        (event) =>
          (event.type === "item.started" ||
            event.type === "item.updated" ||
            event.type === "item.completed") &&
          event.payload.itemType !== "assistant_message",
      );
      assert.deepEqual(leakedToolItemEvents, []);
      assert.isFalse(observed.some((event) => JSON.stringify(event).includes("secret-chat-a-cmd")));
      // Account and auth events from the shared host continue to pass through.
      assert.isTrue(observed.some((event) => event.type === "account.rate-limits.updated"));
      assert.isTrue(observed.some((event) => event.type === "auth.status"));
    }),
);
it.effect("preserves sibling requests while shared model handoffs arrive separately", () =>
  Effect.gen(function* () {
    const { fake, adapter, next, a, b, start, send } = yield* sharedFixture();
    yield* start(a);
    yield* start(b);
    yield* send(a);
    const sibling = yield* send(b);
    yield* start(a, "replacement");
    yield* send(a);
    assert.equal((yield* next("turn.completed")).threadId, a);
    assert.equal(
      (yield* adapter.listSessions()).find((s) => s.threadId === b)?.activeTurnId,
      sibling.turnId,
    );
    yield* start(b, "replacement");
    yield* send(b);
    const done = yield* next("turn.completed");
    assert.equal(done.threadId, b);
    assert.deepInclude(done.payload, { state: "interrupted" });
    assert.equal(fake.startSession.mock.calls.length, 2);
    assert.equal(
      fake.sendTurn.mock.calls.at(-1)![0].threadId,
      fake.sendTurn.mock.calls.at(-2)![0].threadId,
    );
    assert.equal(fake.interruptTurn.mock.calls.length, 0);
  }),
);
it.effect("keeps a missing final visible when the same submission update repeats", () =>
  Effect.gen(function* () {
    const { fake, adapter, next, a, b, start, send, delta, reply } = yield* sharedFixture();
    yield* start(a);
    yield* start(b);
    const first = yield* send(a);
    const second = yield* send(b);
    assert.equal(getLiveSharedTurn(a)?.state, "active");
    assert.isUndefined(getLiveSharedTurn(a, second.turnId));
    const update = reply(a, first.turnId, "update", "Recorded");
    delta(update);
    assert.equal((yield* next("content.delta")).threadId, a);
    const firstAt = getLiveSharedTurn(a)!.workerActivityAt!;
    assert.isUndefined(getLiveSharedTurn(b)?.workerActivityAt);
    yield* TestClock.adjust("60 seconds");
    delta(update + reply(b, second.turnId, "update", "Recorded"));
    assert.equal((yield* next("content.delta")).threadId, b);
    assert.equal(getLiveSharedTurn(a)?.workerActivityAt, firstAt + 60000);
    yield* TestClock.adjust("30 seconds");
    const reminder = fake.sendTurn.mock.calls.at(-1)![0].input!;
    assert.deepEqual(
      readReminder(reminder).pending.map((row) => row.chatId),
      [a],
    );
    assert.include(reminder, "never repeat a recorded action");
    assert.include(reminder, "AGENT_STOP");
    delta(reply(a, first.turnId, "final", "Recorded"));
    assert.equal((yield* next("turn.completed")).threadId, a);
    assert.isUndefined(getLiveSharedTurn(a));
    assert.equal(
      (yield* adapter.listSessions()).find((s) => s.threadId === b)?.activeTurnId,
      second.turnId,
    );
    delta(reply(b, second.turnId, "final", "Done\nAGENT_STOP"));
    assert.equal((yield* next("turn.completed")).threadId, b);
  }),
);
it.effect("refreshes only the answering turn and spaces probes five minutes apart", () =>
  Effect.gen(function* () {
    const { fake, a, b, start, send, delta, next, reply } = yield* sharedFixture();
    yield* start(a);
    yield* start(b);
    const first = yield* send(a);
    const second = yield* send(b);
    delta(
      reply(a, first.turnId, "update", "Building") + reply(b, second.turnId, "update", "Testing"),
    );
    yield* next("content.delta");
    yield* next("content.delta");
    const initial = fake.sendTurn.mock.calls.length;
    const previousActivity = getLiveSharedTurn(a)!.workerActivityAt!;
    yield* TestClock.adjust("90 seconds");
    assert.equal(fake.sendTurn.mock.calls.length, initial + 1);
    delta(
      reply(a, first.turnId, "working") +
        reply(a, first.turnId, "working") +
        reply(b, second.turnId, "waiting"),
    );
    const heartbeat = yield* next("session.state.changed");
    assert.equal(heartbeat.threadId, a);
    assert.equal(heartbeat.turnId, first.turnId);
    assert.deepEqual(heartbeat.payload, { state: "running" });
    const waiting = yield* next("session.state.changed");
    assert.equal(waiting.threadId, b);
    assert.deepInclude(waiting.payload, { sharedState: "waiting" });
    assert.equal(getLiveSharedTurn(a)?.workerActivityAt, previousActivity + 90000);
    assert.equal(getLiveSharedTurn(b)?.workerActivityAt, previousActivity);
    delta(reply(b, second.turnId, "update", "Testing"));
    const resumed = yield* next("session.state.changed");
    assert.equal(resumed.threadId, b);
    assert.deepInclude(resumed.payload, { sharedState: "working" });
    assert.equal(getLiveSharedTurn(b)?.workerActivityAt, previousActivity + 90000);
    yield* TestClock.adjust("270 seconds");
    assert.equal(fake.sendTurn.mock.calls.length, initial + 1);
    yield* TestClock.adjust("30 seconds");
    assert.equal(fake.sendTurn.mock.calls.length, initial + 2);
    delta(reply(a, first.turnId, "update", "Built") + reply(b, second.turnId, "final", "Done"));
    yield* next("turn.completed");
    yield* TestClock.adjust("90 seconds");
    assert.deepEqual(readSharedInput(fake.sendTurn.mock.calls.at(-1)![0].input!).pending, [
      { chatId: a, requestId: first.turnId },
    ]);
    yield* TestClock.adjust("30 seconds");
    assert.deepInclude((yield* next("session.state.changed")).payload, {
      sharedState: "checking",
    });
    yield* TestClock.adjust("480 seconds");
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "failed" });
    assert.equal(fake.sendTurn.mock.calls.length, initial + 4);
  }),
);
it.effect("reminds only silent chats, cancels one request and restores saved access", () =>
  Effect.gen(function* () {
    const { fake, adapter, next, a, b, start, send, delta, reply, standard } =
      yield* sharedFixture();
    yield* start(a);
    yield* start(b);
    yield* send(a);
    const second = yield* send(b);
    yield* TestClock.adjust("60 seconds");
    delta(reply(b, second.turnId, "waiting"));
    assert.equal((yield* next("session.state.changed")).threadId, b);
    yield* TestClock.adjust("60 seconds");
    assert.equal((yield* next("session.state.changed")).threadId, a);
    assert.deepEqual(
      readReminder(fake.sendTurn.mock.calls.at(-1)![0].input!).pending.map(
        (row: { chatId: string }) => row.chatId,
      ),
      [a],
    );
    yield* adapter.stopSession(a);
    assert.equal(fake.interruptTurn.mock.calls.length, 0);
    assert.equal(fake.stopSession.mock.calls.length, 0);
    assert.equal(readSharedInput(fake.sendTurn.mock.calls.at(-1)![0].input!).type, "cancel");
    assert.equal((yield* next("turn.completed")).threadId, a);
    delta(reply(b, second.turnId, "final", "done"));
    assert.equal((yield* next("turn.completed")).threadId, b);
    standard();
    assert.equal((yield* start(b)).runtimeMode, "approval-required");
    assert.equal(fake.stopSession.mock.calls.length, 1);
  }),
);
it.effect("continues fresh shared work independently when AGY stops at a waiting signal", () =>
  Effect.gen(function* () {
    const { fake, next, a, b, start, send, delta, emit, reply } =
      yield* sharedFixture(ANTIGRAVITY_DRIVER);
    yield* start(a);
    yield* start(b);
    const first = yield* send(a);
    const second = yield* send(b);
    const stale = reply(b, second.turnId, "update", "Reading files");
    delta(stale + reply(a, first.turnId, "waiting"));
    emit("turn.completed", { state: "completed" });
    delta(
      stale +
        reply(a, first.turnId, "update", "Found the cause") +
        reply(a, first.turnId, "waiting"),
    );
    emit("turn.completed", { state: "completed" });
    const stopped = yield* next("turn.completed");
    assert.equal(stopped.threadId, b);
    assert.deepInclude(stopped.payload, { state: "failed" });
    delta(reply(a, first.turnId, "final", "Fixed"));
    const done = yield* next("turn.completed");
    assert.equal(done.threadId, a);
    assert.deepInclude(done.payload, { state: "completed" });
    const recovery = fake.sendTurn.mock.calls.at(-1)![0].input!;
    assert.deepEqual(readSharedInput(recovery).pending, [{ chatId: a, requestId: first.turnId }]);
    assert.notInclude(recovery, "Reading files");
    assert.notInclude(recovery, "Request for");
  }),
);
it.effect(
  "recovers an AGY work acknowledgment after a real update without replaying requests",
  () =>
    Effect.gen(function* () {
      const { fake, next, a, b, start, send, delta, emit, reply } =
        yield* sharedFixture(ANTIGRAVITY_DRIVER);
      yield* start(a);
      yield* start(b);
      const first = yield* send(a);
      const second = yield* send(b);
      delta(
        reply(a, first.turnId, "update", "Opened the scene") + reply(b, second.turnId, "working"),
      );
      emit("turn.completed", { state: "completed" });
      delta(reply(a, first.turnId, "working") + reply(b, second.turnId, "working"));
      emit("turn.completed", { state: "completed" });
      const stale = yield* next("turn.completed");
      assert.equal(stale.threadId, b);
      assert.deepInclude(stale.payload, { state: "failed" });
      delta(reply(a, first.turnId, "final", "Verified"));
      const done = yield* next("turn.completed");
      assert.equal(done.threadId, a);
      assert.deepInclude(done.payload, { state: "completed" });
      assert.deepEqual(readSharedInput(fake.sendTurn.mock.calls.at(-1)![0].input!).pending, [
        { chatId: a, requestId: first.turnId },
      ]);
    }),
);
it.effect("allows one fresh work-to-wait transition without text and stops a status loop", () =>
  Effect.gen(function* () {
    const { fake, next, a, b, start, send, delta, emit, reply } =
      yield* sharedFixture(ANTIGRAVITY_DRIVER);
    yield* start(a);
    yield* start(b);
    const first = yield* send(a);
    const second = yield* send(b);
    const cycle = reply(a, first.turnId, "working") + reply(a, first.turnId, "waiting");
    const other = reply(b, second.turnId, "working") + reply(b, second.turnId, "waiting");
    for (let n = 0; n < 2; n++) {
      delta(cycle + other);
      emit("turn.completed", { state: "completed" });
    }
    delta(cycle + reply(b, second.turnId, "final", "Finished"));
    emit("turn.completed", { state: "completed" });
    const done = yield* next("turn.completed");
    assert.equal(done.threadId, b);
    assert.deepInclude(done.payload, { state: "completed" });
    const failed = yield* next("turn.completed");
    assert.equal(failed.threadId, a);
    assert.deepInclude(failed.payload, { state: "failed" });
    assert.equal(fake.sendTurn.mock.calls.length, 4);
  }),
);
it.effect("keeps separately checked long-running shared requests alive at a tool boundary", () =>
  Effect.gen(function* () {
    const { fake, next, a, b, start, send, delta, emit, reply } =
      yield* sharedFixture(ANTIGRAVITY_DRIVER);
    yield* start(a);
    yield* start(b);
    const first = yield* send(a);
    const second = yield* send(b);
    delta(
      reply(a, first.turnId, "update", "Reviewing") +
        reply(b, second.turnId, "update", "Checking storage"),
    );
    yield* next("content.delta");
    yield* next("content.delta");
    emit("turn.completed", { state: "completed" });
    delta(reply(a, first.turnId, "working") + reply(b, second.turnId, "working"));
    emit("turn.completed", { state: "completed" });
    yield* TestClock.adjust("120 seconds");
    yield* next("session.state.changed");
    yield* next("session.state.changed");
    delta(reply(a, first.turnId, "working") + reply(b, second.turnId, "working"));
    yield* next("session.state.changed");
    yield* next("session.state.changed");
    emit("turn.completed", { state: "completed" });
    delta(reply(a, first.turnId, "final", "Finished"));
    emit("turn.completed", { state: "completed" });
    const done = yield* next("turn.completed");
    assert.equal(done.threadId, a);
    assert.deepInclude(done.payload, { state: "completed" });
    // The batch omitted B. A focused repair must still end when B stays silent.
    emit("turn.completed", { state: "completed" });
    const failed = yield* next("turn.completed");
    assert.equal(failed.threadId, b);
    assert.deepInclude(failed.payload, { state: "failed" });
    const repair = fake.sendTurn.mock.calls.at(-1)![0].input!;
    assert.deepEqual(readSharedInput(repair).pending, [{ chatId: b, requestId: second.turnId }]);
    assert.notInclude(repair, "Checking storage");
  }),
);
it.effect("isolates silent requests after a batch repair without replaying work", () =>
  Effect.gen(function* () {
    const { fake, next, a, b, start, send, delta, emit, reply } =
      yield* sharedFixture(ANTIGRAVITY_DRIVER);
    const c = asThreadId("chat-c");
    for (const id of [a, b, c]) yield* start(id);
    const first = yield* send(a);
    const second = yield* send(b);
    const third = yield* send(c);
    emit("turn.completed", { state: "completed" });
    delta("unaddressed prose");
    emit("turn.completed", { state: "completed" });
    delta(reply(a, first.turnId, "final", "Done"));
    emit("turn.completed", { state: "completed" });
    emit("turn.completed", { state: "completed" });
    delta(reply(c, third.turnId, "final", "Recorded"));
    emit("turn.completed", { state: "completed" });
    for (const [id, state] of [
      [a, "completed"],
      [b, "failed"],
      [c, "completed"],
    ] as const) {
      const done = yield* next("turn.completed");
      assert.equal(done.threadId, id);
      assert.deepInclude(done.payload, { state });
    }
    const repairs = fake.sendTurn.mock.calls.slice(4).map(([input]) => {
      assert.notInclude(input.input!, "Request for");
      return readSharedInput(input.input!).pending;
    });
    assert.deepEqual(repairs, [
      [{ chatId: a, requestId: first.turnId }],
      [{ chatId: b, requestId: second.turnId }],
      [{ chatId: c, requestId: third.turnId }],
    ]);
  }),
);
it.effect("drops a cancelled request during focused repair and keeps the sibling address", () =>
  Effect.gen(function* () {
    const { adapter, fake, next, a, b, start, send, delta, emit, reply } = yield* sharedFixture();
    yield* start(a);
    yield* start(b);
    const first = yield* send(a);
    const second = yield* send(b);
    emit("turn.completed", { state: "completed" });
    emit("turn.completed", { state: "completed" });
    delta(reply(a, first.turnId, "working"));
    assert.equal((yield* next("session.state.changed")).threadId, a);
    yield* adapter.interruptTurn(a, first.turnId);
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "interrupted" });
    delta(reply(a, first.turnId, "final", "Late"));
    emit("turn.completed", { state: "completed" });
    delta(reply(b, second.turnId, "final", "Done"));
    assert.equal((yield* next("content.delta")).threadId, b);
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "completed" });
    assert.deepEqual(readSharedInput(fake.sendTurn.mock.calls.at(-1)![0].input!).pending, [
      { chatId: b, requestId: second.turnId },
    ]);
  }),
);
it.effect(
  "keeps a deferred shared request alive across sibling finals and statusCheck without a prior update",
  () =>
    Effect.gen(function* () {
      const { fake, next, a, b, start, send, delta, emit, reply } =
        yield* sharedFixture(ANTIGRAVITY_DRIVER);
      const c = asThreadId("chat-c");
      const d = asThreadId("chat-d");
      const e = asThreadId("chat-e");
      const deploy = asThreadId("chat-deploy");
      for (const id of [a, b, c, d, e, deploy]) yield* start(id);
      const tA = yield* send(a);
      const tB = yield* send(b);
      const tC = yield* send(c);
      const tD = yield* send(d);
      const tE = yield* send(e);
      const tDeploy = yield* send(deploy);
      // Deploy chat acknowledges with working only (no text update yet), then siblings
      // close one per turn across 5 turns while statusCheck probes deploy mid-way.
      delta(reply(deploy, tDeploy.turnId, "working"));
      yield* next("session.state.changed");
      for (const [id, turn] of [
        [a, tA],
        [b, tB],
        [c, tC],
      ] as const) {
        delta(reply(id, turn.turnId, "final", "Done"));
        const done = yield* next("turn.completed");
        assert.equal(done.threadId, id);
        assert.deepInclude(done.payload, { state: "completed" });
        emit("turn.completed", { state: "completed" });
      }
      yield* TestClock.adjust("90 seconds");
      delta(reply(deploy, tDeploy.turnId, "working"));
      for (const [id, turn] of [
        [d, tD],
        [e, tE],
      ] as const) {
        delta(reply(id, turn.turnId, "final", "Done"));
        const done = yield* next("turn.completed");
        assert.equal(done.threadId, id);
        assert.deepInclude(done.payload, { state: "completed" });
        emit("turn.completed", { state: "completed" });
      }
      // Deploy chat is still pending and receives its focused turn cleanly.
      delta(reply(deploy, tDeploy.turnId, "final", "Deployed"));
      const deployDone = yield* next("turn.completed");
      assert.equal(deployDone.threadId, deploy);
      assert.deepInclude(deployDone.payload, { state: "completed" });
      const lastInput = fake.sendTurn.mock.calls.at(-1)![0].input!;
      assert.deepEqual(readSharedInput(lastInput).pending, [
        { chatId: deploy, requestId: tDeploy.turnId },
      ]);
    }),
);
it.effect("bounds shared continuations even when each update changes", () =>
  Effect.gen(function* () {
    const { fake, next, a, start, send, delta, emit, reply } = yield* sharedFixture();
    yield* start(a);
    const first = yield* send(a);
    for (let index = 0; index < 5; index++) {
      delta(reply(a, first.turnId, "update", "Checking " + index));
      emit("turn.completed", { state: "completed" });
    }
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "failed" });
    assert.equal(fake.sendTurn.mock.calls.length, 5);
  }),
);
it.effect("retries missing addresses once then ends the request without leaking prose", () =>
  Effect.gen(function* () {
    const { fake, adapter, next, a, start, send, delta, emit } = yield* sharedFixture();
    yield* start(a);
    yield* send(a);
    delta("unroutable");
    emit("turn.completed", { state: "completed" });
    emit("turn.completed", { state: "completed" });
    const failed = yield* next("turn.completed");
    assert.deepInclude(failed.payload, { state: "failed" });
    assert.ok(
      failed.type === "turn.completed" &&
        isTerminalProviderRefusal(failed.payload.errorMessage ?? ""),
    );
    assert.equal(fake.sendTurn.mock.calls.length, 2);
    assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
  }),
);
it.effect(
  "keeps unaddressed sibling chats alive across tool-backed turns before bounding runaway loops",
  () =>
    Effect.gen(function* () {
      const { fake, next, a, b, start, send, delta, emit, reply } =
        yield* sharedFixture(ANTIGRAVITY_DRIVER);
      yield* start(a);
      yield* start(b);
      const turnA = yield* send(a);
      const turnB = yield* send(b);
      // Multiple host turns that execute tools without emitting text for chat A
      // must keep sending missingReplies follow-ups instead of failing A early.
      for (let step = 0; step < 5; step++) {
        emit("item.completed", { itemType: "command_execution", status: "completed" });
        emit("turn.completed", { state: "completed" });
      }
      // Once chat B completes with a final, chat A is still alive and can finish cleanly.
      delta(reply(b, turnB.turnId, "final", "B done"));
      const doneB = yield* next("turn.completed");
      assert.equal(doneB.threadId, b);
      assert.deepInclude(doneB.payload, { state: "completed" });
      emit("turn.completed", { state: "completed" });
      delta(reply(a, turnA.turnId, "final", "A done"));
      const doneA = yield* next("turn.completed");
      assert.equal(doneA.threadId, a);
      assert.deepInclude(doneA.payload, { state: "completed" });
      emit("turn.completed", { state: "completed" });
      // Verify a genuinely broken loop that runs tools 12+ times with zero replies still bounds safely.
      const stuck = yield* send(a);
      for (let step = 0; step <= 12; step++) {
        emit("item.completed", { itemType: "command_execution", status: "completed" });
        emit("turn.completed", { state: "completed" });
      }
      const failed = yield* next("turn.completed");
      assert.equal(failed.threadId, a);
      assert.equal(failed.turnId, stuck.turnId);
      assert.deepInclude(failed.payload, { state: "failed" });
      assert.isAtLeast(fake.sendTurn.mock.calls.length, 15);
    }),
);

it.effect(
  "keeps pasted image names, paths and carried message IDs tied to the originating chat",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped();
      const { adapter, fake, start, a, b } = yield* sharedFixture(ANTIGRAVITY_DRIVER, true, {
        attachmentsDir,
        fileSystem,
        path,
      });
      const image = (id: string) => ({
        id,
        type: "image" as const,
        name: "pasted.png",
        mimeType: "image/png",
        sizeBytes: 3,
      });
      const previous = asMessageId("previous");
      const current = asMessageId("current");
      for (const threadId of [a, b]) {
        yield* start(threadId);
        const attachments = [image(threadId + "-first"), image(threadId + "-second")];
        for (const attachment of attachments)
          yield* fileSystem.writeFile(
            path.join(attachmentsDir, attachment.id + ".png"),
            new Uint8Array([1, 2, 3]),
          );
        const result = yield* adapter.sendTurn({
          threadId,
          messageId: current,
          attachments,
          imageMessageIds: [previous, current],
        });
        const native = fake.sendTurn.mock.calls.at(-1)![0];
        assert.isUndefined(native.attachments);
        assert.notInclude(native.input!, "base64");
        const dir = yield* fileSystem.realPath(attachmentsDir);
        assert.deepEqual(
          readSharedInput(native.input!).images,
          attachments.map((file, index) => ({
            position: index + 1,
            chatId: threadId,
            requestId: result.turnId,
            messageId: index ? current : previous,
            attachmentId: file.id,
            name: file.name,
            mimeType: file.mimeType,
            path: path.join(dir, file.id + ".png"),
          })),
        );
      }
      const failure = yield* Effect.flip(
        adapter.sendTurn({ threadId: a, attachments: [image("missing")] }),
      );
      assert.include(failure.message, "missing or unreadable");
      assert.equal(fake.sendTurn.mock.calls.length, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "non-steerable providers resume on the same conversation only after native completion",
  () =>
    Effect.gen(function* () {
      const { adapter, fake, start, send, a, b, emit, delta, reply } = yield* sharedFixture(
        ProviderDriverKind.make("kimi"),
        false,
      );
      yield* start(a);
      yield* start(b);
      const first = yield* send(a);
      const waiting = yield* Deferred.make<void>();
      const next = yield* adapter.withTurnAdmission!(
        { threadId: b },
        send(b).pipe(Effect.map((turn) => ({ turn }))),
        (status) =>
          status === null ? Effect.void : Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      assert.equal(fake.sendTurn.mock.calls.length, 1);
      delta(reply(a, first.turnId, "final", "done"));
      emit("turn.completed", { state: "completed" });
      assert.equal((yield* Fiber.join(next)).turn.threadId, b);
      assert.equal(fake.startSession.mock.calls.length, 1);
      assert.isUndefined(fake.sendTurn.mock.calls.at(-1)?.[0].liveSteerTarget);
    }),
);

it.effect("bounds shared focus over 1000 queued requests without exposing the backlog", () =>
  Effect.gen(function* () {
    const { adapter, start, send, fake, delta, reply, emit, next } = yield* sharedFixture(
      CODEX_DRIVER,
      true,
      undefined,
      { maxActiveRequests: 3, maxRequestsPerContext: 12 },
    );
    const ids = Array.from({ length: 1000 }, (_, i) => asThreadId("focus-" + i));
    const delivered = yield* Queue.unbounded<{ threadId: ThreadId; turnId: TurnId }>();
    const waitingSet = new Set<ThreadId>();
    let peak = 0;
    for (const threadId of ids) {
      yield* start(threadId);
      yield* adapter.withTurnAdmission!(
        { threadId },
        send(threadId).pipe(
          Effect.tap((turn) =>
            Effect.gen(function* () {
              const running = (yield* adapter.listSessions()).filter((s) => s.activeTurnId);
              peak = Math.max(peak, running.length);
              yield* Queue.offer(delivered, turn);
            }),
          ),
          Effect.map((turn) => ({ turn })),
        ),
        (status) =>
          Effect.sync(() => {
            if (status === null) {
              waitingSet.delete(threadId);
            } else {
              assert.isAtLeast(status.queuePosition, 1);
              assert.isAtLeast(status.queueTotal, status.queuePosition);
              waitingSet.add(threadId);
            }
          }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
    }
    for (const [i, id] of ids.entries()) {
      const turn = yield* Queue.take(delivered);
      assert.equal(turn.threadId, id);
      const final = reply(id, turn.turnId, "final", "done");
      delta(final + final);
      if ((i + 1) % 12 === 0 || i === ids.length - 1)
        emit("turn.completed", { state: "completed" });
      assert.equal((yield* next("turn.completed")).threadId, id);
    }
    assert.equal(peak, 3);
    assert.equal(waitingSet.size, 0);
    assert.equal(fake.sendTurn.mock.calls.length, 1000);
    assert.equal(fake.startSession.mock.calls.length, 84);
    for (const [index, [input]] of fake.sendTurn.mock.calls.entries()) {
      assert.include(input.input, "Request for focus-" + index);
      assert.isBelow(Buffer.byteLength(input.input ?? ""), 4096);
    }
  }),
);

it.effect("admits steering at capacity and drops cancelled waiters before delivery", () =>
  Effect.gen(function* () {
    const { adapter, fake, start, send, delta, reply, next, a, b } = yield* sharedFixture(
      CODEX_DRIVER,
      true,
      undefined,
      { maxActiveRequests: 1 },
    );
    const c = asThreadId("third");
    for (const id of [a, b, c]) yield* start(id);
    const first = yield* send(a);
    const admit = (threadId: ThreadId) =>
      adapter.withTurnAdmission!(
        { threadId },
        send(threadId).pipe(Effect.map((turn) => ({ turn }))),
      );
    const removed = yield* admit(b).pipe(
      Effect.result,
      Effect.forkChild({ startImmediately: true }),
    );
    const queued = yield* admit(c).pipe(Effect.forkChild({ startImmediately: true }));
    assert.equal((yield* admit(a)).turn.turnId, first.turnId);
    yield* adapter.stopSession(b);
    assert.equal((yield* Fiber.join(removed))._tag, "Failure");
    delta(reply(a, first.turnId, "update", "in progress"));
    yield* next("item.completed");
    assert.equal(fake.sendTurn.mock.calls.length, 2);
    delta(reply(a, first.turnId, "final", "done"));
    assert.equal((yield* Fiber.join(queued)).turn.threadId, c);
    assert.equal(fake.sendTurn.mock.calls.length, 3);
  }),
);

it.effect("drains the old native turn before rotating and preserves model selection", () =>
  Effect.gen(function* () {
    const { adapter, start, send, fake, delta, reply, next, emit, a, b } = yield* sharedFixture(
      CODEX_DRIVER,
      true,
      undefined,
      { maxContextBytes: 1 },
    );
    yield* start(a);
    yield* start(b);
    const old = yield* send(a);
    const queued = yield* adapter.withTurnAdmission!(
      { threadId: b },
      send(b).pipe(Effect.map((turn) => ({ turn }))),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    delta(reply(a, old.turnId, "final", "private old result"));
    yield* next("turn.completed");
    assert.equal(fake.startSession.mock.calls.length, 1);
    emit("turn.completed", { state: "completed" });
    yield* Fiber.join(queued);
    assert.equal(fake.startSession.mock.calls.length, 2);
    assert.equal(fake.startSession.mock.calls[1]![0].modelSelection?.model, "example");
    assert.notInclude(fake.sendTurn.mock.calls[1]![0].input ?? "", "private old result");
  }),
);

it.effect(
  "resets the shared context budget after native compaction and immediately admits queued chats on free slots",
  () =>
    Effect.gen(function* () {
      const { adapter, start, send, emit, a, b } = yield* sharedFixture(
        CODEX_DRIVER,
        true,
        undefined,
        { maxActiveRequests: 6, maxContextBytes: 1 },
      );
      yield* start(a);
      yield* start(b);
      yield* send(a);
      const waitReady = yield* Deferred.make<void>();
      const queued = yield* adapter.withTurnAdmission!(
        { threadId: b },
        send(b).pipe(Effect.map((turn) => ({ turn }))),
        (status) =>
          status !== null
            ? Deferred.succeed(waitReady, undefined).pipe(Effect.asVoid)
            : Effect.void,
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(waitReady);

      // Native compaction clears the stale context byte counter and wakes queued work immediately
      // while slot 1/6 is still active.
      emit("thread.state.changed", { state: "compacted" });
      const admittedB = yield* Fiber.join(queued);
      assert.equal(admittedB.turn.threadId, b);
    }),
);

it.effect(
  "keeps admitting into free default slots across large 600KB+ shared prompts without stalling at 2/6",
  () =>
    Effect.gen(function* () {
      const { adapter, start, send, delta, reply, next } = yield* sharedFixture(CODEX_DRIVER, true);
      const big = "x".repeat(160_000);
      const ids = Array.from({ length: 6 }, (_, i) => asThreadId(`large-default-${i}`));
      for (const id of ids) yield* start(id);

      // Push >640KB through the shared host while keeping two long-running chats active.
      for (let i = 0; i < 4; i += 1) {
        const t = yield* adapter.sendTurn({ threadId: ids[i]!, input: big });
        if (i < 2) {
          delta(reply(ids[i]!, t.turnId, "final", "done"));
          yield* next("turn.completed");
        }
      }

      // Slots 3/6 and 4/6 must admit immediately without waiting for slots 1-2 to drain.
      const admitted = yield* adapter.withTurnAdmission!(
        { threadId: ids[4]!, input: "next task" },
        send(ids[4]!).pipe(Effect.map((turn) => ({ turn }))),
      );
      assert.equal(admitted.turn.threadId, ids[4]);
    }),
);

it.effect("clears only active routes on disconnect and reconnects once", () =>
  Effect.gen(function* () {
    const { adapter, fake, start, send, a, b, emit, next } = yield* sharedFixture();
    yield* start(a);
    yield* start(b);
    yield* send(a);
    yield* send(b);
    emit("session.exited", { exitKind: "error" });
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "failed" });
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "failed" });
    // Their history went with the host, so the server reopens both with their own.
    assert.deepEqual(yield* adapter.listSessions(), []);
    yield* start(a);
    yield* start(b);
    yield* send(a);
    yield* send(b);
    assert.equal(fake.startSession.mock.calls.length, 2);
  }),
);

it.effect("defaults shared concurrency to 6 active slots and reports 7th waiter at #1 of 1", () =>
  Effect.gen(function* () {
    const { adapter, start, send, delta, reply, next } = yield* sharedFixture(CODEX_DRIVER, true);
    const ids = Array.from({ length: 7 }, (_, i) => asThreadId(`six-slots-${i}`));
    for (const id of ids) yield* start(id);
    const activeTurns: Array<{ threadId: ThreadId; turnId: TurnId }> = [];
    for (let i = 0; i < 6; i += 1) {
      const turn = yield* adapter.withTurnAdmission!(
        { threadId: ids[i]! },
        send(ids[i]!).pipe(Effect.map((result) => ({ turn: result }))),
      );
      activeTurns.push(turn.turn);
    }
    const seventhStatuses: Array<{
      limit: number;
      queuePosition: number;
      queueTotal: number;
      activeCount: number;
    } | null> = [];
    const seventhWaiting = yield* Deferred.make<void>();
    const seventh = yield* adapter.withTurnAdmission!(
      { threadId: ids[6]! },
      send(ids[6]!).pipe(Effect.map((result) => ({ turn: result }))),
      (status) =>
        Effect.sync(() => {
          seventhStatuses.push(status);
        }).pipe(
          Effect.andThen(
            status !== null
              ? Deferred.succeed(seventhWaiting, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        ),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(seventhWaiting);
    assert.deepInclude(seventhStatuses[0], {
      limit: 6,
      queuePosition: 1,
      queueTotal: 1,
      activeCount: 6,
    });
    delta(reply(activeTurns[0]!.threadId, activeTurns[0]!.turnId, "final", "done"));
    yield* next("turn.completed");
    assert.equal((yield* Fiber.join(seventh)).turn.threadId, ids[6]);
    assert.isNull(seventhStatuses.at(-1));
  }),
);

it.effect(
  "publishes live queue positions, promotes urgent waiters to front, and handles promotion races",
  () =>
    Effect.gen(function* () {
      const { adapter, start, send, delta, reply, next, a, b } = yield* sharedFixture(
        CODEX_DRIVER,
        true,
        undefined,
        { maxActiveRequests: 1 },
      );
      const c = asThreadId("queue-c");
      const d = asThreadId("queue-d");
      const missing = asThreadId("queue-missing");
      for (const id of [a, b, c, d]) yield* start(id);
      const first = yield* send(a);

      const seen = new Map<ThreadId, Array<{ pos: number; total: number } | null>>();
      const waitReady = new Map<ThreadId, Deferred.Deferred<void>>();
      for (const id of [b, c, d]) {
        seen.set(id, []);
        waitReady.set(id, yield* Deferred.make<void>());
      }
      const enqueue = (id: ThreadId) =>
        adapter.withTurnAdmission!(
          { threadId: id },
          send(id).pipe(Effect.map((turn) => ({ turn }))),
          (status) =>
            Effect.sync(() => {
              seen
                .get(id)!
                .push(
                  status === null ? null : { pos: status.queuePosition, total: status.queueTotal },
                );
            }).pipe(
              Effect.andThen(
                status !== null
                  ? Deferred.succeed(waitReady.get(id)!, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
        ).pipe(Effect.forkChild({ startImmediately: true }));

      const fiberB = yield* enqueue(b);
      yield* Deferred.await(waitReady.get(b)!);
      const fiberC = yield* enqueue(c);
      yield* Deferred.await(waitReady.get(c)!);
      const fiberD = yield* enqueue(d);
      yield* Deferred.await(waitReady.get(d)!);

      assert.deepEqual(seen.get(d)!.at(-1), { pos: 3, total: 3 });

      // Race checks: already active and unknown thread.
      assert.deepEqual(yield* adapter.promoteWaitingTurn!(a), {
        promoted: false,
        reason: "already-active",
      });
      assert.deepEqual(yield* adapter.promoteWaitingTurn!(missing), {
        promoted: false,
        reason: "not-waiting",
      });

      // Promote d from #3 to #1; promoting again is a clean already-front no-op.
      assert.deepEqual(yield* adapter.promoteWaitingTurn!(d), {
        promoted: true,
        queuePosition: 1,
        queueTotal: 3,
      });
      assert.deepEqual(yield* adapter.promoteWaitingTurn!(d), {
        promoted: false,
        reason: "already-front",
        queuePosition: 1,
        queueTotal: 3,
      });

      // Cancel b while waiting; remaining order must be [d, c].
      yield* adapter.stopSession(b);
      assert.equal((yield* Fiber.join(fiberB).pipe(Effect.result))._tag, "Failure");

      // Freeing slot A must admit promoted urgent chat D before C.
      delta(reply(a, first.turnId, "final", "done-a"));
      yield* next("turn.completed");
      const admittedD = yield* Fiber.join(fiberD);
      assert.equal(admittedD.turn.threadId, d);
      assert.isNull(seen.get(d)!.at(-1));

      delta(reply(d, admittedD.turn.turnId, "final", "done-d"));
      yield* next("turn.completed");
      const admittedC = yield* Fiber.join(fiberC);
      assert.equal(admittedC.turn.threadId, c);
      assert.isNull(seen.get(c)!.at(-1));
    }),
);

it.effect(
  "parks long-waiting shared tasks to admit waiting chats without dropping the parked chat",
  () =>
    Effect.gen(function* () {
      const { adapter, fake, start, send, delta, reply, emit, next, a, b } = yield* sharedFixture(
        CODEX_DRIVER,
        true,
        undefined,
        { maxActiveRequests: 1, parkWaitingAfterMs: 1_000 },
      );
      yield* start(a);
      yield* start(b);
      const first = yield* send(a);
      delta(reply(a, first.turnId, "waiting"));
      yield* next("session.state.changed");
      // Advance past the quiet waiting threshold so chat A can safely yield its slot.
      yield* TestClock.adjust("2 seconds");

      // Chat B enters admission and immediately triggers parking of chat A, admitting B without interrupting A.
      const admittedB = yield* adapter.withTurnAdmission!(
        { threadId: b },
        send(b).pipe(Effect.map((turn) => ({ turn }))),
      );
      assert.equal(admittedB.turn.threadId, b);

      // Chat B finishes and native turn ends; parked chat A must stay alive (not failed with missingSharedReply).
      delta(reply(b, admittedB.turn.turnId, "final", "done-b"));
      const doneB = yield* next("turn.completed");
      assert.equal(doneB.threadId, b);
      assert.deepInclude(doneB.payload, { state: "completed" });
      emit("turn.completed", { state: "completed" });

      // Chat A is still running and can receive a follow-up / final cleanly.
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.find((s) => s.threadId === a)?.activeTurnId, first.turnId);
      yield* send(a);
      delta(reply(a, first.turnId, "final", "done-a"));
      const doneA = yield* next("turn.completed");
      assert.equal(doneA.threadId, a);
      assert.deepInclude(doneA.payload, { state: "completed" });
      assert.isAtLeast(fake.sendTurn.mock.calls.length, 3);
    }),
);

const encodeSharedTestJson = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

it.effect(
  "parses fenced, pretty-printed, and concatenated shared JSON frames and preserves tool-active progress",
  () =>
    Effect.gen(function* () {
      const { fake, start, send, delta, emit, next, a } = yield* sharedFixture(ANTIGRAVITY_DRIVER);
      yield* start(a);
      const first = yield* send(a);
      // Fenced multi-line pretty JSON + concatenated single-line JSON frames.
      delta(
        "```json\n" +
          `{\n  "chatId": ${encodeSharedTestJson(a)},\n  "requestId": ${encodeSharedTestJson(first.turnId)},\n  "type": "update",\n  "text": "Step 0"\n}` +
          "\n```\n",
      );
      assert.equal((yield* next("content.delta")).threadId, a);

      // 6 consecutive tool-backed turns with updates must NOT hit the 4-turn missingSharedReply cap.
      for (let step = 1; step <= 6; step += 1) {
        emit("item.started", { itemType: "command_execution", status: "inProgress" });
        emit("item.completed", { itemType: "command_execution", status: "completed" });
        delta(
          encodeSharedTestJson({ chatId: a, requestId: first.turnId, type: "working" }) +
            encodeSharedTestJson({
              chatId: a,
              requestId: first.turnId,
              type: "update",
              text: `Tool step ${step}`,
            }) +
            "\n",
        );
        emit("turn.completed", { state: "completed" });
      }
      delta(
        encodeSharedTestJson({
          chatId: a,
          requestId: first.turnId,
          type: "final",
          text: "All tool steps completed cleanly",
        }) + "\n",
      );
      const completed = yield* next("turn.completed");
      assert.equal(completed.threadId, a);
      assert.deepInclude(completed.payload, { state: "completed" });
      assert.isAtLeast(fake.sendTurn.mock.calls.length, 7);
    }),
);

const vibeDeployRouting = makeProviderServiceLayer();

vibeDeployRouting.layer((it) => {
  it.effect("blocks a changed Deploy checkout before adapter start and revokes retries", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const store = yield* VibeStore;
      const scratch = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-provider-"))),
        ),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { force: true, recursive: true })),
      );
      const workspace = NodePath.join(scratch, "workspace");
      const moved = NodePath.join(scratch, "moved");
      const other = NodePath.join(scratch, "other");
      NodeFS.mkdirSync(workspace);
      NodeFS.mkdirSync(other);
      const workflow = NodePath.join(workspace, "deploy.sh");
      NodeFS.writeFileSync(workflow, "# approved deploy workflow");
      const identity = yield* vibeDirectoryIdentity(workspace, () => false);
      assert.isNotNull(identity);
      if (!identity) return;
      const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
      const now = "2026-06-01T12:00:00.000Z";
      const approved = (id: string) => ({
        ...makeInitialReleaseRecord({
          releaseId: VibeReleaseId.make(id),
          projectId: ProjectId.make("deploy-project"),
          workspaceRoot: workspace,
          baseBranch: null,
          releaseVersion: null,
          status: "shipped",
          autoApproved: false,
          itemIds: [],
          itemTitles: [],
          landedCommits: [],
          createdAt: now,
          shippedAt: now,
        }),
        deployStatus: "running" as const,
        deployThreadId: asThreadId(`vibe-deploy:${id}:example`),
        deployExecution: {
          deployQueuePolicy: "every" as const,
          autoDeploySettleMinutes: 0,
          preInstallDrainMinutes: 0,
          identity,
          workflowFiles: ["deploy.sh" as VibeDeployWorkflowFile],
          modelSelection,
          customPrompt: null,
        },
      });
      const first = approved("first-approval");
      yield* store.insertRelease(first);
      const start = (threadId: ThreadId) =>
        provider.startSession(threadId, {
          threadId,
          providerInstanceId: codexInstanceId,
          cwd: workspace,
          runtimeMode: "full-access",
          modelSelection,
        });
      const adapter = vibeDeployRouting.codex;
      adapter.startSession.mockClear();
      adapter.sendTurn.mockClear();

      // The scheduler persisted its approval and dispatch before the checkout was replaced.
      NodeFS.renameSync(workspace, moved);
      NodeFS.symlinkSync(other, workspace);
      const refused = yield* Effect.exit(start(first.deployThreadId));
      assert.isTrue(Exit.isFailure(refused) && isProviderRequestValidationFailure(refused.cause));
      assert.lengthOf(adapter.startSession.mock.calls, 0);
      NodeFS.unlinkSync(workspace);
      NodeFS.renameSync(moved, workspace);
      yield* store.saveRelease(first); // a stale scheduler write cannot restore the approval
      const revoked = Option.getOrThrow(yield* store.getRelease(first.releaseId));
      assert.isNull(revoked.deployExecution);
      assert.include(revoked.deployError ?? "", "changed identity");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(start(first.deployThreadId))));
      assert.lengthOf(adapter.startSession.mock.calls, 0);

      // Approved in the older saved format, before a restart gave the disk a new device number.
      const second = approved("second-approval");
      const { dev, ino } = NodeFS.lstatSync(workspace, { bigint: true });
      const beforeRestart = `${dev + 2n}:${ino}:`;
      yield* store.insertRelease({
        ...second,
        deployExecution: { ...second.deployExecution, identity: beforeRestart },
      });
      yield* start(second.deployThreadId);
      assert.strictEqual(adapter.startSession.mock.calls[0]?.[0].cwd, workspace);
      const kept = Option.getOrThrow(yield* store.getRelease(second.releaseId));
      assert.strictEqual(kept.deployExecution?.identity, beforeRestart);
      NodeFS.unlinkSync(workflow);
      const external = NodePath.join(other, "deploy.sh");
      NodeFS.writeFileSync(external, "# outside approval");
      NodeFS.symlinkSync(external, workflow);
      const refusedTurn = yield* Effect.exit(
        provider.sendTurn({
          threadId: second.deployThreadId,
          input: "Run the approved workflow",
          interactionMode: "agent",
          modelSelection,
        }),
      );
      assert.isTrue(
        Exit.isFailure(refusedTurn) && isProviderRequestValidationFailure(refusedTurn.cause),
      );
      assert.lengthOf(adapter.sendTurn.mock.calls, 0);
      assert.isNull(Option.getOrThrow(yield* store.getRelease(second.releaseId)).deployExecution);
    }),
  );

  it.effect("refuses every turn for a deploy that is not running and names the ways out", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const store = yield* VibeStore;
      const adapter = vibeDeployRouting.codex;
      adapter.startSession.mockClear();
      const now = "2026-06-01T12:00:00.000Z";
      const refusal = Effect.fn("test.refusal")(function* (
        deployStatus: "failed" | "queued" | "succeeded" | null,
      ) {
        const id = `gate-${deployStatus ?? "none"}`;
        const threadId = asThreadId(`vibe-deploy:${id}:example`);
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make(id),
            projectId: ProjectId.make("deploy-project"),
            workspaceRoot: "/Users/me/acme",
            baseBranch: null,
            releaseVersion: null,
            status: "shipped",
            autoApproved: false,
            itemIds: [],
            itemTitles: [],
            landedCommits: [],
            createdAt: now,
            shippedAt: now,
          }),
          deployStatus,
          deployThreadId: threadId,
        });
        const error = yield* Effect.flip(
          provider.startSession(threadId, {
            threadId,
            providerInstanceId: codexInstanceId,
            cwd: "/Users/me/acme",
            runtimeMode: "full-access",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          }),
        );
        return error.message;
      });
      const failed = yield* refusal("failed");
      assert.include(failed, "If the release is live, use Mark as deployed in Merge → Deploy.");
      assert.include(failed, "If it isn't, use Retry Deploy.");
      for (const status of ["queued", "succeeded", null] as const) {
        const message = yield* refusal(status);
        assert.include(message, "requires approval before starting another provider turn");
        assert.notInclude(message, "Mark as deployed");
      }
      assert.lengthOf(adapter.startSession.mock.calls, 0);
    }),
  );
});

it.effect("ProviderServiceLive catches stopAll failures during shutdown", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    codex.stopAll.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: String(CODEX_DRIVER),
          method: "stopAll",
          detail: "simulated stopAll failure",
        }),
      ),
    );
    const registry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
    });
    const providerAdapterLayer = Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistry,
      registry,
    );
    const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = Layer.mergeAll(
      makeProviderServiceLive().pipe(
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provideMerge(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      ),
      directoryLayer,
      runtimeRepositoryLayer,
      NodeServices.layer,
    );
    const scope = yield* Scope.make();
    const runtimeServices = yield* Layer.build(providerLayer).pipe(Scope.provide(scope));

    yield* ProviderService.ProviderService.pipe(Effect.provide(runtimeServices));
    const closeExit = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);

    assert.equal(Exit.isSuccess(closeExit), true);
    assert.equal(codex.stopAll.mock.calls.length, 1);
  }),
);

it.effect("ProviderServiceLive rejects new sessions for disabled providers", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
    const registryBase = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
      [CLAUDE_AGENT_DRIVER]: claude.adapter,
    });
    const registry: ProviderAdapterRegistry.ProviderAdapterRegistry["Service"] = {
      ...registryBase,
      getInstanceInfo: (instanceId) =>
        instanceId === claudeAgentInstanceId
          ? Effect.succeed({
              instanceId,
              driverKind: CLAUDE_AGENT_DRIVER,
              displayName: undefined,
              enabled: false,
              continuationIdentity: {
                driverKind: CLAUDE_AGENT_DRIVER,
                continuationKey: "claudeAgent:instance:claudeAgent",
              },
            })
          : registryBase.getInstanceInfo(instanceId),
    };
    const providerAdapterLayer = Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistry,
      registry,
    );
    const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerAdapterLayer),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
    );

    const failure = yield* Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        return yield* provider.startSession(asThreadId("thread-disabled"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-disabled"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer)),
    );

    assert.instanceOf(failure, ProviderValidationError);
    assert.include(failure.issue, "Provider instance 'claudeAgent' is disabled");
    assert.equal(claude.startSession.mock.calls.length, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive allows enabled custom instances when legacy driver is disabled",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const driverKind = CODEX_DRIVER;
      const codex = makeFakeCodexAdapter();
      const unsupported = () =>
        new ProviderUnsupportedError({
          provider: driverKind,
        });
      const registry: ProviderAdapterRegistry.ProviderAdapterRegistry["Service"] = {
        getByInstance: (requestedInstanceId) =>
          requestedInstanceId === instanceId
            ? Effect.succeed(codex.adapter)
            : Effect.fail(unsupported()),
        getInstanceInfo: (requestedInstanceId) =>
          requestedInstanceId === instanceId
            ? Effect.succeed({
                instanceId,
                driverKind,
                displayName: "Codex Personal",
                enabled: true,
                continuationIdentity: {
                  driverKind,
                  continuationKey: "codex:/Users/example/.codex",
                },
              })
            : Effect.fail(unsupported()),
        listInstances: () => Effect.succeed([instanceId]),
        listProviders: () => Effect.succeed([driverKind] as const),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
          PubSub.subscribe(pubsub),
        ),
      };
      const providerAdapterLayer = Layer.succeed(
        ProviderAdapterRegistry.ProviderAdapterRegistry,
        registry,
      );
      const serverSettingsLayer = ServerSettings.ServerSettingsService.layerTest({
        providers: {
          codex: {
            enabled: false,
          },
        },
      });
      const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(serverSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      );

      const session = yield* Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        return yield* provider.startSession(asThreadId("thread-enabled-custom"), {
          provider: driverKind,
          providerInstanceId: instanceId,
          threadId: asThreadId("thread-enabled-custom"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer));

      assert.equal(session.providerInstanceId, instanceId);
      assert.equal(codex.startSession.mock.calls.length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive rejects new sessions for disabled custom instances", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex_personal");
    const driverKind = ProviderDriverKind.make("codex");
    const codex = makeFakeCodexAdapter();
    const unsupported = () =>
      new ProviderUnsupportedError({
        provider: ProviderDriverKind.make("codex"),
      });
    const registry: ProviderAdapterRegistry.ProviderAdapterRegistry["Service"] = {
      getByInstance: (requestedInstanceId) =>
        requestedInstanceId === instanceId
          ? Effect.succeed(codex.adapter)
          : Effect.fail(unsupported()),
      getInstanceInfo: (requestedInstanceId) =>
        requestedInstanceId === instanceId
          ? Effect.succeed({
              instanceId,
              driverKind,
              displayName: "Codex Personal",
              enabled: false,
              continuationIdentity: {
                driverKind,
                continuationKey: "codex:/Users/example/.codex",
              },
            })
          : Effect.fail(unsupported()),
      listInstances: () => Effect.succeed([instanceId]),
      listProviders: () => Effect.succeed([CODEX_DRIVER] as const),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
        PubSub.subscribe(pubsub),
      ),
    };
    const providerAdapterLayer = Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistry,
      registry,
    );
    const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerAdapterLayer),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
    );

    const failure = yield* Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        return yield* provider.startSession(asThreadId("thread-disabled-instance"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          threadId: asThreadId("thread-disabled-instance"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer)),
    );

    assert.instanceOf(failure, ProviderValidationError);
    assert.include(failure.issue, "Provider instance 'codex_personal' is disabled");
    assert.equal(codex.startSession.mock.calls.length, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const routing = makeProviderServiceLayer();

it.effect("ProviderServiceLive writes canonical events to the emitting thread segment", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const canonicalEvents: ProviderRuntimeEvent[] = [];
    const canonicalThreadIds: Array<string | null> = [];
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive({
      canonicalEventLogger: {
        filePath: "memory://provider-canonical-events",
        write: (event, threadId) => {
          canonicalEvents.push(event as ProviderRuntimeEvent);
          canonicalThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    }).pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
    );

    yield* Effect.gen(function* () {
      yield* ProviderService.ProviderService;
      yield* advanceTestClock(10);
      codex.emit({
        eventId: asEventId("evt-canonical-thread-segment"),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-canonical-thread-segment"),
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "turn.completed",
        payload: {
          state: "completed",
        },
      });
      yield* advanceTestClock(20);
    }).pipe(Effect.provide(providerLayer));

    assert.equal(canonicalEvents.length, 1);
    assert.equal(canonicalEvents[0]?.threadId, "thread-canonical-thread-segment");
    assert.deepEqual(canonicalThreadIds, ["thread-canonical-thread-segment"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stored transcript repair preserves stopped bindings and rejects changed owners", () =>
  Effect.gen(function* () {
    const muse = makeFakeCodexAdapter(ProviderDriverKind.make("muse"));
    const replayStoredTranscript = vi.fn(() => Effect.succeed(2));
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("muse")]: { ...muse.adapter, replayStoredTranscript },
    });
    const runtimeLayer = ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistenceMemory));
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeLayer));
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("stopped-stored-repair");
      const instanceId = ProviderInstanceId.make("muse");
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("muse"),
        providerInstanceId: instanceId,
        status: "stopped",
        resumeCursor: { sessionId: "saved-native", viewCursor: "past-final" },
        runtimePayload: { activeTurnId: null, userStopped: true },
      });
      const before = yield* directory.getBinding(threadId);
      assert.equal(
        yield* provider.replayStoredTranscript!({ threadId, providerInstanceId: instanceId }),
        2,
      );
      assert.deepEqual(replayStoredTranscript.mock.calls, [
        [{ threadId, sessionId: "saved-native" }],
      ]);
      assert.deepEqual(yield* directory.getBinding(threadId), before);
      assert.equal(
        yield* provider.replayStoredTranscript!({
          threadId,
          providerInstanceId: ProviderInstanceId.make("changed-owner"),
        }),
        0,
      );
      assert.equal(replayStoredTranscript.mock.calls.length, 1);
      assert.equal(muse.startSession.mock.calls.length, 0);
      assert.equal(muse.sendTurn.mock.calls.length, 0);
      assert.equal(muse.interruptTurn.mock.calls.length, 0);
      assert.deepEqual(yield* provider.listSessions(), []);
    }).pipe(Effect.provide(Layer.mergeAll(providerLayer, directoryLayer)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive keeps persisted resumable sessions on startup", () =>
  Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-service-"));
    const dbPath = NodePath.join(tempDir, "orchestration.sqlite");

    const codex = makeFakeCodexAdapter();
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });

    const persistenceLayer = makeSqlitePersistenceLive(dbPath);
    const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
      Layer.provide(persistenceLayer),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

    yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      yield* directory.upsert({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: ThreadId.make("thread-stale"),
      });
    }).pipe(Effect.provide(directoryLayer));

    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
    );

    yield* ProviderService.ProviderService.pipe(Effect.provide(providerLayer));

    const persistedProvider = yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      return yield* directory.getProvider(asThreadId("thread-stale"));
    }).pipe(Effect.provide(directoryLayer));
    assert.equal(persistedProvider, "codex");

    const runtime = yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      return yield* repository.getByThreadId({
        threadId: asThreadId("thread-stale"),
      });
    }).pipe(Effect.provide(runtimeRepositoryLayer));
    assert.equal(Option.isSome(runtime), true);

    const legacyTableRows = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name = 'provider_sessions'
      `;
    }).pipe(Effect.provide(persistenceLayer));
    assert.equal(legacyTableRows.length, 0);

    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive restores rollback routing after restart using persisted thread mapping",
  () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-provider-service-restart-"),
      );
      const dbPath = NodePath.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstCodex = makeFakeCodexAdapter();
      const firstRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: firstCodex.adapter,
      });

      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(
          Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, firstRegistry),
        ),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      );
      const updatedResumeCursor = {
        threadId: asThreadId("thread-1"),
        resume: "resume-session-1",
        resumeSessionAt: "assistant-message-1",
        turnCount: 1,
      };

      const startedSession = yield* Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const threadId = asThreadId("thread-1");
        const session = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          threadId,
        });
        firstCodex.updateSession(threadId, (existing) => ({
          ...existing,
          status: "ready",
          resumeCursor: updatedResumeCursor,
          updatedAt: "2026-01-01T00:00:01.000Z",
        }));
        return session;
      }).pipe(Effect.provide(firstProviderLayer));

      const persistedAfterStopAll = yield* Effect.gen(function* () {
        const repository = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
        return yield* repository.getByThreadId({
          threadId: startedSession.threadId,
        });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persistedAfterStopAll), true);
      if (Option.isSome(persistedAfterStopAll)) {
        assert.equal(persistedAfterStopAll.value.status, "stopped");
        assert.deepEqual(persistedAfterStopAll.value.resumeCursor, updatedResumeCursor);
      }

      const secondCodex = makeFakeCodexAdapter();
      const secondRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: secondCodex.adapter,
      });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(
          Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, secondRegistry),
        ),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      );

      secondCodex.startSession.mockClear();
      secondCodex.rollbackThread.mockClear();

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        yield* provider.rollbackConversation({
          threadId: startedSession.threadId,
          numTurns: 1,
        });
      }).pipe(Effect.provide(secondProviderLayer));

      assert.equal(secondCodex.startSession.mock.calls.length, 1);
      const resumedStartInput = secondCodex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, updatedResumeCursor);
        assert.equal(startPayload.threadId, startedSession.threadId);
      }
      assert.equal(secondCodex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = secondCodex.rollbackThread.mock.calls[0];
      assert.equal(typeof rollbackCall?.[0], "string");
      assert.equal(rollbackCall?.[1], 1);

      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

{
  let waiting: string | undefined;
  const restarted = makeProviderServiceLayer({
    taskNotices: {
      notice: () =>
        Effect.sync(() =>
          waiting === undefined
            ? undefined
            : {
                text: waiting,
                acknowledge: Effect.sync(() => {
                  waiting = undefined;
                }),
              },
        ),
    },
  });
  restarted.layer("Background tasks after a restart", (it) => {
    it.effect("tells the agent with its next message, once the provider has taken it", () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const threadId = asThreadId("thread-restarted-tasks");
        yield* provider.startSession(threadId, {
          threadId,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
        });
        waiting = "A task is still running as process 4321.";
        const send = restarted.codex.sendTurn;
        send.mockImplementationOnce(() =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: CODEX_DRIVER,
              method: "turn/start",
              detail: "offline",
            }),
          ),
        );
        yield* Effect.flip(provider.sendTurn({ threadId, input: "Go on." }));
        yield* provider.sendTurn({ threadId, input: "Go on." });
        yield* provider.sendTurn({ threadId, input: "And then?" });
        const inputs = send.mock.calls.map(([sent]) => sent.input ?? "");
        assert.deepEqual(
          inputs.map((input) => input.includes("process 4321")),
          [true, true, false],
        );
        assert.include(inputs[1], "Go on.");
      }),
    );
  });
}

const resumedJobs = makeProviderServiceLayer();
resumedJobs.layer("Vibe resumed dispatch", (it) => {
  it.effect("waits through repeat dispatches and requests one rerun after the old job exits", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = asThreadId("vibe-item:checks");
      const cwd = NodePath.resolve("fixture");
      const token = "5".repeat(32);
      yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
     VALUES('p','running',2,'A',4,'now','now')`;
      yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worker_thread_id,worktree_path,review_round_limit,created_at,updated_at)
     VALUES('checks','p','Example','','working',1,${threadId},${cwd},4,'now','now')`;
      yield* sql`INSERT INTO vibe_process_sessions(token,epoch,thread_id,item_id,worktree,started)
     VALUES(${token},'prior',${threadId},'checks',${cwd},1)`;
      const reviewerToken = "6".repeat(32);
      yield* sql`INSERT INTO vibe_process_sessions(token,epoch,thread_id,item_id,worktree,started,notice,settled)
        VALUES(${reviewerToken},'prior','vibe-review:checks:1','checks',${cwd},1,'Reviewer session interrupted.',1)`;
      const launch = vi.fn();
      launch();
      let alive = true;
      const inspect = vi
        .spyOn(processHost, "inspect")
        .mockImplementation(
          async () =>
            new Map([
              [
                token,
                alive ? [{ pid: 120, group: 120, started: "100", executable: "runner" }] : [],
              ],
            ]),
        );
      const send = resumedJobs.codex.sendTurn;
      const normal = send.getMockImplementation();
      assert.isDefined(normal);
      send.mockImplementation((input, options) => {
        if (input.input?.includes("Rerun interrupted checks")) launch();
        return normal(input, options);
      });
      try {
        yield* provider.startSession(threadId, {
          threadId,
          cwd,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
        });
        const resume = () => provider.sendTurn({ threadId, input: "Continue the check." });
        yield* resume();
        yield* resume();
        assert.include(send.mock.calls.at(-1)?.[0].input, "Wait for survivors");
        assert.equal(launch.mock.calls.length, 1);
        alive = false;
        yield* resume();
        assert.equal(launch.mock.calls.length, 2);
        yield* resume();
        assert.equal(launch.mock.calls.length, 2);
        for (const [sent] of send.mock.calls) {
          assert.notInclude(sent.input ?? "", "Reviewer session interrupted.");
        }
        const [receipt] = yield* sql<{ delivered: number }>`
          SELECT delivered FROM vibe_process_sessions WHERE token=${reviewerToken}`;
        assert.equal(receipt?.delivered, 0);
        assert.equal((yield* sql`SELECT note_id FROM vibe_item_notes`).length, 1);
      } finally {
        inspect.mockRestore();
        send.mockImplementation(normal);
      }
    }),
  );
});

const mcpRouting = makeProviderServiceLayer();
mcpRouting.layer("ProviderServiceLive common MCP dispatch", (it) => {
  it.effect(
    "allows any reviewer provider with requested full-access runtimeMode and attaches the reviewer policy",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const threadId = asThreadId("vibe-review:item:1");
        const sql = yield* SqlClient.SqlClient;
        const root = NodePath.resolve("fixture");
        yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
          VALUES('p','running',2,'A',4,'now','now')`;
        yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worktree_path,active_review_id,review_round_limit,created_at,updated_at)
          VALUES('item','p','Example','','reviewing',1,${root},'r',4,'now','now')`;
        yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
          VALUES('r','item',1,${threadId},'running','A','[]','prompt','now')`;
        yield* sql`INSERT INTO vibe_process_sessions(token,epoch,thread_id,item_id,worktree,started,notice,settled)
          VALUES('0123456789abcdef0123456789abcdef','previous',${threadId},'item',${root},1,'Reviewer session interrupted.',1)`;
        const start = (name: string) =>
          provider.startSession(threadId, {
            threadId,
            providerInstanceId: ProviderInstanceId.make(name),
            runtimeMode: "full-access",
          });
        const cursorSession = yield* start("cursor");
        assert.equal(cursorSession.runtimeMode, "full-access");
        const session = yield* start("codex");
        assert.equal(session.runtimeMode, "full-access");
        for (const input of ["Access denied. Review the logs.", "Stop desktop use.", "Resume."]) {
          yield* provider.sendTurn({ threadId, input });
          const sent = mcpRouting.codex.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.equal(
            sent.includes("Reviewer session interrupted."),
            input === "Access denied. Review the logs.",
          );
          assert.include(sent, "Never control the desktop");
          assert.include(sent, "disposable review worktree");
        }
      }),
  );
  for (const [providerName, adapter] of [
    ["codex", mcpRouting.codex],
    ["claudeAgent", mcpRouting.claude],
    ["cursor", mcpRouting.cursor],
  ] as const) {
    it.effect(`includes host MCP access at the common ${providerName} dispatch boundary`, () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const threadId = asThreadId(`mcp-common-${providerName}`);
        const instanceId = ProviderInstanceId.make(providerName);
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make(providerName),
          providerInstanceId: instanceId,
          threadId,
          cwd: "/tmp/mcp-common",
          runtimeMode: "full-access",
        });
        McpProviderSession.setMcpProviderSession({
          environmentId: EnvironmentId.make("test"),
          threadId,
          providerInstanceId: instanceId,
          providerSessionId: `test-${providerName}`,
          endpoint: "http://127.0.0.1:1/mcp",
          authorizationHeader: "Bearer private",
          shellBridgeInstructions: "[Solla host tools] test-client [/Solla host tools]",
        });
        try {
          yield* provider.sendTurn({ threadId, input: "read earlier history" });
          const sent = adapter.sendTurn.mock.calls.at(-1)?.[0].input;
          if (adapter.adapter.capabilities.nativeHostTools === true) {
            assert.equal(sent, "read earlier history");
          } else {
            assert.include(sent, "test-client");
          }
          assert.notInclude(sent, "Bearer private");
          yield* provider.sendTurn({ threadId, input: "/compact preserve details" });
          assert.equal(adapter.sendTurn.mock.calls.at(-1)?.[0].input, "/compact preserve details");
        } finally {
          McpProviderSession.clearMcpProviderSession(threadId);
        }
      }),
    );
  }

  it.effect(
    "sends the Agent-mode rules with the continue message where the session lacks them",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const threadId = asThreadId("agent-continue-rules");
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("cursor"),
          providerInstanceId: ProviderInstanceId.make("cursor"),
          threadId,
          cwd: "/tmp/agent-continue-rules",
          runtimeMode: "full-access",
        });
        yield* provider.sendTurn({ threadId, input: AGENT_CONTINUE_PROMPT });
        assert.include(
          mcpRouting.cursor.sendTurn.mock.calls.at(-1)?.[0].input,
          AGENT_CONTINUE_PROMPT_WITH_RULES,
        );
      }),
  );

  it.effect("never sends the shell client to providers with native tools", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("mcp-native-never");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        threadId,
        cwd: "/tmp/mcp-native-never",
        runtimeMode: "full-access",
      });
      const issueCredential = (client: string) =>
        McpProviderSession.setMcpProviderSession({
          environmentId: EnvironmentId.make("test"),
          threadId,
          providerInstanceId: instanceId,
          providerSessionId: `test-claude-${client}`,
          endpoint: "http://127.0.0.1:1/mcp",
          authorizationHeader: "Bearer private",
          shellBridgeInstructions: `[Solla host tools] ${client} [/Solla host tools]`,
        });
      const lastInput = () => mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input;
      issueCredential("first-client");
      try {
        yield* provider.sendTurn({ threadId, input: "first message" });
        assert.equal(lastInput(), "first message");
        // Sessions are reaped after idle time and replaced with a new
        // credential; that used to resend the client on almost every turn.
        issueCredential("second-client");
        yield* provider.sendTurn({ threadId, input: "second message" });
        assert.equal(lastInput(), "second message");
      } finally {
        McpProviderSession.clearMcpProviderSession(threadId);
      }
    }),
  );

  it.effect(
    "introduces each new non-native provider once per fresh session and remembers across turns and resumes",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
        const threadId = asThreadId("mcp-provider-intro-switch");
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const antigravityInstanceId = ProviderInstanceId.make("antigravity");
        const cursorInstanceId = ProviderInstanceId.make("cursor");

        const setBridgeFor = (instanceId: ProviderInstanceId, tag: string) =>
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("test"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: `session-${tag}`,
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer private",
            shellBridgeInstructions: `[Solla host tools] ${tag} [/Solla host tools]`,
          });

        try {
          // Thread starts on a native-tools provider (Claude): user prompt stays clean.
          yield* provider.startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeInstanceId,
            threadId,
            cwd: "/tmp/mcp-intro",
            runtimeMode: "full-access",
          });
          setBridgeFor(claudeInstanceId, "claude-1");
          yield* provider.sendTurn({ threadId, input: "start on claude" });
          assert.equal(mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input, "start on claude");

          // Switching to an unintroduced non-native provider (Antigravity) sends
          // Solla's initialization message once, naming tools and schema inspection.
          yield* provider.startSession(threadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: antigravityInstanceId,
            threadId,
            cwd: "/tmp/mcp-intro",
            runtimeMode: "full-access",
          });
          setBridgeFor(antigravityInstanceId, "agy-1");
          yield* provider.sendTurn({ threadId, input: "create an artifact" });
          const agyTurn1 = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(agyTurn1, "<solla_initialization>");
          assert.include(agyTurn1, "describe <tool_name>");
          assert.include(agyTurn1, SOLLA_MCP_SERVER_INSTRUCTIONS);
          assert.include(agyTurn1, "[Solla host tools] agy-1 [/Solla host tools]");

          const bindingAfterAgy1 = Option.getOrThrow(yield* directory.getBinding(threadId));
          assert.deepEqual(
            (bindingAfterAgy1.runtimePayload as { sollaIntroducedProviders?: unknown })
              .sollaIntroducedProviders,
            ["antigravity"],
          );

          // Second turn on the same provider does not repeat the initialization block.
          yield* provider.sendTurn({ threadId, input: "second turn on agy" });
          const agyTurn2 = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.notInclude(agyTurn2, "<solla_initialization>");
          assert.include(agyTurn2, "[Solla host tools] agy-1 [/Solla host tools]");

          // Resuming the same provider session after a restart keeps the remembered state.
          yield* mcpRouting.antigravity.adapter.stopSession(threadId);
          yield* provider.startSession(threadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: antigravityInstanceId,
            threadId,
            cwd: "/tmp/mcp-intro",
            runtimeMode: "full-access",
          });
          setBridgeFor(antigravityInstanceId, "agy-resumed");
          yield* provider.sendTurn({ threadId, input: "after resume on agy" });
          const agyTurn3 = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.notInclude(agyTurn3, "<solla_initialization>");
          assert.include(agyTurn3, "[Solla host tools] agy-resumed [/Solla host tools]");

          // When Solla's standing system prompt changes (recorded fingerprint no longer matches),
          // the updated instructions are sent once with the memory / no-AGENTS.md reminder, then skipped again.
          const currentBinding = Option.getOrThrow(yield* directory.getBinding(threadId));
          yield* directory.upsert({
            threadId,
            provider: currentBinding.provider,
            providerInstanceId: antigravityInstanceId,
            ...(currentBinding.runtimeMode !== undefined
              ? { runtimeMode: currentBinding.runtimeMode }
              : {}),
            ...(currentBinding.status !== undefined ? { status: currentBinding.status } : {}),
            ...(currentBinding.resumeCursor !== undefined
              ? { resumeCursor: currentBinding.resumeCursor }
              : {}),
            runtimePayload: {
              ...(currentBinding.runtimePayload &&
              typeof currentBinding.runtimePayload === "object" &&
              !Array.isArray(currentBinding.runtimePayload)
                ? currentBinding.runtimePayload
                : {}),
              sollaInstructionHashesByProvider: {
                antigravity: "stale-prompt-hash",
              },
            },
          });
          yield* provider.sendTurn({ threadId, input: "turn after system prompt change" });
          const agyUpdatedTurn = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(agyUpdatedTurn, "<solla_initialization>");
          assert.include(agyUpdatedTurn, "standing instructions updated");
          assert.include(agyUpdatedTurn, "AGENTS.md");
          assert.include(agyUpdatedTurn, SOLLA_MCP_SERVER_INSTRUCTIONS);

          yield* provider.sendTurn({ threadId, input: "turn after update settled" });
          const agyAfterUpdatedTurn =
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.notInclude(agyAfterUpdatedTurn, "<solla_initialization>");

          // Switching to another provider (Cursor) introduces Cursor once.
          yield* provider.startSession(threadId, {
            provider: CURSOR_DRIVER,
            providerInstanceId: cursorInstanceId,
            threadId,
            cwd: "/tmp/mcp-intro",
            runtimeMode: "full-access",
          });
          setBridgeFor(cursorInstanceId, "cursor-1");
          yield* provider.sendTurn({ threadId, input: "first turn on cursor" });
          const cursorTurn1 = mcpRouting.cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(cursorTurn1, "<solla_initialization>");
          assert.include(cursorTurn1, "thread_artifact");
          yield* provider.sendTurn({ threadId, input: "second turn on cursor" });
          assert.notInclude(
            mcpRouting.cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          // Switching back to Antigravity starts a fresh unresumed session, so it is
          // introduced again for that new conversation context.
          yield* provider.startSession(threadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: antigravityInstanceId,
            threadId,
            cwd: "/tmp/mcp-intro",
            runtimeMode: "full-access",
          });
          setBridgeFor(antigravityInstanceId, "agy-fresh");
          yield* provider.sendTurn({ threadId, input: "back to fresh agy" });
          assert.include(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );
          yield* provider.sendTurn({ threadId, input: "second turn after return" });
          assert.notInclude(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );
        } finally {
          McpProviderSession.clearMcpProviderSession(threadId);
        }
      }),
  );

  it.effect(
    "does not consume Solla initialization on slash commands or failed turns, and re-introduces after fresh fallback",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const threadId = asThreadId("mcp-provider-intro-retry");
        const instanceId = ProviderInstanceId.make("antigravity");

        yield* provider.startSession(threadId, {
          provider: ANTIGRAVITY_DRIVER,
          providerInstanceId: instanceId,
          threadId,
          cwd: "/tmp/mcp-intro-retry",
          runtimeMode: "full-access",
        });
        McpProviderSession.setMcpProviderSession({
          environmentId: EnvironmentId.make("test"),
          threadId,
          providerInstanceId: instanceId,
          providerSessionId: "session-agy-retry",
          endpoint: "http://127.0.0.1:1/mcp",
          authorizationHeader: "Bearer private",
          shellBridgeInstructions: "[Solla host tools] retry-client [/Solla host tools]",
        });
        try {
          // A standalone slash command goes through untouched and does not mark introduced.
          yield* provider.sendTurn({ threadId, input: "/compact" });
          assert.equal(mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input, "/compact");

          // A failed turn does not mark the provider as introduced either.
          mcpRouting.antigravity.sendTurn.mockImplementationOnce(() =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "antigravity",
                method: "session/prompt",
                detail: "transient failure",
              }),
            ),
          );
          const failed = yield* Effect.exit(
            provider.sendTurn({ threadId, input: "first real prompt" }),
          );
          assert.equal(Exit.isFailure(failed), true);

          // The retry still receives Solla's initialization message.
          yield* provider.sendTurn({ threadId, input: "first real prompt" });
          assert.include(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          // An explicit fresh session (`resumeCursor: null`) re-introduces the provider.
          yield* provider.startSession(threadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: instanceId,
            threadId,
            cwd: "/tmp/mcp-intro-retry",
            resumeCursor: null,
            runtimeMode: "full-access",
          });
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("test"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: "session-agy-fresh",
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer private",
            shellBridgeInstructions: "[Solla host tools] fresh-client [/Solla host tools]",
          });
          yield* provider.sendTurn({
            threadId,
            input: "after context reset",
            messageId: asMessageId("msg-reset-1"),
            contextRecovery: (yield* provider.listSessions()).find((s) => s.threadId === threadId)
              ?.pendingContextRecovery,
          });
          assert.include(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );
        } finally {
          McpProviderSession.clearMcpProviderSession(threadId);
        }
      }),
  );

  it.effect(
    "deduplicates browser control policy when side-chat context already includes it and carries orchestrator instructions on orchestrator threads",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const sideThreadId = asThreadId("mcp-provider-intro-side-chat");
        const orchestratorThreadId = ThreadId.make(ORCHESTRATOR_THREAD_ID);
        const instanceId = ProviderInstanceId.make("antigravity");

        try {
          yield* provider.startSession(sideThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: instanceId,
            threadId: sideThreadId,
            cwd: "/tmp/mcp-intro-side",
            runtimeMode: "full-access",
          });
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("test"),
            threadId: sideThreadId,
            providerInstanceId: instanceId,
            providerSessionId: "session-side",
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer private",
            shellBridgeInstructions: "[Solla host tools] side-client [/Solla host tools]",
          });
          yield* provider.sendTurn({
            threadId: sideThreadId,
            input: "inspect the dashboard",
            isSideChat: true,
          });
          const sideSent = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(sideSent, "<solla_side_chat_context>");
          assert.include(sideSent, "<solla_initialization>");
          assert.include(sideSent, "thread_artifact");
          // Browser policy appears once (in side-chat context), not duplicated in initialization.
          assert.equal(sideSent.split(T3_BROWSER_CONTROL_POLICY).length - 1, 1);

          yield* provider.startSession(orchestratorThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: instanceId,
            threadId: orchestratorThreadId,
            cwd: "/tmp/mcp-intro-orch",
            runtimeMode: "full-access",
          });
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("test"),
            threadId: orchestratorThreadId,
            providerInstanceId: instanceId,
            providerSessionId: "session-orch",
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer private",
            shellBridgeInstructions: "[Solla host tools] orch-client [/Solla host tools]",
          });
          yield* provider.sendTurn({
            threadId: orchestratorThreadId,
            input: "check all computers",
          });
          const orchSent = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(orchSent, "<solla_initialization>");
          assert.include(orchSent, "this computer's orchestrator");
          assert.include(orchSent, T3_BROWSER_CONTROL_POLICY);
        } finally {
          McpProviderSession.clearMcpProviderSession(sideThreadId);
          McpProviderSession.clearMcpProviderSession(orchestratorThreadId);
        }
      }),
  );

  it.effect(
    "clears stale Solla introductions across cross-instance resets, recovery fresh fallbacks, and adapter-internal session ID changes",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
        const agyId = ProviderInstanceId.make("antigravity");
        const cursorId = ProviderInstanceId.make("cursor");

        // Case 1: Cross-instance continuation A1 -> A2 -> fresh session on A2 -> switch back to A1
        // before A2 takes a turn must not leave a stale A1 entry suppressing initialization.
        const crossThreadId = asThreadId("mcp-provider-intro-cross-instance");
        const setBridge = (threadId: ThreadId, instanceId: ProviderInstanceId, tag: string) =>
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("test"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: `session-${tag}`,
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer private",
            shellBridgeInstructions: `[Solla host tools] ${tag} [/Solla host tools]`,
          });

        try {
          yield* provider.startSession(crossThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: agyId,
            threadId: crossThreadId,
            cwd: "/tmp/mcp-cross",
            runtimeMode: "full-access",
          });
          setBridge(crossThreadId, agyId, "cross-agy-1");
          yield* provider.sendTurn({ threadId: crossThreadId, input: "turn 1 on A1" });
          assert.include(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          // Shared-cursor switch A1 -> A2 preserves introduction.
          yield* provider.startSession(crossThreadId, {
            provider: CURSOR_DRIVER,
            providerInstanceId: cursorId,
            threadId: crossThreadId,
            cwd: "/tmp/mcp-cross",
            resumeCursor: { sessionId: "shared-s1" },
            runtimeMode: "full-access",
          });
          setBridge(crossThreadId, cursorId, "cross-cursor-shared");
          yield* provider.sendTurn({ threadId: crossThreadId, input: "turn 2 on A2" });
          assert.notInclude(
            mcpRouting.cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          // Fresh session on A2 clears ALL stale entries (including A1).
          yield* provider.startSession(crossThreadId, {
            provider: CURSOR_DRIVER,
            providerInstanceId: cursorId,
            threadId: crossThreadId,
            cwd: "/tmp/mcp-cross",
            resumeCursor: null,
            runtimeMode: "full-access",
          });
          const afterReset = Option.getOrThrow(yield* directory.getBinding(crossThreadId));
          assert.deepEqual(
            (afterReset.runtimePayload as { sollaIntroducedProviders?: unknown })
              .sollaIntroducedProviders,
            [],
          );

          // Switching back to A1 with A2's fresh unintroduced cursor still introduces A1.
          yield* provider.startSession(crossThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: agyId,
            threadId: crossThreadId,
            cwd: "/tmp/mcp-cross",
            resumeCursor: { sessionId: "fresh-s2" },
            runtimeMode: "full-access",
          });
          setBridge(crossThreadId, agyId, "cross-agy-2");
          yield* provider.sendTurn({ threadId: crossThreadId, input: "turn 3 on fresh A1" });
          assert.include(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          // Case 2: Adapter-internal silent fresh-session fallback (e.g. OpenCode 404 or Muse
          // session/resume fallback) returning a new sessionId resets introduction.
          const silentThreadId = asThreadId("mcp-provider-intro-silent-fallback");
          yield* provider.startSession(silentThreadId, {
            provider: CURSOR_DRIVER,
            providerInstanceId: cursorId,
            threadId: silentThreadId,
            cwd: "/tmp/mcp-silent",
            resumeCursor: { sessionId: "sess-old" },
            runtimeMode: "full-access",
          });
          setBridge(silentThreadId, cursorId, "silent-1");
          yield* provider.sendTurn({ threadId: silentThreadId, input: "first silent turn" });
          assert.include(
            mcpRouting.cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          const originalCursorStart = mcpRouting.cursor.startSession.getMockImplementation()!;
          mcpRouting.cursor.startSession.mockImplementationOnce((startInput) =>
            originalCursorStart({
              ...startInput,
              resumeCursor: { sessionId: "sess-new-after-404" },
            }),
          );
          yield* mcpRouting.cursor.adapter.stopSession(silentThreadId);
          yield* provider.startSession(silentThreadId, {
            provider: CURSOR_DRIVER,
            providerInstanceId: cursorId,
            threadId: silentThreadId,
            cwd: "/tmp/mcp-silent",
            runtimeMode: "full-access",
          });
          setBridge(silentThreadId, cursorId, "silent-2");
          yield* provider.sendTurn({ threadId: silentThreadId, input: "after silent fallback" });
          assert.include(
            mcpRouting.cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          // Case 3: recoverSessionForThread failed-resume fallback to a fresh session resets
          // introduction before sendTurn dispatches.
          const recoverThreadId = asThreadId("mcp-provider-intro-recover-fallback");
          yield* provider.startSession(recoverThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: agyId,
            threadId: recoverThreadId,
            cwd: "/tmp/mcp-recover",
            resumeCursor: { conversationId: "conv-1" },
            runtimeMode: "full-access",
          });
          setBridge(recoverThreadId, agyId, "recover-1");
          yield* provider.sendTurn({ threadId: recoverThreadId, input: "before crash" });
          assert.include(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_initialization>",
          );

          // Simulate process drop + failed native resume falling back to a fresh session.
          yield* mcpRouting.antigravity.adapter.stopSession(recoverThreadId);
          const originalAgyStart = mcpRouting.antigravity.startSession.getMockImplementation()!;
          mcpRouting.antigravity.startSession
            .mockImplementationOnce(() =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "antigravity",
                  method: "session/resume",
                  detail: "conversation not found",
                }),
              ),
            )
            .mockImplementationOnce((startInput) =>
              Effect.sync(() => setBridge(recoverThreadId, agyId, "recover-2")).pipe(
                Effect.andThen(originalAgyStart(startInput)),
              ),
            );
          yield* provider.sendTurn({ threadId: recoverThreadId, input: "after failed resume" });
          const recoveredSent = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(recoveredSent, "<solla_initialization>");
          assert.include(recoveredSent, "[Solla host tools] recover-2 [/Solla host tools]");
        } finally {
          McpProviderSession.clearMcpProviderSession(crossThreadId);
          McpProviderSession.clearMcpProviderSession(
            asThreadId("mcp-provider-intro-silent-fallback"),
          );
          McpProviderSession.clearMcpProviderSession(
            asThreadId("mcp-provider-intro-recover-fallback"),
          );
        }
      }),
  );

  it.effect(
    "delivers only newly added Solla MCP tools on next message or resume for native and shell-bridge providers, without repeating or breaking handoffs",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
        const claudeThreadId = asThreadId("mcp-tool-delta-claude");
        const agyThreadId = asThreadId("mcp-tool-delta-agy");
        const switchThreadId = asThreadId("mcp-tool-delta-switch");
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const agyId = ProviderInstanceId.make("antigravity");

        const setSession = (
          targetThreadId: ThreadId,
          instanceId: ProviderInstanceId,
          tag: string,
          capabilities: ReadonlySet<
            | "agent-builder"
            | "app-update"
            | "artifacts"
            | "collaboration"
            | "history"
            | "preview"
            | "terminals"
            | "vm"
          > = new Set([
            "app-update",
            "artifacts",
            "collaboration",
            "history",
            "preview",
            "terminals",
          ]),
        ) =>
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("test"),
            threadId: targetThreadId,
            providerInstanceId: instanceId,
            providerSessionId: `session-${tag}`,
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer private",
            capabilities,
            shellBridgeInstructions: `[Solla host tools] ${tag} [/Solla host tools]`,
          });

        try {
          // 1. Native MCP provider (Claude): Turn 1 records baseline with zero delta.
          yield* provider.startSession(claudeThreadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            threadId: claudeThreadId,
            cwd: "/tmp/mcp-delta-claude",
            runtimeMode: "full-access",
          });
          setSession(claudeThreadId, claudeId, "claude-initial");
          const claudeCallbacks: Array<ProviderService.DeliveredSollaToolUpdate> = [];
          yield* provider.sendTurn(
            { threadId: claudeThreadId, input: "initial claude turn" },
            { onSollaToolUpdateDelivered: (update) => claudeCallbacks.push(update) },
          );
          assert.equal(
            mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input,
            "initial claude turn",
          );
          assert.equal(claudeCallbacks.length, 0);

          yield* provider.sendTurn({
            threadId: claudeThreadId,
            input: "Use @t3-preview/open.",
          });
          const toolMentionSent = mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(toolMentionSent, "Use @t3-preview/open.");
          assert.include(toolMentionSent, "@t3-preview/open maps to t3-code MCP: preview_open.");
          assert.notInclude(toolMentionSent, "[Solla host tools]");

          const claudeBinding1 = Option.getOrThrow(yield* directory.getBinding(claudeThreadId));
          const claudeBaseline = (
            claudeBinding1.runtimePayload as {
              sollaKnownToolsByProvider?: Record<string, ReadonlyArray<string>>;
            }
          ).sollaKnownToolsByProvider?.[String(claudeId)];
          assert.isArray(claudeBaseline);
          assert.include(claudeBaseline!, "present_ship_it");
          assert.notInclude(claudeBaseline!, "agent_workspace");

          // Simulate two new tools shipped since that session's baseline.
          const olderClaudeBaseline = claudeBaseline!.filter(
            (name) => name !== "present_ship_it" && name !== "thread_artifact",
          );
          yield* directory.upsert({
            threadId: claudeThreadId,
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            runtimePayload: {
              sollaKnownToolsByProvider: { [String(claudeId)]: olderClaudeBaseline },
            },
          });

          // Slash command must not consume or inject the tool delta.
          yield* provider.sendTurn(
            { threadId: claudeThreadId, input: "/compact" },
            { onSollaToolUpdateDelivered: (update) => claudeCallbacks.push(update) },
          );
          assert.equal(mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input, "/compact");
          assert.equal(claudeCallbacks.length, 0);

          // Image-only turn must not consume the pending tool delta either.
          yield* provider.sendTurn(
            {
              threadId: claudeThreadId,
              attachments: [
                {
                  type: "image",
                  id: "att-1",
                  name: "shot.png",
                  mimeType: "image/png",
                  sizeBytes: 12,
                },
              ],
            },
            { onSollaToolUpdateDelivered: (update) => claudeCallbacks.push(update) },
          );
          assert.equal(claudeCallbacks.length, 0);

          // A failed turn must not advance sollaKnownToolsByProvider or emit a chip callback.
          mcpRouting.claude.sendTurn.mockImplementationOnce(() =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "claudeAgent",
                method: "session/prompt",
                detail: "transient failure",
              }),
            ),
          );
          const failedExit = yield* Effect.exit(
            provider.sendTurn(
              { threadId: claudeThreadId, input: "retry me" },
              { onSollaToolUpdateDelivered: (update) => claudeCallbacks.push(update) },
            ),
          );
          assert.isTrue(Exit.isFailure(failedExit));
          assert.equal(claudeCallbacks.length, 0);

          // Next accepted message delivers ONLY the two newly added tools (no shell bridge).
          yield* provider.sendTurn(
            { threadId: claudeThreadId, input: "next message after upgrade" },
            { onSollaToolUpdateDelivered: (update) => claudeCallbacks.push(update) },
          );
          const claudeDeltaSent = mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(claudeDeltaSent, "next message after upgrade");
          assert.include(claudeDeltaSent, "<solla_tool_update>");
          assert.include(claudeDeltaSent, "`present_ship_it`");
          assert.include(claudeDeltaSent, "`thread_artifact`");
          assert.notInclude(claudeDeltaSent, "`thread_history_query`");
          assert.notInclude(claudeDeltaSent, "[Solla host tools]");
          assert.equal(claudeCallbacks.length, 1);
          assert.deepEqual(claudeCallbacks[0]?.toolNames, ["present_ship_it", "thread_artifact"]);

          // Immediately following turn does not repeat the already-delivered tools.
          yield* provider.sendTurn(
            { threadId: claudeThreadId, input: "steady state turn" },
            { onSollaToolUpdateDelivered: (update) => claudeCallbacks.push(update) },
          );
          assert.equal(
            mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input,
            "steady state turn",
          );
          assert.equal(claudeCallbacks.length, 1);

          // 2. Shell-bridge provider (Antigravity): initial turn sends initialization only,
          // then resuming after gaining the "vm" capability deltas ONLY `agent_workspace`.
          yield* provider.startSession(agyThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: agyId,
            threadId: agyThreadId,
            cwd: "/tmp/mcp-delta-agy",
            runtimeMode: "full-access",
          });
          setSession(agyThreadId, agyId, "agy-1");
          const agyCallbacks: Array<ProviderService.DeliveredSollaToolUpdate> = [];
          yield* provider.sendTurn(
            { threadId: agyThreadId, input: "first turn on agy" },
            { onSollaToolUpdateDelivered: (update) => agyCallbacks.push(update) },
          );
          const agyTurn1 = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(agyTurn1, "<solla_initialization>");
          assert.notInclude(agyTurn1, "<solla_tool_update>");
          assert.equal(agyCallbacks.length, 0);

          // Simulate restart + resume where thread now holds the "vm" capability.
          yield* mcpRouting.antigravity.adapter.stopSession(agyThreadId);
          yield* provider.startSession(agyThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: agyId,
            threadId: agyThreadId,
            cwd: "/tmp/mcp-delta-agy",
            runtimeMode: "full-access",
          });
          setSession(
            agyThreadId,
            agyId,
            "agy-resumed",
            new Set([
              "app-update",
              "artifacts",
              "collaboration",
              "history",
              "preview",
              "terminals",
              "vm",
            ]),
          );
          yield* provider.sendTurn(
            { threadId: agyThreadId, input: RESUME_PROMPT },
            { onSollaToolUpdateDelivered: (update) => agyCallbacks.push(update) },
          );
          const agyResumeSent = mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.notInclude(agyResumeSent, "<solla_initialization>");
          assert.include(agyResumeSent, "<solla_tool_update>");
          assert.include(agyResumeSent, "`agent_workspace`");
          assert.include(agyResumeSent, "describe <tool_name>");
          assert.include(agyResumeSent, "[Solla host tools] agy-resumed [/Solla host tools]");
          assert.equal(agyCallbacks.length, 1);
          assert.deepEqual(agyCallbacks[0]?.toolNames, ["agent_workspace"]);

          // 3. Provider switch handoff establishes fresh baseline with no redundant delta,
          // while resuming an earlier provider instance remembers its older tool baseline.
          yield* provider.startSession(switchThreadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            threadId: switchThreadId,
            cwd: "/tmp/mcp-delta-switch",
            runtimeMode: "full-access",
          });
          const oldClaudeCursor = Option.getOrThrow(
            yield* directory.getBinding(switchThreadId),
          ).resumeCursor;
          setSession(switchThreadId, claudeId, "switch-claude-1");
          yield* provider.sendTurn({ threadId: switchThreadId, input: "turn 1 on claude" });
          // Mark claude's saved snapshot as predating `present_ship_it`.
          const switchBinding = Option.getOrThrow(yield* directory.getBinding(switchThreadId));
          const switchClaudeTools = (
            switchBinding.runtimePayload as {
              sollaKnownToolsByProvider?: Record<string, ReadonlyArray<string>>;
            }
          ).sollaKnownToolsByProvider![String(claudeId)]!;
          yield* directory.upsert({
            threadId: switchThreadId,
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            runtimePayload: {
              sollaKnownToolsByProvider: {
                [String(claudeId)]: switchClaudeTools.filter((name) => name !== "present_ship_it"),
              },
            },
          });

          // Switch to fresh Antigravity with a handoff envelope: zero tool delta emitted.
          yield* provider.startSession(switchThreadId, {
            provider: ANTIGRAVITY_DRIVER,
            providerInstanceId: agyId,
            threadId: switchThreadId,
            cwd: "/tmp/mcp-delta-switch",
            runtimeMode: "full-access",
          });
          setSession(switchThreadId, agyId, "switch-agy-handoff");
          const switchCallbacks: Array<ProviderService.DeliveredSollaToolUpdate> = [];
          yield* provider.sendTurn(
            {
              threadId: switchThreadId,
              input:
                '{"version":1,"kind":"t3.provider-handoff-turn","context":{"summary":"handoff"},"currentRequest":"continue on agy"}',
            },
            { onSollaToolUpdateDelivered: (update) => switchCallbacks.push(update) },
          );
          assert.notInclude(
            mcpRouting.antigravity.sendTurn.mock.calls.at(-1)?.[0].input ?? "",
            "<solla_tool_update>",
          );
          assert.equal(switchCallbacks.length, 0);

          // Switch BACK to Claude resuming its older native cursor: Claude gets ONLY `present_ship_it`!
          yield* provider.startSession(switchThreadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            threadId: switchThreadId,
            cwd: "/tmp/mcp-delta-switch",
            resumeCursor: oldClaudeCursor,
            runtimeMode: "full-access",
          });
          setSession(switchThreadId, claudeId, "switch-claude-resumed");
          yield* provider.sendTurn(
            { threadId: switchThreadId, input: "back on resumed claude" },
            { onSollaToolUpdateDelivered: (update) => switchCallbacks.push(update) },
          );
          const resumedClaudeSent = mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(resumedClaudeSent, "<solla_tool_update>");
          assert.include(resumedClaudeSent, "`present_ship_it`");
          assert.equal(switchCallbacks.length, 1);
          assert.deepEqual(switchCallbacks[0]?.toolNames, ["present_ship_it"]);

          // 4. Handoff wrapped by a promoted side-chat notice still suppresses redundant tool deltas.
          const promotedThreadId = asThreadId("mcp-tool-delta-promoted-handoff");
          yield* provider.startSession(promotedThreadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            threadId: promotedThreadId,
            cwd: "/tmp/mcp-delta-promoted",
            runtimeMode: "full-access",
          });
          setSession(promotedThreadId, claudeId, "promoted-1");
          yield* directory.upsert({
            threadId: promotedThreadId,
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            runtimePayload: {
              sideChatContextSent: true,
              sollaKnownToolsByProvider: {
                [String(claudeId)]: ["thread_history_query"],
              },
            },
          });
          const promotedCallbacks: Array<ProviderService.DeliveredSollaToolUpdate> = [];
          yield* provider.sendTurn(
            {
              threadId: promotedThreadId,
              input:
                '{"version":1,"kind":"t3.provider-handoff-turn","context":{"summary":"handoff"},"currentRequest":"continue main chat"}',
            },
            { onSollaToolUpdateDelivered: (update) => promotedCallbacks.push(update) },
          );
          const promotedSent = mcpRouting.claude.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.notInclude(promotedSent, "<solla_tool_update>");
          assert.equal(promotedCallbacks.length, 0);
          McpProviderSession.clearMcpProviderSession(promotedThreadId);

          // 5. Forked thread narrows inherited sollaKnownToolsByProvider to the forked provider instance only.
          const forkTargetId = asThreadId("mcp-tool-delta-fork-target");
          yield* directory.upsert({
            threadId: claudeThreadId,
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeId,
            runtimePayload: {
              sollaKnownToolsByProvider: {
                [String(claudeId)]: ["thread_history_query"],
                [String(agyId)]: ["present_ship_it"],
              },
            },
          });
          yield* provider.forkSessionBinding!({
            sourceThreadId: claudeThreadId,
            targetThreadId: forkTargetId,
            runtimeMode: "full-access",
          });
          const forkedBinding = Option.getOrThrow(yield* directory.getBinding(forkTargetId));
          assert.deepEqual(
            (
              forkedBinding.runtimePayload as {
                sollaKnownToolsByProvider?: Record<string, ReadonlyArray<string>>;
              }
            ).sollaKnownToolsByProvider,
            { [String(claudeId)]: ["thread_history_query"] },
          );

          // 6. Forked non-native session (cursor) inherits both introduction and known tools so
          // Turn 1 of the fork delivers the pending tool delta instead of repeating initialization.
          const cursorSourceId = asThreadId("mcp-tool-delta-cursor-fork-src");
          const cursorForkId = asThreadId("mcp-tool-delta-cursor-fork-dst");
          const cursorId = ProviderInstanceId.make("cursor");
          yield* provider.startSession(cursorSourceId, {
            provider: CURSOR_DRIVER,
            providerInstanceId: cursorId,
            threadId: cursorSourceId,
            cwd: "/tmp/mcp-delta-cursor-fork",
            runtimeMode: "full-access",
          });
          setSession(cursorSourceId, cursorId, "cursor-src-1");
          yield* provider.sendTurn({ threadId: cursorSourceId, input: "initial cursor turn" });
          const cursorBaseline = (
            Option.getOrThrow(yield* directory.getBinding(cursorSourceId)).runtimePayload as {
              sollaKnownToolsByProvider?: Record<string, ReadonlyArray<string>>;
            }
          ).sollaKnownToolsByProvider![String(cursorId)]!;
          yield* directory.upsert({
            threadId: cursorSourceId,
            provider: CURSOR_DRIVER,
            providerInstanceId: cursorId,
            runtimePayload: {
              sollaKnownToolsByProvider: {
                [String(cursorId)]: cursorBaseline.filter((name) => name !== "present_ship_it"),
              },
            },
          });
          yield* provider.forkSessionBinding!({
            sourceThreadId: cursorSourceId,
            targetThreadId: cursorForkId,
            runtimeMode: "full-access",
          });
          setSession(cursorForkId, cursorId, "cursor-fork-1");
          const cursorForkCallbacks: Array<ProviderService.DeliveredSollaToolUpdate> = [];
          yield* provider.sendTurn(
            { threadId: cursorForkId, input: "first turn on forked cursor" },
            { onSollaToolUpdateDelivered: (update) => cursorForkCallbacks.push(update) },
          );
          const cursorForkSent = mcpRouting.cursor.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.notInclude(cursorForkSent, "<solla_initialization>");
          assert.include(cursorForkSent, "<solla_tool_update>");
          assert.include(cursorForkSent, "`present_ship_it`");
          assert.equal(cursorForkCallbacks.length, 1);
          assert.deepEqual(cursorForkCallbacks[0]?.toolNames, ["present_ship_it"]);
        } finally {
          McpProviderSession.clearMcpProviderSession(claudeThreadId);
          McpProviderSession.clearMcpProviderSession(agyThreadId);
          McpProviderSession.clearMcpProviderSession(switchThreadId);
          McpProviderSession.clearMcpProviderSession(asThreadId("mcp-tool-delta-promoted-handoff"));
          McpProviderSession.clearMcpProviderSession(asThreadId("mcp-tool-delta-cursor-fork-src"));
          McpProviderSession.clearMcpProviderSession(asThreadId("mcp-tool-delta-cursor-fork-dst"));
        }
      }),
  );

  it.effect(
    "carries pending tool deltas across same-driver cross-instance native resumes without replaying stale entries",
    () =>
      Effect.gen(function* () {
        const claudeA = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER, {
          messageDeliveryReceipts: true,
          nativeHostTools: true,
        });
        const claudeB = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER, {
          messageDeliveryReceipts: true,
          nativeHostTools: true,
        });
        const claudeAId = ProviderInstanceId.make("claude-a");
        const claudeBId = ProviderInstanceId.make("claude-b");
        const adapters = new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>([
          [claudeAId, claudeA.adapter],
          [claudeBId, claudeB.adapter],
        ]);
        const multiRegistry: ProviderAdapterRegistry.ProviderAdapterRegistryShape = {
          getByInstance: (instanceId) => {
            const adapter = adapters.get(instanceId);
            return adapter
              ? Effect.succeed(adapter)
              : Effect.fail(
                  new ProviderUnsupportedError({
                    provider: ProviderDriverKind.make(String(instanceId)),
                  }),
                );
          },
          getInstanceInfo: (instanceId) =>
            Effect.succeed({
              instanceId,
              driverKind: CLAUDE_AGENT_DRIVER,
              displayName: String(instanceId),
              enabled: true,
              continuationIdentity: {
                driverKind: CLAUDE_AGENT_DRIVER,
                continuationKey: `${CLAUDE_AGENT_DRIVER}:shared`,
              },
            }),
          listProviders: () => Effect.succeed([CLAUDE_AGENT_DRIVER]),
          listInstances: () => Effect.succeed([claudeAId, claudeBId]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
            PubSub.subscribe(pubsub),
          ),
        };
        const runtimeRepoLayer = ProviderSessionRuntime.layer.pipe(
          Layer.provide(SqlitePersistenceMemory),
        );
        const dirLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepoLayer));
        const serviceLayer = Layer.mergeAll(
          makeProviderServiceLive().pipe(
            Layer.provide(
              Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, multiRegistry),
            ),
            Layer.provide(dirLayer),
            Layer.provide(defaultServerSettingsLayer),
            Layer.provideMerge(AnalyticsService.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
          dirLayer,
          runtimeRepoLayer,
          NodeServices.layer,
        );

        const threadId = asThreadId("mcp-cross-instance-claude");
        const setSession = (instanceId: ProviderInstanceId, tag: string) =>
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("test"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: `session-${tag}`,
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer private",
            capabilities: new Set([
              "app-update",
              "artifacts",
              "collaboration",
              "history",
              "preview",
              "terminals",
            ]),
          });

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService.ProviderService;
          const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;

          const startedA = yield* provider.startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAId,
            threadId,
            cwd: "/tmp/mcp-cross-claude",
            runtimeMode: "full-access",
          });
          setSession(claudeAId, "a1");
          yield* provider.sendTurn({ threadId, input: "first on claude-a" });
          const currentTools = (
            Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload as {
              sollaKnownToolsByProvider?: Record<string, ReadonlyArray<string>>;
            }
          ).sollaKnownToolsByProvider![String(claudeAId)]!;
          // claude-a is missing `present_ship_it`; claude-b had a stale older entry missing `thread_artifact`.
          yield* directory.upsert({
            threadId,
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAId,
            runtimePayload: {
              sollaKnownToolsByProvider: {
                [String(claudeAId)]: currentTools.filter((name) => name !== "present_ship_it"),
                [String(claudeBId)]: currentTools.filter((name) => name !== "thread_artifact"),
              },
            },
          });

          // Cross-instance continuation claude-a -> claude-b with claude-a's exact resumeCursor
          // carries claude-a's baseline (missing ONLY `present_ship_it`), not claude-b's stale entry.
          yield* provider.startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeBId,
            threadId,
            cwd: "/tmp/mcp-cross-claude",
            resumeCursor: startedA.resumeCursor,
            runtimeMode: "full-access",
          });
          setSession(claudeBId, "b1");
          const callbacks: Array<ProviderService.DeliveredSollaToolUpdate> = [];
          yield* provider.sendTurn(
            { threadId, input: "continued on claude-b" },
            { onSollaToolUpdateDelivered: (update) => callbacks.push(update) },
          );
          assert.equal(callbacks.length, 1);
          assert.deepEqual(callbacks[0]?.toolNames, ["present_ship_it"]);
          const sentToB = claudeB.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          assert.include(sentToB, "`present_ship_it`");
          assert.notInclude(sentToB, "`thread_artifact`");
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              McpProviderSession.clearMcpProviderSession(threadId);
            }),
          ),
          Effect.provide(serviceLayer),
        );
      }),
  );
});

const missingFolder = makeProviderServiceLayer();
missingFolder.layer("ProviderServiceLive missing working folder", (it) => {
  // A command started in a missing folder fails with the same ENOENT as a missing command.
  for (const [name, fake, instanceId, detail, notInstalled] of [
    [
      "Claude",
      missingFolder.claude,
      claudeAgentInstanceId,
      CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
      CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
    ],
    [
      "Codex",
      missingFolder.codex,
      codexInstanceId,
      "Failed to start the Codex app server.",
      CODEX_CLI_NOT_INSTALLED_MESSAGE,
    ],
  ] as const) {
    const cannotSpawn = (input: { readonly threadId: ThreadId }) =>
      Effect.fail(
        new ProviderAdapterProcessError({
          provider: name,
          threadId: input.threadId,
          detail,
          cause: Object.assign(new Error(`spawn ${name.toLowerCase()} ENOENT`), { code: "ENOENT" }),
        }),
      );
    const failureText = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.exit,
        Effect.map((exit) =>
          Exit.isFailure(exit) ? formatProviderFailureDetail(exit.cause) : "started",
        ),
      );
    const makeFolder = Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "missing-folder-"))),
      (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
    );

    it.effect(`tells a missing working folder from a missing ${name} CLI`, () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const folder = yield* makeFolder;
        const startIn = (threadId: ThreadId, cwd: string) => {
          fake.startSession.mockImplementationOnce(cannotSpawn);
          return failureText(
            provider.startSession(threadId, {
              threadId,
              providerInstanceId: instanceId,
              runtimeMode: "full-access",
              cwd,
            }),
          );
        };
        const itemId = `missing-folder-${name}`;
        const review = asThreadId(`vibe-review:${itemId}:1`);
        const reviewFolder = NodePath.join(folder, "vibe-review-1a2b3c4d");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
          VALUES(${itemId},'running',1,'A+',5,'2026-12-28','2026-12-28')`;
        yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worktree_path,active_review_id,review_round_limit,created_at,updated_at)
          VALUES(${itemId},${itemId},'Example','','reviewing',0,${folder},${itemId},5,'2026-12-28','2026-12-28')`;
        yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
          VALUES(${itemId},${itemId},1,${review},'running','A+','[]','vibe:review','2026-12-28')`;
        const chat = asThreadId(`missing-folder-${name}`);
        assert.equal(yield* startIn(review, reviewFolder), MISSING_FOLDER_MESSAGES.review);
        assert.equal(
          yield* startIn(chat, NodePath.join(folder, "gone")),
          MISSING_FOLDER_MESSAGES.chat,
        );
        assert.equal(yield* startIn(chat, folder), notInstalled);
        NodeFS.mkdirSync(reviewFolder);
        assert.equal(yield* startIn(review, reviewFolder), notInstalled);
      }).pipe(Effect.scoped),
    );

    it.effect(`says the folder is missing when a ${name} chat reconnects without it`, () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const folder = yield* makeFolder;
        const threadId = asThreadId(`reconnect-missing-folder-${name}`);
        yield* provider.startSession(threadId, {
          threadId,
          providerInstanceId: instanceId,
          runtimeMode: "full-access",
          cwd: folder,
        });
        yield* fake.stopAll();
        const reconnect = () => {
          // The saved session is tried first, then a fresh one.
          fake.startSession.mockImplementationOnce(cannotSpawn);
          fake.startSession.mockImplementationOnce(cannotSpawn);
          return failureText(provider.sendTurn({ threadId, input: "continue", attachments: [] }));
        };
        assert.equal(yield* reconnect(), notInstalled);
        NodeFS.rmSync(folder, { recursive: true, force: true });
        assert.equal(yield* reconnect(), MISSING_FOLDER_MESSAGES.chat);
      }).pipe(Effect.scoped),
    );
  }
});

routing.layer("ProviderServiceLive routing", (it) => {
  it.effect("materializes a frozen side-chat fork before its first turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const sourceThreadId = asThreadId("thread-side-chat-source");
      const threadId = asThreadId("thread-side-chat");

      const sourceSession = yield* provider.startSession(sourceThreadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: sourceThreadId,
        cwd: "/tmp/project-side-chat",
        runtimeMode: "full-access",
      });
      const forked = yield* provider.forkSessionBinding!({
        sourceThreadId,
        targetThreadId: threadId,
        runtimeMode: "full-access",
      });
      assert.equal(forked?.threadId, threadId);
      assert.equal(routing.codex.startSession.mock.calls.length, 2);
      assert.deepEqual(routing.codex.startSession.mock.calls[1]?.[0].resumeCursor, {
        ...(sourceSession.resumeCursor as Record<string, unknown>),
        fork: true,
      });
      yield* provider.startSession(sourceThreadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: sourceThreadId,
        cwd: "/tmp/project-side-chat",
        resumeCursor: { opaque: "source-advanced-after-fork" },
        runtimeMode: "full-access",
      });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId,
        input: "Compare the approaches without changing the workspace.",
        attachments: [],
        isSideChat: true,
      });

      const adapterInput = routing.codex.sendTurn.mock.calls[0]?.[0];
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      assert.include(adapterInput?.input ?? "", "interactive side-chat sub-agent");
      assert.include(adapterInput?.input ?? "", "main conversation as concurrent work");
      assert.include(
        adapterInput?.input ?? "",
        "Compare the approaches without changing the workspace.",
      );
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      const activeSessions = yield* provider.listSessions();
      assert.equal(
        activeSessions.some((session) => session.threadId === sourceThreadId),
        true,
      );
      assert.equal(
        activeSessions.some((session) => session.threadId === threadId),
        true,
      );

      yield* provider.stopSession({ threadId });
      yield* provider.stopSession({ threadId: sourceThreadId });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();
      routing.codex.stopSession.mockClear();
    }),
  );

  it.effect("tells a promoted side chat's session once that it is a main chat now", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-promoted-side-chat");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-promoted-side-chat",
        runtimeMode: "full-access",
      });
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId,
        input: "Look into it.",
        attachments: [],
        isSideChat: true,
      });
      // After promotion the orchestrator stops marking turns as side-chat turns.
      yield* provider.sendTurn({ threadId, input: "Now fix it.", attachments: [] });
      yield* provider.sendTurn({ threadId, input: "And ship it.", attachments: [] });

      const inputs = routing.codex.sendTurn.mock.calls.map((call) => call[0]?.input ?? "");
      assert.equal(inputs.length, 3);
      assert.include(inputs[0], "<solla_side_chat_context>");
      assert.notInclude(inputs[0], "<solla_promoted_chat_context>");
      assert.include(inputs[1], "<solla_promoted_chat_context>");
      assert.notInclude(inputs[1], "interactive side-chat sub-agent");
      assert.include(inputs[1], "Now fix it.");
      assert.notInclude(inputs[2], "<solla_promoted_chat_context>");
      assert.include(inputs[2], "And ship it.");

      yield* provider.stopSession({ threadId });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();
      routing.codex.stopSession.mockClear();
    }),
  );

  it.effect("keeps a side chat's live session when its fork finishes copying late", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const sourceThreadId = asThreadId("thread-late-fork-source");
      const threadId = asThreadId("thread-late-fork-side-chat");
      yield* provider.startSession(sourceThreadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId: sourceThreadId,
        cwd: "/tmp/project-late-fork",
        runtimeMode: "full-access",
      });
      // The side chat's first turn starts while the parent conversation is
      // still being copied (2026-09-25: 1.5 s for a long agent conversation).
      const forkSession = vi.fn(() =>
        provider
          .startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAgentInstanceId,
            threadId,
            resumeCursor: { opaque: "side-chat-own-conversation" },
            runtimeMode: "full-access",
          })
          .pipe(
            Effect.orDie,
            Effect.as({
              threadId,
              provider: CLAUDE_AGENT_DRIVER,
              providerInstanceId: claudeAgentInstanceId,
              status: "closed" as const,
              runtimeMode: "full-access" as const,
              resumeCursor: { opaque: "copy-of-parent-conversation" },
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            }),
          ),
      );
      Object.assign(routing.claude.adapter, { forkSession });
      try {
        const forked = yield* provider.forkSessionBinding!({
          sourceThreadId,
          targetThreadId: threadId,
          runtimeMode: "full-access",
        });
        assert.equal(forkSession.mock.calls.length, 1);
        assert.deepEqual(forked?.resumeCursor, { opaque: "side-chat-own-conversation" });
        assert.equal(forked?.status, "ready");

        // The next turn continues the side chat's own conversation, not the copy.
        routing.claude.startSession.mockClear();
        yield* provider.sendTurn({ threadId, input: "Keep going.", attachments: [] });
        assert.equal(routing.claude.startSession.mock.calls.length, 0);
      } finally {
        Reflect.deleteProperty(routing.claude.adapter, "forkSession");
        yield* provider.stopSession({ threadId });
        yield* provider.stopSession({ threadId: sourceThreadId });
        routing.claude.startSession.mockClear();
        routing.claude.sendTurn.mockClear();
        routing.claude.stopSession.mockClear();
      }
    }),
  );

  it.effect("routes provider operations and rollback conversation", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      assert.equal(session.provider, "codex");

      const sessions = yield* provider.listSessions();
      assert.equal(sessions.length, 1);

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      yield* provider.interruptTurn({ threadId: session.threadId });
      assert.deepEqual(routing.codex.interruptTurn.mock.calls, [[session.threadId, undefined]]);

      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-1"),
        decision: "accept",
      });
      assert.deepEqual(routing.codex.respondToRequest.mock.calls, [
        [session.threadId, asRequestId("req-1"), "accept"],
      ]);

      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-user-input-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        automatic: true,
      });
      assert.deepEqual(routing.codex.respondToUserInput.mock.calls, [
        [
          session.threadId,
          asRequestId("req-user-input-1"),
          {
            sandbox_mode: "workspace-write",
          },
          { automatic: true },
        ],
      ]);

      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 0,
      });

      yield* provider.stopSession({ threadId: session.threadId });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "after-stop",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, session.resumeCursor);
        assert.equal(startPayload.threadId, session.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("preserves an accepted sendTurn when the session binding update fails", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-send-turn-post-acceptance-upsert-failure");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-send-turn-post-acceptance-upsert-failure",
        runtimeMode: "full-access",
      });
      routing.codex.sendTurn.mockClear();

      const originalUpsertIfCurrent = directory.upsertIfCurrent;
      let failedRunningUpserts = 0;
      const upsertSpy = vi
        .spyOn(directory, "upsertIfCurrent")
        .mockImplementation((binding, expected) => {
          if (binding.threadId === threadId && binding.status === "running") {
            failedRunningUpserts += 1;
            return Effect.fail(
              new ProviderSessionDirectoryPersistenceError({
                operation: "ProviderSessionDirectory.upsertIfCurrent:update",
                detail: "simulated post-acceptance persistence failure",
              }),
            );
          }
          return originalUpsertIfCurrent(binding, expected);
        });

      const accepted = yield* provider
        .sendTurn({
          threadId,
          input: "deliver exactly once",
          attachments: [],
        })
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              upsertSpy.mockRestore();
            }),
          ),
        );

      assert.equal(accepted.threadId, threadId);
      assert.equal(accepted.turnId, asTurnId(`turn-${String(threadId)}`));
      assert.equal(failedRunningUpserts, 1);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("recovers stale persisted sessions for rollback by resuming thread identity", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopSession(initial.threadId);
      routing.codex.startSession.mockClear();
      routing.codex.rollbackThread.mockClear();

      yield* provider.rollbackConversation({
        threadId: initial.threadId,
        numTurns: 1,
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = routing.codex.rollbackThread.mock.calls[0];
      assert.equal(rollbackCall?.[1], 1);
    }),
  );

  it.effect("preserves the persisted binding when stopping a session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;

      const initial = yield* provider.startSession(asThreadId("thread-reap-preserve"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-reap-preserve"),
        cwd: "/tmp/project-reap-preserve",
        runtimeMode: "full-access",
      });

      yield* provider.stopSession({ threadId: initial.threadId });

      const persistedAfterStop = yield* runtimeRepository.getByThreadId({
        threadId: initial.threadId,
      });
      assert.equal(Option.isSome(persistedAfterStop), true);
      if (Option.isSome(persistedAfterStop)) {
        assert.equal(persistedAfterStop.value.status, "stopped");
        assert.deepEqual(persistedAfterStop.value.resumeCursor, initial.resumeCursor);
      }

      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume after reap",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-reap-preserve");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("routes explicit claudeAgent provider session starts to the claude adapter", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-claude"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-claude"),
        cwd: "/tmp/project-claude",
        runtimeMode: "full-access",
      });

      assert.equal(session.provider, "claudeAgent");
      assert.equal(routing.claude.startSession.mock.calls.length, 1);
      const startInput = routing.claude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof startInput === "object" && startInput !== null, true);
      if (startInput && typeof startInput === "object") {
        const startPayload = startInput as {
          provider?: string;
          providerInstanceId?: ProviderInstanceId;
          cwd?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.providerInstanceId, claudeAgentInstanceId);
        assert.equal(startPayload.cwd, "/tmp/project-claude");
      }
    }),
  );

  it.effect("omits leftover sessions that conflict with the persisted binding", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const healthyThreadId = asThreadId("thread-healthy");
      const leftoverThreadId = asThreadId("thread-binding-mismatch");

      yield* provider.startSession(healthyThreadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: healthyThreadId,
        cwd: "/tmp/project-healthy",
        runtimeMode: "full-access",
      });
      yield* provider.startSession(leftoverThreadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: leftoverThreadId,
        cwd: "/tmp/project-binding-mismatch",
        runtimeMode: "full-access",
      });
      yield* directory.upsert({
        threadId: leftoverThreadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        runtimeMode: "full-access",
      });

      const sessions = yield* provider.listSessions();
      assert.equal(
        sessions.some((session) => session.threadId === leftoverThreadId),
        false,
      );
      assert.equal(
        sessions.some((session) => session.threadId === healthyThreadId),
        true,
      );

      yield* directory.upsert({
        threadId: leftoverThreadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
    }),
  );

  it.effect("stopSession also stops leftover sessions on other providers", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-stop-leftover");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-stop-leftover",
        runtimeMode: "full-access",
      });
      yield* routing.claude.startSession({
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-stop-leftover",
        runtimeMode: "full-access",
      });

      routing.codex.stopSession.mockClear();
      routing.claude.stopSession.mockClear();

      yield* provider.stopSession({ threadId });

      assert.deepEqual(routing.codex.stopSession.mock.calls, [[threadId]]);
      assert.deepEqual(routing.claude.stopSession.mock.calls, [[threadId]]);
    }),
  );

  it.effect("stops stale sessions in other providers after a successful replacement start", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-provider-replacement");

      const codexSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      routing.codex.stopSession.mockClear();
      routing.claude.stopSession.mockClear();

      const claudeSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      assert.equal(codexSession.provider, "codex");
      assert.equal(claudeSession.provider, "claudeAgent");
      assert.deepEqual(routing.codex.stopSession.mock.calls, [[threadId]]);
      assert.equal(routing.claude.stopSession.mock.calls.length, 0);

      const sessions = yield* provider.listSessions();
      assert.deepEqual(
        sessions
          .filter((session) => session.threadId === threadId)
          .map((session) => session.provider),
        ["claudeAgent"],
      );
    }),
  );

  it.effect("refuses a Reviewer chat with no running round with the item's Retry remedy", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = asThreadId("vibe-review:stopped-round");
      const cwd = NodePath.resolve("stopped-round-fixture");
      yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES('stopped-round','running',1,'A',4,'now','now')`;
      yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,attention_kind,attention_message,position,worktree_path,review_round_limit,created_at,updated_at)
        VALUES('stopped-round','stopped-round','Fixture','','needs-you','stopped','Stopped.',1,${cwd},6,'now','now')`;
      yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
        VALUES('stopped-round-5','stopped-round',5,${threadId},'invalid','A','[]','prompt','now')`;
      const launches = routing.codex.startSession.mock.calls.length;
      const refused = yield* provider
        .startSession(threadId, {
          threadId,
          providerInstanceId: codexInstanceId,
          cwd,
          runtimeMode: "full-access",
        })
        .pipe(Effect.flip);
      assert.notInclude(refused.message, "Cannot verify");
      assert.equal(parseVibeChatInactiveDetail(refused.message)?.remedy, "retry");
      assert.include(refused.message, "Its review round is no longer running.");
      assert.equal(routing.codex.startSession.mock.calls.length, launches);
      assert.isUndefined(currentSession(threadId));
    }),
  );

  it.effect("keeps a running Vibe CLI when an access-mode change reuses the adapter session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const sql = yield* SqlClient.SqlClient;
      const { processes } = yield* VibeStore;
      assert.isDefined(processes);
      const cwd = NodePath.resolve("mode-fixture");
      const threadId = asThreadId("vibe-item:mode");
      const providerInstanceId = ProviderInstanceId.make("antigravity");
      yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES('mode','running',1,'A',4,'now','now')`;
      yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worker_thread_id,worktree_path,review_round_limit,created_at,updated_at)
        VALUES('mode','mode','Fixture','','working',1,${threadId},${cwd},4,'now','now')`;
      const input = { threadId, providerInstanceId, cwd };
      yield* provider.startSession(threadId, { ...input, runtimeMode: "full-access" });
      const token = currentSession(threadId);
      assert.isDefined(token);
      const member = {
        pid: 910,
        group: 910,
        session: 910,
        executable: "validator",
        started: "100",
      };
      const live = new Map([[token, [member]]]);
      const inspect = vi
        .spyOn(processHost, "inspect")
        .mockImplementation(
          async (owners) =>
            new Map(owners.map((owner) => [owner.token, live.get(owner.token) ?? []])),
        );
      const stop = vi.spyOn(processHost, "stop").mockImplementation(async (owner) => {
        live.delete(owner.token);
      });
      try {
        routing.antigravity.updateSession(threadId, (session) => ({
          ...session,
          status: "running",
        }));
        const reused = yield* provider.startSession(
          threadId,
          { ...input, runtimeMode: "approval-required" },
          { reuseMatchingSession: true },
        );
        assert.equal(reused.status, "running");
        yield* processes.sweep;
        assert.equal(stop.mock.calls.length, 0);
        assert.deepEqual(live.get(token), [member]);
        assert.equal(currentSession(threadId), token);
        const rows = yield* sql<{ token: string; stopping: number; snapshot: string }>`
          SELECT token,stopping,snapshot FROM vibe_process_sessions WHERE thread_id=${threadId}`;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.token, token);
        assert.equal(rows[0]?.stopping, 0);
        assert.include(rows[0]?.snapshot, "validator");
        assert.equal(
          (yield* sql`SELECT note_id FROM vibe_item_notes WHERE item_id='mode'`).length,
          0,
        );
        // A pending stop cannot be cleared by a second mode change.
        yield* processes.stop(threadId);
        const refused = yield* provider
          .startSession(threadId, {
            ...input,
            runtimeMode: "approval-required",
          })
          .pipe(Effect.flip);
        assert.include(refused.message, "Cannot verify Vibe process ownership");
        assert.equal(currentSession(threadId), token);
        yield* provider.stopSession({ threadId });
        yield* processes.sweep;
        assert.isFalse(live.has(token));
        yield* processes.sweep;
        assert.isUndefined(currentSession(threadId));
      } finally {
        inspect.mockRestore();
        stop.mockRestore();
        const bound = currentSession(threadId);
        if (bound) forgetProcessSession(threadId, bound);
      }
    }),
  );

  for (const resume of ["mode change", "direct turn"]) {
    it.effect(`rebinds a retained Vibe session after board cleanup on a ${resume}`, () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const sql = yield* SqlClient.SqlClient;
        const { processes } = yield* VibeStore;
        assert.isDefined(processes);
        const cwd = NodePath.resolve("resume-fixture");
        const id = resume === "mode change" ? "resume-mode" : "resume-direct";
        const threadId = asThreadId("vibe-item:" + id);
        const input = { threadId, cwd, providerInstanceId: ProviderInstanceId.make("antigravity") };
        yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
          VALUES(${id},'running',1,'A',4,'now','now')`;
        yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worker_thread_id,worktree_path,review_round_limit,created_at,updated_at)
          VALUES(${id},${id},'Fixture','','working',1,${threadId},${cwd},4,'now','now')`;
        const live = new Map<string, JobProcess[]>();
        const member = {
          pid: 911,
          group: 911,
          session: 911,
          executable: "validator",
          started: "101",
        };
        const inspect = vi
          .spyOn(processHost, "inspect")
          .mockImplementation(
            async (owners) => new Map(owners.map(({ token }) => [token, live.get(token) ?? []])),
          );
        const stop = vi.spyOn(processHost, "stop").mockImplementation(async ({ token }) => {
          live.delete(token);
        });
        const send = routing.antigravity.sendTurn;
        const normal = send.getMockImplementation();
        assert.isDefined(normal);
        const pause = sql`UPDATE vibe_items SET status='needs-you',attention_kind='turn-failed' WHERE item_id=${id}`;
        try {
          yield* provider.startSession(threadId, { ...input, runtimeMode: "full-access" });
          const old = currentSession(threadId);
          assert.isDefined(old);
          live.set(old, [member]);
          yield* pause;
          yield* processes.sweep;
          assert.isFalse(live.has(old));
          yield* processes.sweep;
          assert.isUndefined(currentSession(threadId));
          assert.isTrue(yield* routing.antigravity.adapter.hasSession(threadId));
          yield* sql`UPDATE vibe_items SET status='working',attention_kind=NULL WHERE item_id=${id}`;
          const starts = routing.antigravity.startSession.mock.calls.length;
          if (resume === "mode change") {
            yield* provider.startSession(threadId, { ...input, runtimeMode: "approval-required" });
            assert.isDefined(currentSession(threadId));
          }
          const env: NodeJS.ProcessEnv = { SOLLA_THREAD_ID: threadId };
          let launched: string | undefined;
          send.mockImplementation((turn, options) => {
            launched = currentSession(threadId);
            ownedCommand({ command: "runner", args: [], shell: false }, env);
            return normal(turn, options);
          });
          yield* provider.sendTurn({ threadId, input: "Continue." });
          if (resume === "direct turn")
            assert.equal(routing.antigravity.startSession.mock.calls.length, starts);
          assert.isDefined(env.SOLLA_JOB);
          assert.isDefined(launched);
          assert.notEqual(launched, old);
          assert.equal(launched, currentSession(threadId));
          assert.include(send.mock.calls.at(-1)?.[0].input, "Rerun interrupted checks");
          live.set(launched, [member]);
          yield* pause;
          yield* processes.sweep;
          assert.isFalse(live.has(launched));
          yield* processes.sweep;
          assert.isUndefined(currentSession(threadId));
        } finally {
          send.mockImplementation(normal);
          inspect.mockRestore();
          stop.mockRestore();
          const bound = currentSession(threadId);
          if (bound) forgetProcessSession(threadId, bound);
          yield* provider.stopSession({ threadId });
        }
      }),
    );
  }

  it.effect(
    "retires only the outgoing Vibe job before provider replacement and warns until exit",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const sql = yield* SqlClient.SqlClient;
        const { processes } = yield* VibeStore;
        assert.isDefined(processes);
        const cwd = NodePath.resolve("switch-fixture");
        const thread = asThreadId("vibe-item:switch");
        const peer = asThreadId("vibe-item:peer");
        yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES('switch','running',2,'A',4,'now','now')`;
        for (const id of ["switch", "peer"]) {
          yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worker_thread_id,worktree_path,review_round_limit,created_at,updated_at)
          VALUES(${id},'switch','Fixture','','working',1,${"vibe-item:" + id},${cwd},4,'now','now')`;
        }
        const live = new Map<string, JobProcess[]>();
        const launch = Effect.fnUntraced(function* (
          threadId: ThreadId,
          pid: number,
          providerInstanceId: ProviderInstanceId,
        ) {
          yield* provider.startSession(threadId, {
            threadId,
            providerInstanceId,
            cwd,
            runtimeMode: "full-access",
          });
          const token = currentSession(threadId);
          assert.isDefined(token);
          live.set(token, [
            { pid, group: pid, session: pid, executable: "validator", started: String(pid) },
          ]);
          return token;
        });
        const inspect = vi
          .spyOn(processHost, "inspect")
          .mockImplementation(
            async (owners) =>
              new Map(owners.map((owner) => [owner.token, live.get(owner.token) ?? []])),
          );
        let allowExit = false;
        const stop = vi.spyOn(processHost, "stop").mockImplementation(async (owner) => {
          if (allowExit) live.delete(owner.token);
        });
        try {
          const outgoing = yield* launch(thread, 901, codexInstanceId);
          const other = yield* launch(peer, 902, codexInstanceId);
          // Failure to persist the outgoing stop must abort the switch
          // before either provider can change the active binding.
          yield* sql`CREATE TEMP TRIGGER reject_switch BEFORE UPDATE OF stopping ON vibe_process_sessions
            WHEN NEW.thread_id='vibe-item:switch' BEGIN SELECT RAISE(ABORT,'fixture'); END`;
          try {
            const failed = yield* provider
              .startSession(thread, {
                threadId: thread,
                providerInstanceId: claudeAgentInstanceId,
                cwd,
                runtimeMode: "full-access",
              })
              .pipe(Effect.flip);
            assert.include(failed.message, "outgoing Vibe session stop");
            assert.equal(currentSession(thread), outgoing);
            assert.isTrue(yield* routing.codex.adapter.hasSession(thread));
            assert.isFalse(yield* routing.claude.adapter.hasSession(thread));
          } finally {
            yield* sql`DROP TRIGGER reject_switch`;
          }
          const normalStop = routing.codex.stopSession.getMockImplementation();
          assert.isDefined(normalStop);
          let stoppingAtTeardown: number | undefined;
          routing.codex.stopSession.mockImplementationOnce((id) =>
            Effect.gen(function* () {
              const [old] = yield* sql<{
                stopping: number;
              }>`SELECT stopping FROM vibe_process_sessions WHERE token=${outgoing}`.pipe(
                Effect.orDie,
              );
              stoppingAtTeardown = old?.stopping;
              yield* normalStop(id);
            }),
          );
          const replacement = yield* launch(thread, 903, claudeAgentInstanceId);
          assert.equal(stoppingAtTeardown, 1);
          assert.notEqual(outgoing, replacement);
          const dispatch = Effect.fnUntraced(function* () {
            yield* provider.sendTurn({ threadId: thread, input: "Continue." });
            return routing.claude.sendTurn.mock.calls.at(-1)?.[0].input ?? "";
          });
          const warning = yield* dispatch();
          assert.include(warning, "validator (901)");
          assert.include(warning, "Wait for survivors");
          assert.notInclude(warning, "Rerun interrupted checks");
          assert.isTrue(live.has(outgoing));
          allowExit = true;
          yield* processes.sweep;
          assert.deepEqual([...live.keys()], [other, replacement]);
          assert.deepEqual(
            stop.mock.calls.map(([owner]) => owner.token),
            [outgoing, outgoing],
          );
          assert.include(yield* dispatch(), "Rerun interrupted checks");
          assert.notInclude(yield* dispatch(), "Rerun interrupted checks");
          assert.equal(currentSession(thread), replacement);
          assert.equal(currentSession(peer), other);
          assert.isTrue(yield* routing.claude.adapter.hasSession(thread));
          assert.isTrue(yield* routing.codex.adapter.hasSession(peer));
        } finally {
          for (const id of [thread, peer]) {
            const token = currentSession(id);
            if (token) forgetProcessSession(id, token);
          }
          inspect.mockRestore();
          stop.mockRestore();
        }
      }),
  );

  it.effect("recovers stale sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project-send-turn",
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-send-turn");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("recovers stale claudeAgent sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-claude-send-turn"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-claude-send-turn"),
        cwd: "/tmp/project-claude-send-turn",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "effort", value: "max" }],
        ),
        runtimeMode: "full-access",
      });

      yield* routing.claude.stopAll();
      routing.claude.startSession.mockClear();
      routing.claude.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume with claude",
        attachments: [],
      });

      assert.equal(routing.claude.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.claude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          modelSelection?: unknown;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.cwd, "/tmp/project-claude-send-turn");
        assert.deepEqual(
          startPayload.modelSelection,
          createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-6", [
            { id: "effort", value: "max" },
          ]),
        );
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.claude.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("recovers sendTurn from cwd alone when no resume cursor is persisted", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-send-turn-fresh");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-send-turn-fresh",
        runtimeMode: "full-access",
      });
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
        resumeCursor: null,
        runtimePayload: { cwd: "/tmp/project-send-turn-fresh" },
      });
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId,
        input: "continue after restart",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const startPayload = routing.codex.startSession.mock.calls[0]?.[0] as {
        cwd?: string;
        resumeCursor?: unknown;
      };
      assert.equal(startPayload.cwd, "/tmp/project-send-turn-fresh");
      assert.equal(startPayload.resumeCursor, undefined);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("gives a reused Vibe chat its scratch folder back after the folder was swept", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("vibe-release:scratch-reuse");
      const start = Effect.gen(function* () {
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-scratch-reuse",
          runtimeMode: "full-access",
        });
        const scratchDir = routing.codex.startSession.mock.calls.at(-1)?.[0].scratchDir;
        assert.isDefined(scratchDir);
        return scratchDir!;
      });
      const ownerOf = (scratchDir: string) =>
        JSON.parse(
          NodeFS.readFileSync(NodePath.join(scratchDir, ".solla-scratch-owner.json"), "utf8"),
        ) as { readonly threadId: string };

      const first = yield* start;
      assert.equal(ownerOf(first).threadId, threadId);
      yield* provider.stopSession({ threadId });
      NodeFS.rmSync(first, { recursive: true });

      const again = yield* start;
      assert.equal(again, first);
      assert.equal(ownerOf(again).threadId, threadId);
      yield* provider.stopSession({ threadId });
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-scratch-reuse-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect(
    "prepares the shell client with its provider's shell limit, on start and recovery",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const { stateDir } = yield* ServerConfig;
        const shellLimitOf = (threadId: ThreadId) => {
          const session = McpProviderSession.readMcpProviderSession(threadId);
          assert.isDefined(session);
          const source = NodeFS.readFileSync(mcpShellBridgePath(session!, stateDir), "utf8");
          return /"x-solla-tool-call-limit-ms":"(\d+)"/u.exec(source)?.[1];
        };
        const start = (name: string) => {
          const threadId = asThreadId(`thread-shell-limit-${name}`);
          return provider
            .startSession(threadId, {
              provider: ProviderDriverKind.make(name),
              providerInstanceId: ProviderInstanceId.make(name),
              threadId,
              cwd: "/tmp/project-shell-limit",
              runtimeMode: "full-access",
            })
            .pipe(Effect.as(threadId));
        };
        const unlimited = yield* start("codex");
        assert.isUndefined(shellLimitOf(unlimited));
        const limited = yield* start("cursor");
        assert.equal(shellLimitOf(limited), "90000");

        yield* routing.cursor.stopAll();
        McpProviderSession.clearMcpProviderSession(limited);
        yield* provider.sendTurn({ threadId: limited, input: "continue", attachments: [] });
        assert.equal(shellLimitOf(limited), "90000");
        for (const threadId of [unlimited, limited]) yield* provider.stopSession({ threadId });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-shell-limit-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            McpSessionRegistry.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  HttpServer.HttpServer,
                  HttpServer.HttpServer.of({
                    address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 43123 },
                    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
                  }),
                ),
              ),
              Layer.provide(
                Layer.succeed(ServerEnvironment.ServerEnvironment, {
                  getEnvironmentId: Effect.succeed(EnvironmentId.make("shell-limit-test")),
                  getDescriptor: Effect.die("unused"),
                }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      ),
  );

  it.effect("starts a fresh session when persisted resume fails during sendTurn recovery", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const initial = yield* provider.startSession(asThreadId("thread-send-turn-resume-fail"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-send-turn-resume-fail"),
        cwd: "/tmp/project-send-turn-resume-fail",
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();
      let rejectedToken: string | undefined;
      routing.codex.startSession.mockImplementationOnce(() =>
        Effect.gen(function* () {
          rejectedToken = McpProviderSession.readMcpProviderSession(
            initial.threadId,
          )?.authorizationHeader.replace(/^Bearer\s+/, "");
          assert.isDefined(rejectedToken);
          assert.equal((yield* registry.resolve(rejectedToken!))?.threadId, initial.threadId);
          return yield* new ProviderAdapterRequestError({
            provider: String(CODEX_DRIVER),
            method: "session/load",
            detail: "unknown session",
          });
        }),
      );

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "continue",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 2);
      const resumed = routing.codex.startSession.mock.calls[0]?.[0] as { resumeCursor?: unknown };
      const fresh = routing.codex.startSession.mock.calls[1]?.[0] as {
        cwd?: string;
        resumeCursor?: unknown;
      };
      assert.deepEqual(resumed.resumeCursor, initial.resumeCursor);
      assert.equal(fresh.resumeCursor, undefined);
      assert.equal(fresh.cwd, "/tmp/project-send-turn-resume-fail");
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      const freshToken = McpProviderSession.readMcpProviderSession(
        initial.threadId,
      )?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(freshToken);
      assert.notEqual(freshToken, rejectedToken);
      assert.isUndefined(yield* registry.resolve(rejectedToken!));
      assert.equal((yield* registry.resolve(freshToken!))?.threadId, initial.threadId);
      yield* provider.stopSession({ threadId: initial.threadId });
      assert.isUndefined(yield* registry.resolve(freshToken!));
    }).pipe(
      Effect.provide(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.succeed(
              HttpServer.HttpServer,
              HttpServer.HttpServer.of({
                address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 43123 },
                serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
              }),
            ),
          ),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("recovery-test")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("the orchestrator's chat holds agent_builder and an ordinary chat does not", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const capabilitiesOf = (threadId: ThreadId) =>
        Effect.gen(function* () {
          yield* provider.startSession(threadId, {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            threadId,
            cwd: "/tmp/project-capabilities",
            runtimeMode: "full-access",
          });
          const token = McpProviderSession.readMcpProviderSession(
            threadId,
          )?.authorizationHeader.replace(/^Bearer\s+/, "");
          assert.isDefined(token);
          const scope = yield* registry.resolve(token!);
          yield* provider.stopSession({ threadId });
          return scope?.capabilities;
        });
      const sql = yield* SqlClient.SqlClient;
      const vibeCwd = NodePath.resolve("fixture-capabilities");
      const reviewerThreadId = asThreadId("vibe-review:cap-item:1");
      const advisorThreadId = asThreadId("vibe-advisor:cap-item:start");
      const releaseThreadId = asThreadId("vibe-release:cap-item:abcd");
      yield* sql`INSERT OR IGNORE INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES('p-cap','running',2,'A',4,'now','now')`;
      yield* sql`INSERT OR REPLACE INTO vibe_items(item_id,project_id,title,description,status,position,advisor_thread_id,worktree_path,active_review_id,review_round_limit,created_at,updated_at)
        VALUES('cap-item','p-cap','Capability check','','reviewing',1,${advisorThreadId},${vibeCwd},'cap-r1',4,'now','now')`;
      yield* sql`INSERT OR REPLACE INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
        VALUES('cap-r1','cap-item',1,${reviewerThreadId},'running','A','[]','prompt','now')`;

      const orchestrator = yield* capabilitiesOf(asThreadId(ORCHESTRATOR_THREAD_ID));
      const ordinary = yield* capabilitiesOf(asThreadId("thread-ordinary-capabilities"));
      const reviewer = yield* capabilitiesOf(reviewerThreadId);
      const advisor = yield* capabilitiesOf(advisorThreadId);
      const release = yield* capabilitiesOf(releaseThreadId);
      assert.isTrue(orchestrator?.has("agent-builder"));
      assert.isTrue(ordinary?.has("collaboration"));
      assert.isFalse(ordinary?.has("agent-builder"));
      for (const vibeRole of [reviewer, advisor, release]) {
        assert.isTrue(vibeRole?.has("artifacts"));
        assert.isTrue(vibeRole?.has("collaboration"));
        assert.isTrue(vibeRole?.has("history"));
        assert.isTrue(vibeRole?.has("preview"));
        assert.isTrue(vibeRole?.has("terminals"));
        assert.isFalse(vibeRole?.has("app-update"));
        assert.isFalse(vibeRole?.has("agent-builder"));
      }
      assert.isTrue(reviewer?.has("vibe"));
      assert.isFalse(advisor?.has("vibe"));
      assert.isTrue(release?.has("vibe"));

      // A provider process that keeps running across a session start keeps only the chat's rights.
      const runningThreadId = asThreadId("thread-running-capabilities");
      const running = yield* registry.issue({
        threadId: runningThreadId,
        providerInstanceId: codexInstanceId,
        capabilities: new Set(["collaboration", "agent-builder", "app-update"]),
        followsChat: true,
      });
      const current = yield* capabilitiesOf(runningThreadId);
      const kept = yield* registry.resolve(
        running.config.authorizationHeader.replace(/^Bearer\s+/, ""),
      );
      assert.deepEqual(kept?.capabilities, current);
      assert.isFalse(kept?.capabilities.has("agent-builder"));
    }).pipe(
      Effect.provide(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.succeed(
              HttpServer.HttpServer,
              HttpServer.HttpServer.of({
                address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 43123 },
                serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
              }),
            ),
          ),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("capabilities-test")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("a delayed handoff stop preserves a newer session on the same provider", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-stale-handoff-stop");
      const input = {
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        cwd: "/tmp/project-stale-stop",
        runtimeMode: "full-access" as const,
      };
      const original = yield* provider.startSession(threadId, input);
      yield* provider.stopSession({ threadId });
      yield* provider.startSession(threadId, input);
      const successorCreatedAt = "2026-01-01T00:00:01.000Z";
      routing.codex.updateSession(threadId, (session) => ({
        ...session,
        createdAt: successorCreatedAt,
      }));
      routing.codex.stopSession.mockClear();
      yield* provider.stopSession({
        threadId,
        expectedSession: {
          providerInstanceId: codexInstanceId,
          createdAt: original.createdAt,
        },
      });
      assert.equal(routing.codex.stopSession.mock.calls.length, 0);
      assert.equal(
        (yield* provider.listSessions()).find((s) => s.threadId === threadId)?.createdAt,
        successorCreatedAt,
      );
      yield* provider.stopSession({
        threadId,
        expectedSession: {
          providerInstanceId: codexInstanceId,
          createdAt: successorCreatedAt,
        },
      });
      assert.equal(routing.codex.stopSession.mock.calls.length, 1);
    }),
  );

  it.effect("explicit fresh replaces the cursor and exposes its pending handoff", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-explicit-fresh-start");
      const modelSelection = createModelSelection(codexInstanceId, "gpt-5.6", [
        { id: "reasoningEffort", value: "high" },
      ]);
      const initial = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-explicit-fresh-start",
        modelSelection,
        runtimeMode: "full-access",
      });
      assert.notEqual(initial.resumeCursor, undefined);
      const badResumeCursor = { opaque: "bad-native-resume-cursor" };
      yield* directory.upsert({
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
        resumeCursor: badResumeCursor,
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();

      const freshSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        resumeCursor: null,
        runtimeMode: "full-access",
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const freshAdapterInput = routing.codex.startSession.mock.calls[0]?.[0] as {
        cwd?: string;
        resumeCursor?: unknown;
      };
      assert.equal(Object.hasOwn(freshAdapterInput, "resumeCursor"), false);
      assert.equal(freshAdapterInput.cwd, "/tmp/project-explicit-fresh-start");
      assert.notDeepEqual(freshSession.resumeCursor, badResumeCursor);
      assert.equal(freshSession.pendingContextRecovery?.kind, "native-resume-timeout");
      assert.equal(freshSession.pendingContextRecovery?.sourceMessageId, null);

      const persisted = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(persisted, undefined);
      if (!persisted) return;
      assert.deepEqual(persisted.resumeCursor, freshSession.resumeCursor);
      assert.deepEqual(readPendingContextRecovery(persisted), freshSession.pendingContextRecovery);
      assert.equal(
        (persisted.runtimePayload as { cwd?: unknown }).cwd,
        "/tmp/project-explicit-fresh-start",
      );
      assert.deepEqual(
        (persisted.runtimePayload as { modelSelection?: unknown }).modelSelection,
        modelSelection,
      );

      const listed = (yield* provider.listSessions()).find(
        (session) => session.threadId === threadId,
      );
      assert.deepEqual(listed?.pendingContextRecovery, freshSession.pendingContextRecovery);

      const adopted = yield* provider.forkSessionBinding!({
        sourceThreadId: asThreadId("unused-source-for-existing-target"),
        targetThreadId: threadId,
        runtimeMode: "full-access",
      });
      assert.deepEqual(adopted?.pendingContextRecovery, freshSession.pendingContextRecovery);

      const deliveryMessageId = asMessageId("message-explicit-fresh-context-recovery");
      routing.codex.sendTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: String(CODEX_DRIVER),
            method: "thread/turn/start",
            detail: "simulated failure after the durable handoff claim",
          }),
        ),
      );
      const failedSend = yield* provider
        .sendTurn({
          threadId,
          messageId: deliveryMessageId,
          input: "bounded context handoff",
          attachments: [],
          contextRecovery: freshSession.pendingContextRecovery,
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(failedSend), true);
      const claimedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(claimedBinding, undefined);
      if (!claimedBinding) return;
      const claimedContextRecovery = readPendingContextRecovery(claimedBinding);
      assert.equal(claimedContextRecovery?.sourceMessageId, deliveryMessageId);

      const supersedingMessageId = asMessageId(
        "message-explicit-fresh-context-recovery-superseding",
      );
      yield* provider.sendTurn({
        threadId,
        messageId: supersedingMessageId,
        input: "newer bounded context handoff",
        attachments: [],
        ...(claimedContextRecovery !== undefined
          ? { contextRecovery: claimedContextRecovery }
          : {}),
      });
      const acceptedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(acceptedBinding, undefined);
      if (!acceptedBinding) return;
      assert.equal(readPendingContextRecovery(acceptedBinding), undefined);
    }),
  );

  it.effect("clears a pending handoff when the thread switches provider instances", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-context-recovery-provider-switch");
      const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

      const codexSession = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-context-recovery-provider-switch",
        resumeCursor: null,
        runtimeMode: "full-access",
      });
      assert.notEqual(codexSession.pendingContextRecovery, undefined);

      const claudeSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeInstanceId,
        threadId,
        cwd: "/tmp/project-context-recovery-provider-switch",
        runtimeMode: "full-access",
      });
      assert.equal(claudeSession.pendingContextRecovery, undefined);

      const switchedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(switchedBinding, undefined);
      if (!switchedBinding) return;
      assert.equal(switchedBinding.providerInstanceId, claudeInstanceId);
      assert.equal(readPendingContextRecovery(switchedBinding), undefined);
      assert.equal(
        (switchedBinding.runtimePayload as { pendingContextRecovery?: unknown })
          .pendingContextRecovery,
        null,
      );

      routing.claude.sendTurn.mockClear();
      yield* provider.sendTurn({
        threadId,
        messageId: asMessageId("message-after-context-recovery-provider-switch"),
        input: "continue on the selected provider",
        attachments: [],
      });
      assert.equal(routing.claude.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("serializes concurrent recovery sends before marker claim and clear", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-concurrent-context-recovery-sends");
      const firstMessageId = asMessageId("message-concurrent-context-recovery-first");
      const secondMessageId = asMessageId("message-concurrent-context-recovery-second");
      const session = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-concurrent-context-recovery-sends",
        resumeCursor: null,
        runtimeMode: "full-access",
      });
      const pendingContextRecovery = session.pendingContextRecovery;
      assert.notEqual(pendingContextRecovery, undefined);
      if (!pendingContextRecovery) return;

      const adapterEntered = yield* Deferred.make<void>();
      const releaseAdapter = yield* Deferred.make<void>();
      const secondStarted = yield* Deferred.make<void>();
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(adapterEntered, undefined);
          yield* Deferred.await(releaseAdapter);
          return {
            threadId: input.threadId,
            turnId: asTurnId("turn-concurrent-context-recovery-first"),
          };
        }),
      );

      const firstFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: firstMessageId,
          input: "first bounded recovery handoff",
          attachments: [],
          contextRecovery: pendingContextRecovery,
        }),
      );
      yield* Deferred.await(adapterEntered);
      const claimedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(claimedBinding, undefined);
      if (!claimedBinding) return;
      const claimedContextRecovery = readPendingContextRecovery(claimedBinding);
      assert.notEqual(claimedContextRecovery, undefined);
      if (!claimedContextRecovery) return;
      assert.equal(claimedContextRecovery.sourceMessageId, firstMessageId);
      const secondFiber = yield* Effect.forkScoped(
        Deferred.succeed(secondStarted, undefined).pipe(
          Effect.andThen(
            provider.sendTurn({
              threadId,
              messageId: secondMessageId,
              input: "newer bounded recovery handoff",
              attachments: [],
              contextRecovery: claimedContextRecovery,
            }),
          ),
        ),
      );
      yield* Deferred.await(secondStarted);
      yield* Effect.yieldNow;
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      yield* Deferred.succeed(releaseAdapter, undefined);
      const [firstExit, secondExit] = yield* Effect.all([
        Fiber.await(firstFiber),
        Fiber.await(secondFiber),
      ]);
      assert.equal(Exit.isSuccess(firstExit), true);
      assert.equal(Exit.isSuccess(secondExit), true);
      assert.deepEqual(
        routing.codex.sendTurn.mock.calls.map(
          (call) => (call[0] as ProviderSendTurnInput).messageId,
        ),
        [firstMessageId, secondMessageId],
      );

      const acceptedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(acceptedBinding, undefined);
      if (!acceptedBinding) return;
      assert.equal(readPendingContextRecovery(acceptedBinding), undefined);
    }),
  );

  it.effect("does not serialize an explicit Codex steer behind slow recovery delivery", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-codex-steer-during-recovery");
      const session = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-codex-steer-during-recovery",
        resumeCursor: null,
        runtimeMode: "full-access",
      });
      const pendingContextRecovery = session.pendingContextRecovery;
      assert.notEqual(pendingContextRecovery, undefined);
      if (!pendingContextRecovery) return;

      const recoveryEnteredAdapter = yield* Deferred.make<void>();
      const steerEnteredAdapter = yield* Deferred.make<void>();
      const releaseRecovery = yield* Deferred.make<void>();
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input) =>
        Deferred.succeed(recoveryEnteredAdapter, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRecovery)),
          Effect.as({
            threadId: input.threadId,
            turnId: asTurnId("turn-codex-slow-recovery"),
          }),
        ),
      );
      routing.codex.sendTurn.mockImplementationOnce((input, options) =>
        (options?.onNativeDispatch ?? Effect.void).pipe(
          Effect.andThen(Deferred.succeed(steerEnteredAdapter, undefined)),
          Effect.as({
            threadId: input.threadId,
            turnId: asTurnId("turn-codex-priority-steer"),
          }),
        ),
      );

      const recoveryFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-codex-slow-recovery"),
          input: "bounded recovery handoff",
          attachments: [],
          contextRecovery: pendingContextRecovery,
        }),
      );
      yield* Deferred.await(recoveryEnteredAdapter);
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: asTurnId("turn-codex-slow-recovery"),
      }));

      const markerlessExit = yield* provider
        .sendTurn({
          threadId,
          messageId: asMessageId("message-codex-unproven-steer"),
          input: "this raw input must not bypass recovery",
          attachments: [],
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(markerlessExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      const steerFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-codex-priority-steer"),
          input: "steer the live turn immediately",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: codexInstanceId,
            activeTurnId: asTurnId("turn-codex-slow-recovery"),
          },
        }),
      );
      yield* Deferred.await(steerEnteredAdapter);

      // Context recovery alone owns its serialization lock. A proven live
      // steer must reach the adapter while that recovery send is unresolved.
      assert.deepEqual(
        routing.codex.sendTurn.mock.calls.map(
          (call) => (call[0] as ProviderSendTurnInput).messageId,
        ),
        [asMessageId("message-codex-slow-recovery"), asMessageId("message-codex-priority-steer")],
      );

      yield* Deferred.succeed(releaseRecovery, undefined);
      const [recoveryExit, steerExit] = yield* Effect.all([
        Fiber.await(recoveryFiber),
        Fiber.await(steerFiber),
      ]);
      assert.equal(Exit.isSuccess(recoveryExit), true);
      assert.equal(Exit.isSuccess(steerExit), true);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("admits explicit live steers in FIFO order without awaiting either response", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-serialized-live-steers");
      const activeTurnId = asTurnId("turn-serialized-live-steers");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-serialized-live-steers",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId,
      }));

      const firstEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input, options) =>
        (options?.onNativeDispatch ?? Effect.void).pipe(
          Effect.andThen(Deferred.succeed(firstEntered, undefined)),
          Effect.andThen(Deferred.await(releaseFirst)),
          Effect.as({ threadId: input.threadId, turnId: activeTurnId }),
        ),
      );
      const liveSteerTarget = { providerInstanceId: codexInstanceId, activeTurnId };
      const firstMessageId = asMessageId("message-serialized-live-steer-first");
      const secondMessageId = asMessageId("message-serialized-live-steer-second");

      const firstFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: firstMessageId,
          input: "first steer",
          attachments: [],
          liveSteerTarget,
        }),
      );
      yield* Deferred.await(firstEntered);
      const secondFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: secondMessageId,
          input: "second steer",
          attachments: [],
          liveSteerTarget,
        }),
      );
      yield* Effect.yieldNow;
      assert.deepEqual(
        routing.codex.sendTurn.mock.calls.map(
          (call) => (call[0] as ProviderSendTurnInput).messageId,
        ),
        [firstMessageId, secondMessageId],
      );

      yield* Deferred.succeed(releaseFirst, undefined);
      const [firstExit, secondExit] = yield* Effect.all([
        Fiber.await(firstFiber),
        Fiber.await(secondFiber),
      ]);
      assert.equal(Exit.isSuccess(firstExit), true);
      assert.equal(Exit.isSuccess(secondExit), true);
      assert.deepEqual(
        routing.codex.sendTurn.mock.calls.map(
          (call) => (call[0] as ProviderSendTurnInput).messageId,
        ),
        [firstMessageId, secondMessageId],
      );
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("keeps live-steer FIFO locked when an adapter never acknowledges native dispatch", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-live-steer-without-native-ack");
      const activeTurnId = asTurnId("turn-live-steer-without-native-ack");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-live-steer-without-native-ack",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId,
      }));

      const firstEntered = yield* Deferred.make<void>();
      const secondEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input) =>
        Deferred.succeed(firstEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFirst)),
          Effect.as({ threadId: input.threadId, turnId: activeTurnId }),
        ),
      );
      routing.codex.sendTurn.mockImplementationOnce((input) =>
        Deferred.succeed(secondEntered, undefined).pipe(
          Effect.as({ threadId: input.threadId, turnId: activeTurnId }),
        ),
      );
      const liveSteerTarget = { providerInstanceId: codexInstanceId, activeTurnId };

      const firstFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-live-steer-without-native-ack-first"),
          input: "first steer",
          attachments: [],
          liveSteerTarget,
        }),
      );
      yield* Deferred.await(firstEntered);
      const secondFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-live-steer-without-native-ack-second"),
          input: "second steer",
          attachments: [],
          liveSteerTarget,
        }),
      );
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* Deferred.poll(secondEntered)));
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Deferred.await(secondEntered);
      const [firstExit, secondExit] = yield* Effect.all([
        Fiber.await(firstFiber),
        Fiber.await(secondFiber),
      ]);
      assert.equal(Exit.isSuccess(firstExit), true);
      assert.equal(Exit.isSuccess(secondExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 2);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect(
    "does not let an accepted send resurrect a session stopped while the adapter waited",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
        const threadId = asThreadId("thread-send-completes-after-stop");
        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-send-completes-after-stop",
          runtimeMode: "full-access",
        });

        const sendEntered = yield* Deferred.make<void>();
        const releaseSend = yield* Deferred.make<void>();
        routing.codex.sendTurn.mockClear();
        routing.codex.sendTurn.mockImplementationOnce((input) =>
          Deferred.succeed(sendEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSend)),
            Effect.as({
              threadId: input.threadId,
              turnId: asTurnId("turn-completed-after-stop"),
            }),
          ),
        );

        const sendFiber = yield* Effect.forkScoped(
          provider.sendTurn({
            threadId,
            messageId: asMessageId("message-completed-after-stop"),
            input: "wait while Stop wins",
            attachments: [],
          }),
        );
        yield* Deferred.await(sendEntered);
        yield* provider.stopSession({ threadId });
        yield* Deferred.succeed(releaseSend, undefined);
        assert.equal(Exit.isSuccess(yield* Fiber.await(sendFiber)), true);

        const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        assert.notEqual(binding, undefined);
        if (!binding) return;
        assert.equal(binding.status, "stopped");
        assert.equal(
          (binding.runtimePayload as { readonly activeTurnId?: unknown }).activeTurnId,
          null,
        );
      }),
  );

  it.effect(
    "serializes Stop before a same-instance restart and rejects the old accepted send generation",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
        const threadId = asThreadId("thread-stop-restart-generation-race");
        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-stop-restart-generation-race",
          runtimeMode: "full-access",
        });

        const initialBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        assert.notEqual(initialBinding, undefined);
        if (!initialBinding) return;
        const initialGeneration = readSessionGeneration(initialBinding);
        assert.typeOf(initialGeneration, "string");

        const sendEntered = yield* Deferred.make<void>();
        const releaseSend = yield* Deferred.make<void>();
        routing.codex.sendTurn.mockClear();
        routing.codex.sendTurn.mockImplementationOnce((input) =>
          Deferred.succeed(sendEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSend)),
            Effect.as({
              threadId: input.threadId,
              turnId: asTurnId("turn-old-generation-completed-late"),
            }),
          ),
        );
        const sendFiber = yield* Effect.forkScoped(
          provider.sendTurn({
            threadId,
            messageId: asMessageId("message-old-generation-completed-late"),
            input: "old generation send",
            attachments: [],
          }),
        );
        yield* Deferred.await(sendEntered);

        const originalStopSession = routing.codex.stopSession.getMockImplementation();
        const originalStartSession = routing.codex.startSession.getMockImplementation();
        if (originalStopSession === undefined || originalStartSession === undefined) {
          return yield* Effect.die("fake adapter lifecycle implementations are unavailable");
        }
        const stopEntered = yield* Deferred.make<void>();
        const releaseStop = yield* Deferred.make<void>();
        const restartEntered = yield* Deferred.make<void>();
        routing.codex.stopSession.mockClear();
        routing.codex.startSession.mockClear();
        routing.codex.stopSession.mockImplementationOnce((stoppedThreadId) =>
          Deferred.succeed(stopEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseStop)),
            Effect.andThen(originalStopSession(stoppedThreadId)),
          ),
        );
        routing.codex.startSession.mockImplementationOnce((input) =>
          Deferred.succeed(restartEntered, undefined).pipe(
            Effect.andThen(originalStartSession(input)),
          ),
        );

        const stopFiber = yield* Effect.forkScoped(provider.stopSession({ threadId }));
        yield* Deferred.await(stopEntered);
        const restartFiber = yield* Effect.forkScoped(
          provider.startSession(threadId, {
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            threadId,
            cwd: "/tmp/project-stop-restart-generation-race",
            runtimeMode: "full-access",
          }),
        );
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Deferred.poll(restartEntered)));

        yield* Deferred.succeed(releaseStop, undefined);
        assert.equal(Exit.isSuccess(yield* Fiber.await(stopFiber)), true);
        yield* Deferred.await(restartEntered);
        assert.equal(Exit.isSuccess(yield* Fiber.await(restartFiber)), true);

        const restartedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        assert.notEqual(restartedBinding, undefined);
        if (!restartedBinding) return;
        const restartedGeneration = readSessionGeneration(restartedBinding);
        assert.typeOf(restartedGeneration, "string");
        assert.notEqual(restartedGeneration, initialGeneration);

        yield* Deferred.succeed(releaseSend, undefined);
        assert.equal(Exit.isSuccess(yield* Fiber.await(sendFiber)), true);

        const finalBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        assert.notEqual(finalBinding, undefined);
        if (!finalBinding) return;
        assert.equal(finalBinding.status, "running");
        assert.equal(readSessionGeneration(finalBinding), restartedGeneration);
        assert.notEqual(
          (finalBinding.runtimePayload as { readonly activeTurnId?: unknown }).activeTurnId,
          asTurnId("turn-old-generation-completed-late"),
        );
        yield* provider.stopSession({ threadId });
      }),
  );

  it.effect("captures the exact admitted route capability and generation", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-native-dispatch-route");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-native-dispatch-route",
        runtimeMode: "full-access",
      });
      let admittedRoute: ProviderService.ProviderServiceNativeDispatchRoute | undefined;

      yield* provider.sendTurn(
        {
          threadId,
          messageId: asMessageId("message-native-dispatch-route"),
          input: "capture the exact native route",
          attachments: [],
        },
        {
          onNativeDispatchRoute: (route) => {
            admittedRoute = route;
          },
        },
      );

      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(binding, undefined);
      assert.notEqual(admittedRoute, undefined);
      if (binding === undefined || admittedRoute === undefined) return;
      assert.equal(admittedRoute.providerInstanceId, codexInstanceId);
      assert.equal(admittedRoute.sessionGeneration, readSessionGeneration(binding));
      assert.equal(admittedRoute.messageDeliveryReceipts, false);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("publishes a distinct recovery receipt for each accepted turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("test-review:receipt");
      const messageId = asMessageId(`active-turn-recovery-delivery:${threadId}:vibe:review:round`);
      yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-recovery-receipt",
        runtimeMode: "full-access",
      });
      const receipts = yield* provider.streamEvents.pipe(
        Stream.filter(
          (event) => event.type === "message.delivered" && event.payload.messageId === messageId,
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      for (const id of ["first", "second"]) {
        routing.claude.sendTurn.mockImplementationOnce((_input, options) =>
          Effect.gen(function* () {
            yield* options?.onNativeDispatch ?? Effect.void;
            return { threadId, turnId: asTurnId(id) };
          }),
        );
        yield* provider.sendTurn({ threadId, messageId, input: "recover", attachments: [] });
      }
      const events = Array.from(yield* Fiber.join(receipts));
      assert.deepEqual(
        events.map((e) => e.turnId),
        [asTurnId("first"), asTurnId("second")],
      );
      assert.equal(new Set(events.map((e) => e.eventId)).size, 2);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("publishes one canonical receipt per successful receipt-capable send", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-canonical-delivery-receipt");
      const firstMessageId = asMessageId("message-canonical-delivery-first");
      const secondMessageId = asMessageId("message-canonical-delivery-second");
      yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-canonical-delivery-receipt",
        runtimeMode: "full-access",
      });

      const firstReceiptPublished = yield* Deferred.make<void>();
      const receiptsFiber = yield* provider.streamEvents.pipe(
        Stream.filter((event) => event.type === "message.delivered"),
        Stream.tap((event) =>
          event.type === "message.delivered" && event.payload.messageId === firstMessageId
            ? Deferred.succeed(firstReceiptPublished, undefined)
            : Effect.void,
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;

      const originalClaudeSend = routing.claude.sendTurn.getMockImplementation();
      if (originalClaudeSend === undefined) {
        return yield* Effect.die("fake Claude send implementation is unavailable");
      }
      routing.claude.sendTurn.mockImplementationOnce((input, options) =>
        Effect.gen(function* () {
          yield* options?.onNativeDispatch ?? Effect.void;
          routing.claude.emit({
            type: "message.delivered",
            eventId: asEventId("fake-delivered-before-service-return"),
            provider: CLAUDE_AGENT_DRIVER,
            createdAt: "2026-01-01T00:00:00.000Z",
            threadId,
            turnId: asTurnId("turn-canonical-delivery-first"),
            payload: { messageId: firstMessageId },
            providerRefs: {},
          });
          yield* Deferred.await(firstReceiptPublished);
          return {
            threadId: input.threadId,
            turnId: asTurnId("turn-canonical-delivery-first"),
          };
        }),
      );

      yield* provider.sendTurn({
        threadId,
        messageId: firstMessageId,
        input: "first accepted prompt",
        attachments: [],
      });
      routing.claude.emit({
        type: "message.delivered",
        eventId: asEventId("fake-delivered-late-duplicate"),
        provider: CLAUDE_AGENT_DRIVER,
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId,
        turnId: asTurnId("turn-canonical-delivery-first"),
        payload: { messageId: firstMessageId },
        providerRefs: {},
      });
      yield* provider.sendTurn({
        threadId,
        messageId: secondMessageId,
        input: "second accepted prompt",
        attachments: [],
      });

      const receipts = Array.from(yield* Fiber.join(receiptsFiber));
      assert.deepEqual(
        receipts.map((event) =>
          event.type === "message.delivered" ? event.payload.messageId : undefined,
        ),
        [firstMessageId, secondMessageId],
      );
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("serializes Stop after an in-flight provider-switch start", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-provider-switch-start-stop-race");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-switch-start-stop-race",
        runtimeMode: "full-access",
      });

      const originalClaudeStart = routing.claude.startSession.getMockImplementation();
      if (originalClaudeStart === undefined) {
        return yield* Effect.die("fake Claude start implementation is unavailable");
      }
      const switchEntered = yield* Deferred.make<void>();
      const releaseSwitch = yield* Deferred.make<void>();
      routing.claude.startSession.mockClear();
      routing.claude.stopSession.mockClear();
      routing.claude.startSession.mockImplementationOnce((input) =>
        Deferred.succeed(switchEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseSwitch)),
          Effect.andThen(originalClaudeStart(input)),
        ),
      );

      const switchFiber = yield* Effect.forkScoped(
        provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project-provider-switch-start-stop-race",
          runtimeMode: "full-access",
        }),
      );
      yield* Deferred.await(switchEntered);
      const stopCompleted = yield* Deferred.make<void>();
      const stopFiber = yield* Effect.forkScoped(
        provider
          .stopSession({ threadId })
          .pipe(Effect.tap(() => Deferred.succeed(stopCompleted, undefined))),
      );
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* Deferred.poll(stopCompleted)));
      assert.equal(routing.claude.stopSession.mock.calls.length, 0);

      yield* Deferred.succeed(releaseSwitch, undefined);
      assert.equal(Exit.isSuccess(yield* Fiber.await(switchFiber)), true);
      assert.equal(Exit.isSuccess(yield* Fiber.await(stopFiber)), true);
      assert.equal(routing.claude.stopSession.mock.calls.length, 1);

      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(binding, undefined);
      if (!binding) return;
      assert.equal(binding.provider, CLAUDE_AGENT_DRIVER);
      assert.equal(binding.providerInstanceId, claudeAgentInstanceId);
      assert.equal(binding.status, "stopped");
    }),
  );

  it.effect("recovers the provider-switch winner instead of resurrecting a captured route", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-send-recovery-provider-switch-race");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-send-recovery-provider-switch-race",
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();
      routing.claude.sendTurn.mockClear();

      const originalClaudeStart = routing.claude.startSession.getMockImplementation();
      if (originalClaudeStart === undefined) {
        return yield* Effect.die("fake Claude start implementation is unavailable");
      }
      const switchEntered = yield* Deferred.make<void>();
      const releaseSwitch = yield* Deferred.make<void>();
      routing.claude.startSession.mockImplementationOnce((input) =>
        Deferred.succeed(switchEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseSwitch)),
          Effect.andThen(originalClaudeStart(input)),
        ),
      );

      const switchFiber = yield* Effect.forkScoped(
        provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project-send-recovery-provider-switch-race",
          runtimeMode: "full-access",
        }),
      );
      yield* Deferred.await(switchEntered);
      const sendFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-send-recovery-provider-switch-race"),
          input: "route to the provider-switch winner",
          attachments: [],
        }),
      );
      yield* Effect.yieldNow;
      assert.equal(routing.codex.startSession.mock.calls.length, 0);

      yield* Deferred.succeed(releaseSwitch, undefined);
      assert.equal(Exit.isSuccess(yield* Fiber.await(switchFiber)), true);
      assert.equal(Exit.isSuccess(yield* Fiber.await(sendFiber)), true);

      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(binding, undefined);
      if (binding === undefined) return;
      assert.equal(binding.provider, CLAUDE_AGENT_DRIVER);
      assert.equal(binding.providerInstanceId, claudeAgentInstanceId);
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      assert.equal(routing.claude.sendTurn.mock.calls.length, 1);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("retries SessionNotFound on a provider switch that wins after native dispatch", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-send-missing-after-provider-switch");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-send-missing-after-provider-switch",
        runtimeMode: "full-access",
      });

      const firstAttemptEntered = yield* Deferred.make<void>();
      const releaseMissingResult = yield* Deferred.make<void>();
      const admittedRoutes: Array<ProviderService.ProviderServiceNativeDispatchRoute> = [];
      routing.codex.sendTurn.mockClear();
      routing.claude.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input) =>
        Deferred.succeed(firstAttemptEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseMissingResult)),
          Effect.andThen(
            Effect.fail(
              new ProviderAdapterSessionNotFoundError({
                provider: CODEX_DRIVER,
                threadId: input.threadId,
              }),
            ),
          ),
        ),
      );

      const sendFiber = yield* Effect.forkScoped(
        provider.sendTurn(
          {
            threadId,
            messageId: asMessageId("message-send-missing-after-provider-switch"),
            input: "deliver exactly once to the provider-switch winner",
            attachments: [],
          },
          {
            onNativeDispatchRoute: (route) => {
              admittedRoutes.push(route);
            },
          },
        ),
      );
      yield* Deferred.await(firstAttemptEntered);

      yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-send-missing-after-provider-switch",
        runtimeMode: "full-access",
      });
      const switchedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(switchedBinding, undefined);
      if (switchedBinding === undefined) return;
      assert.equal(switchedBinding.providerInstanceId, claudeAgentInstanceId);

      yield* Deferred.succeed(releaseMissingResult, undefined);
      assert.equal(Exit.isSuccess(yield* Fiber.await(sendFiber)), true);

      const finalBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(finalBinding, undefined);
      if (finalBinding === undefined) return;
      const finalGeneration = readSessionGeneration(finalBinding);
      assert.typeOf(finalGeneration, "string");
      if (finalGeneration === undefined) return;
      assert.equal(finalBinding.provider, CLAUDE_AGENT_DRIVER);
      assert.equal(finalBinding.providerInstanceId, claudeAgentInstanceId);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      assert.equal(routing.claude.sendTurn.mock.calls.length, 1);
      assert.equal(admittedRoutes.length, 2);
      assert.deepEqual(admittedRoutes.at(-1), {
        providerInstanceId: claudeAgentInstanceId,
        sessionGeneration: finalGeneration,
        messageDeliveryReceipts: true,
      });
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("does not let an old send overwrite a provider switch that wins completion", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-send-completes-after-provider-switch");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-send-completes-after-provider-switch",
        runtimeMode: "full-access",
      });

      const sendEntered = yield* Deferred.make<void>();
      const releaseSend = yield* Deferred.make<void>();
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input) =>
        Deferred.succeed(sendEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseSend)),
          Effect.as({
            threadId: input.threadId,
            turnId: asTurnId("turn-old-provider-completed-late"),
          }),
        ),
      );

      const sendFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-old-provider-completed-late"),
          input: "old provider send",
          attachments: [],
        }),
      );
      yield* Deferred.await(sendEntered);
      yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-send-completes-after-provider-switch",
        runtimeMode: "full-access",
      });
      yield* Deferred.succeed(releaseSend, undefined);
      assert.equal(Exit.isSuccess(yield* Fiber.await(sendFiber)), true);

      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(binding, undefined);
      if (!binding) return;
      assert.equal(binding.provider, CLAUDE_AGENT_DRIVER);
      assert.equal(binding.providerInstanceId, claudeAgentInstanceId);
      assert.notEqual(
        (binding.runtimePayload as { readonly activeTurnId?: unknown }).activeTurnId,
        asTurnId("turn-old-provider-completed-late"),
      );
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("lets a switched provider bypass the prior provider's unacknowledged steer lane", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-provider-switch-bypasses-steer-lane");
      const codexTurnId = asTurnId("turn-provider-switch-old-codex");
      const claudeTurnId = asTurnId("turn-provider-switch-new-claude");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-switch-bypasses-steer-lane",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: codexTurnId,
      }));

      const oldSteerEntered = yield* Deferred.make<void>();
      const releaseOldSteer = yield* Deferred.make<void>();
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input) =>
        Deferred.succeed(oldSteerEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseOldSteer)),
          Effect.as({ threadId: input.threadId, turnId: codexTurnId }),
        ),
      );
      const oldSteerFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-provider-switch-old-steer"),
          input: "old provider correction",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: codexInstanceId,
            activeTurnId: codexTurnId,
          },
        }),
      );
      yield* Deferred.await(oldSteerEntered);

      yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-provider-switch-bypasses-steer-lane",
        runtimeMode: "full-access",
      });
      routing.claude.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: claudeTurnId,
      }));
      const newSteerEntered = yield* Deferred.make<void>();
      routing.claude.sendTurn.mockClear();
      routing.claude.sendTurn.mockImplementationOnce((input, options) =>
        (options?.onNativeDispatch ?? Effect.void).pipe(
          Effect.andThen(Deferred.succeed(newSteerEntered, undefined)),
          Effect.as({ threadId: input.threadId, turnId: claudeTurnId }),
        ),
      );

      const newSteer = yield* provider.sendTurn({
        threadId,
        messageId: asMessageId("message-provider-switch-new-steer"),
        input: "new provider correction",
        attachments: [],
        liveSteerTarget: {
          providerInstanceId: claudeAgentInstanceId,
          activeTurnId: claudeTurnId,
        },
      });
      yield* Deferred.await(newSteerEntered);
      assert.equal(newSteer.turnId, claudeTurnId);

      yield* Deferred.succeed(releaseOldSteer, undefined);
      assert.equal(Exit.isSuccess(yield* Fiber.await(oldSteerFiber)), true);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("runs the pre-dispatch hook once and prevents adapter admission when it fails", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-failed-before-native-dispatch");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-failed-before-native-dispatch",
        runtimeMode: "full-access",
      });
      const hookRuns = yield* Ref.make(0);
      routing.codex.sendTurn.mockClear();
      const hookFailure = new ProviderAdapterRequestError({
        provider: CODEX_DRIVER,
        method: "beforeNativeDispatch",
        detail: "synthetic resume was superseded before provider admission",
      });

      const exit = yield* provider
        .sendTurn(
          {
            threadId,
            messageId: asMessageId("message-failed-before-native-dispatch"),
            input: "synthetic resume",
            attachments: [],
          },
          {
            beforeNativeDispatch: Ref.update(hookRuns, (count) => count + 1).pipe(
              Effect.andThen(Effect.fail(hookFailure)),
            ),
          },
        )
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(exit), true);
      assert.equal(yield* Ref.get(hookRuns), 1);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("fails a live steer closed when its exact turn is no longer active", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-stale-live-steer");
      routing.codex.startSession.mockClear();
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-stale-live-steer",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: asTurnId("turn-newer-than-steer"),
      }));
      routing.codex.sendTurn.mockClear();

      const exit = yield* provider
        .sendTurn({
          threadId,
          messageId: asMessageId("message-stale-live-steer"),
          input: "must not reach the newer turn",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: codexInstanceId,
            activeTurnId: asTurnId("turn-stale-steer-target"),
          },
        })
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(exit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      assert.equal(routing.codex.startSession.mock.calls.length, 1);

      yield* routing.codex.stopAll();
      const missingSessionExit = yield* provider
        .sendTurn({
          threadId,
          messageId: asMessageId("message-live-steer-after-teardown"),
          input: "must not recover a replacement session",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: codexInstanceId,
            activeTurnId: asTurnId("turn-newer-than-steer"),
          },
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(missingSessionExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      assert.equal(routing.codex.startSession.mock.calls.length, 1);
    }),
  );

  it.effect("does not persist a live steer rejected at native acceptance", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-live-steer-native-rejection");
      const activeTurnId = asTurnId("turn-live-steer-native-rejection");
      routing.codex.startSession.mockClear();
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-live-steer-native-rejection",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId,
      }));
      const bindingBefore = yield* directory.getBinding(threadId);
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: CODEX_DRIVER,
            method: "turn/steer",
            detail: "native prompt iterator rejected the stale target",
          }),
        ),
      );

      const exit = yield* provider
        .sendTurn({
          threadId,
          messageId: asMessageId("message-live-steer-native-rejection"),
          input: "must remain parked",
          attachments: [],
          liveSteerTarget: {
            providerInstanceId: codexInstanceId,
            activeTurnId,
          },
        })
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(exit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      assert.deepEqual(yield* directory.getBinding(threadId), bindingBefore);
      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      routing.codex.sendTurn.mockClear();
    }),
  );

  it.effect(
    "does not start duplicate recovery while an explicit session restart is in flight",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const threadId = asThreadId("thread-restart-recovery-serialization");
        routing.codex.startSession.mockClear();
        const startInput = {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-restart-recovery-serialization",
          runtimeMode: "full-access" as const,
        };
        yield* provider.startSession(threadId, startInput);

        const restartEntered = yield* Deferred.make<void>();
        const releaseRestart = yield* Deferred.make<void>();
        const defaultStartSession = routing.codex.startSession.getMockImplementation();
        assert.notEqual(defaultStartSession, undefined);
        if (!defaultStartSession) return;
        routing.codex.startSession.mockImplementationOnce((input) =>
          routing.codex
            .stopAll()
            .pipe(
              Effect.andThen(Deferred.succeed(restartEntered, undefined)),
              Effect.andThen(Deferred.await(releaseRestart)),
              Effect.andThen(defaultStartSession(input)),
            ),
        );

        const restartFiber = yield* Effect.forkScoped(provider.startSession(threadId, startInput));
        yield* Deferred.await(restartEntered);
        const queuedSendFiber = yield* Effect.forkScoped(
          provider.sendTurn({
            threadId,
            messageId: asMessageId("message-during-explicit-restart"),
            input: "deliver after the one restart finishes",
            attachments: [],
          }),
        );
        yield* Effect.yieldNow;
        assert.equal(routing.codex.startSession.mock.calls.length, 2);
        assert.equal(routing.codex.sendTurn.mock.calls.length, 0);

        yield* Deferred.succeed(releaseRestart, undefined);
        const [restartExit, sendExit] = yield* Effect.all([
          Fiber.await(restartFiber),
          Fiber.await(queuedSendFiber),
        ]);
        assert.equal(Exit.isSuccess(restartExit), true);
        assert.equal(Exit.isSuccess(sendExit), true);
        assert.equal(routing.codex.startSession.mock.calls.length, 2);
        assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
        yield* provider.stopSession({ threadId });
      }),
  );

  it.effect("adopts a matching lifecycle winner with its fresh cursor and recovery marker", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-coalesced-lifecycle-winner");
      routing.codex.startSession.mockClear();
      const startInput = {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-coalesced-lifecycle-winner",
        runtimeMode: "full-access" as const,
      };
      yield* provider.startSession(threadId, startInput);

      const restartEntered = yield* Deferred.make<void>();
      const releaseRestart = yield* Deferred.make<void>();
      const defaultStartSession = routing.codex.startSession.getMockImplementation();
      assert.notEqual(defaultStartSession, undefined);
      if (!defaultStartSession) return;
      routing.codex.startSession.mockImplementationOnce((input) =>
        routing.codex
          .stopAll()
          .pipe(
            Effect.andThen(Deferred.succeed(restartEntered, undefined)),
            Effect.andThen(Deferred.await(releaseRestart)),
            Effect.andThen(defaultStartSession(input)),
          ),
      );

      const restartFiber = yield* Effect.forkScoped(
        provider.startSession(threadId, { ...startInput, resumeCursor: null }),
      );
      yield* Deferred.await(restartEntered);
      const coalescedFiber = yield* Effect.forkScoped(
        provider.startSession(threadId, startInput, { reuseMatchingSession: true }),
      );
      yield* Effect.yieldNow;
      assert.equal(routing.codex.startSession.mock.calls.length, 2);

      yield* Deferred.succeed(releaseRestart, undefined);
      const [restarted, coalesced] = yield* Effect.all([
        Fiber.join(restartFiber),
        Fiber.join(coalescedFiber),
      ]);
      assert.equal(routing.codex.startSession.mock.calls.length, 2);
      assert.deepEqual(coalesced.resumeCursor, restarted.resumeCursor);
      assert.deepEqual(coalesced.pendingContextRecovery, restarted.pendingContextRecovery);
      assert.equal(coalesced.pendingContextRecovery?.kind, "native-resume-timeout");
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("never coalesces an explicit fresh-session sentinel", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-explicit-fresh-not-coalesced");
      routing.codex.startSession.mockClear();
      const startInput = {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-explicit-fresh-not-coalesced",
        runtimeMode: "full-access" as const,
      };
      const initial = yield* provider.startSession(threadId, startInput);
      const fresh = yield* provider.startSession(
        threadId,
        { ...startInput, resumeCursor: null },
        { reuseMatchingSession: true },
      );

      assert.equal(routing.codex.startSession.mock.calls.length, 2);
      assert.notEqual(initial.resumeCursor, undefined);
      assert.equal(
        Object.hasOwn(routing.codex.startSession.mock.calls[1]?.[0] ?? {}, "resumeCursor"),
        false,
      );
      assert.equal(fresh.pendingContextRecovery?.kind, "native-resume-timeout");
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("does not restart a matching lifecycle winner that already began a turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-running-lifecycle-winner");
      routing.codex.startSession.mockClear();
      const startInput = {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-running-lifecycle-winner",
        runtimeMode: "full-access" as const,
      };
      yield* provider.startSession(threadId, startInput);
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: asTurnId("turn-running-lifecycle-winner"),
      }));

      const exit = yield* provider
        .startSession(threadId, startInput, { reuseMatchingSession: true })
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(exit), true);
      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("does not serialize ordinary Cursor sends behind a long-running turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-concurrent-cursor-steer");
      yield* provider.startSession(threadId, {
        provider: CURSOR_DRIVER,
        providerInstanceId: ProviderInstanceId.make("cursor"),
        threadId,
        cwd: "/tmp/project-concurrent-cursor-steer",
        runtimeMode: "full-access",
      });

      const adapterEntered = yield* Deferred.make<void>();
      const releaseAdapter = yield* Deferred.make<void>();
      routing.cursor.sendTurn.mockClear();
      routing.cursor.sendTurn.mockImplementationOnce((input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(adapterEntered, undefined);
          yield* Deferred.await(releaseAdapter);
          return {
            threadId: input.threadId,
            turnId: asTurnId("turn-concurrent-cursor-first"),
          };
        }),
      );

      const firstFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-concurrent-cursor-first"),
          input: "start the long Cursor turn",
          attachments: [],
        }),
      );
      yield* Deferred.await(adapterEntered);
      const secondFiber = yield* Effect.forkScoped(
        provider.sendTurn({
          threadId,
          messageId: asMessageId("message-concurrent-cursor-second"),
          input: "steer the in-flight Cursor turn",
          attachments: [],
        }),
      );
      yield* Effect.yieldNow;
      assert.equal(routing.cursor.sendTurn.mock.calls.length, 2);

      yield* Deferred.succeed(releaseAdapter, undefined);
      const [firstExit, secondExit] = yield* Effect.all([
        Fiber.await(firstFiber),
        Fiber.await(secondFiber),
      ]);
      assert.equal(Exit.isSuccess(firstExit), true);
      assert.equal(Exit.isSuccess(secondExit), true);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect(
    "invalidates a timed-out native resume without raw fallback and preserves the handoff when fresh start fails",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
        const threadId = asThreadId("thread-native-resume-timeout-persisted");
        const sourceMessageId = asMessageId("message-native-resume-timeout-persisted");
        const badResumeCursor = { opaque: "bad-native-resume-cursor-persisted" };
        const modelSelection = createModelSelection(codexInstanceId, "gpt-5.6", [
          { id: "reasoningEffort", value: "high" },
        ]);
        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-native-resume-timeout-persisted",
          modelSelection,
          runtimeMode: "full-access",
        });
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
          resumeCursor: badResumeCursor,
        });
        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();
        routing.codex.sendTurn.mockClear();
        routing.codex.startSession.mockImplementationOnce(() =>
          Effect.fail(makeLocalResumeTimeout()),
        );

        const resumeExit = yield* provider
          .sendTurn({
            threadId,
            messageId: sourceMessageId,
            input: "continue from the persisted cursor",
            attachments: [],
          })
          .pipe(Effect.exit);

        assert.equal(Exit.isFailure(resumeExit), true);
        assert.equal(routing.codex.startSession.mock.calls.length, 1);
        assert.deepEqual(
          routing.codex.startSession.mock.calls[0]?.[0].resumeCursor,
          badResumeCursor,
        );
        assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
        const invalidated = Option.getOrUndefined(yield* directory.getBinding(threadId));
        assert.notEqual(invalidated, undefined);
        if (!invalidated) return;
        const pendingContextRecovery = readPendingContextRecovery(invalidated);
        assert.equal(invalidated.resumeCursor, null);
        assert.equal(pendingContextRecovery?.kind, "native-resume-timeout");
        assert.equal(pendingContextRecovery?.sourceMessageId, sourceMessageId);
        assert.equal(pendingContextRecovery?.providerInstanceId, codexInstanceId);
        assert.equal(
          (invalidated.runtimePayload as { cwd?: unknown }).cwd,
          "/tmp/project-native-resume-timeout-persisted",
        );
        assert.deepEqual(
          (invalidated.runtimePayload as { modelSelection?: unknown }).modelSelection,
          modelSelection,
        );

        routing.codex.startSession.mockClear();
        routing.codex.startSession.mockImplementationOnce(() =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: String(CODEX_DRIVER),
              method: "thread/start",
              detail: "simulated fresh-start failure",
            }),
          ),
        );
        const freshExit = yield* provider
          .startSession(threadId, {
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            threadId,
            resumeCursor: null,
            runtimeMode: "full-access",
          })
          .pipe(Effect.exit);

        assert.equal(Exit.isFailure(freshExit), true);
        assert.equal(routing.codex.startSession.mock.calls.length, 1);
        const freshAdapterInput = routing.codex.startSession.mock.calls[0]?.[0] as {
          cwd?: string;
          resumeCursor?: unknown;
        };
        assert.equal(Object.hasOwn(freshAdapterInput, "resumeCursor"), false);
        assert.equal(freshAdapterInput.cwd, "/tmp/project-native-resume-timeout-persisted");
        const afterFreshFailure = Option.getOrUndefined(yield* directory.getBinding(threadId));
        assert.notEqual(afterFreshFailure, undefined);
        if (!afterFreshFailure) return;
        assert.equal(afterFreshFailure.resumeCursor, null);
        assert.deepEqual(readPendingContextRecovery(afterFreshFailure), pendingContextRecovery);
        assert.equal(
          (afterFreshFailure.runtimePayload as { cwd?: unknown }).cwd,
          "/tmp/project-native-resume-timeout-persisted",
        );
        assert.deepEqual(
          (afterFreshFailure.runtimePayload as { modelSelection?: unknown }).modelSelection,
          modelSelection,
        );
      }),
  );

  it.effect("invalidates the persisted cursor when direct native resume start times out", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-direct-native-resume-timeout");
      const badResumeCursor = { opaque: "bad-direct-native-resume-cursor" };
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-direct-native-resume-timeout",
        runtimeMode: "full-access",
      });
      yield* directory.upsert({
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
        resumeCursor: badResumeCursor,
      });
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.startSession.mockImplementationOnce(() =>
        Effect.fail(makeLocalResumeTimeout()),
      );

      const startExit = yield* provider
        .startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(startExit), true);
      assert.deepEqual(routing.codex.startSession.mock.calls[0]?.[0].resumeCursor, badResumeCursor);
      const invalidated = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(invalidated, undefined);
      if (!invalidated) return;
      assert.equal(invalidated.resumeCursor, null);
      assert.equal(readPendingContextRecovery(invalidated)?.sourceMessageId, null);
      assert.equal(
        (invalidated.runtimePayload as { cwd?: unknown }).cwd,
        "/tmp/project-direct-native-resume-timeout",
      );
    }),
  );

  it.effect("rechecks a recovery marker created while resolving the send route", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-context-recovery-route-recheck");
      const session = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-context-recovery-route-recheck",
        resumeCursor: null,
        runtimeMode: "full-access",
      });
      const pendingContextRecovery = session.pendingContextRecovery;
      assert.notEqual(pendingContextRecovery, undefined);
      if (!pendingContextRecovery) return;
      yield* directory.upsert({
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
        runtimePayload: { pendingContextRecovery: null },
      });
      routing.codex.hasSession.mockImplementationOnce(() =>
        directory
          .upsert({
            threadId,
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            resumeCursor: null,
            runtimePayload: { pendingContextRecovery },
          })
          .pipe(Effect.orDie, Effect.as(true)),
      );
      routing.codex.sendTurn.mockClear();

      const rawExit = yield* provider
        .sendTurn({
          threadId,
          input: "must be stopped by the post-resolution check",
          attachments: [],
        })
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(rawExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(binding, undefined);
      if (!binding) return;
      assert.deepEqual(readPendingContextRecovery(binding), pendingContextRecovery);
    }),
  );

  it.effect("requires the exact timed-out handoff and clears it only after acceptance", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      const threadId = asThreadId("thread-native-resume-timeout-handoff");
      const sourceMessageId = asMessageId("message-native-resume-timeout-handoff");
      const modelSelection = createModelSelection(codexInstanceId, "gpt-5.6", [
        { id: "reasoningEffort", value: "high" },
      ]);
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-native-resume-timeout-handoff",
        modelSelection,
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();
      routing.codex.startSession.mockImplementationOnce(() =>
        Effect.fail(makeLocalResumeTimeout()),
      );

      const timeoutExit = yield* provider
        .sendTurn({
          threadId,
          messageId: sourceMessageId,
          input: "resume and establish the bounded handoff",
          attachments: [],
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(timeoutExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      const invalidated = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(invalidated, undefined);
      if (!invalidated) return;
      const pendingContextRecovery = readPendingContextRecovery(invalidated);
      assert.notEqual(pendingContextRecovery, undefined);
      if (!pendingContextRecovery) return;
      assert.equal(pendingContextRecovery.sourceMessageId, sourceMessageId);

      routing.codex.startSession.mockClear();
      const freshSession = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        resumeCursor: null,
        runtimeMode: "full-access",
      });
      assert.deepEqual(freshSession.pendingContextRecovery, pendingContextRecovery);

      routing.codex.sendTurn.mockClear();
      const rawExit = yield* provider
        .sendTurn({
          threadId,
          messageId: sourceMessageId,
          input: "raw retry must not pass",
          attachments: [],
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(rawExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);

      const wrongIdentityExit = yield* provider
        .sendTurn({
          threadId,
          messageId: sourceMessageId,
          input: "wrong recovery identity must not pass",
          attachments: [],
          contextRecovery: {
            ...pendingContextRecovery,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(wrongIdentityExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);

      yield* provider.sendTurn({
        threadId,
        messageId: sourceMessageId,
        input: "bounded context handoff",
        attachments: [],
        contextRecovery: pendingContextRecovery,
      });
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      const accepted = Option.getOrUndefined(yield* directory.getBinding(threadId));
      assert.notEqual(accepted, undefined);
      if (!accepted) return;
      assert.equal(readPendingContextRecovery(accepted), undefined);
      assert.equal(
        (accepted.runtimePayload as { cwd?: unknown }).cwd,
        "/tmp/project-native-resume-timeout-handoff",
      );
      assert.deepEqual(
        (accepted.runtimePayload as { modelSelection?: unknown }).modelSelection,
        modelSelection,
      );

      const staleTagExit = yield* provider
        .sendTurn({
          threadId,
          messageId: sourceMessageId,
          input: "stale handoff tag must not replay",
          attachments: [],
          contextRecovery: pendingContextRecovery,
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(staleTagExit), true);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("retries sendTurn after the adapter reports the session missing", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const initial = yield* provider.startSession(asThreadId("thread-send-turn-missing"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-send-turn-missing"),
        cwd: "/tmp/project-send-turn-missing",
        runtimeMode: "full-access",
      });

      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input: ProviderSendTurnInput) =>
        Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider: String(CODEX_DRIVER),
            threadId: input.threadId,
          }),
        ),
      );

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "hello after restart",
        attachments: [],
      });

      assert.equal(routing.codex.sendTurn.mock.calls.length, 2);
    }),
  );

  it.effect("revalidates native admission before a SessionNotFound recovery retry", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const threadId = asThreadId("thread-send-turn-missing-superseded");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-send-turn-missing-superseded",
        runtimeMode: "full-access",
      });

      const admissionChecks = yield* Ref.make(0);
      let laterRealEventObserved = false;
      routing.codex.sendTurn.mockClear();
      routing.codex.sendTurn.mockImplementationOnce((input: ProviderSendTurnInput) =>
        Effect.sync(() => {
          laterRealEventObserved = true;
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderAdapterSessionNotFoundError({
                provider: String(CODEX_DRIVER),
                threadId: input.threadId,
              }),
            ),
          ),
        ),
      );

      const superseded = new ProviderAdapterRequestError({
        provider: CODEX_DRIVER,
        method: "beforeNativeDispatch",
        detail: "a later real user event superseded this synthetic retry",
      });
      const exit = yield* provider
        .sendTurn(
          {
            threadId,
            messageId: asMessageId("message-send-turn-missing-superseded"),
            input: "synthetic retry must be revalidated",
            attachments: [],
          },
          {
            beforeNativeDispatch: Ref.update(admissionChecks, (count) => count + 1).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  laterRealEventObserved ? Effect.fail(superseded) : Effect.void,
                ),
              ),
            ),
          },
        )
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(exit), true);
      assert.equal(yield* Ref.get(admissionChecks), 2);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      yield* provider.stopSession({ threadId });
    }),
  );

  it.effect("lists no sessions after adapter runtime clears", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });
      yield* provider.startSession(asThreadId("thread-2"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-2"),
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      yield* routing.claude.stopAll();

      const remaining = yield* provider.listSessions();
      assert.equal(remaining.length, 0);
    }),
  );

  it.effect("persists runtime status transitions in provider_session_runtime", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;

      const threadId = asThreadId("thread-runtime-status");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const runningRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runningRuntime), true);
      if (Option.isSome(runningRuntime)) {
        assert.equal(runningRuntime.value.status, "running");
        assert.deepEqual(runningRuntime.value.resumeCursor, session.resumeCursor);
        const payload = runningRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            cwd: string;
            model: string | null;
            activeTurnId: string | null;
            lastError: string | null;
            lastRuntimeEvent: string | null;
          };
          assert.equal(runtimePayload.cwd, session.cwd);
          assert.equal(runtimePayload.model, null);
          assert.equal(runtimePayload.activeTurnId, `turn-${String(session.threadId)}`);
          assert.equal(runtimePayload.lastError, null);
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.sendTurn");
        }
      }
    }),
  );

  it.effect("reuses persisted resume cursor when startSession is called after a restart", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-provider-service-start-"),
      );
      const dbPath = NodePath.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const firstRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("claudeAgent")]: firstClaude.adapter,
      });
      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(
          Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, firstRegistry),
        ),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      );

      const initial = yield* Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        return yield* provider.startSession(asThreadId("thread-claude-start"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-claude-start"),
          cwd: "/tmp/project-claude-start",
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(firstProviderLayer));

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        yield* provider.listSessions();
      }).pipe(Effect.provide(firstProviderLayer));

      const secondClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const secondRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("claudeAgent")]: secondClaude.adapter,
      });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(
          Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, secondRegistry),
        ),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      );

      secondClaude.startSession.mockClear();

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        yield* provider.startSession(initial.threadId, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: initial.threadId,
          cwd: "/tmp/project-claude-start",
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(secondProviderLayer));

      assert.equal(secondClaude.startSession.mock.calls.length, 1);
      const resumedStartInput = secondClaude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.cwd, "/tmp/project-claude-start");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }

      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses persisted cwd when startSession resumes a claude session without cwd input",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-provider-service-cwd-"),
        );
        const dbPath = NodePath.join(tempDir, "orchestration.sqlite");
        const persistenceLayer = makeSqlitePersistenceLive(dbPath);
        const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
          Layer.provide(persistenceLayer),
        );

        const firstClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const firstRegistry = makeAdapterRegistryMock({
          [ProviderDriverKind.make("claudeAgent")]: firstClaude.adapter,
        });
        const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provide(runtimeRepositoryLayer),
        );
        const firstProviderLayer = makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, firstRegistry),
          ),
          Layer.provide(firstDirectoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
        );

        const initial = yield* Effect.gen(function* () {
          const provider = yield* ProviderService.ProviderService;
          return yield* provider.startSession(asThreadId("thread-claude-cwd"), {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: asThreadId("thread-claude-cwd"),
            cwd: "/tmp/project-claude-cwd",
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(firstProviderLayer));

        const secondClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const secondRegistry = makeAdapterRegistryMock({
          [ProviderDriverKind.make("claudeAgent")]: secondClaude.adapter,
        });
        const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provide(runtimeRepositoryLayer),
        );
        const secondProviderLayer = makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, secondRegistry),
          ),
          Layer.provide(secondDirectoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
        );

        secondClaude.startSession.mockClear();

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService.ProviderService;
          yield* provider.startSession(initial.threadId, {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: initial.threadId,
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(secondProviderLayer));

        assert.equal(secondClaude.startSession.mock.calls.length, 1);
        const resumedStartInput = secondClaude.startSession.mock.calls[0]?.[0];
        assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
        if (resumedStartInput && typeof resumedStartInput === "object") {
          const startPayload = resumedStartInput as {
            provider?: string;
            cwd?: string;
            resumeCursor?: unknown;
            threadId?: string;
          };
          assert.equal(startPayload.provider, "claudeAgent");
          assert.equal(startPayload.cwd, "/tmp/project-claude-cwd");
          assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
          assert.equal(startPayload.threadId, initial.threadId);
        }

        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const fanout = makeProviderServiceLayer();
fanout.layer("ProviderServiceLive fanout", (it) => {
  it.effect("fans out adapter turn completion events", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const eventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Ref.update(eventsRef, (current) => [...current, event]),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(50);

      const completedEvent: LegacyProviderRuntimeEvent = {
        type: "turn.completed",
        eventId: asEventId("evt-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      };

      fanout.codex.emit(completedEvent);
      yield* advanceTestClock(50);

      const events = yield* Ref.get(eventsRef);
      yield* Fiber.interrupt(consumer);

      assert.equal(
        events.some((entry) => entry.type === "turn.completed"),
        true,
      );
      assert.equal(
        events.some(
          (entry) =>
            entry.type === "turn.completed" && entry.providerInstanceId === codexInstanceId,
        ),
        true,
      );
    }),
  );

  it.effect("fans out canonical runtime events in emission order", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-seq"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-seq"),
        runtimeMode: "full-access",
      });

      const receivedRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) => Ref.update(receivedRef, (current) => [...current, event])),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      fanout.codex.emit({
        type: "tool.started",
        eventId: asEventId("evt-seq-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "tool.completed",
        eventId: asEventId("evt-seq-2"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-seq-3"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });

      yield* Fiber.join(consumer);
      const received = yield* Ref.get(receivedRef);
      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-seq-1"), asEventId("evt-seq-2"), asEventId("evt-seq-3")],
      );
    }),
  );

  it.effect("keeps subscriber delivery ordered and isolates failing subscribers", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const receivedByHealthy: string[] = [];
      const expectedEventIds = new Set<string>(["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"]);
      const healthyFiber = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            receivedByHealthy.push(event.eventId);
          }),
        ),
        Effect.forkChild,
      );
      const failingFiber = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runForEach(() => Effect.fail("listener crash")),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      const events: ReadonlyArray<LegacyProviderRuntimeEvent> = [
        {
          type: "tool.completed",
          eventId: asEventId("evt-ordered-1"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          toolKind: "command",
          title: "Ran command",
          detail: "echo one",
        },
        {
          type: "message.delta",
          eventId: asEventId("evt-ordered-2"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          delta: "hello",
        },
        {
          type: "turn.completed",
          eventId: asEventId("evt-ordered-3"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          status: "completed",
        },
      ];

      for (const event of events) {
        fanout.codex.emit(event);
      }
      const failingResult = yield* Effect.result(Fiber.join(failingFiber));
      assert.equal(failingResult._tag, "Failure");
      yield* Fiber.join(healthyFiber);

      assert.deepEqual(
        receivedByHealthy.filter((eventId) => expectedEventIds.has(eventId)).slice(0, 3),
        ["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"],
      );
    }),
  );

  it.effect("records provider metrics with the routed provider label", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-metrics"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-metrics"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      yield* provider.interruptTurn({ threadId: session.threadId });
      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-1"),
        decision: "accept",
      });
      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-2"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 1,
      });
      yield* provider.stopSession({ threadId: session.threadId });

      const snapshots = yield* Metric.snapshot;

      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "interrupt",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "approval-response",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "user-input-response",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "rollback",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_sessions_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "stop",
          outcome: "success",
        }),
        true,
      );
    }),
  );

  it.effect(
    "records sendTurn metrics with the resolved provider when modelSelection is omitted",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;

        const session = yield* provider.startSession(asThreadId("thread-send-metrics"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-send-metrics"),
          cwd: "/tmp/project-send-metrics",
          runtimeMode: "full-access",
        });

        yield* provider.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        const snapshots = yield* Metric.snapshot;

        assert.equal(
          hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
            outcome: "success",
          }),
          true,
        );
        assert.equal(
          hasMetricSnapshot(snapshots, "t3_provider_turn_duration", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
          }),
          true,
        );
      }),
  );
});

const validation = makeProviderServiceLayer();
validation.layer("ProviderServiceLive validation", (it) => {
  it.effect("rejects session starts without an explicit provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      validation.codex.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-missing-instance-id"), {
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-missing-instance-id"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(failure.issue, "Provider instance id is required for provider 'codex'.");
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("rejects mismatched provider kind and provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      validation.codex.startSession.mockClear();
      validation.claude.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-instance-mismatch"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-instance-mismatch"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(
        failure.issue,
        "Provider instance 'claudeAgent' belongs to driver 'claudeAgent', not 'codex'.",
      );
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
      assert.equal(validation.claude.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("returns ProviderValidationError for invalid input payloads", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;

      const failure = yield* Effect.result(
        provider.startSession(asThreadId("thread-validation"), {
          threadId: asThreadId("thread-validation"),
          provider: "invalid-provider",
          runtimeMode: "full-access",
        } as never),
      );

      assert.equal(failure._tag, "Failure");
      if (failure._tag !== "Failure") {
        return;
      }
      assert.equal(failure.failure._tag, "ProviderValidationError");
      if (failure.failure._tag !== "ProviderValidationError") {
        return;
      }
      assert.equal(failure.failure.operation, "ProviderService.startSession");
      assert.equal(failure.failure.issue.includes("invalid-provider"), true);
    }),
  );

  it.effect("accepts startSession when adapter has not emitted provider thread id yet", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;

      validation.codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.sync(() => {
          const now = "2026-01-01T00:00:00.000Z";
          return {
            provider: ProviderDriverKind.make("codex"),
            status: "ready",
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            cwd: input.cwd ?? process.cwd(),
            createdAt: now,
            updatedAt: now,
          } satisfies ProviderSession;
        }),
      );

      const session = yield* provider.startSession(asThreadId("thread-missing"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-missing"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, asThreadId("thread-missing"));

      const runtime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runtime), true);
      if (Option.isSome(runtime)) {
        assert.equal(runtime.value.threadId, session.threadId);
      }
    }),
  );
});

it.effect(
  "ProviderServiceLive discards a session's history so the next start is fresh with a digest",
  () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-provider-service-discard-"),
      );
      const dbPath = NodePath.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
        Layer.provide(persistenceLayer),
      );
      const codex = makeFakeCodexAdapter();
      const registry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: codex.adapter,
      });
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      );

      const threadId = asThreadId("thread-discard");
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService.ProviderService;
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          threadId,
        });
        codex.updateSession(threadId, (existing) => ({
          ...existing,
          status: "ready",
          resumeCursor: { opaque: "history-the-provider-rejects" },
          updatedAt: "2026-01-01T00:00:01.000Z",
        }));
        codex.stopSession.mockClear();

        // Deep Code's HTTP 413 and Muse's route-incompatible replay both mean
        // the transcript itself is what fails; forgetting it is the recovery.
        const discarded = yield* provider.discardSessionHistory({
          threadId,
          sourceMessageId: MessageId.make("message-1"),
          reason: "Prompt too long: the maximum context length is 262144 tokens",
        });
        assert.equal(discarded, "discarded");
        assert.equal(codex.stopSession.mock.calls.length, 1);
        assert.equal(
          yield* provider.discardSessionHistory({
            threadId: asThreadId("thread-without-binding"),
            sourceMessageId: null,
          }),
          false,
        );
      }).pipe(Effect.provide(providerLayer));

      const binding = yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
        return yield* directory.getBinding(threadId);
      }).pipe(Effect.provide(directoryLayer));
      assert.equal(Option.isSome(binding), true);
      if (Option.isSome(binding)) {
        // No cursor to resume from, and a recovery note naming the message
        // whose delivery lifts it: exactly the state a timed-out resume leaves.
        assert.equal(binding.value.resumeCursor ?? null, null);
        const payload = binding.value.runtimePayload as {
          readonly pendingContextRecovery?: {
            readonly kind?: string;
            readonly sourceMessageId?: string | null;
            readonly reason?: string;
          };
        };
        assert.equal(payload.pendingContextRecovery?.kind, "native-resume-timeout");
        assert.equal(payload.pendingContextRecovery?.sourceMessageId, "message-1");
        // The cause rides along so the fresh session knows what not to repeat.
        assert.equal(
          payload.pendingContextRecovery?.reason,
          "Prompt too long: the maximum context length is 262144 tokens",
        );
      }

      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive compacts a session in place before falling back to a reset", () =>
  Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3-provider-service-compact-"),
    );
    const dbPath = NodePath.join(tempDir, "orchestration.sqlite");
    const persistenceLayer = makeSqlitePersistenceLive(dbPath);
    const runtimeRepositoryLayer = ProviderSessionRuntime.layer.pipe(
      Layer.provide(persistenceLayer),
    );
    const codex = makeFakeCodexAdapter();
    const compactSessionHistory = vi.fn(() => Effect.succeed(true));
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: { ...codex.adapter, compactSessionHistory },
    });
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
    );

    const threadId = asThreadId("thread-compact");
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService.ProviderService;
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
        threadId,
      });
      codex.updateSession(threadId, (existing) => ({
        ...existing,
        status: "ready",
        resumeCursor: { opaque: "history-the-provider-rejects" },
        updatedAt: "2026-01-01T00:00:01.000Z",
      }));
      codex.stopSession.mockClear();

      // Compaction keeps the session: no stop, no cursor reset, and the
      // adapter is asked exactly once for this thread.
      const outcome = yield* provider.discardSessionHistory({
        threadId,
        sourceMessageId: MessageId.make("message-1"),
        reason: "Prompt too long: the maximum context length is 262144 tokens",
      });
      assert.equal(outcome, "compacted");
      assert.equal(compactSessionHistory.mock.calls.length, 1);
      assert.equal(codex.stopSession.mock.calls.length, 0);
    }).pipe(Effect.provide(providerLayer));

    const binding = yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
      return yield* directory.getBinding(threadId);
    }).pipe(Effect.provide(directoryLayer));
    assert.equal(Option.isSome(binding), true);
    if (Option.isSome(binding)) {
      assert.deepEqual(binding.value.resumeCursor, { opaque: "history-the-provider-rejects" });
      const payload = binding.value.runtimePayload as {
        readonly pendingContextRecovery?: unknown;
      };
      assert.equal(payload.pendingContextRecovery ?? undefined, undefined);
    }

    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);
