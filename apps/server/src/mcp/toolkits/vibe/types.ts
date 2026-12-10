import {
  ThreadId,
  VIBE_MAX_REVIEW_DISCIPLINES,
  VIBE_NOTE_MAX_LENGTH,
  VIBE_REVIEW_SUMMARY_MAX_LENGTH,
  VibeDisciplineGrade,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const NonBlank = (maxLength: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength));

export const VibeReportProgressInput = Schema.Struct({
  note: NonBlank(VIBE_NOTE_MAX_LENGTH).annotate({
    description: "One short line on the step you just finished or are starting.",
  }),
});
export type VibeReportProgressInput = typeof VibeReportProgressInput.Type;

export const VibeSubmitWorkInput = Schema.Struct({
  summary: NonBlank(VIBE_REVIEW_SUMMARY_MAX_LENGTH).annotate({
    description:
      "What you changed and how you verified it. The independent reviewer reads this before grading.",
  }),
});
export type VibeSubmitWorkInput = typeof VibeSubmitWorkInput.Type;

export const VibeSubmitReviewInput = Schema.Struct({
  grades: Schema.Array(VibeDisciplineGrade)
    .check(Schema.isMinLength(1), Schema.isMaxLength(VIBE_MAX_REVIEW_DISCIPLINES))
    .annotate({
      description:
        "One entry per discipline you reviewed: its name, a grade from A+ down to F, and concrete findings naming exactly where each flaw is. Leave findings empty only when there is nothing to fix.",
    }),
  summary: NonBlank(VIBE_REVIEW_SUMMARY_MAX_LENGTH).annotate({
    description: "A short overall verdict.",
  }),
});
export type VibeSubmitReviewInput = typeof VibeSubmitReviewInput.Type;

export const VibeToolResult = Schema.Struct({
  status: Schema.Literal("recorded"),
  detail: Schema.String,
});
export type VibeToolResult = typeof VibeToolResult.Type;

export class VibeToolError extends Schema.TaggedErrorClass<VibeToolError>()("VibeToolError", {
  threadId: ThreadId,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
