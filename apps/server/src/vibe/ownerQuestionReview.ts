/**
 * Legacy: before questions stayed in their lane, a review whose Reviewer asked
 * the owner a question was parked: the review `paused` and the item waited
 * under Needs you (`owner-question`). The scheduler now reopens such rows on
 * its next pass. Until then the Reviewer can still act, so its tools treat a
 * parked review as open, and a submission reopens it first.
 */
import * as Effect from "effect/Effect";

import type {
  VibeItemRecord,
  VibeReviewRecord,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";

/** Whether this review is parked on its Reviewer's question to the owner. */
export const isOwnerQuestionReview = (item: VibeItemRecord, review: VibeReviewRecord) =>
  item.status === "needs-you" &&
  item.attention?.kind === "owner-question" &&
  item.activeReviewId === review.reviewId &&
  review.status === "paused" &&
  review.grades.length === 0;

/** Whether the Reviewer may still act on this review: running, or parked on its question. */
export const isReviewOpenToReviewer = (item: VibeItemRecord, review: VibeReviewRecord) =>
  (review.status === "running" && item.activeReviewId === review.reviewId) ||
  isOwnerQuestionReview(item, review);

/**
 * Puts a parked review back in progress. Returns null when it is not parked on
 * a question. Callers hold the board lock.
 */
export const reopenOwnerQuestionReview = Effect.fn("vibe.reopenOwnerQuestionReview")(function* (
  store: Pick<VibeStoreShape, "saveItem" | "saveReview">,
  item: VibeItemRecord,
  review: VibeReviewRecord,
  now: string,
) {
  if (!isOwnerQuestionReview(item, review)) return null;
  const reopened: VibeReviewRecord = { ...review, status: "running", completedAt: null };
  const next: VibeItemRecord = { ...item, status: "reviewing", attention: null, updatedAt: now };
  yield* store.saveReview(reopened);
  yield* store.saveItem(next);
  return { item: next, review: reopened };
});
