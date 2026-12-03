/**
 * Claude account usage, read straight from the OAuth usage endpoint.
 *
 * One request (`/api/oauth/usage?cedar_ember=1`) answers the account's limits
 * and its bank of resets. The endpoint is rate-limited per account and the
 * user's own Claude sessions read it too, so every read goes through
 * `makeClaudeAccountUsageCache`: at most one read per
 * `CLAUDE_ACCOUNT_USAGE_REFRESH_MS` (the CLI's own pace), longer after a 429.
 *
 * Health checks used to ask the CLI for usage on every check. That read scans
 * local session history (15-30 s) and hit the same endpoint every 75 s, which
 * kept the account rate limited and the usage card empty.
 *
 * @module provider/Drivers/ClaudeAccountUsage
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";

import {
  CLAUDE_USAGE_URL,
  type ClaudeResetCredits,
  authorizedClaudeRequest,
  normalizeClaudeBankedResets,
  spendClaudeResetCredit,
} from "./ClaudeBankedResets.ts";

/** Minimum time between scheduled reads; the Claude CLI uses the same pace. */
export const CLAUDE_ACCOUNT_USAGE_REFRESH_MS = 5 * 60_000;
/** A Refresh click reads again once the last read is at least this old. */
export const CLAUDE_ACCOUNT_USAGE_MANUAL_MIN_MS = 30_000;
/** First wait after a 429; doubles per refusal up to the cap. */
export const CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
export const CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MAX_MS = 30 * 60_000;
/** First wait after a network error or unreadable answer; doubles up to the cap. */
export const CLAUDE_ACCOUNT_USAGE_FAILURE_BACKOFF_MS = 60_000;
export const CLAUDE_ACCOUNT_USAGE_FAILURE_BACKOFF_MAX_MS = 10 * 60_000;
/** A reading older than this is explained on the card while reads are refused. */
export const CLAUDE_ACCOUNT_USAGE_EXPLAIN_AFTER_MS = 10 * 60_000;

export type ClaudeAccountUsageRead =
  | {
      readonly status: "ok";
      readonly rateLimits: Readonly<Record<string, unknown>>;
      readonly credits: ClaudeResetCredits | null | undefined;
    }
  | { readonly status: "rateLimited"; readonly retryAfterMs: number | null }
  | { readonly status: "signedOut" }
  | { readonly status: "failed" };

/** Whether a `rate_limits` object carries at least one reported limit. */
export function claudeRateLimitsHaveWindows(rateLimits: unknown): boolean {
  if (!Predicate.isObject(rateLimits)) return false;
  return Object.entries(rateLimits).some(([key, value]) =>
    key === "model_scoped"
      ? Array.isArray(value) &&
        value.some((entry) => Predicate.isObject(entry) && typeof entry.utilization === "number")
      : Predicate.isObject(value) && typeof value.utilization === "number",
  );
}

