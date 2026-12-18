import { describe, expect, it } from "vite-plus/test";

import {
  classifyThreadPause,
  isChatPauseUiSuppressed,
  isPausedFailedSession,
  isUsageLockedError,
  isUsageLockedPauseReason,
} from "./threadPause.ts";

describe("threadPause", () => {
  it("classifies usage-limit and out-of-credits provider messages across phrasings", () => {
    const usageCases = [
      "You've hit your weekly limit · resets Dec 5 at 1am (America/New_York) · out of usage credits",
      "Weekly limit reached for this account",
      "5-hour limit reached",
      "Model is out of usage until 18:00",
      "HTTP 429 Too Many Requests",
      "RESOURCE_EXHAUSTED (429)",
      "Antigravity was rejected by Google with RESOURCE_EXHAUSTED (429). Check the account quota or switch accounts before retrying.",
      "ERROR: logging before google.Init: I0909 run.go:371] Run: attempt 1 failed (RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).), retrying in 4s",
      '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}',
      '{"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}',
      "usageLimitExceeded",
      "Monthly spend limit exceeded",
      "Usage cap reached",
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h58m45s.",
      "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h8m5s.",
    ];
    for (const message of usageCases) {
      expect(isUsageLockedError(message), message).toBe(true);
      expect(isUsageLockedPauseReason(classifyThreadPause(message)), message).toBe(true);
    }

    const creditCases = [
      "HTTP 402 Payment Required",
      "API error (status 402, usage balance exhausted)",
      "Your account is out of credits",
      "overageDisabledReason: out_of_credits",
      "insufficient_quota",
      "Purchase more credits to continue",
      "⚠ Your AI credits balance is too low to continue.",
      "Muse request failed: insufficient credits",
      "API error 402: Billing verification failed. Please check your payment method. (billing_error)",
    ];
    for (const message of creditCases) {
      expect(classifyThreadPause(message), message).toBe("out-of-credits");
      expect(isUsageLockedError(message), message).toBe(true);
    }

    expect(isUsageLockedError("API error: 503 overloaded")).toBe(false);
    expect(isUsageLockedError("Not logged in, please run /login")).toBe(false);
    expect(isUsageLockedError(null)).toBe(false);
    expect(isUsageLockedError("   ")).toBe(false);
  });

  it("never misclassifies Antigravity ACP handshake payloads, glog dumps, or non-quota errors as usage limits", () => {
    const truncatedAcpHandshake = [
      'logout":{}},"_meta":{"antigravity":{"tier":true,"systemPrompt":{"append":true},"autoReview":true,"turnUsage":true}}},"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.31"},"authMethods":[{"id":"oauth-personal","name":"Continue with Google","description":"Log in with your Google account"}]}',
      "I1214 22:43:51.520881      84 server.go:239] ACP Request received: session/new",
      "W1214 22:43:51.541550     120 cache.go:272] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.",
      "I1214 22:43:51.655360      84 auth.go:322] applyAuthResult: email=work@example.com, authMethod=consumer, quotaProject=",
      "E1214 22:43:51.675681     553 skills.go:313] Failed to parse skill file /Users/me/project/.agents/workflows/check.md: invalid frontmatter format",
    ].join("\n");

    const fullAcpHandshakeJson = JSON.stringify(
      {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          _meta: {
            antigravity: {
              tier: true,
              systemPrompt: { append: true },
              autoReview: true,
              turnUsage: true,
            },
          },
        },
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" },
        authMethods: [
          {
            id: "oauth-personal",
            name: "Continue with Google",
            description: "Log in with your Google account",
          },
        ],
      },
      null,
      2,
    );

    const nonUsageCases = [
      truncatedAcpHandshake,
      fullAcpHandshakeJson,
      "I1214 22:50:40.730983      26 auth.go:322] applyAuthResult: email=work@example.com, authMethod=consumer, quotaProject=",
      '{"quota_project_id":"acme-dev","turnUsage":true,"tier":"standard"}',
      "Context window limit exceeded during compaction",
      "Maximum recursion limit reached while resolving imports",
      "Process crashed at line 429 with pid 402",
      "Provider validation failed: Cannot verify Vibe process ownership.",
      "Provider validation failed: This Vibe item needs you before this chat can continue. Retry the item to continue.",
      "Claude runtime stream failed.",
      "Codex transport exited unexpectedly (credits balance: $15.00)",
      "Cursor could not hit your local MCP server",
      "OpenCode workspace config had billingAccount=none",
    ];

    for (const message of nonUsageCases) {
      expect(isUsageLockedError(message), message).toBe(false);
    }
    expect(classifyThreadPause(truncatedAcpHandshake)).toBe("stopped");
    expect(classifyThreadPause(fullAcpHandshakeJson)).toBe("stopped");
  });

  it("suppresses user-facing chat pause UI for Vibe-managed and settled threads", () => {
    for (const id of [
      "vibe-item:abc:worker",
      "vibe-review:abc:1",
      "vibe-advisor:abc:start",
      "vibe-release:project-1",
      "vibe-deploy:release-1",
      "vibe-intake:abc",
      "vibe-tag:abc",
    ]) {
      expect(isChatPauseUiSuppressed({ id }), id).toBe(true);
      expect(isChatPauseUiSuppressed({ session: { threadId: id } }), id).toBe(true);
    }
    expect(isChatPauseUiSuppressed({ id: "thread-1", settledOverride: "settled" })).toBe(true);
    expect(isChatPauseUiSuppressed({ id: "thread-1", settledOverride: "active" })).toBe(false);
    expect(isChatPauseUiSuppressed({ id: "thread-1", settledOverride: null })).toBe(false);
    expect(isChatPauseUiSuppressed(null)).toBe(false);
  });

  it("treats error, reaped stopped, and interrupted sessions with lastError as paused failures", () => {
    expect(
      isPausedFailedSession({
        session: { status: "error", activeTurnId: null, lastError: "You've hit your weekly limit" },
        pendingWork: null,
      }),
    ).toBe(true);
    expect(
      isPausedFailedSession({
        session: {
          status: "stopped",
          activeTurnId: null,
          lastError: "You've hit your weekly limit",
        },
        pendingWork: null,
      }),
    ).toBe(true);
    expect(
      isPausedFailedSession({
        session: { status: "stopped", activeTurnId: null, lastError: null },
        pendingWork: null,
      }),
    ).toBe(false);
    expect(
      isPausedFailedSession({
        session: {
          status: "error",
          activeTurnId: "turn-1",
          lastError: "You've hit your weekly limit",
        },
        pendingWork: null,
      }),
    ).toBe(false);
    expect(
      isPausedFailedSession({
        session: { status: "error", activeTurnId: null, lastError: "You've hit your weekly limit" },
        pendingWork: { kind: "resume" },
      }),
    ).toBe(false);
  });
});
