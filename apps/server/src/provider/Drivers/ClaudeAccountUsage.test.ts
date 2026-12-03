import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import {
  HttpClient,
  type HttpClientRequest,
  HttpClientResponse,
  UrlParams,
} from "effect/unstable/http";

import { mergeClaudeLiveUsage } from "../Layers/ProviderRegistry.ts";
import {
  CLAUDE_ACCOUNT_USAGE_MANUAL_MIN_MS,
  CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MS,
  CLAUDE_ACCOUNT_USAGE_REFRESH_MS,
  type ClaudeAccountUsageRead,
  claudeAccountUsageEnvelope,
  claudeAccountUsageMessage,
  claudeRateLimitsHaveWindows,
  fetchClaudeAccountUsage,
  makeClaudeAccountUsageCache,
} from "./ClaudeAccountUsage.ts";

const body = {
  five_hour: null,
  seven_day: { utilization: 12, resets_at: "2026-11-17T02:00:00Z" },
  model_scoped: [{ display_name: "Fable", utilization: 30, resets_at: "2026-11-17T02:00:00Z" }],
  cedar_ember: {
    eligible: true,
    grants: [{ id: "grant_1", label: "", resets_left: 2, paused: false }],
    next_grant_id: "grant_1",
  },
};

const mockHttp = (
  answer: (request: HttpClientRequest.HttpClientRequest) => Response,
  requests: Array<HttpClientRequest.HttpClientRequest>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push(request);
      return Effect.succeed(HttpClientResponse.fromWeb(request, answer(request)));
    }),
  );

describe("fetchClaudeAccountUsage", () => {
  it.effect("reads limits and the reset bank in one request, as the CLI does", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    return Effect.gen(function* () {
      const result = yield* fetchClaudeAccountUsage("token-fixture", "2.1.280");
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.rateLimits).not.toHaveProperty("cedar_ember");
      expect(result.rateLimits.seven_day).toEqual(body.seven_day);
      expect(result.credits?.availableCount).toBe(2);
      const [request] = requests;
      expect(request?.url).toBe("https://api.anthropic.com/api/oauth/usage");
      expect(UrlParams.toString(request!.urlParams)).toBe("cedar_ember=1&skip_spend=1");
      expect(request?.headers.authorization).toBe("Bearer token-fixture");
      expect(request?.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
      expect(request?.headers["user-agent"]).toBe("claude-cli/2.1.280 (external, cli)");
    }).pipe(Effect.provide(mockHttp(() => Response.json(body), requests)));
  });

  it.effect("tells a 429, a rejected sign-in, and an empty answer apart", () =>
    Effect.gen(function* () {
      const answers: Array<() => Response> = [
        () => new Response("{}", { status: 429, headers: { "retry-after": "120" } }),
        () => new Response("{}", { status: 429, headers: { "retry-after": "0" } }),
        () => new Response("{}", { status: 401 }),
        () => Response.json({ error: { type: "rate_limit_error" } }),
      ];
      const results: Array<ClaudeAccountUsageRead> = [];
      for (const answer of answers) {
        results.push(
          yield* fetchClaudeAccountUsage("token-fixture", "2.1.280").pipe(
            Effect.provide(mockHttp(answer, [])),
          ),
        );
      }
      expect(results).toEqual([
        { status: "rateLimited", retryAfterMs: 120_000 },
        { status: "rateLimited", retryAfterMs: null },
        { status: "signedOut" },
        { status: "failed" },
      ]);
    }),
  );
});

describe("claudeRateLimitsHaveWindows", () => {
  it("accepts a reported window and refuses an error answer", () => {
    expect(claudeRateLimitsHaveWindows({ seven_day: { utilization: 0 } })).toBe(true);
    expect(claudeRateLimitsHaveWindows({ model_scoped: [{ utilization: 4 }] })).toBe(true);
    expect(claudeRateLimitsHaveWindows({ error: "rate limited" })).toBe(false);
    expect(claudeRateLimitsHaveWindows({ five_hour: null })).toBe(false);
    expect(claudeRateLimitsHaveWindows(undefined)).toBe(false);
  });
});

const ok: ClaudeAccountUsageRead = {
  status: "ok",
  rateLimits: { seven_day: { utilization: 12 } },
  credits: null,
};

