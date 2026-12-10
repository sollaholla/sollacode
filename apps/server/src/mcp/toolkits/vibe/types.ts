import {
  ProjectId,
  ThreadId,
  VIBE_ITEM_DESCRIPTION_MAX_LENGTH,
  VIBE_ITEM_TITLE_MAX_LENGTH,
  VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_MAX_REVIEW_DISCIPLINES,
  VIBE_MAX_REVIEW_ROUNDS_LIMIT,
  VIBE_MAX_TAGS_PER_ITEM,
  VIBE_NOTE_MAX_LENGTH,
  VIBE_REVIEW_SUMMARY_MAX_LENGTH,
  VibeBoardSnapshot,
  VibeBoardStatus,
  VibeDisciplineGrade,
  VibeGrade,
  VibeItem,
  VibeItemId,
  VibeItemPriority,
  VibeItemType,
  VibeOverview,
  VibeReleaseApprovalMode,
  VibeTag,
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

export const VibeBoardToolAction = Schema.Literals([
  "get_board",
  "list_boards",
  "create_item",
  "update_item",
  "move_item",
  "delete_item",
  "retry_item",
  "requeue_item",
  "update_board",
]);
export type VibeBoardToolAction = typeof VibeBoardToolAction.Type;

export const VibeBoardToolInput = Schema.Struct({
  action: VibeBoardToolAction.annotate({
    description:
      "Operation on the Vibe board: get_board (inspect a project's board, items, notes, and reviews), list_boards (summaries across all projects), create_item (queue a new work item), update_item (edit a queued item), move_item (reorder a queued item), delete_item (delete a non-active item), retry_item (retry a needs-you item or blocked merge), requeue_item (send a needs-you item to the end of the queue), or update_board (run/pause or adjust concurrency, target grade, or max review rounds).",
  }),
  projectId: Schema.optional(Schema.NullOr(ProjectId)).annotate({
    description: "Target project id. Omit to use the calling chat's current project.",
  }),
  itemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description:
      "Target item id for update_item, move_item, delete_item, retry_item, or requeue_item.",
  }),
  beforeItemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description:
      "For move_item: place itemId just before this queued item id, or null/omit to move to the end of the queue.",
  }),
  title: Schema.optional(Schema.NullOr(NonBlank(VIBE_ITEM_TITLE_MAX_LENGTH))).annotate({
    description: "Short item title for create_item (required) or update_item.",
  }),
  description: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_ITEM_DESCRIPTION_MAX_LENGTH))),
  ).annotate({
    description:
      "Self-contained task brief, context, acceptance criteria, and constraints for create_item or update_item.",
  }),
  itemType: Schema.optional(Schema.NullOr(VibeItemType)).annotate({
    description:
      "Optional item category tag for create_item or update_item: 'bug', 'feature', 'chore', 'refactor', 'docs', or 'perf'.",
  }),
  priority: Schema.optional(Schema.NullOr(VibeItemPriority)).annotate({
    description:
      "Optional priority tag for create_item or update_item: 'blocker', 'high', 'medium', or 'low'.",
  }),
  tags: Schema.optional(
    Schema.NullOr(Schema.Array(VibeTag).check(Schema.isMaxLength(VIBE_MAX_TAGS_PER_ITEM))),
  ).annotate({
    description:
      "Optional list of short labels/tags for create_item or update_item (e.g. ['ui', 'mobile', 'auth']).",
  }),
  attachmentIds: Schema.optional(
    Schema.NullOr(Schema.Array(NonBlank(128)).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS))),
  ).annotate({
    description:
      "Optional persisted image attachment IDs (for example from a Vibe Auto intake prompt) to attach on create_item or add on update_item.",
  }),
  status: Schema.optional(Schema.NullOr(VibeBoardStatus)).annotate({
    description: "For update_board: 'running' or 'paused'.",
  }),
  maxConcurrentAgents: Schema.optional(
    Schema.NullOr(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD),
      ),
    ),
  ).annotate({
    description: `For update_board: maximum concurrent agents for this project (1-${VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD}).`,
  }),
  targetGrade: Schema.optional(Schema.NullOr(VibeGrade)).annotate({
    description:
      "For update_board: minimum grade every review discipline must meet to reach Done (e.g. 'A', 'A-', 'B+').",
  }),
  maxReviewRounds: Schema.optional(
    Schema.NullOr(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(VIBE_MAX_REVIEW_ROUNDS_LIMIT),
      ),
    ),
  ).annotate({
    description: "For update_board: maximum review rounds per item before asking the user (1-20).",
  }),
  releaseApproval: Schema.optional(Schema.NullOr(VibeReleaseApprovalMode)).annotate({
    description:
      "For update_board: 'manual' (stage passed worktree items in Release for approval) or 'auto' (auto-approve and merge into base branch).",
  }),
});
export type VibeBoardToolInput = typeof VibeBoardToolInput.Type;

export const VibeBoardToolResult = Schema.Struct({
  action: VibeBoardToolAction,
  detail: Schema.String,
  board: Schema.optional(VibeBoardSnapshot),
  overview: Schema.optional(VibeOverview),
  item: Schema.optional(VibeItem),
});
export type VibeBoardToolResult = typeof VibeBoardToolResult.Type;
