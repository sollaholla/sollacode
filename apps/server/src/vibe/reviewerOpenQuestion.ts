/**
 * A question a Reviewer asks after its grades are saved can no longer change
 * them, so the item goes on without the answer. The card stays open in the
 * Reviewer's chat, which then only finishes that conversation: it is marked
 * with `questionLeftOpenAt`, and later rounds use another chat.
 *
 * A card the provider asked itself keeps its turn running until the answer
 * arrives. Such a card is first moved to one of Solla's own cards, which
 * outlives the turn and starts a new one when it is answered.
 */
import {
  CommandId,
  EventId,
  type OrchestrationThreadShell,
  VIBE_ITEM_QUESTION_REQUEST_ID_MAX_LENGTH,
} from "@t3tools/contracts";
import { liveBackgroundTasks } from "@t3tools/shared/threadWorking";
import {
  isUserQuestionRequestId,
  USER_QUESTION_REQUEST_ID_PREFIX,
} from "@t3tools/shared/userQuestionPrompt";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { OpenUserInputRequest } from "../agentMode/openUserInputRequests.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { VibeReviewRecord, VibeStoreShape } from "../persistence/Services/VibeStore.ts";
import { isAsyncQuestionRequestId } from "../provider/asyncQuestions.ts";
import { isQuestionCard } from "./ownerDecisions.ts";
import { markPollChanged } from "../observability/routinePollSpans.ts";

/**
 * How long a turn must report no work before its provider's card counts as all
 * it waits for. Providers record running commands and their own questions
 * differently, some not at all, so a command running beside the question can't
 * be told from the question itself, and gets this long to report something.
 * It is also the longest Claude lets a foreground command run.
 */
export const VIBE_PARKED_QUESTION_QUIET_MS = 10 * 60_000;

/** Whether every open card is an ordinary question asked once the grades were saved. */
export function askedAfterGrading(
  open: ReadonlyArray<OpenUserInputRequest>,
  gradedAt: string | null | undefined,
): boolean {
  const graded = Date.parse(gradedAt ?? "");
  return (
    open.length > 0 &&
    open.every(
      (card) => isQuestionCard(card.requestId) && Date.parse(card.createdAt) > graded, // NaN never passes
    )
  );
}

const isProviderCard = (requestId: string) =>
  !isUserQuestionRequestId(requestId) && !isAsyncQuestionRequestId(requestId);

/**
 * Ends a Reviewer turn that only waits for the answer to its provider's own
 * question, keeping the question as a card that outlives the turn. Leaves the
 * chat alone while anything else may still be running in it, and does nothing
 * for other cards. Safe to repeat: every step has a fixed command id, and the
 * original card closes last.
 */
export const keepProviderQuestion = Effect.fn("vibe.keepProviderQuestion")(function* (
  store: VibeStoreShape,
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  review: VibeReviewRecord,
  chat: OrchestrationThreadShell,
  /** Asked last: whether the provider still runs background work for the chat. */
  providerWorksInBackground: Effect.Effect<boolean>,
) {
  const turn = chat.latestTurn;
  if (
    review.grades.length === 0 ||
    turn?.state !== "running" ||
    !chat.hasPendingUserInput ||
    chat.hasPendingApprovals ||
    (chat.pendingWork ?? null) !== null
  )
    return;
  const now = yield* Clock.currentTimeMillis;
  if (liveBackgroundTasks(chat, now) !== null) return;
  const threadId = review.reviewerThreadId;
  const open = yield* store.listOpenUserInputRequests(threadId);
  if (!askedAfterGrading(open, review.gradedAt)) return;
  const cards = open.filter((card) => isProviderCard(card.requestId));
  const last = cards.at(-1);
  if (last === undefined) return;

  const isQuiet = (since: string) => now - Date.parse(since) >= VIBE_PARKED_QUESTION_QUIET_MS;
  if (!isQuiet(last.createdAt)) return;
  const workedAt = yield* store.lastWorkAfter({ threadId, after: last.createdAt });
  if (workedAt !== null && !isQuiet(workedAt)) return;
  if (yield* providerWorksInBackground) return;
  // An answer on its way belongs to the running turn, which is about to go on.
  for (const { requestId } of cards)
    if (yield* store.wasUserInputAnswered({ threadId, requestId })) return;

  const moved = cards.map((card) => ({
    ...card,
    keptId: `${USER_QUESTION_REQUEST_ID_PREFIX}kept:${card.requestId}`,
  }));
  if (moved.some((card) => card.keptId.length > VIBE_ITEM_QUESTION_REQUEST_ID_MAX_LENGTH)) return;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const append = (
    id: string,
    kind: "user-input.requested" | "user-input.resolved",
    summary: string,
    payload: Record<string, unknown>,
    at: string,
  ) =>
    engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(id),
      threadId,
      activity: {
        id: EventId.make(id),
        tone: "info",
        kind,
        summary,
        payload,
        turnId: null,
        createdAt: at,
      },
      createdAt,
    });
  yield* markPollChanged;
  for (const card of moved)
    yield* append(
      `vibe-keep-question:${card.requestId}`,
      "user-input.requested",
      "User input requested",
      { ...card.payload, requestId: card.keptId },
      card.createdAt,
    );
  yield* engine.dispatch({
    type: "thread.turn.interrupt",
    commandId: CommandId.make(`vibe-keep-question-interrupt:${turn.turnId}`),
    threadId,
    turnId: turn.turnId,
    createdAt,
  });
  for (const card of moved)
    yield* append(
      `vibe-keep-question-close:${card.requestId}`,
      "user-input.resolved",
      "Moved to a card that stays open after the review",
      { requestId: card.requestId, answers: {} },
      createdAt,
    );
});
