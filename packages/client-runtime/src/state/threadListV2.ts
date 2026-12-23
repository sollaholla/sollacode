// @effect-diagnostics globalDate:off - Pure UI helper accepts an injectable nowMs parameter with a Date.now() default.
import { isThreadWaitingForSlot } from "./slotWait.ts";
import { isThreadUsageLocked, isThreadWorking } from "./threadActivity.ts";

/**
 * Canonical Thread List v2 status shared across web, desktop, and mobile
 * clients so usage-locked ("paused") vs failed vs working vs attention states
 * never drift between surfaces.
 */
export type ThreadListV2Status =
  | "approval"
  | "input"
  | "paused"
  | "waiting-for-slot"
  | "working"
  | "failed"
  | "ready";

export type ThreadListV2StatusInput = Parameters<typeof isThreadWaitingForSlot>[0] &
  Parameters<typeof isThreadUsageLocked>[0] & {
    readonly hasPendingApprovals?: boolean | undefined;
    readonly hasPendingUserInput?: boolean | undefined;
    readonly environmentUnreachable?: boolean | undefined;
  };

/**
 * Resolves a thread's Thread List v2 status with canonical precedence:
 * approval -> input -> paused (usage-locked) -> waiting-for-slot -> working ->
 * failed -> ready.
 */
export function resolveThreadListV2Status(
  thread: ThreadListV2StatusInput,
  nowMs: number = Date.now(),
): ThreadListV2Status {
  if (thread.hasPendingApprovals) {
    return "approval";
  }
  if (thread.hasPendingUserInput) {
    return "input";
  }
  if (isThreadUsageLocked(thread)) {
    return "paused";
  }
  if (isThreadWaitingForSlot(thread, nowMs)) {
    return "waiting-for-slot";
  }
  if (isThreadWorking(thread, nowMs)) {
    return "working";
  }
  if (thread.session?.status === "error") {
    return "failed";
  }
  return "ready";
}

/**
 * NaN-safe Date.parse for sort comparators: a malformed timestamp must not
 * poison the whole ordering, so it sinks to the epoch instead.
 */
export function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * First valid timestamp wins: a present-yet-malformed string falls through to
 * the next candidate rather than sinking the row to the epoch.
 */
export function firstValidTimestampMs(
  ...candidates: ReadonlyArray<string | null | undefined>
): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/**
 * Thread List v2 sort: static creation order, newest thread on top. Activity
 * never reorders the list so rows hold their position until lifecycle
 * transitions. Uses `.sort()` on a copy for Hermes compatibility.
 */
export function sortThreadsForListV2<T extends { readonly id: string; readonly createdAt: string }>(
  threads: readonly T[],
): T[] {
  return [...threads].sort(
    (left, right) =>
      parseTimestampMs(right.createdAt) - parseTimestampMs(left.createdAt) ||
      left.id.localeCompare(right.id),
  );
}