function retryAfterMs(header: string | undefined): number | null {
  if (header === undefined) return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

export const fetchClaudeAccountUsage = Effect.fn("fetchClaudeAccountUsage")(
  function* (accessToken: string, cliVersion: string) {
    const response = yield* HttpClient.execute(
      authorizedClaudeRequest(
        HttpClientRequest.get(CLAUDE_USAGE_URL).pipe(
          HttpClientRequest.setUrlParams({ cedar_ember: "1", skip_spend: "1" }),
          HttpClientRequest.setHeader("content-type", "application/json"),
        ),
        accessToken,
        cliVersion,
      ),
    );
    yield* Effect.annotateCurrentSpan("claude.usage.status", response.status);
    if (response.status === 429) {
      return {
        status: "rateLimited",
        retryAfterMs: retryAfterMs(response.headers["retry-after"]),
      } as const;
    }
    if (response.status === 401 || response.status === 403) return { status: "signedOut" } as const;
    if (response.status !== 200) return { status: "failed" } as const;
    const body: unknown = yield* response.json;
    if (!Predicate.isObject(body)) return { status: "failed" } as const;
    const { cedar_ember: _bank, ...rateLimits } = body;
    if (!claudeRateLimitsHaveWindows(rateLimits)) return { status: "failed" } as const;
    return {
      status: "ok",
      rateLimits,
      credits: normalizeClaudeBankedResets(body),
    } as const;
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed((): ClaudeAccountUsageRead => ({ status: "failed" })),
    ),
);

export interface ClaudeAccountUsageReading {
  readonly rateLimits: Readonly<Record<string, unknown>>;
  readonly credits: ClaudeResetCredits | null | undefined;
  readonly readAtMs: number;
}

export interface ClaudeAccountUsageState {
  readonly reading: ClaudeAccountUsageReading | undefined;
  /** Why the last read did not produce a reading, if it did not. */
  readonly refusal: "rateLimited" | "failed" | null;
  readonly nextReadAtMs: number;
}

interface CacheState extends ClaudeAccountUsageState {
  readonly account: string | null;
  readonly lastAttemptAtMs: number;
  readonly refusalStreak: number;
  readonly manualRequested: boolean;
}

const initialState = (account: string | null): CacheState => ({
  account,
  reading: undefined,
  refusal: null,
  nextReadAtMs: 0,
  lastAttemptAtMs: Number.NEGATIVE_INFINITY,
  refusalStreak: 0,
  manualRequested: false,
});

const doubled = (base: number, streak: number, max: number) =>
  Math.min(base * 2 ** Math.max(0, streak - 1), max);

/** Applies one read's answer to the cache. Pure so the pacing is testable. */
export function applyClaudeAccountUsageRead(
  state: CacheState,
  result: ClaudeAccountUsageRead,
  nowMs: number,
): CacheState {
  const base = { ...state, lastAttemptAtMs: nowMs, manualRequested: false };
  switch (result.status) {
    case "ok":
      return {
        ...base,
        reading: {
          rateLimits: result.rateLimits,
          // An unreadable bank keeps the last known one.
          credits: result.credits === undefined ? state.reading?.credits : result.credits,
          readAtMs: nowMs,
        },
        refusal: null,
        refusalStreak: 0,
        nextReadAtMs: nowMs + CLAUDE_ACCOUNT_USAGE_REFRESH_MS,
      };
    case "signedOut":
      return {
        ...base,
        reading: undefined,
        refusal: null,
        refusalStreak: 0,
        nextReadAtMs: nowMs + CLAUDE_ACCOUNT_USAGE_REFRESH_MS,
      };
    case "rateLimited": {
      const streak = state.refusal === "rateLimited" ? state.refusalStreak + 1 : 1;
      const wait = Math.max(
        result.retryAfterMs ?? 0,
        doubled(
          CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MS,
          streak,
          CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MAX_MS,
        ),
      );
      return { ...base, refusal: "rateLimited", refusalStreak: streak, nextReadAtMs: nowMs + wait };
    }
    case "failed": {
      const streak = state.refusal === "failed" ? state.refusalStreak + 1 : 1;
      const wait = doubled(
        CLAUDE_ACCOUNT_USAGE_FAILURE_BACKOFF_MS,
        streak,
        CLAUDE_ACCOUNT_USAGE_FAILURE_BACKOFF_MAX_MS,
      );
      return { ...base, refusal: "failed", refusalStreak: streak, nextReadAtMs: nowMs + wait };
    }
  }
}

/** Whether `current` should read now. A Refresh click never overrides a 429 back-off. */
export function claudeAccountUsageReadIsDue(state: CacheState, nowMs: number): boolean {
  if (nowMs >= state.nextReadAtMs) return true;
  return (
    state.manualRequested &&
    state.refusal !== "rateLimited" &&
    nowMs - state.lastAttemptAtMs >= CLAUDE_ACCOUNT_USAGE_MANUAL_MIN_MS
  );
}

/**
 * Serves the account's usage, reading it only when due. Reads are serialized,
 * so overlapping health checks never send two requests. Must be built in the
 * provider instance's scope.
 */
export const makeClaudeAccountUsageCache = <R>(
  read: Effect.Effect<ClaudeAccountUsageRead, never, R>,
) =>
  Effect.gen(function* () {
    const state = yield* Ref.make<CacheState>(initialState(null));
    const lock = yield* Semaphore.make(1);

    const snapshot = (cached: CacheState): ClaudeAccountUsageState => ({
      reading: cached.reading,
      refusal: cached.refusal,
      nextReadAtMs: cached.nextReadAtMs,
    });

    return {
      /**
       * The usage for `account` (the signed-in email, or null when unknown),
       * read first when due. A different account starts over.
       */
      current: (account: string | null) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const key = account?.trim().toLowerCase() || null;
            let cached = yield* Ref.get(state);
            if (cached.account !== key) {
              cached = initialState(key);
              yield* Ref.set(state, cached);
            }
            const now = yield* Clock.currentTimeMillis;
            if (!claudeAccountUsageReadIsDue(cached, now)) return snapshot(cached);
            const result = yield* read;
            const after = yield* Clock.currentTimeMillis;
            const next = yield* Ref.updateAndGet(state, (latest) =>
              latest.account === key ? applyClaudeAccountUsageRead(latest, result, after) : latest,
            );
            return snapshot(next);
          }),
        ),
      /** A Refresh click: the next `current` reads unless that would break the pace. */
      requestFresh: Ref.update(state, (cached) => ({ ...cached, manualRequested: true })),
      /** Takes a redeemed reset off the bank at once. */
      spend: (grantId: string) =>
        Ref.update(state, (cached) =>
          cached.reading === undefined
            ? cached
            : {
                ...cached,
                reading: {
                  ...cached.reading,
                  credits: spendClaudeResetCredit(cached.reading.credits, grantId),
                },
              },
        ),
      /** After a redeem attempt the limits changed; read again at the next check. */
      invalidate: Ref.update(state, (cached) =>
        cached.refusal === "rateLimited" ? cached : { ...cached, nextReadAtMs: 0 },
      ),
    };
  });

/**
 * The usage envelope the client renders, or nothing when there is no reading.
 * `rateLimitResetCredits` is only set when the bank is known.
 */
export function claudeAccountUsageEnvelope(reading: ClaudeAccountUsageReading) {
  return {
    rate_limits_available: true,
    rate_limits: reading.rateLimits,
    ...(reading.credits === undefined
      ? {}
      : { rateLimitResetCredits: reading.credits ?? { availableCount: 0, credits: [] } }),
  };
}

/** Explains a missing or old reading while reads are being refused. */
export function claudeAccountUsageMessage(
  usage: ClaudeAccountUsageState,
  nowMs: number,
): string | undefined {
  if (usage.refusal === null) return undefined;
  const readingIsRecent =
    usage.reading !== undefined &&
    nowMs - usage.reading.readAtMs < CLAUDE_ACCOUNT_USAGE_EXPLAIN_AFTER_MS;
  if (readingIsRecent) return undefined;
  const minutes = Math.max(1, Math.ceil((usage.nextReadAtMs - nowMs) / 60_000));
  const retry = `Solla Code tries again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  return usage.refusal === "rateLimited"
    ? `Claude is limiting how often usage can be read. ${retry}`
    : `Claude's usage could not be read. ${retry}`;
}
