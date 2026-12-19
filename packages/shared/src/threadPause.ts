import { isVibeThreadId } from "@t3tools/contracts";

/** What stopped a paused thread, as far as the provider's own words can tell. */
export type ThreadPauseReason =
  | "usage-limit"
  | "out-of-credits"
  | "access-refused"
  | "signed-out"
  | "model-unavailable"
  | "provider-unavailable"
  | "stopped";

/** Standard Go glog lines emitted by native CLIs (e.g. `agy acp --log-file /dev/stderr`). */
const NATIVE_GLOG_LINE_PATTERN =
  /^(?:ERROR:\s+logging before google\.Init:\s*|Log file created at:|Running on machine:|Binary:\s+Built with|Log line format:\s+\[IWEF\]|[IWEF]\d{4}\s+(?:\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+)?\S+:\d+\])/;

/** Explicit upstream failure lines inside glog that still represent real provider errors. */
const GLOG_EXPLICIT_FAILURE_PATTERN =
  /Run:\s+attempt\s+\d+\s+failed\s+\((?:RESOURCE_EXHAUSTED|UNAUTHENTICATED)\s+\(code\s+(?:429|401)\)/;

/**
 * Structured protocol handshake / capability payloads (e.g. ACP `initialize`
 * responses or truncated fragments thereof) that describe server capabilities
 * rather than a provider failure.
 */
const PROTOCOL_HANDSHAKE_FRAGMENT_PATTERN =
  /"(?:agentCapabilities|agentInfo|authMethods|protocolVersion|sessionCapabilities|mcpCapabilities|clientCapabilities)"\s*:|"_meta"\s*:\s*\{\s*"antigravity"\s*:|Sending initialize response:/;

const PROTOCOL_HANDSHAKE_JSON_KEYS = new Set([
  "protocolVersion",
  "agentCapabilities",
  "agentInfo",
  "authMethods",
  "clientCapabilities",
  "sessionCapabilities",
  "mcpCapabilities",
  "capabilities",
  "_meta",
]);

const ERROR_ENVELOPE_JSON_KEYS = new Set([
  "error",
  "errorMessage",
  "error_message",
  "detail",
  "code",
  "status",
]);

function isProtocolHandshakeJsonPayload(text: string): boolean {
  if (!text.startsWith("{") || !text.endsWith("}")) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.some((key) => ERROR_ENVELOPE_JSON_KEYS.has(key))) {
    return false;
  }
  return keys.some((key) => PROTOCOL_HANDSHAKE_JSON_KEYS.has(key));
}

function extractClassifiableErrorText(lastError: string): string {
  const trimmed = lastError.trim();
  if (trimmed.length === 0) return "";
  if (isProtocolHandshakeJsonPayload(trimmed)) return "";
  const lines = trimmed.split(/\r?\n/);
  const kept: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (PROTOCOL_HANDSHAKE_FRAGMENT_PATTERN.test(line)) continue;
    if (NATIVE_GLOG_LINE_PATTERN.test(line) && !GLOG_EXPLICIT_FAILURE_PATTERN.test(line)) {
      continue;
    }
    kept.push(line);
  }
  const joined = kept.join("\n").trim();
  if (joined.length === 0 || isProtocolHandshakeJsonPayload(joined)) return "";
  return joined;
}

