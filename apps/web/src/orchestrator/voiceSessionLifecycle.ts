/**
 * Pure lifecycle decision helpers for the orchestrator voice session.
 *
 * Centralizes the state-transition invariants shared between
 * `useOrchestratorSession` and `realtimeSession` so they can be exercised
 * directly in unit tests instead of guarded by brittle source-text assertions.
 */

export interface AnnounceableSession {
  readonly announce: (text: string) => boolean;
}

/** Disabling voice must cancel both a live session and an in-flight reconnect backoff. */
export function shouldStopForDisabledFeature(input: {
  readonly enabled: boolean;
  readonly hasSession: boolean;
  readonly sessionWanted: boolean;
}): boolean {
  return !input.enabled && (input.hasSession || input.sessionWanted);
}

/** A backoff timer only reopens the microphone when intent and feature enablement both remain true. */
export function shouldReconnectAfterBackoff(input: {
  readonly sessionWanted: boolean;
  readonly orchestratorEnabled: boolean;
  readonly hasActiveSession: boolean;
}): boolean {
  return input.sessionWanted && input.orchestratorEnabled && !input.hasActiveSession;
}

/** Cancels reconnect intent and clears any pending timer when the hook unmounts or stops. */
export function cancelReconnectLifecycle(input: {
  sessionWantedRef: { current: boolean };
  reconnectTimerRef: { current: ReturnType<typeof setTimeout> | null };
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): void {
  input.sessionWantedRef.current = false;
  if (input.reconnectTimerRef.current !== null) {
    (input.clearTimer ?? clearTimeout)(input.reconnectTimerRef.current);
    input.reconnectTimerRef.current = null;
  }
}

/**
 * Attempts to announce on `targetSession` only if it is still the active session;
 * queues the line for the next listening session whenever delivery is refused.
 */
export function deliverOrQueueAnnouncement(input: {
  readonly currentSession: AnnounceableSession | null;
  readonly targetSession: AnnounceableSession;
  readonly text: string;
  readonly pendingWakeLines: Array<string>;
}): boolean {
  const delivered =
    input.currentSession === input.targetSession && input.targetSession.announce(input.text);
  if (!delivered) {
    input.pendingWakeLines.push(input.text);
  }
  return delivered;
}

/**
 * Delivers a wake announcement directly into a live session if the user already
 * reopened voice during summary generation; otherwise queues and wakes voice.
 */
export function deliverOrQueueWakeLine(input: {
  readonly liveSession: AnnounceableSession | null;
  readonly line: string;
  readonly pendingWakeLines: Array<string>;
  readonly startSession: () => void;
}): boolean {
  if (input.liveSession !== null && input.liveSession.announce(input.line)) {
    return true;
  }
  input.pendingWakeLines.push(input.line);
  input.startSession();
  return false;
}

/** Only terminal completion/failure events satisfy an awaited work promise; pauses do not. */
export function shouldForgetAwaitedWorkOnEvent(eventKind: string): boolean {
  return eventKind === "thread-finished" || eventKind === "thread-failed";
}

/** Resolves the awaited-work record for a dispatched turn, skipping bookkeeping turns. */
export function resolveAwaitedWorkForTurn(input: {
  readonly awaited?: boolean | undefined;
  readonly environmentId: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly message: string;
  readonly requestLabel?: string | undefined;
  readonly askedAt: number;
}): {
  readonly threadKey: string;
  readonly threadTitle: string;
  readonly request: string;
  readonly askedAt: number;
} | null {
  if (input.awaited === false) return null;
  return {
    threadKey: `${input.environmentId}:${input.threadId}`,
    threadTitle: input.threadTitle,
    request: input.requestLabel ?? input.message,
    askedAt: input.askedAt,
  };
}

/** Stateful deduped working latch that always emits `false` on teardown when latched `true`. */
export function createWorkingLatch(onWorkingChange?: (working: boolean) => void) {
  let reported = false;
  return {
    report(next: boolean): void {
      if (next === reported) return;
      reported = next;
      onWorkingChange?.(next);
    },
    reset(): void {
      if (!reported) return;
      reported = false;
      onWorkingChange?.(false);
    },
    isReported(): boolean {
      return reported;
    },
  };
}
