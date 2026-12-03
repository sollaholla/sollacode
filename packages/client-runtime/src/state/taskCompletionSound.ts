// @effect-diagnostics globalDate:off - synchronous UI timestamps for manual-stop and user-send grace windows
import type {
  OrchestrationSessionStatus,
  OrchestrationThreadPendingWork,
} from "@t3tools/contracts";
import type { TaskCompletionSoundWhen } from "@t3tools/contracts/settings";

/** Minimum spacing between completion chimes when multiple tasks finish together. */
export const TASK_COMPLETION_SOUND_COOLDOWN_MS = 1_000;

/**
 * Maximum age for a newly seen thread's completion on an already-baselined
 * environment to count as a live completion rather than a historical hydration.
 */
export const TASK_COMPLETION_FRESH_WINDOW_MS = 30_000;

/** How long the completion checkmark must stay visible before the sound plays. */
export const TASK_COMPLETION_CHECKMARK_DWELL_MS = 5_000;

/**
 * Window after an explicit Stop during which a racing `turn.completed` event
 * for the same thread is still treated as manually stopped rather than done.
 */
export const MANUAL_STOP_SUPPRESSION_GRACE_MS = 15_000;

const STOPPED_SESSION_STATUSES: ReadonlySet<OrchestrationSessionStatus> = new Set([
  "interrupted",
  "stopped",
  "error",
]);

interface ManualStopRecord {
  readonly turnId: string | null;
  readonly stoppedAtMs: number;
}

interface UserSendRecord {
  readonly sentAtMs: number;
}

/**
 * Brief window after the user sends a message during which an already-running
 * turn settling immediately (e.g. AGY interrupting a running turn to hand off
 * to the follow-up) must never play a completion sound, without silencing
 * steered turns that genuinely finish seconds later.
 */
export const USER_SEND_SUPPRESSION_GRACE_MS = 2_000;

const manualStopByThreadKey = new Map<string, ManualStopRecord>();
const userSendByThreadKey = new Map<string, UserSendRecord>();

/**
 * Records that the person explicitly stopped a thread (Stop button, shortcut,
 * or session stop) so a racing provider completion never plays a chime.
 */
export function markThreadManuallyStopped(
  threadKey: string,
  turnId?: string | null,
  nowMs: number = Date.now(),
): void {
  manualStopByThreadKey.set(threadKey, {
    turnId: turnId ?? null,
    stoppedAtMs: nowMs,
  });
}

/**
 * Records that the person just sent a message on a thread so interrupting or
 * superseding a previous turn to deliver the follow-up never plays a sound.
 */
export function markThreadUserMessageSent(threadKey: string, nowMs: number = Date.now()): void {
  userSendByThreadKey.set(threadKey, { sentAtMs: nowMs });
}

/** Test helper to clear module-level manual-stop and user-send suppression registries. */
export function resetManualStopSuppressions(): void {
  manualStopByThreadKey.clear();
  userSendByThreadKey.clear();
}

export interface TaskCompletionThreadSnapshot {
  readonly threadKey: string;
  readonly environmentId: string;
  readonly archivedAt: string | null;
  readonly isOrchestrator?: boolean | undefined;
  readonly hasCompletionCheckmark: boolean;
  readonly sessionStatus?: OrchestrationSessionStatus | null | undefined;
  readonly pendingWork?: OrchestrationThreadPendingWork | null | undefined;
  readonly hasRunningBackgroundTasks?: boolean | undefined;
  readonly latestTurn: {
    readonly turnId: string;
    readonly state: string;
    readonly completedAt: string | null;
  } | null;
}

interface ObservedThreadTurn {
  readonly turnId: string;
  readonly state: string;
  readonly completedAt: string | null;
}

interface PendingCompletionConfirmation {
  readonly turnId: string;
  readonly readyAtMs: number | null;
}

