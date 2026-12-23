import { ApprovalRequestId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const UserQuestionOptionInput = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "Short selectable option label shown on the button.",
  }),
  description: Schema.optional(
    Schema.String.check(Schema.isMaxLength(500)).annotate({
      description: "Optional brief explanation shown beneath the option label.",
    }),
  ),
});
export type UserQuestionOptionInput = typeof UserQuestionOptionInput.Type;

export const UserQuestionItemInput = Schema.Struct({
  id: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
      description: "Optional stable identifier for this question (defaults to q1, q2, ...).",
    }),
  ),
  header: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(40)).annotate({
      description: "Optional short eyebrow header for the card (defaults to Question).",
    }),
  ),
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)).annotate({
    description: "The question text presented to the user.",
  }),
  options: Schema.optional(
    Schema.Array(UserQuestionOptionInput).check(Schema.isMaxLength(12)).annotate({
      description:
        "Selectable choices for multiple-choice or multi-select cards. Omit or pass [] for a free-text input card.",
    }),
  ),
  multiSelect: Schema.optional(
    Schema.Boolean.annotate({
      description: "Set true to allow selecting multiple options. Defaults to false.",
    }),
  ),
});
export type UserQuestionItemInput = typeof UserQuestionItemInput.Type;

export const UserQuestionInput = Schema.Struct({
  decisionScope: Schema.optional(
    Schema.Struct({
      target: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
      revision: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    }).annotate({
      description:
        "For ordinary Vibe choices only. Name the specific target and immutable revision shown to the owner. Never use for action approvals.",
    }),
  ),
  personOnly: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Set true when only the person may decide, above all before anything that can't be undone. Agent mode and other chats then never answer the card; it waits for the person. Defaults to false.",
    }),
  ),
  questions: Schema.Array(UserQuestionItemInput)
    .check(Schema.isMinLength(1), Schema.isMaxLength(5))
    .annotate({
      description: "One to five structured questions to present in a Solla question card.",
    }),
});
export type UserQuestionInput = typeof UserQuestionInput.Type;

export const UserQuestionResult = Schema.Struct({
  status: Schema.Literals(["pending", "answered"]),
  requestId: ApprovalRequestId,
  message: Schema.String,
});
export type UserQuestionResult = typeof UserQuestionResult.Type;

export class UserQuestionThreadNotFoundError extends Schema.TaggedErrorClass<UserQuestionThreadNotFoundError>()(
  "UserQuestionThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread '${this.threadId}' was not found or is no longer active.`;
  }
}

export class UserQuestionOperationFailedError extends Schema.TaggedErrorClass<UserQuestionOperationFailedError>()(
  "UserQuestionOperationFailedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The thread state needed to open a user question card could not be read.";
  }
}

export const UserQuestionError = Schema.Union([
  UserQuestionThreadNotFoundError,
  UserQuestionOperationFailedError,
]);
export type UserQuestionError = typeof UserQuestionError.Type;
