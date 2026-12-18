import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  availableAlternativeProviders,
  detectThreadUsageLimit,
  findProviderUsageLimit,
  formatInspectUsageLimitWarning,
  formatMessageUsageLimitRefusal,
  formatMidWaitUsageLimitStatus,
  formatStartUsageLimitRefusal,
  usageLimitErrorCode,
} from "./usageLimitStatus.ts";

const REPORTED_AT = "2026-08-16T12:00:00.000Z";
const NOW_MS = Date.parse(REPORTED_AT) + 60_000;
const FUTURE_ISO = "2026-08-20T12:00:00.000Z";
const FUTURE_SECONDS = Date.parse(FUTURE_ISO) / 1000;
const PAST_ISO = "2026-08-16T11:00:00.000Z";

const makeProvider = (
  overrides: Omit<Partial<ServerProvider>, "instanceId" | "driver"> & {
    readonly instanceId?: string;
    readonly driver?: string;
  } = {},
): ServerProvider => {
  const { driver: rawDriver, instanceId: rawInstanceId, ...rest } = overrides;
  const driver = rawDriver ?? "claudeAgent";
  const instanceId = rawInstanceId ?? driver;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName: driver === "claudeAgent" ? "Claude" : driver === "codex" ? "Codex" : driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", label: "Work", email: "work@example.com" },
    checkedAt: REPORTED_AT,
    availability: "available",
    accountUsageReportedAt: REPORTED_AT,
    models: [],
    slashCommands: [],
    skills: [],
    ...rest,
  } as ServerProvider;
};

const makeThread = (overrides: Record<string, unknown> = {}): OrchestrationThreadShell =>
  ({
    id: ThreadId.make("thread-1"),
    projectId: "project-1",
    title: "Build dashboard",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus",
    },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId: TurnId.make("turn-1"),
      state: "error",
      requestedAt: REPORTED_AT,
      startedAt: REPORTED_AT,
      completedAt: REPORTED_AT,
      assistantMessageId: null,
    },
    createdAt: REPORTED_AT,
    updatedAt: REPORTED_AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    backgroundTasks: null,
    session: {
      threadId: ThreadId.make("thread-1"),
      status: "error",
      providerName: "Claude",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      runtimeMode: "auto",
      activeTurnId: null,
      lastError: "You've hit your usage limit. Try again later.",
      updatedAt: REPORTED_AT,
    },
    latestUserMessageAt: REPORTED_AT,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  }) as unknown as OrchestrationThreadShell;