export interface TaskCompletionTrackerState {
  readonly baselinedEnvironmentIds: ReadonlySet<string>;
  readonly observedByThreadKey: ReadonlyMap<string, ObservedThreadTurn | null>;
  readonly pendingConfirmationsByThreadKey: ReadonlyMap<string, PendingCompletionConfirmation>;
  readonly suppressedTurnIdByThreadKey: ReadonlyMap<string, string>;
  readonly lastPlayedAtMs: number | null;
}

export function createTaskCompletionTrackerState(): TaskCompletionTrackerState {
  return {
    baselinedEnvironmentIds: new Set(),
    observedByThreadKey: new Map(),
    pendingConfirmationsByThreadKey: new Map(),
    suppressedTurnIdByThreadKey: new Map(),
    lastPlayedAtMs: null,
  };
}

export interface TaskCompletionStepResult {
  readonly nextState: TaskCompletionTrackerState;
  readonly shouldPlay: boolean;
  readonly completedThreadKeys: readonly string[];
  /**
   * Earliest wall-clock timestamp at which a checkmark's dwell
   * should be re-checked, or null when no confirmation timer is waiting.
   */
  readonly nextCheckAtMs: number | null;
}

function isEligibleCompletion(
  thread: TaskCompletionThreadSnapshot,
  when: TaskCompletionSoundWhen,
  focusedThreadKey: string | null,
  isWindowVisible: boolean,
): boolean {
  if (when === "always") {
    return true;
  }
  return !isWindowVisible || focusedThreadKey !== thread.threadKey;
}

function checkUserSendSuppression(
  threadKey: string,
  turn: ObservedThreadTurn | null,
  previous: ObservedThreadTurn | null | undefined,
  nowMs: number,
): boolean {
  const send = userSendByThreadKey.get(threadKey);
  if (send === undefined) return false;

  // Once a fresh turn starts running after the user send, the follow-up is
  // underway and its eventual completion should play normally.
  if (
    turn !== null &&
    turn.state === "running" &&
    (previous == null || previous.turnId !== turn.turnId || previous.state !== "running")
  ) {
    userSendByThreadKey.delete(threadKey);
    return false;
  }

  // Within the brief handoff window, suppress only the turn that was already
  // running when the person sent a message (immediate interrupt/supersession),
  // using local clock elapsed time so server clock skew never drops chimes and
  // steered turns finishing after the handoff window still play normally.
  if (nowMs - send.sentAtMs <= USER_SEND_SUPPRESSION_GRACE_MS) {
    if (
      turn !== null &&
      turn.state === "completed" &&
      previous != null &&
      previous.turnId === turn.turnId &&
      previous.state === "running"
    ) {
      return true;
    }
    return false;
  }

  userSendByThreadKey.delete(threadKey);
  return false;
}

function checkManualStopSuppression(
  threadKey: string,
  turn: ObservedThreadTurn | null,
  nowMs: number,
): boolean {
  const stop = manualStopByThreadKey.get(threadKey);
  if (stop === undefined) return false;

  // A new turn starting after the manual stop clears the suppression.
  if (
    turn !== null &&
    turn.state === "running" &&
    (stop.turnId === null || turn.turnId !== stop.turnId)
  ) {
    manualStopByThreadKey.delete(threadKey);
    return false;
  }

  // Matches the explicitly stopped turn id.
  if (turn !== null && stop.turnId !== null && turn.turnId === stop.turnId) {
    return true;
  }

  // Within the post-stop grace window, suppress any racing completion on the thread.
  if (nowMs - stop.stoppedAtMs <= MANUAL_STOP_SUPPRESSION_GRACE_MS) {
    const completedMs = turn?.completedAt ? Date.parse(turn.completedAt) : Number.NaN;
    if (
      Number.isNaN(completedMs) ||
      completedMs <= stop.stoppedAtMs + MANUAL_STOP_SUPPRESSION_GRACE_MS
    ) {
      return true;
    }
  }

  manualStopByThreadKey.delete(threadKey);
  return false;
}