const THREAD_PAUSE_PATTERNS: ReadonlyArray<readonly [ThreadPauseReason, RegExp]> = [
  [
    "out-of-credits",
    /(?:http(?:\/\d+(?:\.\d+)?)?|status|code|error)"?\s*[:=(]?\s*402\b|\b402\s+(?:payment|error|billing)\b|\bpayment required\b|\bbilling[- _]?error\b|\bbilling\s+(?:issue|failed|failure|verification|required|limit|disabled|inactive|suspended|hard limit)\b|\bno credits?\b|\binsufficient credits?\b|\bcredits? balance(?:\s+is)?\s+(?:too low|exhausted|depleted|empty|zero|insufficient)\b|\bbalance exhausted\b|\bout of (?:usage )?credits?\b|\bout_of_credits\b|\bcredits? exhausted\b|\bpurchase more credits\b|\binsufficient_quota\b/i,
  ],
  [
    "usage-limit",
    /\busage[- _]?limit(?:ed|s|ing|_error|_exceeded)?\b|\brate[- _]?limit(?:ed|s|ing|_error|_exceeded)?\b|\b(?:session|weekly|daily|hourly|monthly|5-hour|plan|spend(?:ing)?)\s+limit\b|\b(?:account|api|request|quota)\s+limit\s+(?:reached|exceeded)\b|\busage cap\b|\bhit your(?:\s+[\w-]+){0,3}\s+(?:limit|quota|cap)\b|\bquota\s+(?:has been\s+)?(?:exceeded|reached|exhausted|depleted|capped|full|limit)\b|\b(?:exceeded|reached|exhausted|out of|over|insufficient|no(?:\s+remaining)?)\s+(?:your\s+)?(?:[\w-]+\s+){0,2}quota\b|\bresource_exhausted\b|\bout of usage\b|\busageLimitExceeded\b|(?:http(?:\/\d+(?:\.\d+)?)?|status|code|error)"?\s*[:=(]?\s*429\b|\(429\)|\b429\s*:?\s*(?:too many|rate|limit|quota|resource_exhausted)|\btoo many requests\b/i,
  ],
  [
    "signed-out",
    /not logged in|please run \/login|not (?:signed|logged) in|oauth token has expired/i,
  ],
  [
    "access-refused",
    /(?:http(?:\/\d+(?:\.\d+)?)?|status|code|error)"?\s*[:=(]?\s*40[13]\b|\b40[13]\s+(?:forbidden|unauthori[sz]ed|unauthenticated)\b|\bforbidden\b|\bunauthori[sz]ed\b|\bunauthenticated\b|\bpermission denied\b|\baccess denied\b/i,
  ],
  ["model-unavailable", /model (?:not found|is (?:no longer |not )available)|unknown model/i],
  [
    "provider-unavailable",
    /(?:http(?:\/\d+(?:\.\d+)?)?|status|code|error)"?\s*[:=(]?\s*5\d\d\b|\b50[0234]\s+(?:bad gateway|service unavailable|gateway time-?out|internal server error|overloaded|error)\b|\boverloaded\b|\bunavailable\b|\btimed? ?out\b|\beconn|\bsocket\b|\bnetwork\b|\bupstream\b|\bstalled\b/i,
  ],
];

export function classifyThreadPause(lastError: string): ThreadPauseReason {
  const classifiable = extractClassifiableErrorText(lastError);
  if (classifiable.length === 0) return "stopped";
  return THREAD_PAUSE_PATTERNS.find(([, pattern]) => pattern.test(classifiable))?.[0] ?? "stopped";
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
 * Whether a thread is suppressed from user-facing chat-level pause/resume UI
 * and chat-level usage-limit notifications:
 * - Vibe-managed threads (`vibe-item:`, `vibe-review:`, `vibe-advisor:`,
 *   `vibe-release:`, `vibe-deploy:`, `vibe-intake:`, `vibe-tag:`) are owned by
 *   the Vibe scheduler, which manages retries, model switching, and board-level
 *   attention/push alerts itself.
 * - Explicitly settled threads (`settledOverride === "settled"`) are already
 *   parked/finished; showing an interactive "This chat is paused" card or
 *   emitting chat-level usage-limit notifications for them is stale and misleading.
 */
export function isChatPauseUiSuppressed(
  thread:
    | {
        readonly id?: string | null | undefined;
        readonly settledOverride?: string | null | undefined;
        readonly session?: { readonly threadId?: string | null | undefined } | null | undefined;
      }
    | null
    | undefined,
): boolean {
  if (!thread) return false;
  const threadId = thread.id ?? thread.session?.threadId ?? null;
  if (threadId !== null && isVibeThreadId(threadId)) return true;
  if (thread.settledOverride === "settled") return true;
  return false;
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
        readonly latestTurn?: { readonly state?: string | null | undefined } | null | undefined;
        readonly pendingWork?: unknown;
      }
    | null
    | undefined,
): boolean {
  return (
    thread?.session != null &&
    ["error", "stopped", "interrupted"].includes(thread.session.status) &&
    thread.session.activeTurnId == null &&
    thread.latestTurn?.state !== "running" &&
    Boolean(thread.session.lastError?.trim()) &&
    thread.pendingWork == null
  );
}
