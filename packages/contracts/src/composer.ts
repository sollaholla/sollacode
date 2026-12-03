import * as Schema from "effect/Schema";

import { MessageId, ThreadId } from "./baseSchemas.ts";

/** Longest drafted follow-up the composer will show as ghost text. */
export const FOLLOW_UP_SUGGESTION_MAX_CHARS = 240;

export const FollowUpSuggestionInput = Schema.Struct({
  threadId: ThreadId,
});
export type FollowUpSuggestionInput = Schema.Codec.Encoded<typeof FollowUpSuggestionInput>;

/**
 * The person's likely next message in a chat, drafted in their voice after an
 * agent's reply. `messageId` is the reply it follows, so a client can drop a
 * draft that arrives after the conversation moved on. Both are null when the
 * chat is not waiting on the person or no follow-up is clearly likely.
 */
export const FollowUpSuggestionResult = Schema.Struct({
  messageId: Schema.NullOr(MessageId),
  suggestion: Schema.NullOr(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(FOLLOW_UP_SUGGESTION_MAX_CHARS)),
  ),
});
export type FollowUpSuggestionResult = typeof FollowUpSuggestionResult.Type;