/**
 * Advances the task-completion sound tracker with the latest thread shells.
 *
 * Baselines each environment on first sight so startup hydration and remote
 * reconnects never replay chimes for historical completions. Subsequent live
 * turn transitions to `"completed"` trigger at most one chime per cooldown
 * window, respecting `"always"` vs `"background"` focus rules, suppressing
 * manual stops, and suppressing turns where Agent mode (or other pending work)
 * is about to auto-resume.
 */
export function stepTaskCompletionTracker(input: {
  readonly state: TaskCompletionTrackerState;
  readonly threads: ReadonlyArray<TaskCompletionThreadSnapshot>;
  readonly bootstrapped: boolean;
  readonly enabled: boolean;
  readonly when: TaskCompletionSoundWhen;
  readonly focusedThreadKey: string | null;
  readonly isWindowVisible: boolean;
  readonly nowMs: number;
}): TaskCompletionStepResult {
  if (!input.bootstrapped) {
    return {
      nextState: input.state,
      shouldPlay: false,
      completedThreadKeys: [],
      nextCheckAtMs: null,
    };
  }

  const nextBaselined = new Set(input.state.baselinedEnvironmentIds);
  const nextObserved = new Map<string, ObservedThreadTurn | null>();
  const nextPending = new Map<string, PendingCompletionConfirmation>();
  const nextSuppressed = new Map<string, string>();
  const completedThreadKeys: string[] = [];

  for (const thread of input.threads) {
    const turn = thread.latestTurn
      ? {
          turnId: thread.latestTurn.turnId,
          state: thread.latestTurn.state,
          completedAt: thread.latestTurn.completedAt,
        }
      : null;
    nextObserved.set(thread.threadKey, turn);

    const envAlreadyBaselined = input.state.baselinedEnvironmentIds.has(thread.environmentId);
    nextBaselined.add(thread.environmentId);

    const prevSuppressedTurnId = input.state.suppressedTurnIdByThreadKey.get(thread.threadKey);
    if (prevSuppressedTurnId !== undefined && turn?.turnId === prevSuppressedTurnId) {
      nextSuppressed.set(thread.threadKey, prevSuppressedTurnId);
    }

    const previous = input.state.observedByThreadKey.get(thread.threadKey);
    const manuallyStopped = checkManualStopSuppression(thread.threadKey, turn, input.nowMs);
    const supersededByUserSend = checkUserSendSuppression(
      thread.threadKey,
      turn,
      previous,
      input.nowMs,
    );
    if ((manuallyStopped || supersededByUserSend) && turn !== null) {
      nextSuppressed.set(thread.threadKey, turn.turnId);
    }

    const continuing = thread.pendingWork != null || thread.hasRunningBackgroundTasks === true;
    if (continuing && turn?.state === "completed") {
      nextSuppressed.set(thread.threadKey, turn.turnId);
    }

    const sameTurnWasNonCompletedTerminal =
      previous !== undefined &&
      previous !== null &&
      turn !== null &&
      previous.turnId === turn.turnId &&
      (previous.state === "interrupted" ||
        previous.state === "incomplete" ||
        previous.state === "error");
    if (sameTurnWasNonCompletedTerminal && turn !== null) {
      nextSuppressed.set(thread.threadKey, turn.turnId);
    }

    const sessionStopped =
      thread.sessionStatus != null && STOPPED_SESSION_STATUSES.has(thread.sessionStatus);

    if (
      !envAlreadyBaselined ||
      thread.archivedAt !== null ||
      thread.isOrchestrator === true ||
      turn === null ||
      turn.state !== "completed" ||
      turn.completedAt === null ||
      manuallyStopped ||
      supersededByUserSend ||
      continuing ||
      sessionStopped ||
      nextSuppressed.get(thread.threadKey) === turn.turnId
    ) {
      continue;
    }

    const sessionSettling =
      thread.sessionStatus === "starting" || thread.sessionStatus === "running";
    const hasCheckmark = thread.hasCompletionCheckmark && !sessionSettling;
    const existingPending = input.state.pendingConfirmationsByThreadKey.get(thread.threadKey);
    if (existingPending !== undefined && existingPending.turnId === turn.turnId) {
      if (!hasCheckmark) {
        // The turn can complete one event before the session settles and shows the checkmark.
        if (existingPending.readyAtMs === null && sessionSettling) {
          nextPending.set(thread.threadKey, existingPending);
        }
      } else if (existingPending.readyAtMs === null) {
        nextPending.set(thread.threadKey, {
          turnId: turn.turnId,
          readyAtMs: input.nowMs + TASK_COMPLETION_CHECKMARK_DWELL_MS,
        });
      } else if (input.nowMs >= existingPending.readyAtMs) {
        completedThreadKeys.push(thread.threadKey);
      } else {
        nextPending.set(thread.threadKey, existingPending);
      }
      continue;
    }

    let newlyCompleted = false;

    if (previous !== undefined) {
      if (previous === null) {
        newlyCompleted = true;
      } else if (previous.turnId === turn.turnId) {
        newlyCompleted = previous.state !== "completed";
      } else {
        const previousCompletedMs =
          previous.completedAt !== null
            ? Date.parse(previous.completedAt)
            : Number.NEGATIVE_INFINITY;
        const nextCompletedMs = Date.parse(turn.completedAt);
        newlyCompleted =
          !Number.isNaN(nextCompletedMs) &&
          (Number.isNaN(previousCompletedMs) || nextCompletedMs > previousCompletedMs);
      }
    } else {
      // A brand-new thread on an already-baselined environment that completed
      // quickly before an intermediate "running" snapshot arrived.
      const completedMs = Date.parse(turn.completedAt);
      newlyCompleted =
        !Number.isNaN(completedMs) &&
        input.nowMs - completedMs >= -5_000 &&
        input.nowMs - completedMs <= TASK_COMPLETION_FRESH_WINDOW_MS;
    }

    if (!newlyCompleted) {
      continue;
    }

    if (hasCheckmark || sessionSettling) {
      nextPending.set(thread.threadKey, {
        turnId: turn.turnId,
        readyAtMs: hasCheckmark ? input.nowMs + TASK_COMPLETION_CHECKMARK_DWELL_MS : null,
      });
    }
  }

  let nextCheckAtMs: number | null = null;
  for (const pending of nextPending.values()) {
    if (
      pending.readyAtMs !== null &&
      (nextCheckAtMs === null || pending.readyAtMs < nextCheckAtMs)
    ) {
      nextCheckAtMs = pending.readyAtMs;
    }
  }

  const eligibleThreadKeys = input.enabled
    ? completedThreadKeys.filter((threadKey) => {
        const thread = input.threads.find((candidate) => candidate.threadKey === threadKey);
        return (
          thread !== undefined &&
          isEligibleCompletion(thread, input.when, input.focusedThreadKey, input.isWindowVisible)
        );
      })
    : [];

  const withinCooldown =
    input.state.lastPlayedAtMs !== null &&
    input.nowMs - input.state.lastPlayedAtMs < TASK_COMPLETION_SOUND_COOLDOWN_MS;
  const shouldPlay = eligibleThreadKeys.length > 0 && !withinCooldown;

  return {
    nextState: {
      baselinedEnvironmentIds: nextBaselined,
      observedByThreadKey: nextObserved,
      pendingConfirmationsByThreadKey: nextPending,
      suppressedTurnIdByThreadKey: nextSuppressed,
      lastPlayedAtMs: shouldPlay ? input.nowMs : input.state.lastPlayedAtMs,
    },
    shouldPlay,
    completedThreadKeys: eligibleThreadKeys,
    nextCheckAtMs,
  };
}
