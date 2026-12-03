/**
 * Idle compaction for Claude threads.
 *
 * Claude's prompt cache keeps a conversation cheap to re-read for a while
 * after its last request: about an hour on a subscription, five minutes on an
 * API key. Once it lapses, the next message re-sends the whole history at full
 * price, and a long thread pays that again after every pause.
 *
 * Two ways to avoid it, both only for threads big enough to be worth it:
 * compact when the person comes back, so that message and everything after it
 * runs on a summary; or compact shortly before the cache lapses, while reading
 * the history back is still cheap.
 *
 * These are the rules. They are pure so that the server, which decides, and
 * the composer, which shows what will happen, agree.
 */

/** What a Claude thread does about a large history it has stopped re-using. */
export type IdleCompactionMode = "onReturn" | "beforeCacheExpires" | "off";

/**
 * Below this a cold re-read is cheap and compaction mostly loses detail.
 * Claude Code's own idle compaction uses the same figure.
 */
export const IDLE_COMPACTION_MIN_TOKENS = 200_000;

/** The cache lifetime assumed when the provider has not reported one. */
export const PROMPT_CACHE_FALLBACK_TTL_MS = 60 * 60_000;

/**
 * Compacting ahead of expiry only pays for a cache that lasts. With a
 * five-minute cache it would compact after every short pause.
 */
const AHEAD_OF_EXPIRY_MIN_TTL_MS = 30 * 60_000;

/** How long before expiry to start, so the compaction still reads from the cache. */
export const IDLE_COMPACTION_LEAD_MS = 3 * 60_000;

const CLAUDE_DRIVER = "claudeAgent";

/** The size of a thread's context, and when the provider last reported it. */
export interface IdleCompactionReading {
  readonly usedTokens: number;
  /** When the reading was taken: the end of the session's last request. */
  readonly atMs: number;
  /**
   * When the session's prompt cache lapses, when the provider's cache
   * lifetime is known. Counted from the start of that request, not its end.
   */
  readonly cacheExpiresAtMs?: number | undefined;
}

interface ActivityLike {
  readonly kind: string;
  readonly payload: unknown;
  readonly createdAt: string;
}

function numberField(payload: unknown, key: string): number | undefined {
  if (payload === null || typeof payload !== "object") return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The newest context reading among a thread's activities, oldest first.
 * Rows written by servers before 0.1.740 for a subagent's own usage carry
 * task counters and are not a reading of the thread.
 */
export function latestIdleCompactionReading(
  activities: ReadonlyArray<ActivityLike>,
): IdleCompactionReading | null {
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index];
    if (activity?.kind !== "context-window.updated") continue;
    const payload = activity.payload;
    if (
      payload !== null &&
      typeof payload === "object" &&
      ("toolUses" in payload || "durationMs" in payload)
    ) {
      continue;
    }
    const usedTokens = numberField(payload, "usedTokens");
    const atMs = Date.parse(activity.createdAt);
    if (usedTokens === undefined || usedTokens < 0 || !Number.isFinite(atMs)) continue;
    const expiresAt =
      payload !== null && typeof payload === "object"
        ? (payload as Record<string, unknown>).promptCacheExpiresAt
        : undefined;
    const cacheExpiresAtMs = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
    return {
      usedTokens,
      atMs,
      ...(Number.isFinite(cacheExpiresAtMs) ? { cacheExpiresAtMs } : {}),
    };
  }
  return null;
}

interface IdleCompactionInput {
  /** The driver of the provider instance the thread runs on. */
  readonly driver: string | null | undefined;
  readonly mode: IdleCompactionMode;
  /** True when the person chose to keep this thread's full history. */
  readonly exempt: boolean;
  readonly reading: IdleCompactionReading | null;
}

function isCandidate(input: IdleCompactionInput): input is IdleCompactionInput & {
  readonly reading: IdleCompactionReading;
} {
  return (
    input.driver === CLAUDE_DRIVER &&
    input.mode !== "off" &&
    !input.exempt &&
    input.reading !== null &&
    input.reading.usedTokens >= IDLE_COMPACTION_MIN_TOKENS
  );
}

/**
 * True when the next message to this thread would re-read a large history
 * after its cache lapsed, so the message compacts it first.
 */
export function compactsBeforeNextMessage(
  input: IdleCompactionInput & { readonly nowMs: number },
): boolean {
  if (!isCandidate(input)) return false;
  const expiresAtMs =
    input.reading.cacheExpiresAtMs ?? input.reading.atMs + PROMPT_CACHE_FALLBACK_TTL_MS;
  return input.nowMs >= expiresAtMs;
}

/**
 * When to compact an idle thread ahead of its cache lapsing, or null when it
 * should be left alone. Needs an expiry the provider's own figures gave, and
 * a cache that still has most of an hour to run when the thread goes quiet.
 */
export function idleCompactionDueAtMs(input: IdleCompactionInput): number | null {
  if (!isCandidate(input) || input.mode !== "beforeCacheExpires") return null;
  const expiresAtMs = input.reading.cacheExpiresAtMs;
  if (expiresAtMs === undefined) return null;
  if (expiresAtMs - input.reading.atMs < AHEAD_OF_EXPIRY_MIN_TTL_MS) return null;
  return expiresAtMs - IDLE_COMPACTION_LEAD_MS;
}

/** Why a compaction ran, carried on its timeline row. */
export type IdleCompactionReason = "onReturn" | "beforeCacheExpires";

export const IDLE_COMPACTION_SUMMARY: Record<IdleCompactionReason, string> = {
  onReturn: "Context compacted before sending: its cached copy had expired",
  beforeCacheExpires: "Context compacted while idle, before its cached copy expired",
};

/** The reason stored in a compaction row's detail, when idle compaction caused it. */
export function idleCompactionReasonOf(detail: unknown): IdleCompactionReason | undefined {
  if (detail === null || typeof detail !== "object") return undefined;
  const reason = (detail as Record<string, unknown>).idleCompaction;
  return reason === "onReturn" || reason === "beforeCacheExpires" ? reason : undefined;
}
