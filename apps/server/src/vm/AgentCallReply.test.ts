import { assert, it } from "@effect/vitest";
import {
  AGENT_CALL_QUICK_REPLIES,
  AGENT_CALL_REPLY_DRAFT_ACTIVITY_KIND,
  AgentCallError,
  ApprovalRequestId,
  CommandId,
  EventId,
  AgentCallId,
  ORCHESTRATOR_THREAD_ID,
  ThreadId,
  VmAgentBlockerId,
  VmAgentId,
  type AgentCall,
  type OrchestrationCommand,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { callReplyDraft } from "@t3tools/shared/agentCallReply";
import { ORCHESTRATOR_CALLER_ID } from "@t3tools/shared/orchestratorCaller";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql";

import { WebPush } from "../notifications/WebPush.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { AgentCalls, type AgentCallInputTarget } from "./AgentCalls.ts";
import { AGENT_CALL_REPLY_MESSAGE_ID_PREFIX, replyToAgentCall } from "./AgentCallReply.ts";
import { VmAgentWorkspace } from "./VmAgentWorkspace.ts";

const agentThread = ThreadId.make("thread-scout");
const call = (callId: string, vmAgentId: string): AgentCall => ({
  callId: AgentCallId.make(callId),
  vmAgentId: VmAgentId.make(vmAgentId),
  direction: "incoming",
  reason: "blocker",
  topic: "Sign in to Google",
  status: "ringing",
  answeredBy: null,
  createdAt: "2026-11-19T10:00:00.000Z",
  answeredAt: null,
  endedAt: null,
  expiresAt: "2026-11-19T10:00:45.000Z",
});

function run(
  sql: SqlClient.SqlClient,
  callId: string,
  text: string,
  calls: ReadonlyArray<AgentCall>,
  inputTarget: AgentCallInputTarget | null = null,
  activities: ReadonlyArray<OrchestrationThreadActivity> = [],
  options?: { readonly key?: string | null },
) {
  const dispatched: OrchestrationCommand[] = [];
  const declined: string[] = [];
  const resolvedBlockers: Array<{ vmAgentId: string; blockerId: string; resolvedBy: string }> = [];
  const updatedNotifications: Array<{
    vmAgentId: string;
    notificationId: string;
    read?: boolean;
    archived?: boolean;
  }> = [];
  const cancelledPushes: string[] = [];
  const layer = Layer.mergeAll(
    Layer.mock(AgentCalls)({
      getForReply: (id) =>
        Effect.succeed(
          Option.map(Option.fromNullishOr(calls.find((entry) => entry.callId === id)), (call) => ({
            call,
            inputTarget,
            key: options?.key ?? null,
          })),
        ),
      decline: (id) => Effect.sync(() => void declined.push(id)),
    }),
    Layer.mock(VmAgentStore)({
      getById: () => Effect.succeed(Option.some({ threadId: agentThread } as never)),
    }),
    Layer.mock(VmAgentWorkspace)({
      resolveBlocker: (input) =>
        Effect.sync(() => {
          resolvedBlockers.push({
            vmAgentId: input.vmAgentId,
            blockerId: input.blockerId,
            resolvedBy: input.resolvedBy,
          });
          return Option.none();
        }),
      updateNotification: (input) =>
        Effect.sync(() => {
          updatedNotifications.push({
            vmAgentId: input.vmAgentId,
            notificationId: input.notificationId,
            ...(input.read === undefined ? {} : { read: input.read }),
            ...(input.archived === undefined ? {} : { archived: input.archived }),
          });
        }),
    }),
    Layer.mock(WebPush)({
      cancel: (key) => Effect.sync(() => void cancelledPushes.push(key)),
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadDetailById: () =>
        Effect.succeed(
          Option.some({
            activities,
            latestTurn: null,
            session: null,
          } as never),
        ),
      getThreadShellById: (threadId) =>
        Effect.succeed(
          Option.some({
            id: threadId,
            runtimeMode: "full-access",
            interactionMode: "default",
          } as never),
        ),
    }),
    Layer.mock(OrchestrationEngineService)({
      dispatch: (command) =>
        Effect.gen(function* () {
          dispatched.push(command);
          // Like the projector: the message now exists.
          if (command.type === "thread.turn.start") {
            yield* sql`INSERT INTO projection_thread_messages
              (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
              VALUES (${command.message.messageId}, ${command.threadId}, 'user', ${command.message.text},
                0, '2026-11-19T10:00:01.000Z', '2026-11-19T10:00:01.000Z')`;
          }
          yield* sql`INSERT INTO orchestration_command_receipts
            (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
            VALUES (${command.commandId}, 'thread', ${"threadId" in command ? command.threadId : agentThread},
              '2026-11-19T10:00:01.000Z', ${dispatched.length}, 'accepted')`;
          return { sequence: dispatched.length };
        }).pipe(Effect.orDie),
    }),
  );
  const reply = replyToAgentCall({ callId: AgentCallId.make(callId), text: text as never });
  return {
    reply,
    layer,
    dispatched,
    declined,
    resolvedBlockers,
    updatedNotifications,
    cancelledPushes,
  };
}

it.effect("posts the reply to the caller's chat, stops the ring, and posts it only once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { reply, layer, dispatched, declined } = run(sql, "call-1", "Can't talk, text me", [
      call("call-1", "agent-scout"),
    ]);
    yield* reply.pipe(Effect.provide(layer));
    yield* reply.pipe(Effect.provide(layer));
    assert.deepStrictEqual(declined, ["call-1", "call-1"]);
    assert.strictEqual(dispatched.length, 1);
    const [turn] = dispatched;
    if (turn?.type !== "thread.turn.start") return assert.fail("no turn started");
    assert.strictEqual(turn.threadId, agentThread);
    assert.strictEqual(turn.message.messageId, `${AGENT_CALL_REPLY_MESSAGE_ID_PREFIX}call-1`);
    assert.strictEqual(turn.message.text, "Quick reply to your call: Can't talk, text me");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("replies to the orchestrator in its own chat", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { reply, layer, dispatched } = run(sql, "call-2", "Later", [
      call("call-2", ORCHESTRATOR_CALLER_ID),
    ]);
    yield* reply.pipe(Effect.provide(layer));
    const [turn] = dispatched;
    assert.strictEqual(
      turn?.type === "thread.turn.start" ? turn.threadId : null,
      ORCHESTRATOR_THREAD_ID,
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("says when the call is too old to reply to", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { reply, layer, dispatched } = run(sql, "gone", "Hello", []);
    const error = yield* reply.pipe(Effect.provide(layer), Effect.flip);
    assert.instanceOf(error, AgentCallError);
    assert.strictEqual(dispatched.length, 0);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

const exactRequest = {
  threadId: ThreadId.make("side-chat"),
  requestId: ApprovalRequestId.make("restarted-worker"),
};
const now = "2026-11-19T10:00:00.000Z";
const firstQuestion = {
  id: "worker",
  header: "Worker",
  question: "Should I restart it?",
  options: [{ label: "Restart it", description: "Start the worker again." }],
};
const request = (
  questions = [firstQuestion],
  requestId: string = exactRequest.requestId,
): OrchestrationThreadActivity => ({
  id: EventId.make(requestId),
  kind: "user-input.requested",
  summary: "Input requested",
  tone: "approval",
  payload: { requestId, questions },
  turnId: null,
  createdAt: now,
});

it.effect(
  "answers the original question in its side chat once, even when a newer request exists",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { reply, layer, dispatched } = run(
        sql,
        "call-answer",
        "Yes restart it",
        [call("call-answer", "agent-scout")],
        exactRequest,
        [request(), request([firstQuestion], "other-request")],
      );
      yield* reply.pipe(Effect.provide(layer));
      yield* reply.pipe(Effect.provide(layer));
      assert.lengthOf(dispatched, 1);
      const response = dispatched[0];
      if (response?.type !== "thread.user-input.respond") return assert.fail("expected a response");
      assert.strictEqual(response.commandId, CommandId.make("call-reply:call-answer"));
      assert.strictEqual(response.threadId, exactRequest.threadId);
      assert.strictEqual(response.requestId, exactRequest.requestId);
      assert.deepStrictEqual(response.answers, { worker: "Yes restart it" });
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("saves the first answer without submitting or filling the second", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const second = { ...firstQuestion, id: "report", question: "Should I include a report?" };
    const { reply, layer, dispatched } = run(
      sql,
      "call-draft",
      "Yes restart it",
      [call("call-draft", "agent-scout")],
      exactRequest,
      [request([firstQuestion, second])],
    );
    yield* reply.pipe(Effect.provide(layer));
    yield* reply.pipe(Effect.provide(layer));
    assert.lengthOf(dispatched, 1);
    const command = dispatched[0];
    if (command?.type !== "thread.activity.append") return assert.fail("expected draft activity");
    assert.strictEqual(command.threadId, exactRequest.threadId);
    assert.strictEqual(command.activity.kind, AGENT_CALL_REPLY_DRAFT_ACTIVITY_KIND);
    assert.deepStrictEqual(callReplyDraft([command.activity], exactRequest.requestId), {
      worker: { customAnswer: "Yes restart it" },
    });
    assert.deepStrictEqual(callReplyDraft([command.activity], "other-request"), {});
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("does not send a reply to a resolved or replacement question", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { reply, layer, dispatched } = run(
      sql,
      "call-old",
      "Restart it",
      [call("call-old", "agent-scout")],
      exactRequest,
      [
        request(),
        {
          ...request(),
          id: EventId.make("resolved"),
          kind: "user-input.resolved",
        },
        request([firstQuestion], "other-request"),
      ],
    );
    const error = yield* reply.pipe(Effect.provide(layer), Effect.flip);
    assert.include(error.detail, "no longer open");
    assert.deepStrictEqual(dispatched, []);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("keeps a preset deferral as a chat message", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { reply, layer, dispatched } = run(
      sql,
      "call-defer",
      AGENT_CALL_QUICK_REPLIES[0],
      [call("call-defer", "agent-scout")],
      exactRequest,
      [request()],
    );
    yield* reply.pipe(Effect.provide(layer));
    const command = dispatched[0];
    if (command?.type !== "thread.turn.start") return assert.fail("expected a chat message");
    assert.strictEqual(command.threadId, exactRequest.threadId);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "clears the blocker card and associated notifications when replying to a blocker call",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const blockerId = VmAgentBlockerId.make("blocker-42");
      const blockerCall: AgentCall = {
        ...call("call-blocker", "agent-scout"),
        status: "missed",
        requestTarget: {
          kind: "blocker",
          threadId: agentThread,
          blockerId,
          title: "Sign in to Google",
        },
      };
      yield* sql`INSERT INTO vm_agents (vm_agent_id, name, name_lower, handle, purpose, vm_id, thread_id,
      status, control_mode, created_at, updated_at) VALUES
      ('agent-scout', 'Scout', 'scout', 'scout', 'test', 'vm', ${agentThread}, 'running', 'agent',
       '2026-11-19T10:00:00.000Z', '2026-11-19T10:00:00.000Z')`;
      yield* sql`INSERT INTO vm_agent_notifications
      (notification_id, vm_agent_id, kind, title, body, deep_link, dedupe_key, created_at)
      VALUES ('missed-call:call-blocker', 'agent-scout', 'agent-message', 'Missed call from Scout',
        'Sign in to Google', '/agents/agent-scout', 'missed-call:call-blocker', '2026-11-19T10:00:45.000Z')`;
      const { reply, layer, dispatched, resolvedBlockers, updatedNotifications, cancelledPushes } =
        run(sql, "call-blocker", "Fix is on the way", [blockerCall]);
      yield* reply.pipe(Effect.provide(layer));
      assert.lengthOf(dispatched, 1);
      assert.deepStrictEqual(resolvedBlockers, [
        { vmAgentId: "agent-scout", blockerId, resolvedBy: "user" },
      ]);
      assert.deepStrictEqual(updatedNotifications, [
        {
          vmAgentId: "agent-scout",
          notificationId: "missed-call:call-blocker",
          read: true,
          archived: true,
        },
      ]);
      assert.deepStrictEqual(cancelledPushes, ["blocker:blocker-42", "call:call-blocker:missed"]);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("also clears the blocker when only the call key identifies it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { reply, layer, resolvedBlockers, cancelledPushes } = run(
      sql,
      "call-blocker-key",
      "Handled it",
      [call("call-blocker-key", "agent-scout")],
      null,
      [],
      { key: "blocker:blocker-99" },
    );
    yield* reply.pipe(Effect.provide(layer));
    assert.deepStrictEqual(resolvedBlockers, [
      { vmAgentId: "agent-scout", blockerId: "blocker-99", resolvedBy: "user" },
    ]);
    assert.deepStrictEqual(cancelledPushes, ["blocker:blocker-99"]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
