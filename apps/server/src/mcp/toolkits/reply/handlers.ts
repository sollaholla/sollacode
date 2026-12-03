import {
  CommandId,
  MESSAGE_REPLY_EXCERPT_MAX_CHARS,
  MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import { hasChatSender } from "@t3tools/shared/senderIntroduction";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/unstable/sql";

import { isSyntheticAgentLoopUserMessage } from "../../../orchestration/agentModeContinuation.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { replyExcerpt, resolveReplyTarget, type ReplyThreadMessage } from "./resolveReplyTarget.ts";
import { ReplyToolkit } from "./tools.ts";
import { ReplyToMessageError, type ReplyToMessageInput } from "./types.ts";

/** How far back a reply may reach: the chat's newest messages, both sides. */
const REPLY_WINDOW_MESSAGES = 400;

interface MessageRow {
  readonly messageId: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
  readonly inputOrigin: string | null;
  readonly senderThreadId: string | null;
  readonly senderThreadTitle: string | null;
}

/** Written by the person: not an app prompt, a scheduled task, or another chat. */
export const isFromPerson = (row: MessageRow): boolean =>
  row.role === "user" &&
  row.text.trim().length > 0 &&
  row.inputOrigin !== "agent-loop" &&
  !isSyntheticAgentLoopUserMessage({
    role: "user",
    messageId: row.messageId,
    text: row.text,
    inputOrigin: row.inputOrigin,
  }) &&
  !hasChatSender(row);

export const replyToMessage = Effect.fn("ReplyToolkit.replyToMessage")(function* (
  input: ReplyToMessageInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  const threadId: ThreadId = invocation.threadId;
  const failed = (operation: string) => () => new ReplyToMessageError({ threadId, operation });

  const rows = yield* sql<MessageRow>`
    SELECT message_id AS "messageId", role, text, created_at AS "createdAt",
      input_origin AS "inputOrigin", sender_thread_id AS "senderThreadId",
      sender_thread_title AS "senderThreadTitle"
    FROM projection_thread_messages
    WHERE thread_id = ${threadId} AND is_streaming = 0
    ORDER BY created_at DESC, message_id DESC
    LIMIT ${REPLY_WINDOW_MESSAGES}`.pipe(Effect.mapError(failed("reading this chat's messages")));
  const messages: ReadonlyArray<ReplyThreadMessage> = rows.toReversed().map((row) => ({
    messageId: row.messageId,
    role: row.role,
    text: row.text,
    createdAt: row.createdAt,
    fromPerson: isFromPerson(row),
  }));

  const resolution = resolveReplyTarget(messages, {
    messageId: input.messageId,
    quote: input.quote,
  });
  if (resolution._tag === "NotFound") {
    return { status: "not-found" as const, detail: `Nothing was posted. ${resolution.reason}` };
  }
  if (resolution._tag === "Ambiguous") {
    return {
      status: "ambiguous" as const,
      detail:
        "Nothing was posted: that quote fits more than one of the person's messages. Call again with the messageId of the one you mean; `after` is the agent message each one followed.",
      candidates: resolution.candidates.map((candidate) => ({
        ...candidate,
        messageId: MessageId.make(candidate.messageId),
      })),
    };
  }

  const replyTo = {
    messageId: MessageId.make(resolution.messageId),
    excerpt: replyExcerpt(resolution.text, MESSAGE_REPLY_EXCERPT_MAX_CHARS),
  };
  const replyMessageId = MessageId.make(
    `agent-reply:${yield* crypto.randomUUIDv4.pipe(Effect.mapError(failed("making an id")))}`,
  );
  yield* engine
    .dispatch({
      type: "thread.message.reply.post",
      commandId: CommandId.make(
        yield* crypto.randomUUIDv4.pipe(Effect.mapError(failed("making an id"))),
      ),
      threadId,
      messageId: replyMessageId,
      text: input.text,
      replyTo,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    })
    .pipe(Effect.mapError(failed("posting the reply")));
  return {
    status: "posted" as const,
    detail: "Posted, linked to that message.",
    replyMessageId,
    replyTo,
  };
});

export const ReplyToolkitHandlersLive = ReplyToolkit.toLayer({
  reply_to_message: replyToMessage,
} satisfies Parameters<typeof ReplyToolkit.toLayer>[0]);
