/** What stopped a paused thread, as far as the provider's own words can tell. */
export type ThreadPauseReason =
  | "usage-limit"
  | "out-of-credits"
  | "access-refused"
  | "signed-out"
  | "model-unavailable"
  | "provider-unavailable"
  | "stopped";

const THREAD_PAUSE_PATTERNS: ReadonlyArray<readonly [ThreadPauseReason, RegExp]> = [
  [
    "out-of-credits",
    /\b402\b|payment required|billing|no credit|credits? balance|balance exhausted|out of (?:usage )?credits?|out_of_credits|credits? exhausted|purchase more credits|insufficient_quota/i,
  ],
  [
    "usage-limit",
    /usage[- _]?limit|rate[- _]?limit|session limit|weekly limit|daily limit|hourly limit|monthly limit|5-hour limit|plan limit|spend(?:ing)? limit|usage cap|limit (?:reached|exceeded)|hit your|quota|resource_exhausted|out of usage|usageLimitExceeded|\b429\b|too many requests/i,
  ],
  [
    "signed-out",
    /not logged in|please run \/login|not (?:signed|logged) in|oauth token has expired/i,
  ],
  ["access-refused", /\b40[13]\b|forbidden|unauthori[sz]ed|permission denied|access denied/i],
  ["model-unavailable", /model (?:not found|is (?:no longer |not )available)|unknown model/i],
  [
    "provider-unavailable",
    /\b5\d\d\b|overloaded|unavailable|timed? ?out|econn|socket|network|upstream|stalled/i,
  ],
];

export function classifyThreadPause(lastError: string): ThreadPauseReason {
  return THREAD_PAUSE_PATTERNS.find(([, pattern]) => pattern.test(lastError))?.[0] ?? "stopped";
}

/** True when the pause came from running out of usage or credits. */
export function isUsageLockedPauseReason(reason: ThreadPauseReason): boolean {
  return reason === "usage-limit" || reason === "out-of-credits";
}

/** True when a provider error string indicates a usage-limit or out-of-credits stop. */
export function isUsageLockedError(lastError: string | null | undefined): boolean {
  if (!lastError?.trim()) return false;
  return isUsageLockedPauseReason(classifyThreadPause(lastError));
}

/**
 * A persisted session failure is actionable even when no turn or output
 * survived, and even after the idle reaper stops the subprocess (which leaves
 * `status: "stopped"` on older servers while preserving `lastError`). Clean
 * user stops and interrupts always clear `lastError` to `null`.
 */
export function isPausedFailedSession(
  thread:
    | {
        readonly session?:
          | {
              readonly status: string;
              readonly activeTurnId?: string | null | undefined;
              readonly lastError?: string | null | undefined;
            }
          | null
          | undefined;
        readonly pendingWork?: unknown;
      }
    | null
    | undefined,
): boolean {
  return (
    thread?.session != null &&
    ["error", "stopped", "interrupted"].includes(thread.session.status) &&
    thread.session.activeTurnId == null &&
    Boolean(thread.session.lastError?.trim()) &&
    thread.pendingWork == null
  );
}