describe("findProviderUsageLimit", () => {
  it("detects an exhausted provider account with reset time and safe account label", () => {
    const claude = makeProvider({
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 100, resets_at: FUTURE_ISO },
        },
      },
    });
    const limit = findProviderUsageLimit(
      { instanceId: "claudeAgent", model: "claude-opus" },
      [claude],
      NOW_MS,
    );
    expect(limit).toEqual({
      reason: "usage-limit",
      providerInstanceId: "claudeAgent",
      providerName: "Claude",
      accountLabel: "Work",
      model: "claude-opus",
      resetsAt: FUTURE_ISO,
      detail: "Weekly at 100%",
      source: "provider-exhausted",
    });
    expect(usageLimitErrorCode(limit!)).toBe("usage_limit");
  });

  it("never leaks raw email addresses in accountLabel", () => {
    const claude = makeProvider({
      auth: { status: "authenticated", label: "work@example.com", email: "work@example.com" },
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 100, resets_at: FUTURE_ISO },
        },
      },
    });
    const limit = findProviderUsageLimit({ instanceId: "claudeAgent" }, [claude], NOW_MS);
    expect(limit?.accountLabel).toBeUndefined();
    const msg = formatStartUsageLimitRefusal({
      actionLabel: "start a chat",
      usageLimit: limit!,
    });
    expect(msg).not.toContain("work@example.com");
  });

  it("allows Claude when extra usage is enabled and uncapped", () => {
    const claude = makeProvider({
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 100, resets_at: FUTURE_ISO },
          extra_usage: { is_enabled: true, spend_limit_reached: false, disabled_reason: null },
        },
      },
    });
    expect(findProviderUsageLimit({ instanceId: "claudeAgent" }, [claude], NOW_MS)).toBeNull();
  });

  it("allows Codex when plan quota is 100% but fallback credits remain", () => {
    const codex = makeProvider({
      driver: "codex",
      instanceId: "codex",
      accountUsage: {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: FUTURE_SECONDS },
          credits: { balance: "15.00", hasCredits: true, unlimited: false },
        },
      },
    });
    expect(findProviderUsageLimit({ instanceId: "codex" }, [codex], NOW_MS)).toBeNull();
  });

  it("detects per-model pool exhaustion while allowing other models on the same account", () => {
    const claude = makeProvider({
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 40, resets_at: FUTURE_ISO },
          seven_day_fable: { utilization: 100, resets_at: FUTURE_ISO },
        },
      },
    });
    const fable = findProviderUsageLimit(
      { instanceId: "claudeAgent", model: "claude-fable-5" },
      [claude],
      NOW_MS,
    );
    expect(fable).toMatchObject({
      reason: "usage-limit",
      providerInstanceId: "claudeAgent",
      model: "claude-fable-5",
      resetsAt: FUTURE_ISO,
      source: "provider-exhausted",
    });
    expect(
      findProviderUsageLimit(
        { instanceId: "claudeAgent", model: "claude-sonnet-4" },
        [claude],
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("ignores windows whose reset time has already passed", () => {
    const claude = makeProvider({
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 100, resets_at: PAST_ISO },
        },
      },
    });
    expect(findProviderUsageLimit({ instanceId: "claudeAgent" }, [claude], NOW_MS)).toBeNull();
  });

  it("does not block Claude models when only non-blocking windows like overage or seven_day_oauth_apps are at 100%", () => {
    const claude = makeProvider({
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      accountUsage: {
        rate_limits: {
          five_hour: { utilization: 74, resets_at: FUTURE_ISO },
          seven_day: { utilization: 81, resets_at: FUTURE_ISO },
          overage: { utilization: 100, resets_at: FUTURE_ISO },
          seven_day_oauth_apps: { utilization: 100, resets_at: FUTURE_ISO },
          extra_usage: {
            is_enabled: false,
            utilization: 100,
            spend_limit_reached: true,
            resets_at: FUTURE_ISO,
          },
        },
      },
    });
    expect(
      findProviderUsageLimit(
        { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        [claude],
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("does not falsely treat a window at 99.6% (rounding to 0% left) as exhausted", () => {
    const claude = makeProvider({
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 99.6, resets_at: FUTURE_ISO },
          seven_day_fable: { utilization: 99.6, resets_at: FUTURE_ISO },
        },
      },
    });
    expect(
      findProviderUsageLimit(
        { instanceId: "claudeAgent", model: "claude-fable-5" },
        [claude],
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("blocks an exhausted Antigravity model family while allowing other families on the same account", () => {
    const agy = makeProvider({
      driver: "antigravity",
      instanceId: "antigravity",
      displayName: "Antigravity",
      accountUsage: {
        windows: [
          { key: "gemini", label: "Gemini", usedPercent: 100, resetsAt: FUTURE_ISO },
          { key: "claude", label: "Claude", usedPercent: 50, resetsAt: FUTURE_ISO },
        ],
      },
    });
    expect(
      findProviderUsageLimit({ instanceId: "antigravity", model: "gemini-3-pro" }, [agy], NOW_MS),
    ).toMatchObject({
      reason: "usage-limit",
      providerInstanceId: "antigravity",
      model: "gemini-3-pro",
      resetsAt: FUTURE_ISO,
      source: "provider-exhausted",
    });
    expect(
      findProviderUsageLimit({ instanceId: "antigravity", model: "claude-sonnet" }, [agy], NOW_MS),
    ).toBeNull();
  });
});

describe("detectThreadUsageLimit", () => {
  it("detects a session paused on a usage limit and enriches reset time from provider usage", () => {
    const claude = makeProvider({
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 100, resets_at: FUTURE_ISO },
        },
      },
    });
    const limit = detectThreadUsageLimit(makeThread(), [claude], NOW_MS);
    expect(limit).toEqual({
      reason: "usage-limit",
      providerInstanceId: "claudeAgent",
      providerName: "Claude",
      accountLabel: "Work",
      model: "claude-opus",
      resetsAt: FUTURE_ISO,
      detail: "You've hit your usage limit. Try again later.",
      source: "session-paused",
    });
  });

  it("does not block a paused thread after its modelSelection moved to another usable provider", () => {
    const claude = makeProvider({
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      accountUsage: {
        rate_limits: { seven_day: { utilization: 100, resets_at: FUTURE_ISO } },
      },
    });
    const codex = makeProvider({
      driver: "codex",
      instanceId: "codex",
      accountUsage: {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: FUTURE_SECONDS },
        },
      },
    });
    const switchedThread = makeThread({
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    });
    expect(detectThreadUsageLimit(switchedThread, [claude, codex], NOW_MS)).toBeNull();
  });

  it("does not falsely flag an actively working thread as provider-exhausted", () => {
    const claude = makeProvider({
      accountUsage: {
        rate_limits: { seven_day: { utilization: 100, resets_at: FUTURE_ISO } },
      },
    });
    const workingThread = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-2"),
        state: "running",
        requestedAt: REPORTED_AT,
        startedAt: REPORTED_AT,
        completedAt: null,
        assistantMessageId: null,
      },
      session: {
        threadId: ThreadId.make("thread-1"),
        status: "running",
        providerName: "Claude",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        runtimeMode: "auto",
        activeTurnId: TurnId.make("turn-2"),
        lastError: null,
        updatedAt: REPORTED_AT,
      },
    });
    expect(detectThreadUsageLimit(workingThread, [claude], NOW_MS)).toBeNull();
  });

  it("does not fabricate a healthy weekly reset timestamp for a session-paused 5-hour limit", () => {
    const sessionResetIso = "2026-08-16T15:00:00.000Z";
    const weeklyResetIso = "2026-08-22T12:00:00.000Z";

    // Cached snapshot has a near-limit 5-hour window (96%) and a healthy 7-day window (30%):
    // should use the 5-hour reset, NOT the 7-day reset days later.
    const claudeNearSession = makeProvider({
      accountUsage: {
        rate_limits: {
          five_hour: { utilization: 96, resets_at: sessionResetIso },
          seven_day: { utilization: 30, resets_at: weeklyResetIso },
        },
      },
    });
    expect(detectThreadUsageLimit(makeThread(), [claudeNearSession], NOW_MS)).toMatchObject({
      source: "session-paused",
      resetsAt: sessionResetIso,
    });

    // Cached snapshot is still stale (both session and weekly below 95%, plus non-blocking overage at 100%):
    // should omit resetsAt rather than fabricating a weekly or overage reset timestamp.
    const claudeStale = makeProvider({
      accountUsage: {
        rate_limits: {
          five_hour: { utilization: 40, resets_at: sessionResetIso },
          seven_day: { utilization: 30, resets_at: weeklyResetIso },
          overage: { utilization: 100, resets_at: FUTURE_ISO },
        },
      },
    });
    const staleResult = detectThreadUsageLimit(makeThread(), [claudeStale], NOW_MS);
    expect(staleResult).toMatchObject({ source: "session-paused", reason: "usage-limit" });
    expect(staleResult?.resetsAt).toBeUndefined();
  });

  it("ignores raw Antigravity ACP handshake payloads and settled sessions when headroom remains", () => {
    const agy = makeProvider({
      driver: "antigravity",
      instanceId: "antigravity",
      displayName: "AGY",
      accountUsage: {
        kind: "antigravity-usage",
        models: [
          {
            label: "Gemini 4 Carbon",
            remainingPercent: 63,
            resetAt: FUTURE_ISO,
          },
        ],
      },
    });
    const acpDump = [
      'logout":{}},"_meta":{"antigravity":{"tier":true,"systemPrompt":{"append":true},"autoReview":true,"turnUsage":true}}},"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.31"},"authMethods":[{"id":"oauth-personal","name":"Continue with Google"}]}',
      "I1214 22:43:51.655360      84 auth.go:322] applyAuthResult: email=work@example.com, authMethod=consumer, quotaProject=",
    ].join("\n");
    const acpThread = makeThread({
      id: ThreadId.make("vibe-deploy:release-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-carbon-high",
      },
      session: {
        threadId: ThreadId.make("vibe-deploy:release-1"),
        status: "stopped",
        providerName: "antigravity",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: acpDump,
        updatedAt: REPORTED_AT,
      },
    });
    expect(detectThreadUsageLimit(acpThread, [agy], NOW_MS)).toBeNull();

    const settledPausedThread = makeThread({
      settledOverride: "settled",
      settledAt: REPORTED_AT,
    });
    expect(
      detectThreadUsageLimit(settledPausedThread, [agy], NOW_MS, { checkProviderHeadroom: false }),
    ).toBeNull();
  });
});

