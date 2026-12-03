import {
  AGENT_CALL_REPLY_DRAFT_ACTIVITY_KIND,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeDraft = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    questionId: Schema.String,
    answer: Schema.String,
  }),
);

/** A draft applies only to its original request. An edit in chat can override it. */
export function callReplyDraft(
  activities: readonly Pick<OrchestrationThreadActivity, "kind" | "payload">[],
  requestId: string,
): Record<string, { customAnswer: string }> {
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index];
    if (activity?.kind !== AGENT_CALL_REPLY_DRAFT_ACTIVITY_KIND) continue;
    const draft = decodeDraft(activity.payload);
    if (Option.isSome(draft) && draft.value.requestId === requestId) {
      return { [draft.value.questionId]: { customAnswer: draft.value.answer } };
    }
  }
  return {};
}
