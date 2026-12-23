import { isVibeWorkerThreadId } from "@t3tools/contracts";
// @effect-diagnostics globalDate:off - Pure UI helper accepts an injectable nowMs parameter with a Date.now() default.
import type { OrchestrationLatestTurn, OrchestrationSession } from "@t3tools/contracts";
import { isLatestTurnSettled } from "@t3tools/shared/orchestrationTiming";

import { isThreadWaitingForSlot } from "./slotWait.ts";
import {
  isSideChatSessionPreparing,
  isThreadUsageLocked,
  liveBackgroundTasks,
} from "./threadActivity.ts";

/**
 * Canonical status kind for a thread across web, desktop, and mobile clients.
 * Precedence is strict and shared:
 * pending-approval -> awaiting-input -> paused (usage-locked) ->
 * waiting-for-slot -> working -> connecting -> error (when enabled) -> plan-ready -> completed -> null.
 */
export type CanonicalThreadStatusKind =
  | "pending-approval"
  | "awaiting-input"
  | "paused"
  | "waiting-for-slot"
  | "working"
  | "connecting"
  | "error"
  | "plan-ready"
  | "completed";

export interface CanonicalThreadStatusInput {
  readonly id?: string | null | undefined;
  readonly hasActionableProposedPlan: boolean;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly latestTurn: OrchestrationLatestTurn | null;
  readonly session: OrchestrationSession | null;
  readonly archivedAt?: string | null | undefined;
  readonly settledOverride?: string | null | undefined;
  readonly isSideChat?: boolean | undefined;
  readonly backgroundTasks?: NonNullable<
    Parameters<typeof liveBackgroundTasks>[0]
  >["backgroundTasks"];
  readonly pendingWork?: Parameters<typeof isThreadWaitingForSlot>[0]["pendingWork"];
  readonly lastVisitedAt?: string | undefined;
  /** A browser tab of the chat holds a download for an answer: an approval like any other. */
  readonly hasHeldDownloads?: boolean | undefined;
}

export function hasUnseenCompletion(
  thread: Pick<CanonicalThreadStatusInput, "latestTurn" | "lastVisitedAt">,
): boolean {
  if (!thread.latestTurn?.completedAt) return false;
  const completedAt = Date.parse(thread.latestTurn.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return false;

  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

/**
 * Resolves the canonical actionable status kind of a thread, or `null` when
 * the thread is quiescent.
 */
export function resolveCanonicalThreadStatus(input: {
  readonly thread: CanonicalThreadStatusInput;
  readonly nowMs?: number | undefined;
  /** Include non-usage-locked session/turn errors as `"error"` (distinct from usage-locked `"paused"`). */
  readonly includeError?: boolean | undefined;
}): CanonicalThreadStatusKind | null {
  const { thread, includeError = false } = input;
  const nowMs = input.nowMs ?? Date.now();

  if (thread.hasPendingApprovals || thread.hasHeldDownloads === true) {
    return "pending-approval";
  }

  if (thread.hasPendingUserInput) {
    return "awaiting-input";
  }

  if (isThreadUsageLocked(thread)) {
    return "paused";
  }

  if (isThreadWaitingForSlot(thread, nowMs)) return "waiting-for-slot";

  if (liveBackgroundTasks(thread, nowMs) !== null) return "working";
  if (thread.session?.status === "running") {
    if (
      isVibeWorkerThreadId(thread.session.threadId) &&
      !thread.session.activeTurnId &&
      thread.latestTurn?.state !== "running"
    )
      return "connecting";
    return "working";
  }

  if (thread.session?.status === "starting" && !isSideChatSessionPreparing(thread)) {
    return "connecting";
  }

  if (
    includeError &&
    (thread.session?.status === "error" || thread.latestTurn?.state === "error")
  ) {
    return "error";
  }

  // The newest plan, still open, in any mode: a plan is implemented when the person
  // continues in Build or Agent, and an agent can propose one outside Plan mode.
  if (isLatestTurnSettled(thread.latestTurn, thread.session) && thread.hasActionableProposedPlan) {
    return "plan-ready";
  }

  if (hasUnseenCompletion(thread)) {
    return "completed";
  }

  return null;
}
