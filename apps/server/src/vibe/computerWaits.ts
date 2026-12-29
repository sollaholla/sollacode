/**
 * Items whose verification gate gave no answer because this computer is busy.
 *
 * Such an item stays at the step that asked, and the scheduler asks again in
 * the background with more time on each attempt, for as long as it takes. The
 * waits are kept in memory: after a restart the step simply asks again.
 */
import type { ProjectId, VibeItemId } from "@t3tools/contracts";

import type { VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import type { RunnerGateInput } from "./verification/VibeVerification.ts";

/**
 * How long an item rests before the next attempt. It doubles up to the
 * maximum, so a busy computer is not made busier.
 */
export const VIBE_RUNNER_RETRY_MS = 15_000;
export const VIBE_RUNNER_RETRY_MAX_MS = 5 * 60_000;
/** How long an attempt in the background may take. It doubles up to the maximum too. */
export const VIBE_RUNNER_ATTEMPT_MS = 60_000;
export const VIBE_RUNNER_ATTEMPT_MAX_MS = 10 * 60_000;
/** Attempts that may run at once, over every board. */
export const VIBE_RUNNER_ATTEMPTS_AT_ONCE = 2;

export interface ComputerWait {
  /** The hand-in, review or merge that waits. See `computerWaitKey`. */
  readonly key: string;
  readonly projectId: ProjectId;
  readonly sinceMs: number;
  /** What the step asked last. */
  gate: RunnerGateInput;
  /** Unanswered attempts about this `gate`. */
  attempts: number;
  retryAtMs: number;
  /** Whether the item's history names this wait. */
  noted: boolean;
  /**
   * - `resting`: until `retryAtMs`.
   * - `checking`: an attempt runs in the background, or waits for its turn.
   * - `answered`: the item's next step asks again and gets the answer at once.
   * - `accepting`: the owner is accepting the item as it is, so no step may run.
   */
  phase: "resting" | "checking" | "answered" | "accepting";
  /** Stops the attempt in the background. */
  stop?: (() => void) | undefined;
}

export type ComputerWaits = Map<VibeItemId, ComputerWait>;

/** Which hand-in, review or merge an item is at. Another one starts its own wait. */
export const computerWaitKey = (
  item: Pick<
    VibeItemRecord,
    "status" | "submittedAt" | "activeReviewId" | "releaseApprovedAt" | "acceptedReleaseId"
  >,
) =>
  JSON.stringify([
    item.status,
    item.submittedAt,
    item.activeReviewId,
    item.releaseApprovedAt ?? null,
    item.acceptedReleaseId ?? null,
  ]);

/** The item's wait, unless the item has moved on since. */
export const currentComputerWait = (
  waits: ComputerWaits,
  item: VibeItemRecord,
): ComputerWait | undefined => {
  const wait = waits.get(item.itemId);
  return wait?.key === computerWaitKey(item) ? wait : undefined;
};

/** Ends the item's wait and stops its attempt. */
export const endComputerWait = (waits: ComputerWaits, itemId: VibeItemId) => {
  waits.get(itemId)?.stop?.();
  return waits.delete(itemId);
};

/** Lets the item rest after an attempt that got no answer, or before its first. */
export const restComputerWait = (
  waits: ComputerWaits,
  item: VibeItemRecord,
  gate: RunnerGateInput,
  nowMs: number,
): ComputerWait => {
  let wait = currentComputerWait(waits, item);
  if (wait === undefined) {
    endComputerWait(waits, item.itemId);
    wait = {
      key: computerWaitKey(item),
      projectId: item.projectId,
      sinceMs: nowMs,
      gate,
      attempts: 0,
      retryAtMs: nowMs,
      noted: false,
      phase: "resting",
    };
    waits.set(item.itemId, wait);
  }
  // A step can ask about several commits. Each one starts from the short limits.
  if (wait.gate.commit !== gate.commit || wait.gate.worktreePath !== gate.worktreePath) {
    wait.attempts = 0;
  }
  wait.gate = gate;
  wait.attempts += 1;
  wait.retryAtMs = nowMs + doubled(VIBE_RUNNER_RETRY_MS, wait, VIBE_RUNNER_RETRY_MAX_MS);
  wait.phase = "resting";
  return wait;
};

/** How long the next attempt in the background may take. */
export const computerWaitAttemptMs = (wait: ComputerWait) =>
  doubled(VIBE_RUNNER_ATTEMPT_MS, wait, VIBE_RUNNER_ATTEMPT_MAX_MS);

/** `first` after one unanswered attempt, twice that after two, up to `most`. */
const doubled = (first: number, { attempts }: Pick<ComputerWait, "attempts">, most: number) =>
  Math.min(most, first * 2 ** Math.min(attempts - 1, 8));