describe("alternatives and message formatting", () => {
  it("lists usable non-exhausted alternative providers and formats actionable guidance", () => {
    const claude = makeProvider({
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      accountUsage: {
        rate_limits: { seven_day: { utilization: 100, resets_at: FUTURE_ISO } },
      },
    });
    const codex = makeProvider({
      driver: "codex",
      instanceId: "codex",
      displayName: "Codex",
      accountUsage: {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: FUTURE_SECONDS },
        },
      },
    });
    const alternatives = availableAlternativeProviders([claude, codex], "claudeAgent", NOW_MS);
    expect(alternatives).toEqual(["Codex (codex)"]);

    const limit = detectThreadUsageLimit(makeThread(), [claude, codex], NOW_MS)!;
    const refused = formatMessageUsageLimitRefusal({
      targetLabel: '"Build dashboard"',
      usageLimit: limit,
      alternatives,
    });
    expect(refused).toContain("paused on a usage limit");
    expect(refused).toContain("Claude (claudeAgent)");
    expect(refused).toContain(FUTURE_ISO);
    expect(refused).toContain("Do not keep retrying");
    expect(refused).toContain("Codex (codex)");

    const midWait = formatMidWaitUsageLimitStatus({
      targetLabel: '"Build dashboard"',
      usageLimit: limit,
      alternatives,
    });
    expect(midWait).toContain("Stopped waiting immediately");
    expect(midWait).toContain("Do not keep retrying");

    const warning = formatInspectUsageLimitWarning({ usageLimit: limit, alternatives });
    expect(warning).toContain("paused on a usage limit");
    expect(warning).toContain("Do not keep retrying");
  });
});
