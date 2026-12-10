import {
  isVibeAdvisorThreadId,
  isVibeReviewThreadId,
  type ProjectId,
  type VibeItemId,
} from "@t3tools/contracts";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeBoards } from "../../../vibe/VibeBoards.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { VibeBoardToolkit, VibeToolkit } from "./tools.ts";
import {
  VibeToolError,
  type VibeBoardToolInput,
  type VibeReportProgressInput,
  type VibeSubmitReviewInput,
  type VibeSubmitWorkInput,
} from "./types.ts";

/**
 * The chat is the identity: every call acts only on the item bound to the
 * calling thread, and the board service refuses chats that are not that
 * item's worker or open reviewer.
 */
const invokingVibeChat = Effect.gen(function* () {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("vibe")) {
    return yield* new VibeToolError({
      threadId: invocation.threadId,
      detail: "This chat is not running a Vibe board item.",
    });
  }
  return { threadId: invocation.threadId, boards: yield* VibeBoards };
});

const toToolError =
  (threadId: VibeToolError["threadId"]) => (error: { readonly message: string }) =>
    new VibeToolError({ threadId, detail: error.message });

export const handleVibeReportProgress = Effect.fn("VibeToolkit.reportProgress")(function* (
  input: VibeReportProgressInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  yield* boards
    .reportProgress({ threadId, text: input.note })
    .pipe(Effect.mapError(toToolError(threadId)));
  return { status: "recorded" as const, detail: "Noted on the board." };
});

export const handleVibeSubmitWork = Effect.fn("VibeToolkit.submitWork")(function* (
  input: VibeSubmitWorkInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  yield* boards
    .submitWork({ threadId, summary: input.summary })
    .pipe(Effect.mapError(toToolError(threadId)));
  yield* boards.wake;
  return {
    status: "recorded" as const,
    detail: "Handed in. An independent reviewer grades it next; end your turn with AGENT_STOP.",
  };
});

export const handleVibeSubmitReview = Effect.fn("VibeToolkit.submitReview")(function* (
  input: VibeSubmitReviewInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  yield* boards
    .submitReview({ threadId, grades: input.grades, summary: input.summary })
    .pipe(Effect.mapError(toToolError(threadId)));
  yield* boards.wake;
  return {
    status: "recorded" as const,
    detail: "Grades recorded. End your turn with AGENT_STOP.",
  };
});

export const VibeToolkitHandlersLive = VibeToolkit.toLayer({
  vibe_report_progress: handleVibeReportProgress,
  vibe_submit_work: handleVibeSubmitWork,
  vibe_submit_review: handleVibeSubmitReview,
} satisfies Parameters<typeof VibeToolkit.toLayer>[0]);

const requireItemId = (
  threadId: VibeToolError["threadId"],
  itemId: VibeItemId | null | undefined,
  action: string,
) =>
  itemId != null
    ? Effect.succeed(itemId)
    : Effect.fail(new VibeToolError({ threadId, detail: `itemId is required for ${action}.` }));

const resolveBoardProjectId = Effect.fn("VibeBoardToolkit.resolveProjectId")(function* (
  threadId: VibeToolError["threadId"],
  explicitProjectId: ProjectId | null | undefined,
) {
  if (explicitProjectId != null) return explicitProjectId;
  const projection = yield* ProjectionSnapshotQuery;
  const shell = yield* projection
    .getThreadShellById(threadId)
    .pipe(Effect.mapError(toToolError(threadId)));
  if (Option.isSome(shell) && !isAgentsProjectId(shell.value.projectId)) {
    return shell.value.projectId;
  }
  return yield* new VibeToolError({
    threadId,
    detail:
      "This chat is not inside a project. Pass projectId explicitly (use action=list_boards or workspace_consult list_projects to find it).",
  });
});

export const handleVibeBoard = Effect.fn("VibeBoardToolkit.manage")(function* (
  input: VibeBoardToolInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const { threadId } = invocation;
  if (
    isVibeReviewThreadId(threadId) ||
    isVibeAdvisorThreadId(threadId) ||
    (!isOrchestratorThreadId(threadId) && !invocation.capabilities.has("collaboration"))
  ) {
    return yield* new VibeToolError({
      threadId,
      detail: "This chat does not have access to manage Vibe boards.",
    });
  }
  const boards = yield* VibeBoards;
  const mapErr = toToolError(threadId);

  switch (input.action) {
    case "list_boards": {
      const overview = yield* boards.overview.pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Found ${overview.boards.length} Vibe ${overview.boards.length === 1 ? "board" : "boards"}.`,
        overview,
      };
    }
    case "get_board": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const board = yield* boards.snapshot(projectId).pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Loaded Vibe board (${board.board.status}, ${board.items.length} ${board.items.length === 1 ? "item" : "items"}).`,
        board,
      };
    }
    case "create_item": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const title = input.title?.trim();
      if (!title) {
        return yield* new VibeToolError({
          threadId,
          detail: "title is required for create_item.",
        });
      }
      const item = yield* boards
        .createItem({
          projectId,
          title,
          description: input.description ?? "",
          ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.tags != null ? { tags: input.tags } : {}),
          ...(input.attachmentIds != null ? { attachmentIds: input.attachmentIds } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Queued "${item.title}" on the Vibe board.`,
        item,
      };
    }
    case "update_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const title = input.title?.trim();
      const item = yield* boards
        .updateItem({
          itemId,
          ...(title ? { title } : {}),
          ...(input.description != null ? { description: input.description } : {}),
          ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.tags != null ? { tags: input.tags } : {}),
          ...(input.attachmentIds != null ? { addAttachmentIds: input.attachmentIds } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Updated "${item.title}".`,
        item,
      };
    }
    case "move_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .moveItem({
          itemId,
          beforeItemId: input.beforeItemId ?? null,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Reordered "${item.title}" in the queue.`,
        item,
      };
    }
    case "delete_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      yield* boards.deleteItem(itemId).pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: "Deleted the Vibe board item.",
      };
    }
    case "retry_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards.retryItem(itemId, "front").pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Scheduled "${item.title}" to retry.`,
        item,
      };
    }
    case "requeue_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards.retryItem(itemId, "end").pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Moved "${item.title}" to the end of the queue.`,
        item,
      };
    }
    case "update_board": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const board = yield* boards
        .updateBoard({
          projectId,
          ...(input.status != null ? { status: input.status } : {}),
          ...(input.maxConcurrentAgents != null
            ? { maxConcurrentAgents: input.maxConcurrentAgents }
            : {}),
          ...(input.targetGrade != null ? { targetGrade: input.targetGrade } : {}),
          ...(input.maxReviewRounds != null ? { maxReviewRounds: input.maxReviewRounds } : {}),
          ...(input.releaseApproval != null ? { releaseApproval: input.releaseApproval } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Updated Vibe board (${board.board.status}, ${board.board.maxConcurrentAgents} agents, target ${board.board.targetGrade}).`,
        board,
      };
    }
  }
});

export const VibeBoardToolkitHandlersLive = VibeBoardToolkit.toLayer({
  vibe_board: handleVibeBoard,
} satisfies Parameters<typeof VibeBoardToolkit.toLayer>[0]);
