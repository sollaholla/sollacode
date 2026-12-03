import {
  MessageId,
  OrchestrationMessageReplyTo,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const ReplyToMessageInput = Schema.Struct({
  messageId: Schema.optional(
    MessageId.annotate({
      description:
        "Id of the person's message to answer, as a previous call listed it. Give this or quote.",
    }),
  ),
  quote: Schema.optional(
    Schema.String.check(Schema.isMaxLength(2_000)).annotate({
      description:
        'Words copied exactly from the person\'s message. A short quote such as "no" must be the whole message; a longer one may be part of it.',
    }),
  ),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)).annotate({
    description: "Your reply, in Markdown. It is posted as its own message, linked to theirs.",
  }),
});
export type ReplyToMessageInput = typeof ReplyToMessageInput.Type;

export const ReplyToMessageCandidate = Schema.Struct({
  messageId: MessageId,
  createdAt: Schema.String,
  preview: Schema.String,
  after: Schema.NullOr(Schema.String),
});

export const ReplyToMessageResult = Schema.Struct({
  status: Schema.Literals(["posted", "ambiguous", "not-found"]),
  /** What happened, and what to do next when nothing was posted. */
  detail: Schema.String,
  replyMessageId: Schema.optional(MessageId),
  replyTo: Schema.optional(OrchestrationMessageReplyTo),
  candidates: Schema.optional(Schema.Array(ReplyToMessageCandidate)),
});
export type ReplyToMessageResult = typeof ReplyToMessageResult.Type;

export class ReplyToMessageError extends Schema.TaggedErrorClass<ReplyToMessageError>()(
  "ReplyToMessageError",
  { threadId: ThreadId, operation: Schema.String },
) {
  override get message(): string {
    return `Could not reply to the message: ${this.operation} failed. Try again.`;
  }
}
