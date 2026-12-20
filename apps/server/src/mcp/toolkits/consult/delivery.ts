import type { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectionSnapshotQueryShape } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { REPLY_READ_LIMIT } from "./context.ts";
import { WorkspaceConsultFailedError, type WorkspaceConsultResult } from "./types.ts";

export const recovery =
  "Resume that chat or select a working model/provider there, or message another existing chat.";

export function deliveryStatus(
  threadId: ThreadId,
  messageId: MessageId,
  delivery: NonNullable<WorkspaceConsultResult["delivery"]>,
) {
  if (delivery === "answered")
    return "The provider answered this message. Read the reply using answerMessageId.";
  const state =
    delivery === "failed"
      ? "The message was saved but provider delivery failed. " + recovery
      : delivery === "accepted"
        ? "The provider accepted the message."
        : "The message was queued. Provider acceptance is unconfirmed.";
  return `${state} Do not resend. Check read_thread with threadId "${threadId}" and messageId "${messageId}".`;
}

// Only a provider turn for this input or an explicit delivery receipt proves acceptance.
// A steering receipt can name a turn that was already running when we sent the ask.
export const readDelivery = Effect.fn("WorkspaceConsult.readDelivery")(function* (
  projection: ProjectionSnapshotQueryShape,
  threadId: ThreadId,
  messageId: MessageId,
  since: string,
) {
  const unreadable = () =>
    new WorkspaceConsultFailedError({
      operation: "checking delivery",
      detail: `Do not resend. Check read_thread with threadId "${threadId}" and messageId "${messageId}".`,
    });
  const receipt = yield* (
    projection
      .getMessageDeliveryReceipt?.(threadId, messageId, since)
      .pipe(Effect.mapError(unreadable)) ?? Effect.succeed(null)
  );
  if (receipt?.failed) return { delivery: "failed" as const };
  const started = yield* (
    projection
      .getThreadProviderTurnForMessage?.(threadId, messageId)
      .pipe(Effect.mapError(unreadable)) ?? Effect.succeed(Option.none())
  );
  let turn = Option.getOrNull(started);
  if (!turn && receipt?.turnId && projection.getThreadProviderTurnById) {
    turn = Option.getOrNull(
      yield* projection
        .getThreadProviderTurnById(threadId, receipt.turnId)
        .pipe(Effect.mapError(unreadable)),
    );
  }
  if (turn?.state === "error" || turn?.state === "interrupted") {
    return { delivery: "failed" as const };
  }
  if (turn?.state === "completed") {
    const detail = yield* projection
      .getThreadDetailById(threadId, { messageLimit: REPLY_READ_LIMIT, activityLimit: 0 })
      .pipe(Effect.mapError(unreadable));
    const reply = Option.getOrNull(detail)?.messages.findLast(
      (message) =>
        message.turnId === turn.turnId &&
        message.role === "assistant" &&
        !message.streaming &&
        message.createdAt >= since &&
        message.text.trim().length > 0,
    );
    if (reply) return { delivery: "answered" as const, reply, turnId: turn.turnId };
  }
  if (turn || receipt) return { delivery: "accepted" as const };
  return { delivery: "queued" as const };
});
