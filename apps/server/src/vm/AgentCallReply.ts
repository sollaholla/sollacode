import {
  AGENT_CALL_QUICK_REPLIES,
  AGENT_CALL_REPLY_DRAFT_ACTIVITY_KIND,
  AgentCallError,
  CommandId,
  EventId,
  MessageId,
  ORCHESTRATOR_THREAD_ID,
  UserInputQuestion,
  VmAgentBlockerId,
  VmAgentNotificationId,
  type AgentCallReplyInput,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import { parseContactChangeRequest } from "@t3tools/shared/contactChangeRequest";
import { isOrchestratorCaller } from "@t3tools/shared/orchestratorCaller";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/unstable/sql";

import { WebPush } from "../notifications/WebPush.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { openRequest, voiceAnswerableRequest } from "./AgentCallLive.ts";
import { AgentCalls, MISSED_CALL_NOTIFICATION_PREFIX } from "./AgentCalls.ts";
import { VmAgentWorkspace } from "./VmAgentWorkspace.ts";

export const AGENT_CALL_REPLY_MESSAGE_ID_PREFIX = "call-reply:";

const decodeQuestions = Schema.decodeUnknownOption(
  Schema.Struct({ questions: Schema.Array(UserInputQuestion) }),
);
const presets = new Set<string>(AGENT_CALL_QUICK_REPLIES);

/** Submit a written reply once. Structured answers stay with the request that rang. */
export const replyToAgentCall = Effect.fn("AgentCalls.reply")(function* (
  input: AgentCallReplyInput,
) {
  const calls = yield* AgentCalls;
  const agents = yield* VmAgentStore;
  const workspace = yield* VmAgentWorkspace;
  const webPush = yield* Effect.serviceOption(WebPush);
  const projections = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const fail = (detail: string) => Effect.fail(new AgentCallError({ detail }));

  const record = yield* calls.getForReply(input.callId);
  if (Option.isNone(record)) {
    return yield* fail("This call is too old to reply to. Write in the chat instead.");
  }
  yield* calls.decline(input.callId);

  const id = `${AGENT_CALL_REPLY_MESSAGE_ID_PREFIX}${input.callId}`;
  const commandId = CommandId.make(id);
  const messageId = MessageId.make(id);
  const existing = yield* sql<{ readonly found: number }>`
    SELECT 1 AS found
    WHERE EXISTS (SELECT 1 FROM projection_thread_messages WHERE message_id = ${messageId})
       OR EXISTS (
         SELECT 1 FROM orchestration_command_receipts
         WHERE command_id = ${commandId} AND status = 'accepted'
       )`.pipe(
    Effect.mapError(
      () =>
        new AgentCallError({ detail: "Could not check whether the reply was sent. Try again." }),
    ),
  );
  if (existing.length > 0) return;

  const { call, inputTarget, key: callKey } = record.value;
  const text = input.text.trim();
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const dispatch = (command: OrchestrationCommand) =>
    engine.dispatch(command).pipe(
      Effect.asVoid,
      Effect.mapError(
        () => new AgentCallError({ detail: "The reply could not be sent. Try again." }),
      ),
    );

  if (inputTarget !== null && !presets.has(text)) {
    const { threadId, requestId } = inputTarget;
    const thread = yield* projections
      .getThreadDetailById(threadId, { messageLimit: 1, activityLimit: 200 })
      .pipe(
        Effect.mapError(
          () => new AgentCallError({ detail: "Could not load the question. Try again." }),
        ),
      );
    const request = Option.isSome(thread)
      ? openRequest(thread.value.activities, "user-input", {
          requestId,
          latestTurnId: thread.value.latestTurn?.turnId,
        })
      : undefined;
    if (!request) return yield* fail("This question is no longer open. Reply in the chat instead.");
    if (!voiceAnswerableRequest(request, null) || parseContactChangeRequest(request.payload)) {
      return yield* fail("Open the question card in chat to respond.");
    }

    const decoded = decodeQuestions(request.payload);
    const firstQuestion = Option.isSome(decoded) ? decoded.value.questions[0] : undefined;
    if (!firstQuestion) return yield* fail("Open the chat to answer this question.");
    const option = firstQuestion.options.find(
      (entry) => entry.label.localeCompare(text, undefined, { sensitivity: "accent" }) === 0,
    );
    const acceptsText = voiceAnswerableRequest(
      request,
      Option.isSome(thread) ? (thread.value.session?.providerName ?? null) : null,
    );
    if (!acceptsText && !option) {
      return yield* fail("Use one of the choices on the question card in chat.");
    }

    const label = option?.label ?? text;
    if (Option.isSome(decoded) && decoded.value.questions.length > 1) {
      return yield* dispatch({
        type: "thread.activity.append",
        commandId,
        threadId,
        activity: {
          id: EventId.make(id),
          tone: "info",
          kind: AGENT_CALL_REPLY_DRAFT_ACTIVITY_KIND,
          summary: "Call reply saved on the question card",
          payload: { requestId, questionId: firstQuestion.id, answer: label },
          turnId: request.turnId,
          createdAt,
        },
        createdAt,
      });
    }
    return yield* dispatch({
      type: "thread.user-input.respond",
      commandId,
      threadId,
      requestId,
      answers: { [firstQuestion.id]: option && firstQuestion.multiSelect ? [label] : label },
      createdAt,
    });
  }

  const threadId =
    inputTarget?.threadId ??
    (isOrchestratorCaller(call.vmAgentId)
      ? ORCHESTRATOR_THREAD_ID
      : yield* agents.getById(call.vmAgentId).pipe(
          Effect.map((agent) => (Option.isSome(agent) ? agent.value.threadId : null)),
          Effect.orElseSucceed(() => null),
        ));
  if (threadId === null) return yield* fail("This agent has no chat to reply in.");
  const shell = yield* projections
    .getThreadShellById(threadId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(shell)) return yield* fail("This agent's chat is gone.");

  yield* dispatch({
    type: "thread.turn.start",
    commandId,
    threadId: shell.value.id,
    message: {
      messageId,
      role: "user",
      text: `Quick reply to your call: ${text}`,
      attachments: [],
    },
    runtimeMode: shell.value.runtimeMode,
    interactionMode: shell.value.interactionMode,
    createdAt,
  });

  if (!isOrchestratorCaller(call.vmAgentId)) {
    const blockerId =
      call.requestTarget?.kind === "blocker"
        ? call.requestTarget.blockerId
        : call.reason === "blocker" && callKey?.startsWith("blocker:")
          ? VmAgentBlockerId.make(callKey.slice("blocker:".length))
          : null;
    if (blockerId !== null) {
      yield* workspace
        .resolveBlocker({
          vmAgentId: call.vmAgentId,
          blockerId,
          resolvedBy: "user",
        })
        .pipe(Effect.ignoreCause({ log: true }));
      if (Option.isSome(webPush)) {
        yield* webPush.value.cancel(`blocker:${blockerId}`).pipe(Effect.ignoreCause({ log: true }));
      }
    }
    const missedNotificationId = VmAgentNotificationId.make(
      `${MISSED_CALL_NOTIFICATION_PREFIX}${call.callId}`,
    );
    const hasMissedNotification = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found
      FROM vm_agent_notifications
      WHERE vm_agent_id = ${call.vmAgentId}
        AND notification_id = ${missedNotificationId}
        AND archived_at IS NULL
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    if (hasMissedNotification.length > 0) {
      yield* workspace
        .updateNotification({
          vmAgentId: call.vmAgentId,
          notificationId: missedNotificationId,
          read: true,
          archived: true,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    if (call.status === "missed" && Option.isSome(webPush)) {
      yield* webPush.value
        .cancel(`call:${call.callId}:missed`)
        .pipe(Effect.ignoreCause({ log: true }));
    }
  }
});