describe("makeClaudeAccountUsageCache", () => {
  it.effect("reads at most once per interval, and Refresh reads sooner but not twice at once", () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      const cache = yield* makeClaudeAccountUsageCache(
        Ref.update(reads, (count) => count + 1).pipe(Effect.as(ok)),
      );
      expect((yield* cache.current("me@example.com")).reading?.rateLimits).toEqual(ok.rateLimits);
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(1);

      // Refresh straight after a read waits out the short floor.
      yield* cache.requestFresh;
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(1);
      yield* TestClock.adjust(CLAUDE_ACCOUNT_USAGE_MANUAL_MIN_MS);
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(2);
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(2);

      yield* TestClock.adjust(CLAUDE_ACCOUNT_USAGE_REFRESH_MS);
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the last reading through a 429 and backs off, even past Refresh", () =>
    Effect.gen(function* () {
      const answers: Array<ClaudeAccountUsageRead> = [
        ok,
        { status: "rateLimited", retryAfterMs: null },
        { status: "rateLimited", retryAfterMs: null },
        ok,
      ];
      const reads = yield* Ref.make(0);
      const cache = yield* makeClaudeAccountUsageCache(
        Ref.getAndUpdate(reads, (count) => count + 1).pipe(Effect.map((index) => answers[index]!)),
      );
      yield* cache.current("me@example.com");
      yield* TestClock.adjust(CLAUDE_ACCOUNT_USAGE_REFRESH_MS);
      const refused = yield* cache.current("me@example.com");
      expect(refused.refusal).toBe("rateLimited");
      expect(refused.reading?.rateLimits).toEqual(ok.rateLimits);

      yield* TestClock.adjust(CLAUDE_ACCOUNT_USAGE_MANUAL_MIN_MS);
      yield* cache.requestFresh;
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(2);

      // The second refusal doubles the wait.
      yield* TestClock.adjust(CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MS);
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(3);
      yield* TestClock.adjust(CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MS);
      yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(3);
      yield* TestClock.adjust(CLAUDE_ACCOUNT_USAGE_RATE_LIMIT_BACKOFF_MS);
      const recovered = yield* cache.current("me@example.com");
      expect(yield* Ref.get(reads)).toBe(4);
      expect(recovered.refusal).toBeNull();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts over for a different account", () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      const cache = yield* makeClaudeAccountUsageCache(
        Ref.update(reads, (count) => count + 1).pipe(Effect.as(ok)),
      );
      yield* cache.current("me@example.com");
      yield* cache.current("Me@Example.com");
      expect(yield* Ref.get(reads)).toBe(1);
      yield* cache.current("work@example.com");
      expect(yield* Ref.get(reads)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("claudeAccountUsageMessage", () => {
  const reading = { rateLimits: {}, credits: undefined, readAtMs: 0 };
  it("explains only a missing or old reading while reads are refused", () => {
    expect(
      claudeAccountUsageMessage({ reading, refusal: null, nextReadAtMs: 0 }, 60 * 60_000),
    ).toBeUndefined();
    expect(
      claudeAccountUsageMessage({ reading, refusal: "rateLimited", nextReadAtMs: 0 }, 60_000),
    ).toBeUndefined();
    expect(
      claudeAccountUsageMessage(
        { reading: undefined, refusal: "rateLimited", nextReadAtMs: 5 * 60_000 },
        60_000,
      ),
    ).toBe(
      "Claude is limiting how often usage can be read. Solla Code tries again in about 4 minutes.",
    );
  });
});

describe("claudeAccountUsageEnvelope", () => {
  it("adds the bank only when it is known", () => {
    expect(
      claudeAccountUsageEnvelope({ rateLimits: { a: 1 }, credits: undefined, readAtMs: 0 }),
    ).toEqual({ rate_limits_available: true, rate_limits: { a: 1 } });
    expect(
      claudeAccountUsageEnvelope({ rateLimits: {}, credits: null, readAtMs: 0 })
        .rateLimitResetCredits,
    ).toEqual({ availableCount: 0, credits: [] });
  });
});

describe("mergeClaudeLiveUsage", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const credits = { availableCount: 1, credits: [] };
  const full = {
    rate_limits_available: true,
    rate_limits: {
      seven_day: { utilization: 10, resets_at: "2026-11-17T02:00:00Z", status: "rejected" },
      model_scoped: [{ display_name: "Fable", utilization: 30 }],
    },
    rateLimitResetCredits: credits,
  };
  const liveEvent = {
    type: "rate_limit_event",
    rate_limit_info: {
      unifiedWindows: {
        seven_day: { utilization: 0.25, resetsAt: 1_794_880_800, status: "allowed" },
        seven_day_overage_included: { utilization: 0.3, resetsAt: 1_794_880_800 },
      },
    },
  };

  it("updates the weekly limit inside the full reading and keeps Fable and the bank", () => {
    expect(mergeClaudeLiveUsage(claude, full, liveEvent)).toEqual({
      ...full,
      rate_limits: {
        seven_day: { utilization: 25, resets_at: "2026-11-17T02:00:00.000Z" },
        model_scoped: full.rate_limits.model_scoped,
      },
    });
  });

  it("uses the event as the reading when there is no full one, carrying the bank", () => {
    expect(mergeClaudeLiveUsage(claude, { rateLimitResetCredits: credits }, liveEvent)).toEqual({
      ...liveEvent,
      rateLimitResetCredits: credits,
    });
    expect(mergeClaudeLiveUsage(claude, undefined, liveEvent)).toBe(liveEvent);
    const codexEvent = { rateLimits: {} };
    expect(mergeClaudeLiveUsage(ProviderDriverKind.make("codex"), full, codexEvent)).toBe(
      codexEvent,
    );
  });
});
