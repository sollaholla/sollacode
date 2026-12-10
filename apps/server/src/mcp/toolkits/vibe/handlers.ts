import * as Effect from "effect/Effect";

import { VibeBoards } from "../../../vibe/VibeBoards.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { VibeToolkit } from "./tools.ts";
import {
  VibeToolError,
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
