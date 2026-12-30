import {
  EnvironmentId,
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationThreadActivity,
  type ServerProvider,
} from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  ProviderUsageBadgeDetails,
  ProviderUsageBar,
  ProviderUsageDetails,
  ProviderUsagePlacementRow,
  claudePopupWindows,
  compactProviderUsageMetric,
  museUsageWindows,
  deriveProviderUsageReports,
  deriveProviderUsageSummaries,
  formatUsageWindowPaceDelta,
  providerUsageBadgeTriggerOpen,
  providerUsageDetailsSide,
  providerUsageExternalLink,
  providerUsageName,
  providersForUsageStrip,
  ProviderUsageAccountMeters,
  resolveProviderUsagePlacement,
  resolveUsageWindowElapsedPercent,
  resolveUsageWindowPaceDeltaMs,
  titleCaseUsageLabel,
  usageThreshold,
} from "./ProviderUsageBar";
import {
  dismissProviderUsageResetCredit,
  mergeProviderUsageEntry,
  providerUsageAccountKey,
  useProviderUsageStore,
  pruneStaleUsageWindows,
  retireUnreportedWindows,
  retireSyntheticCodexWindows,
} from "../../providerUsageStore";

const makeProvider = (driver: string, instanceId = driver, email?: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  displayName: driver === "claudeAgent" ? "Claude" : driver === "codex" ? "Codex" : driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", ...(email ? { email } : {}) },
  checkedAt: "2026-07-29T15:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});
const localEnvironmentId = EnvironmentId.make("environment-local");

const usageActivity = (
  id: string,
  provider: string,
  providerInstanceId: string,
  rateLimits: unknown,
  createdAt = "2026-07-29T15:00:00.000Z",
): OrchestrationThreadActivity => ({
  id: EventId.make(id),
  tone: "info",
  kind: "provider.usage.updated",
  summary: "Provider usage updated",
  payload: {
    provider,
    providerInstanceId,
    rateLimits,
  },
  turnId: null,
  createdAt,
});

describe("Claude limits follow what Claude reports", () => {
  const claude = () => ({
    ...makeProvider("claudeAgent", "claudeAgent", "claude@example.com"),
  });
  const unified = (windows: Record<string, number>) => ({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      rateLimitType: "seven_day",
      unifiedWindows: Object.fromEntries(
        Object.entries(windows).map(([key, utilization]) => [
          key,
          { utilization, resetsAt: 1_793_959_200, status: "allowed" },
        ]),
      ),
    },
  });
  const now = Date.parse("2026-11-01T22:00:00.000Z");
  const keysFor = (activities: ReadonlyArray<OrchestrationThreadActivity>) =>
    deriveProviderUsageSummaries([claude()], activities, {}, now)[0]!.windows.map(
      (window) => window.key,
    );
  const report = (id: string, windows: Record<string, number>, at: string) =>
    usageActivity(id, "claudeAgent", "claudeAgent", unified(windows), at);

  it("reads live unified windows, which carry the only utilization now", () => {
    const summary = deriveProviderUsageSummaries(
      [claude()],
      [report("a", { seven_day: 0.37 }, "2026-11-01T21:40:00.000Z")],
      {},
      now,
    )[0]!;

    expect(summary.windows).toEqual([
      expect.objectContaining({ key: "seven_day", label: "Weekly", usedPercent: 37 }),
    ]);
  });

  it("retires a limit Claude stops listing, with no row left behind", () => {
    const summary = deriveProviderUsageSummaries(
      [claude()],
      [
        report("old", { five_hour: 0.9, seven_day: 0.3 }, "2026-10-30T18:00:00.000Z"),
        report("new", { seven_day: 0.37 }, "2026-11-01T21:40:00.000Z"),
      ],
      {},
      now,
    )[0]!;

    expect(summary.windows.map((window) => window.key)).toEqual(["seven_day"]);
    expect(claudePopupWindows(summary.windows).map((window) => window.label)).toEqual([
      "Weekly",
      "Fable",
    ]);
  });

  it("keeps the session limit for anyone Claude still reports it for", () => {
    expect(
      keysFor([report("both", { five_hour: 0.2, seven_day: 0.3 }, "2026-11-01T21:40:00.000Z")]),
    ).toEqual(["current_session", "seven_day"]);
  });

  it("brings a limit back when Claude lists it again", () => {
    expect(
      keysFor([
        report("gone", { seven_day: 0.3 }, "2026-11-01T20:00:00.000Z"),
        report("back", { five_hour: 0.1, seven_day: 0.31 }, "2026-11-01T21:00:00.000Z"),
      ]),
    ).toEqual(expect.arrayContaining(["current_session", "seven_day"]));
  });

  it("does not let an older report or saved value resurrect a retired limit", () => {
    const listed = deriveProviderUsageReports(
      [claude()],
      [report("new", { seven_day: 0.37 }, "2026-11-01T21:40:00.000Z")],
    );
    const accountKey = Object.keys(listed)[0]!;
    const saved = {
      [accountKey]: {
        accountKey,
        driver: claude().driver,
        reportedAt: "2026-10-30T18:00:00.000Z",
        windows: [
          {
            key: "current_session",
            label: "Current session",
            usedPercent: 90,
            resetAt: null,
            lastSeenAt: "2026-10-30T18:00:00.000Z",
          },
        ],
      },
    };

    const summary = deriveProviderUsageSummaries(
      [claude()],
      [report("new", { seven_day: 0.37 }, "2026-11-01T21:40:00.000Z")],
      saved,
      now,
    )[0]!;
    expect(summary.windows.map((window) => window.key)).toEqual(["seven_day"]);

    const late = mergeProviderUsageEntry(listed, {
      accountKey,
      driver: claude().driver,
      reportedAt: "2026-10-30T18:00:00.000Z",
      windows: [
        { key: "current_session", label: "Current session", usedPercent: 90, resetAt: null },
      ],
    });
    expect(late[accountKey]!.windows.map((window) => window.key)).toEqual(["seven_day"]);
  });

  it("treats a refused usage check as saying nothing about which limits exist", () => {
    const provider = {
      ...claude(),
      accountUsage: { rate_limits: { error: { type: "rate_limit_error" } } },
      accountUsageReportedAt: "2026-11-01T21:50:00.000Z",
    } satisfies ServerProvider;

    const summary = deriveProviderUsageSummaries(
      [provider],
      [report("both", { five_hour: 0.2, seven_day: 0.3 }, "2026-11-01T21:40:00.000Z")],
      {},
      now,
    )[0]!;
    expect(summary.windows.map((window) => window.key)).toEqual(["current_session", "seven_day"]);
  });

  it("keeps a model-scoped limit that the account listing does not cover", () => {
    const provider = {
      ...claude(),
      accountUsage: {
        rate_limits: {
          seven_day: { utilization: 30, resets_at: "2026-11-05T00:00:00.000Z" },
          model_scoped: [{ display_name: "Fable", utilization: 40, resets_at: null }],
        },
      },
      accountUsageReportedAt: "2026-11-01T21:00:00.000Z",
    } satisfies ServerProvider;

    const summary = deriveProviderUsageSummaries(
      [provider],
      [report("live", { seven_day: 0.31 }, "2026-11-01T21:40:00.000Z")],
      {},
      now,
    )[0]!;
    expect(summary.windows.map((window) => window.key)).toEqual(
      expect.arrayContaining(["seven_day", "fable"]),
    );
  });
});

describe("provider usage summaries", () => {
  it("shows OpenCode session cost for free models without requiring account authentication or a quota", () => {
    const provider = { ...makeProvider("opencode"), auth: { status: "unauthenticated" as const } };
    const [summary] = deriveProviderUsageSummaries(
      [provider],
      [
        usageActivity("oc", "opencode", "opencode", {
          source: "opencode-session",
          sessionId: "one",
          sessionCost: 0,
        }),
      ],
      {},
      Date.parse("2026-07-30T15:00:00.000Z"),
    );
    expect(summary?.state).toBe("available");
    expect(compactProviderUsageMetric(summary!)).toMatchObject({
      label: "Cost",
      window: { detail: "$0.00", usedPercent: null },
    });
    const markup = renderToStaticMarkup(
      <ProviderUsageBadgeDetails summary={summary!} onRefreshProvider={async () => undefined} />,
    );
    expect(markup).toContain("Session Cost");
    expect(markup).toContain("$0.00");
    expect(markup).toContain("estimate");
    expect(markup).not.toContain('role="progressbar"');
    expect(markup).not.toContain("Refresh opencode usage");
    const bar = renderToStaticMarkup(
      <ProviderUsageBar
        environmentId={localEnvironmentId}
        providers={[provider]}
        activities={[
          usageActivity("oc", "opencode", "opencode", {
            source: "opencode-session",
            sessionId: "one",
            sessionCost: 0,
          }),
        ]}
      />,
    );
    expect(bar).toContain("$0.00");
  });

  it("keeps OpenCode cost bound to the current thread and provider instance", () => {
    const provider = {
      ...makeProvider("opencode"),
      accountUsageReportedAt: "2026-07-29T15:05:00.000Z",
      accountUsage: { source: "opencode-session", sessionId: "other", sessionCost: 99 },
    };
    const activity = usageActivity("oc", "opencode", "opencode", {
      source: "opencode-session",
      sessionId: "one",
      sessionCost: 1.25,
    });
    const persisted = deriveProviderUsageReports(
      [provider],
      [
        usageActivity(
          "other",
          "opencode",
          "opencode",
          provider.accountUsage,
          provider.accountUsageReportedAt,
        ),
      ],
    );
    const [current] = deriveProviderUsageSummaries([provider], [activity], persisted);
    expect(current?.windows[0]?.detail).toBe("$1.25");
    const [empty] = deriveProviderUsageSummaries([provider], [], persisted);
    expect(empty?.windows).toEqual([]);
    expect(empty?.state).toBe("unavailable");
    expect(compactProviderUsageMetric(empty!)).toEqual({ label: "Cost", window: null });
    expect(deriveProviderUsageReports([provider], [])).toEqual({});
    const [first, second] = deriveProviderUsageSummaries(
      [provider, makeProvider("opencode", "opencode-two")],
      [activity],
    );
    expect(first?.windows[0]?.detail).toBe("$1.25");
    expect(second?.windows).toEqual([]);
    const markup = renderToStaticMarkup(<ProviderUsageBadgeDetails summary={empty!} />);
    expect(markup).toContain("Session usage");
    expect(markup).not.toContain("Account-level provider usage");
  });

  it("shows Kimi plan limits as a percent and the booster balance as money", () => {
    const provider: ServerProvider = {
      ...makeProvider("kimi"),
      accountUsageReportedAt: "2026-07-29T15:00:00.000Z",
      accountUsage: {
        source: "kimi-usages",
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            usedPercent: 25,
            resetsAt: "2026-08-03T00:00:00.000Z",
            windowDurationMs: 7 * 24 * 60 * 60_000,
          },
          {
            key: "300m",
            label: "5h limit",
            usedPercent: 75,
            resetsAt: "2026-07-29T18:00:00.000Z",
            windowDurationMs: 5 * 60 * 60_000,
          },
        ],
        extraUsage: { balanceCents: 1250, totalCents: 2000, currency: "USD" },
      },
    };
    const [summary] = deriveProviderUsageSummaries(
      [provider],
      [],
      {},
      Date.parse("2026-07-29T15:05:00.000Z"),
    );
    expect(summary?.state).toBe("available");
    expect(compactProviderUsageMetric(summary!)).toMatchObject({
      label: "5h limit",
      window: { usedPercent: 75 },
    });
    const markup = renderToStaticMarkup(
      <ProviderUsageBadgeDetails summary={summary!} onRefreshProvider={async () => undefined} />,
    );
    expect(markup).toContain("Weekly");
    expect(markup).toContain("$12.50 left");
    expect(providerUsageExternalLink(provider.driver)?.href).toContain("kimi.com");
  });

  it.each([
    ["0.00", "$0"],
    ["-0.03", "$-0.03"],
  ])("shows the actual Deep Code balance %s when credit is insufficient", (balance, label) => {
    const provider: ServerProvider = {
      ...makeProvider("deepcode"),
      accountUsageReportedAt: "2026-07-29T15:00:00.000Z",
      accountUsage: {
        is_available: false,
        balance_infos: [
          {
            currency: "USD",
            total_balance: balance,
            granted_balance: "0",
            topped_up_balance: balance,
          },
        ],
      },
    };
    const markup = renderToStaticMarkup(
      <ProviderUsageBar
        environmentId={localEnvironmentId}
        providers={[provider]}
        activities={[]}
      />,
    );
    expect(markup).toContain(`Credit: ${label}`);
    expect(markup).toContain(`>${label}</span>`);
    expect(markup).not.toContain("Empty");
  });

  it("shows Deep Code credit and billing state without a percentage", () => {
    const provider: ServerProvider = {
      ...makeProvider("deepcode"),
      accountUsageIdentity: "account-one",
      accountUsageReportedAt: "2026-07-29T15:00:00.000Z",
      accountUsage: {
        is_available: true,
        balance_infos: [
          {
            currency: "USD",
            total_balance: "12.50",
            granted_balance: "2.50",
            topped_up_balance: "10",
          },
        ],
      },
    };
    const [summary] = deriveProviderUsageSummaries(
      [provider],
      [],
      {},
      Date.parse(provider.checkedAt),
    );
    expect(summary?.state).toBe("available");
    expect(compactProviderUsageMetric(summary!)?.window).toMatchObject({
      detail: "$12.5",
      usedPercent: null,
    });
    const markup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Deep Code"
        state={summary!.state}
        windows={summary!.windows}
        reportedAt={summary!.reportedAt}
      />,
    );
    expect(markup).toContain("$12.5");
    expect(markup).toContain("$2.5 granted");
    expect(markup).not.toContain('role="progressbar"');
    const reports = deriveProviderUsageReports([provider], []);
    // A failed refresh explains the card; it does not age the reading. One
    // slow round trip used to paint "Stale" on a number seconds old.
    const [failedRefresh] = deriveProviderUsageSummaries(
      [{ ...provider, accountUsageStatus: { state: "error", message: "Could not refresh" } }],
      [],
      reports,
      Date.parse(provider.checkedAt),
    );
    expect(failedRefresh?.state).toBe("available");
    expect(failedRefresh?.message).toBe("Could not refresh");
    const [stale] = deriveProviderUsageSummaries(
      [{ ...provider, accountUsageStatus: { state: "error", message: "Could not refresh" } }],
      [],
      reports,
      Date.parse(provider.checkedAt) + 21 * 60_000,
    );
    expect(stale?.state).toBe("stale");
    const { accountUsage: _, accountUsageReportedAt: __, ...changed } = provider;
    const [other] = deriveProviderUsageSummaries(
      [{ ...changed, accountUsageIdentity: "account-two" }],
      [],
      reports,
      Date.parse(provider.checkedAt),
    );
    expect(other?.windows).toEqual([]);
  });
  it("keeps Deep Code visible when credentials or endpoint usage are unavailable", () => {
    const provider: ServerProvider = {
      ...makeProvider("deepcode"),
      auth: { status: "unauthenticated" },
      accountUsageStatus: { state: "unavailable", message: "Configure credentials" },
    };
    const [summary] = deriveProviderUsageSummaries([provider], []);
    expect(summary?.message).toBe("Configure credentials");
    expect(compactProviderUsageMetric(summary!)).toEqual({ label: "Credit", window: null });
    expect(providerUsageExternalLink(provider.driver)?.href).toBe(
      "https://platform.deepseek.com/usage",
    );
  });
  /**
   * Muse cannot report account usage at all -- Meta serves credits to its
   * dashboard, and neither the CLI nor the MSP schema exposes a quota call. It
   * still belongs in the strip: a signed-in provider that renders no chip
   * beside four that each show a number reads as one that is broken.
   */
  it("gives Muse a usage chip that reports no number rather than no chip", () => {
    const provider: ServerProvider = {
      ...makeProvider("muse"),
      accountUsageStatus: {
        state: "unsupported",
        message: "Muse serves account credits only to its dashboard, not to the CLI.",
      },
    };
    const [summary] = deriveProviderUsageSummaries([provider], []);
    expect(summary?.state).toBe("unsupported");
    const metric = compactProviderUsageMetric(summary!);
    expect(metric).toEqual({ label: "usage", window: null });
    // No invented denominator: the badge renders this as "not reported".
    expect(metric?.window?.usedPercent ?? null).toBeNull();
  });

  /**
   * Muse serves no balance, but it serves prices and per-completion tokens,
   * so what the session has spent is a real figure -- the one a
   * pay-as-you-go account is charged by. The probe still answers
   * `unsupported` (it has no quota call to make); a reading wins over that.
   */
  it("shows Muse's session spend on the chip and in the card", () => {
    const provider: ServerProvider = {
      ...makeProvider("muse", "muse", "spark@example.com"),
      accountUsageStatus: { state: "unsupported", message: "Balance is on the dashboard." },
    };
    const [summary] = deriveProviderUsageSummaries(
      [provider],
      [
        usageActivity(
          "usage-muse",
          "muse",
          "muse",
          {
            source: "muse-spend",
            currency: "USD",
            sessionSpend: "1.234567",
            unpricedCompletions: 0,
          },
          "2026-07-29T15:00:00.000Z",
        ),
      ],
      {},
      Date.parse("2026-07-29T15:01:00.000Z"),
    );
    expect(summary?.state).toBe("available");
    expect(summary?.windows).toHaveLength(1);
    expect(summary?.windows[0]).toMatchObject({
      key: "session-spend",
      usedPercent: null,
      detail: "$1.23",
    });
    expect(compactProviderUsageMetric(summary!)).toMatchObject({
      label: "Spend",
      window: { detail: "$1.23" },
    });
  });

  /**
   * Muse's spend is per session, but the server keeps every Muse session's
   * last report in the one per-provider slot, and the persisted store is
   * shared by every thread. A thread switching between two Muse chats
   * flickered between the two sessions' figures. Only the current thread's
   * own report may paint its chip.
   */
  it("keeps Muse's session spend scoped to the current thread", () => {
    const accountKey = "environment-local\0muse:account:spark@example.com";
    const provider: ServerProvider = {
      ...makeProvider("muse", "muse", "spark@example.com"),
      // Another Muse session reported later, into the shared provider slot.
      accountUsage: { source: "muse-spend", currency: "USD", sessionSpend: "9.99" },
      accountUsageReportedAt: "2026-07-29T15:05:00.000Z",
    };
    const persisted = {
      [accountKey]: {
        accountKey,
        driver: ProviderDriverKind.make("muse"),
        reportedAt: "2026-07-29T15:06:00.000Z",
        windows: [
          {
            key: "session-spend",
            label: "Session spend",
            usedPercent: null,
            resetAt: null,
            detail: "$7.77",
          },
        ],
      },
    };
    const thisThread = [
      usageActivity(
        "usage-muse",
        "muse",
        "muse",
        { source: "muse-spend", currency: "USD", sessionSpend: "1.23", unpricedCompletions: 0 },
        "2026-07-29T15:00:00.000Z",
      ),
    ];
    const [summary] = deriveProviderUsageSummaries(
      [provider],
      thisThread,
      persisted,
      Date.parse("2026-07-29T15:07:00.000Z"),
      EnvironmentId.make("environment-local"),
    );
    expect(summary?.windows.map((window) => window.detail)).toEqual(["$1.23"]);
    // A thread with no Muse report of its own shows none, not a neighbour's.
    const [empty] = deriveProviderUsageSummaries(
      [provider],
      [],
      persisted,
      Date.parse("2026-07-29T15:07:00.000Z"),
      EnvironmentId.make("environment-local"),
    );
    expect(empty?.windows).toEqual([]);
    // And the thread's report never enters the shared store's inputs.
    expect(
      deriveProviderUsageReports([provider], [], EnvironmentId.make("environment-local")),
    ).toEqual({});
  });

  it("marks a spend that could not price every completion, and refuses unknown shapes", () => {
    expect(
      museUsageWindows({ source: "muse-spend", sessionSpend: "0.50", unpricedCompletions: 2 })[0],
    ).toMatchObject({ detail: "$0.50+" });
    expect(museUsageWindows({ source: "muse-spend", sessionSpend: "0.004" })[0]?.detail).toBe(
      "$<0.01",
    );
    expect(museUsageWindows({ sessionSpend: "5" })).toEqual([]);
    expect(museUsageWindows({ source: "muse-spend", sessionSpend: "lots" })).toEqual([]);
  });

  /**
   * The phone after 0.1.539: the previous build's Muse report had persisted
   * "session-tokens" and "context" windows, and the new build -- which
   * reports only spend -- left them on the card, because a persisted window
   * is only ever replaced by a newer report with the same key.
   */
  it("retires Muse windows the current build no longer reports", () => {
    const accountKey = "environment-local\0muse:account:spark@example.com";
    const stale = {
      [accountKey]: {
        accountKey,
        driver: ProviderDriverKind.make("muse"),
        reportedAt: "2026-09-12T10:43:00.000Z",
        windows: [
          { key: "session-tokens", label: "Session tokens", usedPercent: null, resetAt: null },
          { key: "context", label: "Context window", usedPercent: 4, resetAt: null },
          { key: "session-spend", label: "Session spend", usedPercent: null, resetAt: null },
        ],
      },
    };
    // On load: only the key the build still reports survives.
    expect(retireUnreportedWindows(stale)[accountKey]?.windows.map((w) => w.key)).toEqual([
      "session-spend",
    ]);
    // On a newer report: Muse's spend is the whole figure, so unseen keys go.
    const merged = mergeProviderUsageEntry(stale, {
      accountKey,
      driver: ProviderDriverKind.make("muse"),
      reportedAt: "2026-09-12T11:10:00.000Z",
      windows: [
        {
          key: "session-spend",
          label: "Session spend",
          usedPercent: null,
          resetAt: null,
          detail: "$0.02",
        },
      ],
    });
    expect(merged[accountKey]?.windows.map((w) => w.key)).toEqual(["session-spend"]);
    // Other drivers keep the key-merge they rely on.
    const codexKey = "environment-local\0codex:account:test@example.com";
    const codex = {
      [codexKey]: {
        accountKey: codexKey,
        driver: ProviderDriverKind.make("codex"),
        reportedAt: "2026-09-12T10:43:00.000Z",
        windows: [{ key: "weekly", label: "Weekly", usedPercent: 10, resetAt: null }],
      },
    };
    expect(retireUnreportedWindows(codex)).toEqual(codex);
  });

  it("latches a freshly reported reset until the user acts and never resurrects that credit", () => {
    const accountKey = "environment-local\0codex:account:test@example.com";
    const resetCredit = {
      id: "reset-credit-1",
      title: "Full reset",
      description: "Ready to redeem",
      expiresAt: Date.parse("2026-09-01T00:00:00.000Z"),
    };
    const observed = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: ProviderDriverKind.make("codex"),
        windows: [],
        reportedAt: "2026-08-25T20:00:00.000Z",
        resetCredits: { availableCount: 1, credits: [resetCredit] },
      },
    );

    const omittedByAnotherThread = mergeProviderUsageEntry(observed, {
      accountKey,
      driver: ProviderDriverKind.make("codex"),
      windows: [],
      reportedAt: "2026-08-25T20:01:00.000Z",
    });
    // The store stamps each credit with when it was last reported; the credit
    // itself has to come through the omission unchanged.
    expect(omittedByAnotherThread[accountKey]?.resetCredits?.credits).toEqual([
      expect.objectContaining(resetCredit),
    ]);

    const dismissed = dismissProviderUsageResetCredit(
      omittedByAnotherThread,
      accountKey,
      resetCredit,
    );
    expect(dismissed[accountKey]?.resetCredits).toBeNull();

    const staleResurrection = mergeProviderUsageEntry(dismissed, {
      accountKey,
      driver: ProviderDriverKind.make("codex"),
      windows: [],
      reportedAt: "2026-08-25T20:02:00.000Z",
      resetCredits: { availableCount: 1, credits: [resetCredit] },
    });
    expect(staleResurrection[accountKey]?.resetCredits).toBeNull();

    const newCredit = { ...resetCredit, id: "reset-credit-2" };
    const genuinelyNewReset = mergeProviderUsageEntry(staleResurrection, {
      accountKey,
      driver: ProviderDriverKind.make("codex"),
      windows: [],
      reportedAt: "2026-08-25T20:03:00.000Z",
      resetCredits: { availableCount: 1, credits: [newCredit] },
    });
    expect(genuinelyNewReset[accountKey]?.resetCredits?.credits).toEqual([
      expect.objectContaining(newCredit),
    ]);
  });

  it("links Grok usage to its reset inventory without claiming native redemption", () => {
    expect(providerUsageExternalLink(ProviderDriverKind.make("grok"))).toEqual({
      href: "https://grok.com/automations?_s=usage",
      label: "View Grok usage and resets",
    });
    expect(providerUsageExternalLink(ProviderDriverKind.make("codex"))).toBeNull();
  });

  it("links Muse billing to Meta Account Center, the only place the charge is shown", () => {
    // Checked against muse 1.1.1: /status prints the billing mode, /upgrade
    // the subscription state, /usage and /cost the session estimate. None
    // prints the billed amount, and neither does the MSP.
    expect(providerUsageExternalLink(ProviderDriverKind.make("muse"))).toEqual({
      href: "https://accountscenter.meta.com/muse_code/",
      label: "View Muse billing in Meta Account Center",
    });
  });

  it("drops Codex's cold-start stand-in windows and keeps the real reading beside them", () => {
    // What a fresh `codex app-server` answered on 2026-09-12: 0% used with a
    // reset exactly one window after the report itself. The account was in
    // fact at 100% until Sep 14; rendering the stand-in read as a reset.
    const reportedAt = "2026-09-12T18:10:47.000Z";
    const reportedAtSeconds = Math.floor(Date.parse(reportedAt) / 1000);
    const codex = {
      ...makeProvider("codex"),
      accountUsage: {
        rateLimits: {
          primary: {
            usedPercent: 0,
            windowDurationMins: 300,
            resetsAt: reportedAtSeconds + 300 * 60 + 40,
          },
          secondary: {
            usedPercent: 100,
            windowDurationMins: 10_080,
            resetsAt: reportedAtSeconds + 2 * 24 * 3600,
          },
        },
      },
      accountUsageReportedAt: reportedAt,
    } satisfies ServerProvider;
    const [report] = Object.values(deriveProviderUsageReports([codex], []));
    expect(report?.windows.map((window) => [window.key, window.usedPercent])).toEqual([
      ["weekly", 100],
    ]);

    // A genuinely fresh window is not a stand-in: its reset no longer tracks
    // the clock once any time has passed, and any usage at all rules it out.
    const fresh = {
      ...codex,
      accountUsage: {
        rateLimits: {
          primary: {
            usedPercent: 1,
            windowDurationMins: 300,
            resetsAt: reportedAtSeconds + 300 * 60,
          },
          secondary: {
            usedPercent: 0,
            windowDurationMins: 10_080,
            resetsAt: reportedAtSeconds + 10_080 * 60 - 3 * 3600,
          },
        },
      },
    } satisfies ServerProvider;
    const [freshReport] = Object.values(deriveProviderUsageReports([fresh], []));
    // (The 5-hour window is hidden from the card by design; only the weekly
    // reading is reported either way.)
    expect(freshReport?.windows.map((window) => [window.key, window.usedPercent])).toEqual([
      ["weekly", 0],
    ]);
  });

  it("retires a stand-in Codex window already persisted from before the filter", () => {
    const reportedAt = "2026-09-12T18:10:47.000Z";
    const reportedAtMs = Date.parse(reportedAt);
    const standIn = {
      key: "weekly",
      label: "Weekly",
      usedPercent: 0,
      resetAt: reportedAtMs + 10_080 * 60_000,
      windowDurationMs: 10_080 * 60_000,
      lastSeenAt: reportedAt,
    };
    const real = {
      key: "5h",
      label: "5h",
      usedPercent: 40,
      resetAt: reportedAtMs + 2 * 3600_000,
      windowDurationMs: 300 * 60_000,
      lastSeenAt: reportedAt,
    };
    const entries = {
      "codex:account": {
        accountKey: "codex:account",
        driver: ProviderDriverKind.make("codex"),
        windows: [standIn, real],
        reportedAt,
      },
      // Other drivers are never judged by Codex's stand-in shape.
      "grok:account": {
        accountKey: "grok:account",
        driver: ProviderDriverKind.make("grok"),
        windows: [{ ...standIn, key: "weekly" }],
        reportedAt,
      },
    };
    const retired = retireSyntheticCodexWindows(entries);
    expect(retired["codex:account"]?.windows).toEqual([real]);
    expect(retired["grok:account"]).toBe(entries["grok:account"]);
    // Untouched entries keep their identity so callers can cheaply diff.
    const clean = { "codex:account": { ...entries["codex:account"], windows: [real] } };
    expect(retireSyntheticCodexWindows(clean)["codex:account"]).toBe(clean["codex:account"]);
  });

  it("surfaces available Codex usage reset credits without inventing an action for Grok", () => {
    const codex = {
      ...makeProvider("codex"),
      accountUsage: {
        rateLimits: {
          secondary: {
            usedPercent: 82,
            windowDurationMins: 10_080,
            resetsAt: 1_800_100_000,
          },
        },
        rateLimitResetCredits: {
          availableCount: 1,
          credits: [
            {
              id: "reset-credit-1",
              resetType: "codexRateLimits",
              status: "available",
              grantedAt: 1_781_654_400,
              expiresAt: 1_788_220_800,
              title: "Full reset",
              description: "Ready to redeem",
            },
          ],
        },
      },
      accountUsageReportedAt: "2026-07-29T15:00:00.000Z",
    } satisfies ServerProvider;
    const grok = {
      ...makeProvider("grok"),
      accountUsage: {
        config: {
          creditUsagePercent: 12,
          currentPeriod: {
            type: "USAGE_PERIOD_TYPE_WEEKLY",
            start: "2026-08-15T00:00:00+00:00",
            end: "2026-08-22T00:00:00+00:00",
          },
        },
      },
      accountUsageReportedAt: "2026-08-18T15:00:00.000Z",
    } satisfies ServerProvider;

    const summaries = deriveProviderUsageSummaries(
      [codex, grok],
      [],
      {},
      Date.parse("2026-08-18T15:01:00.000Z"),
    );

    expect(summaries[0]?.resetCredits).toEqual({
      availableCount: 1,
      credits: [
        expect.objectContaining({
          id: "reset-credit-1",
          title: "Full reset",
          description: "Ready to redeem",
        }),
      ],
    });
    expect(summaries[1]?.resetCredits).toBeNull();
    expect(summaries[1]?.windows[0]).toEqual(
      expect.objectContaining({ resetAt: Date.parse("2026-08-22T00:00:00+00:00") }),
    );
  });

  it("shows Claude's banked reset and keeps it across a rate-limit event that omits it", () => {
    const claude = {
      ...makeProvider("claudeAgent", "claudeAgent", "fixture@example.com"),
      accountUsage: {
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 100, resets_at: "2026-09-22T20:00:00Z" } },
        rateLimitResetCredits: {
          availableCount: 2,
          credits: [
            {
              id: "grant_1",
              status: "available",
              title: "Usage limit reset",
              description: "Usable once you reach a usage limit.",
              expiresAt: null,
            },
          ],
        },
      },
      accountUsageReportedAt: "2026-09-22T15:00:00.000Z",
    } satisfies ServerProvider;
    const now = Date.parse("2026-09-22T15:01:00.000Z");

    const persisted = deriveProviderUsageReports([claude], []);
    const [summary] = deriveProviderUsageSummaries([claude], [], persisted, now);
    expect(summary?.resetCredits).toEqual({
      availableCount: 2,
      credits: [
        expect.objectContaining({
          id: "grant_1",
          description: "Usable once you reach a usage limit.",
        }),
      ],
    });

    // A live rate-limit event says nothing about the bank.
    const [afterEvent] = deriveProviderUsageSummaries(
      [claude],
      [
        usageActivity(
          "rl",
          "claudeAgent",
          "claudeAgent",
          { rate_limits: { five_hour: { utilization: 40 } } },
          "2026-09-22T15:00:30.000Z",
        ),
      ],
      persisted,
      now,
    );
    expect(afterEvent?.resetCredits?.credits[0]?.id).toBe("grant_1");
  });

  it("turns AGY remaining-percent family rows into used-percent windows", () => {
    const provider = {
      ...makeProvider("antigravity", "antigravity", "fixture@example.com"),
      displayName: "Antigravity",
      accountUsage: {
        windows: [
          {
            key: "gemini",
            family: "gemini",
            label: "Gemini",
            remainingPercent: 0,
            usedPercent: 100,
            resetsAt: "2026-09-11T18:30:48Z",
            windowDurationMs: 7 * 24 * 60 * 60_000,
          },
          {
            key: "claude-gpt",
            family: "claude-gpt",
            label: "Claude and GPT",
            remainingPercent: 100,
            usedPercent: 0,
            resetsAt: "2026-09-17T14:30:07Z",
            windowDurationMs: 7 * 24 * 60 * 60_000,
          },
        ],
      },
      accountUsageReportedAt: "2026-09-10T14:00:00.000Z",
    } satisfies ServerProvider;

    const summaries = deriveProviderUsageSummaries(
      [provider],
      [],
      {},
      Date.parse("2026-09-10T14:01:00.000Z"),
    );
    expect(summaries[0]?.state).toBe("available");
    expect(summaries[0]?.windows).toEqual([
      expect.objectContaining({ key: "gemini", label: "Gemini", usedPercent: 100 }),
      expect.objectContaining({ key: "claude-gpt", label: "Claude and GPT", usedPercent: 0 }),
    ]);
    expect(
      compactProviderUsageMetric(summaries[0]!, {
        instanceId: provider.instanceId,
        model: "gemini-3.8-flash-low",
      }),
    ).toEqual({
      label: "Gemini",
      window: expect.objectContaining({ key: "gemini", usedPercent: 100 }),
    });
    expect(
      compactProviderUsageMetric(summaries[0]!, {
        instanceId: provider.instanceId,
        model: "claude-sonnet-4-5",
      }),
    ).toEqual({
      label: "Claude and GPT",
      window: expect.objectContaining({ key: "claude-gpt", usedPercent: 0 }),
    });
  });

  it("defaults AGY to Gemini and follows only that instance's explicit model selection", () => {
    const provider = makeProvider("antigravity");
    const summary = {
      provider,
      state: "available" as const,
      reportedAt: null,
      windows: [
        { key: "gemini", label: "Gemini", usedPercent: 12, resetAt: null },
        { key: "claude-gpt", label: "Claude and GPT", usedPercent: 97, resetAt: null },
      ],
    };
    const gemini = {
      label: "Gemini",
      window: expect.objectContaining({ key: "gemini", usedPercent: 12 }),
    };
    expect(compactProviderUsageMetric(summary)).toEqual(gemini);
    for (const model of ["gemini-3.8-flash-low", "unknown-custom-model"]) {
      expect(
        compactProviderUsageMetric(summary, { instanceId: provider.instanceId, model }),
      ).toEqual(gemini);
    }
    for (const model of ["claude-fable-5", "claude-opus-5", "gpt-6"]) {
      expect(
        compactProviderUsageMetric(summary, { instanceId: provider.instanceId, model }),
      ).toEqual({
        label: "Claude and GPT",
        window: expect.objectContaining({ key: "claude-gpt", usedPercent: 97 }),
      });
      expect(
        compactProviderUsageMetric(summary, {
          instanceId: ProviderInstanceId.make("another-agy-account"),
          model,
        }),
      ).toEqual(gemini);
    }
    expect(compactProviderUsageMetric(summary)).toEqual(gemini);
  });

  it("shows the AGY family window closest to running out, five-hour included", () => {
    const provider = makeProvider("antigravity");
    const summary = {
      provider,
      state: "available" as const,
      reportedAt: null,
      windows: [
        { key: "gemini", label: "Gemini · Weekly", usedPercent: 0, resetAt: null },
        { key: "gemini:five-hour", label: "Gemini · 5-hour", usedPercent: 2, resetAt: null },
        {
          key: "claude-gpt:five-hour",
          label: "Claude and GPT · 5-hour",
          usedPercent: 90,
          resetAt: null,
        },
      ],
    };
    expect(compactProviderUsageMetric(summary)).toEqual({
      label: "Gemini",
      window: expect.objectContaining({ key: "gemini:five-hour", usedPercent: 2 }),
    });
  });

  it("does not substitute another AGY pool when the displayed family is unreported", () => {
    const provider = makeProvider("antigravity");
    const summary = {
      provider,
      state: "available" as const,
      reportedAt: null,
      windows: [{ key: "claude-gpt", label: "Claude and GPT", usedPercent: 97, resetAt: null }],
    };
    expect(compactProviderUsageMetric(summary)).toEqual({ label: "Gemini", window: null });
    expect(
      compactProviderUsageMetric(
        {
          ...summary,
          windows: [{ key: "gemini", label: "Gemini", usedPercent: 12, resetAt: null }],
        },
        { instanceId: provider.instanceId, model: "claude-fable-5" },
      ),
    ).toEqual({ label: "Claude and GPT", window: null });
  });

  it("titles Antigravity usage as AGY so the card heading stays on one line", () => {
    expect(
      providerUsageName({
        ...makeProvider("antigravity"),
        displayName: "Antigravity",
        badgeLabel: "AGY",
      }),
    ).toBe("AGY");
    expect(providerUsageName(makeProvider("antigravity"))).toBe("AGY");
    expect(providerUsageName(makeProvider("claudeAgent"))).toBe("Claude");
  });

  it("omits Codex's retired five-hour window while preserving reported weekly and credit data", () => {
    const summaries = deriveProviderUsageSummaries(
      [makeProvider("codex")],
      [
        usageActivity("codex-usage", "codex", "codex", {
          rateLimits: {
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
            secondary: {
              usedPercent: 60,
              windowDurationMins: 10_080,
              resetsAt: 1_800_100_000,
            },
            credits: { hasCredits: true, unlimited: false, balance: "42" },
          },
        }),
      ],
      {},
      Date.parse("2026-07-29T15:01:00.000Z"),
    );

    expect(summaries[0]?.state).toBe("available");
    expect(summaries[0]?.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Weekly", usedPercent: 60 }),
        expect.objectContaining({ label: "Credits", detail: "42" }),
      ]),
    );
    expect(summaries[0]?.windows).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "5 hour" })]),
    );
  });

  it("normalizes Grok SuperGrok weekly billing into a usage window", () => {
    const grok = {
      ...makeProvider("grok"),
      displayName: "Grok",
      accountUsage: {
        config: {
          creditUsagePercent: 6,
          currentPeriod: {
            type: "USAGE_PERIOD_TYPE_WEEKLY",
            start: "2026-08-15T00:00:00+00:00",
            end: "2026-08-22T00:00:00+00:00",
          },
          prepaidBalance: { val: 12 },
          onDemandCap: { val: 25 },
          onDemandUsed: { val: 5 },
        },
        subscription_tier: "SuperGrok Plus",
      },
      accountUsageReportedAt: "2026-08-18T15:00:00.000Z",
    } satisfies ServerProvider;

    const summaries = deriveProviderUsageSummaries(
      [grok],
      [],
      {},
      Date.parse("2026-08-18T15:03:00.000Z"),
    );

    expect(summaries[0]?.state).toBe("available");
    expect(summaries[0]?.windows).toEqual([
      expect.objectContaining({
        key: "weekly",
        label: "Weekly",
        usedPercent: 6,
        resetAt: Date.parse("2026-08-22T00:00:00+00:00"),
      }),
      expect.objectContaining({ key: "credits", label: "Credits", detail: "$12" }),
      expect.objectContaining({
        key: "on-demand",
        label: "Pay as you go",
        usedPercent: 20,
        detail: "$5 of $25",
      }),
    ]);
    expect(compactProviderUsageMetric(summaries[0]!)?.label).toBe("Pay as you go");
  });

  // The point of this case is that a finished period's number must not linger.
  // It used to be replaced with a fabricated 0%; now it is replaced with the
  // honest "unknown", because an omitted scalar also means an exhausted
  // account (2026-09-18) and the two are indistinguishable in the payload.
  it("replaces persisted Grok usage when a new active period omits the scalar", () => {
    const grok = {
      ...makeProvider("grok"),
      displayName: "Grok",
      accountUsage: {
        config: {
          currentPeriod: {
            type: "USAGE_PERIOD_TYPE_WEEKLY",
            start: "2026-08-25T17:24:28.593003+00:00",
            end: "2026-09-01T17:24:28.593003+00:00",
          },
          onDemandCap: { val: 0 },
          onDemandUsed: { val: 0 },
          prepaidBalance: { val: 0 },
        },
      },
      accountUsageReportedAt: "2026-08-25T22:37:00.104Z",
    } satisfies ServerProvider;
    const accountKey = providerUsageAccountKey(grok)!;

    const summaries = deriveProviderUsageSummaries(
      [grok],
      [],
      {
        [accountKey]: {
          accountKey,
          driver: grok.driver,
          windows: [
            {
              key: "weekly",
              label: "Weekly",
              usedPercent: 60,
              resetAt: Date.parse("2026-08-25T17:24:28.593003+00:00"),
            },
          ],
          reportedAt: "2026-08-19T18:23:44.941Z",
        },
      },
      Date.parse("2026-08-25T22:37:30.000Z"),
    );

    expect(summaries[0]?.state).toBe("available");
    expect(summaries[0]?.reportedAt).toBe("2026-08-25T22:37:00.104Z");
    expect(summaries[0]?.windows).toEqual([
      expect.objectContaining({
        key: "weekly",
        usedPercent: null,
        detail: "Not reported",
        resetAt: Date.parse("2026-09-01T17:24:28.593003+00:00"),
      }),
    ]);
  });

  it("marks Grok usage stale after the freshness window and fresh after a new snapshot", () => {
    const grok = {
      ...makeProvider("grok"),
      displayName: "Grok",
      accountUsage: {
        config: {
          creditUsagePercent: 41,
          currentPeriod: {
            type: "USAGE_PERIOD_TYPE_WEEKLY",
            start: "2026-08-18T17:24:28.593003+00:00",
            end: "2026-08-25T17:24:28.593003+00:00",
          },
        },
      },
      accountUsageReportedAt: "2026-08-19T12:17:00.000Z",
    } satisfies ServerProvider;

    const stale = deriveProviderUsageSummaries(
      [grok],
      [],
      {},
      Date.parse("2026-08-19T13:58:00.000Z"),
    )[0]!;
    expect(stale.state).toBe("stale");
    expect(stale.windows[0]).toMatchObject({ label: "Weekly", usedPercent: 41 });

    const fresh = deriveProviderUsageSummaries(
      [{ ...grok, accountUsageReportedAt: "2026-08-19T13:58:00.000Z" }],
      [],
      {},
      Date.parse("2026-08-19T13:58:30.000Z"),
    )[0]!;
    expect(fresh.state).toBe("available");
  });

  it("normalizes Claude current, weekly, and Fable quota fields into used percentages", () => {
    const claude = {
      ...makeProvider("claudeAgent"),
      accountUsage: {
        rate_limits: {
          five_hour: { utilization: 2, resets_at: "2026-07-30T18:00:00.000Z" },
          seven_day: { utilization: 79, resets_at: "2026-08-03T00:00:00.000Z" },
          model_scoped: {
            utilization: 38,
            resets_at: "2026-08-04T00:00:00.000Z",
          },
        },
      },
      accountUsageReportedAt: "2026-07-30T15:00:00.000Z",
    } satisfies ServerProvider;

    const summaries = deriveProviderUsageSummaries(
      [claude],
      [],
      {},
      Date.parse("2026-07-30T15:03:00.000Z"),
    );

    expect(summaries[0]?.windows).toEqual([
      expect.objectContaining({ key: "current_session", usedPercent: 2 }),
      expect.objectContaining({ key: "seven_day", usedPercent: 79 }),
      expect.objectContaining({ key: "fable", label: "Fable", usedPercent: 38 }),
    ]);
  });

  it("reads the Fable quota from Claude Code model_scoped arrays", () => {
    const summaries = deriveProviderUsageSummaries(
      [makeProvider("claudeAgent")],
      [
        usageActivity("claude-model-scoped", "claudeAgent", "claudeAgent", {
          rate_limits: {
            five_hour: { utilization: 2, resets_at: "2026-07-30T18:49:59.000Z" },
            seven_day: { utilization: 79, resets_at: "2026-08-01T05:59:59.000Z" },
            model_scoped: [
              {
                display_name: "Fable",
                utilization: 100,
                resets_at: "2026-08-01T05:59:59.000Z",
              },
            ],
          },
        }),
      ],
      {},
      Date.parse("2026-07-30T13:00:00.000Z"),
    );

    expect(summaries[0]?.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "fable", label: "Fable", usedPercent: 100 }),
      ]),
    );
  });

  it("normalizes Claude's interactive Current session label", () => {
    const summaries = deriveProviderUsageSummaries(
      [makeProvider("claudeAgent")],
      [
        usageActivity("claude-current-session", "claudeAgent", "claudeAgent", {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "Current session",
            utilization: 0.42,
            resetsAt: 1_800_000_000,
          },
        }),
      ],
    );

    expect(summaries[0]?.windows).toEqual([
      expect.objectContaining({
        key: "current_session",
        label: "Current session",
        usedPercent: 42,
        resetAt: 1_800_000_000_000,
      }),
    ]);
  });

  it("treats a definitive Claude rejection without utilization as 100% used", () => {
    const summaries = deriveProviderUsageSummaries(
      [makeProvider("claudeAgent")],
      [
        usageActivity("claude-rejected", "claudeAgent", "claudeAgent", {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "rejected",
            rateLimitType: "five_hour",
            resetsAt: 1_786_401_600,
          },
        }),
      ],
      {},
      Date.parse("2026-07-29T15:01:00.000Z"),
    );

    expect(summaries[0]).toMatchObject({
      state: "available",
      windows: [
        expect.objectContaining({
          key: "current_session",
          label: "Current session",
          usedPercent: 100,
          resetAt: 1_786_401_600_000,
        }),
      ],
    });
  });

  it("parses Claude's structured usage refresh snapshot without inventing windows", () => {
    const resetAt = "2026-07-30T18:30:00.000Z";
    const provider = {
      ...makeProvider("claudeAgent"),
      accountUsage: {
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 42, resets_at: resetAt },
          seven_day: { utilization: 78, resets_at: "2026-08-01T06:00:00.000Z" },
          seven_day_opus: null,
          seven_day_sonnet: { utilization: 18, resets_at: null },
        },
      },
      accountUsageReportedAt: "2026-07-29T21:00:00.000Z",
    } satisfies ServerProvider;

    const summaries = deriveProviderUsageSummaries([provider], []);

    expect(summaries[0]?.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "current_session",
          label: "Current session",
          usedPercent: 42,
          resetAt: Date.parse(resetAt),
        }),
        expect.objectContaining({ key: "seven_day", label: "Weekly", usedPercent: 78 }),
        expect.objectContaining({
          key: "seven_day_sonnet",
          label: "Sonnet weekly",
          usedPercent: 18,
        }),
      ]),
    );
    expect(summaries[0]?.windows).toHaveLength(3);
  });

  it("does not invent a Claude Fable metric when the provider does not report one", () => {
    const summaries = deriveProviderUsageSummaries(
      [makeProvider("claudeAgent")],
      [
        usageActivity("claude-week", "claudeAgent", "claudeAgent", {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "seven_day",
            utilization: 0.3,
          },
        }),
      ],
    );

    expect(summaries[0]?.windows).toEqual([
      expect.objectContaining({ label: "Weekly", usedPercent: 30 }),
    ]);
    expect(summaries[0]?.windows.some((window) => window.label === "Fable")).toBe(false);
  });

  it("labels supported-but-unreported and unsupported providers truthfully", () => {
    const summaries = deriveProviderUsageSummaries(
      [makeProvider("codex"), makeProvider("cursor")],
      [],
    );

    expect(summaries.map((summary) => summary.state)).toEqual(["unavailable", "unsupported"]);
  });

  it("shares the latest account usage across chats while isolating another account", () => {
    const work = makeProvider("codex", "codex-work", "work@example.com");
    const personal = makeProvider("codex", "codex-personal", "personal@example.com");
    const workKey = providerUsageAccountKey(work)!;
    const global = mergeProviderUsageEntry(
      {},
      {
        accountKey: workKey,
        driver: work.driver,
        reportedAt: "2026-07-29T15:00:00.000Z",
        windows: [{ key: "secondary", label: "Weekly", usedPercent: 20, resetAt: null }],
      },
    );

    const inAnotherChat = deriveProviderUsageSummaries(
      [work, personal],
      [],
      global,
      Date.parse("2026-07-29T15:05:00.000Z"),
    );
    expect(inAnotherChat[0]).toMatchObject({
      state: "available",
      windows: [expect.objectContaining({ usedPercent: 20 })],
    });
    expect(inAnotherChat[1]?.state).toBe("unavailable");
  });

  it("never reuses a persisted usage snapshot from another environment", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const localKey = providerUsageAccountKey(provider, localEnvironmentId)!;
    const persisted = mergeProviderUsageEntry(
      {},
      {
        accountKey: localKey,
        driver: provider.driver,
        reportedAt: "2026-07-29T15:00:00.000Z",
        windows: [{ key: "secondary", label: "Weekly", usedPercent: 20, resetAt: null }],
      },
    );

    const localSummary = deriveProviderUsageSummaries(
      [provider],
      [],
      persisted,
      Date.parse("2026-07-29T15:05:00.000Z"),
      localEnvironmentId,
    );
    const remoteSummary = deriveProviderUsageSummaries(
      [provider],
      [],
      persisted,
      Date.parse("2026-07-29T15:05:00.000Z"),
      remoteEnvironmentId,
    );

    expect(providerUsageAccountKey(provider, remoteEnvironmentId)).not.toBe(localKey);
    expect(localSummary[0]).toMatchObject({
      state: "available",
      windows: [expect.objectContaining({ usedPercent: 20 })],
    });
    expect(remoteSummary[0]).toMatchObject({ state: "unavailable", windows: [] });
  });

  it("filters a retired Codex five-hour window from an older account cache", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const summaries = deriveProviderUsageSummaries(
      [provider],
      [],
      {
        [accountKey]: {
          accountKey,
          driver: provider.driver,
          reportedAt: "2026-07-29T15:00:00.000Z",
          windows: [
            { key: "primary", label: "5 hour", usedPercent: 40, resetAt: null },
            { key: "secondary", label: "Weekly", usedPercent: 25, resetAt: null },
          ],
        },
      },
      Date.parse("2026-07-29T15:01:00.000Z"),
    );

    expect(summaries[0]?.windows).toEqual([
      expect.objectContaining({ label: "Weekly", usedPercent: 25 }),
    ]);
  });

  it("does not treat a shared plan label as a cross-instance account identity", () => {
    const first = {
      ...makeProvider("codex", "codex-first"),
      auth: {
        status: "authenticated" as const,
        type: "chatgpt",
        label: "ChatGPT Pro Subscription",
      },
    };
    const second = {
      ...makeProvider("codex", "codex-second"),
      auth: {
        status: "authenticated" as const,
        type: "chatgpt",
        label: "ChatGPT Pro Subscription",
      },
    };

    expect(providerUsageAccountKey(first)).not.toBe(providerUsageAccountKey(second));
  });

  it("updates account-global usage immediately from provider events", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const reports = deriveProviderUsageReports(
      [provider],
      [
        usageActivity("codex-event", "codex", "codex-work", {
          rateLimits: {
            secondary: { usedPercent: 41, windowDurationMins: 10_080 },
          },
        }),
      ],
    );

    expect(reports[providerUsageAccountKey(provider)!]).toMatchObject({
      windows: [expect.objectContaining({ key: "weekly", label: "Weekly", usedPercent: 41 })],
      reportedAt: "2026-07-29T15:00:00.000Z",
    });
  });

  it("does not replace account usage with a model-specific Codex limit", () => {
    const resetAt = Date.parse("2026-09-15T01:26:12.000Z");
    const provider = {
      ...makeProvider("codex", "codex-work", "work@example.com"),
      accountUsage: {
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          primary: {
            usedPercent: 61,
            windowDurationMins: 10_080,
            resetsAt: resetAt / 1_000,
          },
        },
      },
      accountUsageReportedAt: "2026-09-08T17:53:03.019Z",
    } satisfies ServerProvider;

    const reports = deriveProviderUsageReports(
      [provider],
      [
        usageActivity("model-limit", "codex", "codex-work", {
          rateLimits: {
            limitId: "codex_bengalfox",
            limitName: "GPT-5.3-Codex-Spark",
            primary: {
              usedPercent: 0,
              windowDurationMins: 300,
              resetsAt: Date.parse("2026-09-08T23:01:54.000Z") / 1_000,
            },
            secondary: {
              usedPercent: 0,
              windowDurationMins: 10_080,
              resetsAt: Date.parse("2026-09-15T18:01:54.000Z") / 1_000,
            },
          },
        }),
      ],
    );

    expect(reports[providerUsageAccountKey(provider)!]).toMatchObject({
      reportedAt: "2026-09-08T17:53:03.019Z",
      windows: [expect.objectContaining({ key: "weekly", usedPercent: 61, resetAt })],
    });
  });

  it("ignores a transient Codex zero within the same weekly reset cycle", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const resetAt = Date.parse("2026-08-05T15:00:00.000Z");
    const previous = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-07-30T15:00:00.000Z",
        windows: [{ key: "weekly", label: "Weekly", usedPercent: 49, resetAt }],
      },
    );
    const transientZero = mergeProviderUsageEntry(previous, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-07-30T15:01:00.000Z",
      windows: [
        {
          key: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetAt: resetAt + 1_000,
        },
      ],
    });

    expect(transientZero[accountKey]?.windows).toEqual([
      expect.objectContaining({ key: "weekly", usedPercent: 49 }),
    ]);
  });

  it("repairs a stale Codex 100% snapshot after two consistent non-zero reports", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const resetAt = Date.parse("2026-08-05T15:00:00.000Z");
    const poisoned = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-08-02T19:59:00.000Z",
        windows: [{ key: "weekly", label: "Weekly", usedPercent: 100, resetAt }],
      },
    );
    const candidate = mergeProviderUsageEntry(poisoned, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-08-02T20:01:00.000Z",
      windows: [{ key: "weekly", label: "Weekly", usedPercent: 4, resetAt }],
    });
    const corrected = mergeProviderUsageEntry(candidate, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-08-02T20:02:00.000Z",
      windows: [{ key: "weekly", label: "Weekly", usedPercent: 5, resetAt }],
    });

    expect(corrected[accountKey]?.windows).toEqual([
      expect.objectContaining({ key: "weekly", usedPercent: 5 }),
    ]);
  });

  it("does not let one lower Codex report replace the last confirmed value", () => {
    const provider = {
      ...makeProvider("codex", "codex-work", "work@example.com"),
      accountUsage: {
        rateLimits: {
          primary: {
            usedPercent: 10,
            windowDurationMins: 10_080,
            resetsAt: Date.parse("2026-08-05T15:00:00.000Z") / 1_000,
          },
        },
      },
      accountUsageReportedAt: "2026-08-02T23:46:43.652Z",
    } satisfies ServerProvider;
    const accountKey = providerUsageAccountKey(provider)!;
    const persisted = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-08-02T23:40:00.000Z",
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            usedPercent: 98,
            resetAt: Date.parse("2026-08-05T15:00:00.000Z"),
          },
        ],
      },
    );

    const summary = deriveProviderUsageSummaries(
      [provider],
      [],
      persisted,
      Date.parse("2026-08-02T23:47:00.000Z"),
    )[0]!;
    const markup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Codex"
        state={summary.state}
        reportedAt={summary.reportedAt}
        windows={summary.windows}
      />,
    );

    expect(summary.windows).toEqual([expect.objectContaining({ key: "weekly", usedPercent: 98 })]);
    expect(markup).toContain("98% used");
    expect(markup).not.toContain("10% used");
  });

  it("does not repair a stale Codex 100% snapshot from a transient zero", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const resetAt = Date.parse("2026-08-05T15:00:00.000Z");
    const poisoned = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-08-02T19:59:00.000Z",
        windows: [{ key: "weekly", label: "Weekly", usedPercent: 100, resetAt }],
      },
    );
    const transientZero = mergeProviderUsageEntry(poisoned, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-08-02T20:01:00.000Z",
      windows: [{ key: "weekly", label: "Weekly", usedPercent: 0, resetAt }],
    });

    expect(transientZero[accountKey]?.windows).toEqual([
      expect.objectContaining({ key: "weekly", usedPercent: 100 }),
    ]);
  });

  it("accepts a real Codex reset when the weekly cycle changes", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const previous = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-07-30T15:00:00.000Z",
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            usedPercent: 49,
            resetAt: Date.parse("2026-08-05T15:00:00.000Z"),
          },
        ],
      },
    );
    const reset = mergeProviderUsageEntry(previous, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-08-05T15:01:00.000Z",
      windows: [
        {
          key: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetAt: Date.parse("2026-08-12T15:00:00.000Z"),
        },
      ],
    });

    expect(reset[accountKey]?.windows).toEqual([
      expect.objectContaining({ key: "weekly", usedPercent: 0 }),
    ]);
  });

  it("accepts an out-of-band Codex reset after its fixed boundary is confirmed", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const previous = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-08-11T18:30:29.273Z",
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetAt: Date.parse("2026-08-17T20:00:19.000-04:00"),
            windowDurationMs: 7 * 24 * 60 * 60_000,
          },
        ],
      },
    );
    const candidate = mergeProviderUsageEntry(previous, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-08-13T14:48:36.619Z",
      windows: [
        {
          key: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetAt: Date.parse("2026-08-20T10:31:33.000-04:00"),
          windowDurationMs: 7 * 24 * 60 * 60_000,
        },
      ],
    });
    const reset = mergeProviderUsageEntry(candidate, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-08-13T14:49:02.000Z",
      windows: [
        {
          key: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetAt: Date.parse("2026-08-20T10:31:33.000-04:00"),
          windowDurationMs: 7 * 24 * 60 * 60_000,
        },
      ],
    });

    expect(candidate[accountKey]?.windows).toEqual([
      expect.objectContaining({ key: "weekly", usedPercent: 100 }),
    ]);
    expect(reset[accountKey]?.windows).toEqual([
      expect.objectContaining({
        key: "weekly",
        usedPercent: 0,
        resetAt: Date.parse("2026-08-20T10:31:33.000-04:00"),
      }),
    ]);
  });

  it("rejects repeated Codex zeros whose alleged reset boundary keeps moving", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const previous = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-09-08T17:53:03.019Z",
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            usedPercent: 61,
            resetAt: Date.parse("2026-09-15T01:26:12.000Z"),
            windowDurationMs: 7 * 24 * 60 * 60_000,
          },
        ],
      },
    );
    const firstZero = mergeProviderUsageEntry(previous, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-09-08T17:55:30.704Z",
      windows: [
        {
          key: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetAt: Date.parse("2026-09-15T17:55:03.000Z"),
          windowDurationMs: 7 * 24 * 60 * 60_000,
        },
      ],
    });
    const movingZero = mergeProviderUsageEntry(firstZero, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-09-08T17:55:54.490Z",
      windows: [
        {
          key: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetAt: Date.parse("2026-09-15T17:55:32.000Z"),
          windowDurationMs: 7 * 24 * 60 * 60_000,
        },
      ],
    });

    expect(movingZero[accountKey]?.windows).toEqual([
      expect.objectContaining({
        key: "weekly",
        usedPercent: 61,
        resetAt: Date.parse("2026-09-15T01:26:12.000Z"),
      }),
    ]);
  });

  it("ignores a Codex zero with a changed reset timestamp before the current cycle ends", () => {
    const provider = makeProvider("codex", "codex-work", "work@example.com");
    const accountKey = providerUsageAccountKey(provider)!;
    const currentResetAt = Date.parse("2026-08-05T15:00:00.000Z");
    const previous = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: provider.driver,
        reportedAt: "2026-07-30T15:00:00.000Z",
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            usedPercent: 49,
            resetAt: currentResetAt,
          },
        ],
      },
    );
    const transientZero = mergeProviderUsageEntry(previous, {
      accountKey,
      driver: provider.driver,
      reportedAt: "2026-07-30T15:01:00.000Z",
      windows: [
        {
          key: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetAt: Date.parse("2026-08-12T15:00:00.000Z"),
          windowDurationMs: 7 * 24 * 60 * 60_000,
        },
      ],
    });

    expect(transientZero[accountKey]?.windows).toEqual([
      expect.objectContaining({ key: "weekly", usedPercent: 49 }),
    ]);
  });

  it("ignores ambiguous events and disabled provider instances", () => {
    const work = makeProvider("codex", "codex-work", "work@example.com");
    const personal = makeProvider("codex", "codex-personal", "personal@example.com");
    const disabled = {
      ...work,
      enabled: false,
      accountUsage: {
        rateLimits: {
          primary: { usedPercent: 10, windowDurationMins: 300 },
        },
      },
      accountUsageReportedAt: "2026-07-29T15:00:00.000Z",
    } satisfies ServerProvider;

    expect(
      deriveProviderUsageReports(
        [work, personal],
        [
          {
            ...usageActivity("ambiguous", "codex", "unused", {}),
            payload: {
              provider: "codex",
              rateLimits: {
                rateLimits: {
                  primary: { usedPercent: 10, windowDurationMins: 300 },
                },
              },
            },
          },
        ],
      ),
    ).toEqual({});
    expect(
      deriveProviderUsageReports(
        [disabled],
        [
          usageActivity("disabled", "codex", "codex-work", {
            rateLimits: {
              primary: { usedPercent: 10, windowDurationMins: 300 },
            },
          }),
        ],
      ),
    ).toEqual({});
  });

  it("keeps newer health data while accepting missing windows from an older event", () => {
    const provider = {
      ...makeProvider("codex", "codex", "me@example.com"),
      accountUsage: {
        rateLimits: {
          secondary: { usedPercent: 35, windowDurationMins: 10_080 },
        },
      },
      accountUsageReportedAt: "2026-07-29T15:10:00.000Z",
    } satisfies ServerProvider;
    const summaries = deriveProviderUsageSummaries(
      [provider],
      [
        usageActivity(
          "older-weekly",
          "codex",
          "codex",
          {
            rateLimits: {
              primary: { usedPercent: 80, windowDurationMins: 300 },
              secondary: { usedPercent: 50, windowDurationMins: 10_080 },
            },
          },
          "2026-07-29T15:00:00.000Z",
        ),
      ],
      {},
      Date.parse("2026-07-29T15:11:00.000Z"),
    );

    expect(summaries[0]?.windows).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "Weekly", usedPercent: 35 })]),
    );
  });

  it("uses health-check usage immediately and marks old last-known data stale", () => {
    const provider = {
      ...makeProvider("codex", "codex", "me@example.com"),
      accountUsage: {
        rateLimits: {
          secondary: { usedPercent: 35, windowDurationMins: 10_080 },
        },
      },
      accountUsageReportedAt: "2026-07-29T15:00:00.000Z",
    } satisfies ServerProvider;
    expect(
      deriveProviderUsageSummaries([provider], [], {}, Date.parse("2026-07-29T15:01:00.000Z"))[0],
    ).toMatchObject({ state: "available" });
    expect(
      deriveProviderUsageSummaries([provider], [], {}, Date.parse("2026-07-29T16:00:00.000Z"))[0],
    ).toMatchObject({ state: "stale" });
  });

  it("does not expose cached usage after sign-out", () => {
    const authenticated = makeProvider("codex", "codex", "me@example.com");
    const accountKey = providerUsageAccountKey(authenticated)!;
    const signedOut = {
      ...authenticated,
      auth: { status: "unauthenticated" as const },
    };
    const summaries = deriveProviderUsageSummaries(
      [signedOut],
      [],
      {
        [accountKey]: {
          accountKey,
          driver: authenticated.driver,
          reportedAt: "2026-07-29T15:00:00.000Z",
          windows: [{ key: "primary", label: "5 hour", usedPercent: 20, resetAt: null }],
        },
      },
      Date.parse("2026-07-29T15:01:00.000Z"),
    );
    expect(summaries[0]?.state).toBe("unavailable");
  });

  it("uses exact consumed-usage color thresholds", () => {
    expect(usageThreshold(0)).toBe("neutral");
    expect(usageThreshold(49.99)).toBe("neutral");
    expect(usageThreshold(50)).toBe("warning");
    expect(usageThreshold(74.99)).toBe("warning");
    expect(usageThreshold(75)).toBe("critical");
    expect(usageThreshold(100)).toBe("critical");
  });

  it("renders a full accessible usage detail card with truthful stale state and colors", () => {
    const markup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Claude"
        state="stale"
        reportedAt="2026-07-29T15:00:00.000Z"
        windows={[
          { key: "day", label: "Day", usedPercent: 20, resetAt: null },
          {
            key: "current_session",
            label: "Current session",
            usedPercent: 50,
            resetAt: null,
          },
          { key: "weekly", label: "Weekly", usedPercent: 75, resetAt: null },
          { key: "fable", label: "Fable", usedPercent: null, resetAt: null, detail: "Unavailable" },
        ]}
      />,
    );

    expect(markup).toContain("Claude usage");
    expect(markup).toContain("Day");
    expect(markup).toContain("Current session");
    expect(markup).toContain("Weekly");
    expect(markup).toContain("Fable");
    expect(markup).toContain("20% used");
    expect(markup).toContain("50% used");
    expect(markup).toContain("75% used");
    expect(markup).toContain("Stale");
    expect(markup).toContain("bg-gold-500");
    expect(markup).toContain("bg-amber-500");
    expect(markup).toContain("bg-red-600");
    expect(markup).toContain('aria-label="Claude usage windows"');
    expect(markup).toContain('role="progressbar"');
  });

  it("renders exactly one Claude card with Current session, Weekly, and Fable", () => {
    const claude = {
      ...makeProvider("claudeAgent", "claudeAgent", "claude-secret@example.com"),
      accountUsage: {
        rate_limits: {
          five_hour: {
            utilization: 2,
            resets_at: "2026-07-30T18:00:00.000Z",
          },
          seven_day: {
            utilization: 79,
            resets_at: "2026-08-03T00:00:00.000Z",
          },
          model_scoped: {
            utilization: 38,
            resets_at: "2026-08-04T00:00:00.000Z",
          },
        },
      },
      accountUsageReportedAt: "2026-07-30T15:00:00.000Z",
    } satisfies ServerProvider;
    const summary = deriveProviderUsageSummaries(
      [claude],
      [],
      {},
      Date.parse("2026-07-30T15:03:00.000Z"),
    )[0]!;

    const markup = renderToStaticMarkup(<ProviderUsageBadgeDetails summary={summary} />);
    expect(markup).toContain('data-provider-usage-card-count="1"');
    expect(markup).toContain('data-provider-usage-card="Claude"');
    expect(markup).toContain('data-provider-instance-id="claudeAgent"');
    expect(markup.match(/>Claude usage</g)).toHaveLength(1);
    expect(markup.match(/>Current Session</g)).toHaveLength(1);
    expect(markup.match(/>Weekly</g)).toHaveLength(1);
    expect(markup.match(/>Fable</g)).toHaveLength(1);
    expect(markup.match(/role="progressbar"/g)).toHaveLength(3);
    expect(markup).toContain('aria-label="Claude Current session used"');
    expect(markup).toContain('aria-label="Claude Weekly used"');
    expect(markup).toContain('aria-label="Claude Fable used"');
    expect(markup).toContain('aria-valuenow="2"');
    expect(markup).toContain('aria-valuenow="79"');
    expect(markup).toContain('aria-valuenow="38"');
    expect(markup).toContain(">2% used<");
    expect(markup).toContain(">79% used<");
    expect(markup).toContain(">38% used<");
    expect(markup.match(/>Reported /g)).toHaveLength(1);
    expect(markup.match(/>Resets /g)).toHaveLength(3);
    expect(markup).not.toContain("claude-secret@example.com");
  });

  it("keeps the three Claude rows ordered and marks missing values Not reported", () => {
    const windows = claudePopupWindows([
      { key: "seven_day", label: "Weekly", usedPercent: 100, resetAt: null },
      { key: "current_session", label: "Current session", usedPercent: 0, resetAt: null },
    ]);

    expect(windows.map((window) => window.label)).toEqual(["Current session", "Weekly", "Fable"]);
    expect(windows.map((window) => window.usedPercent)).toEqual([0, 100, null]);
    expect(windows[2]?.detail).toBe("Not reported");

    const markup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Claude"
        state="available"
        reportedAt="2026-07-30T15:00:00.000Z"
        windows={windows}
      />,
    );
    expect(markup).toContain(">0% used<");
    expect(markup).toContain(">100% used<");
    expect(markup).toContain(">Not reported<");
    expect(markup).not.toContain("% left");
    expect(markup.match(/role="progressbar"/g)).toHaveLength(2);
    expect(markup).toContain('aria-valuenow="0"');
    expect(markup).toContain('aria-valuenow="100"');
  });

  it("renders loading, unavailable, and stale state per card", () => {
    const loadingMarkup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Claude"
        state="unavailable"
        reportedAt={null}
        windows={[]}
        isRefreshing
      />,
    );
    expect(loadingMarkup).toContain('data-provider-usage-state="loading"');
    // The badge reports the account's state, never the refresh. Swapping it to
    // "Loading" resized the header pill and reflowed the card under it.
    expect(loadingMarkup).toContain(">Unavailable<");
    expect(loadingMarkup).not.toContain(">Loading<");
    expect(loadingMarkup).not.toContain("Loading usage…");

    const unavailableMarkup = renderToStaticMarkup(
      <ProviderUsageDetails name="Fable" state="unavailable" reportedAt={null} windows={[]} />,
    );
    expect(unavailableMarkup).toContain('data-provider-usage-state="unavailable"');
    expect(unavailableMarkup).toContain(">Unavailable<");

    const agyHeaderMarkup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="AGY"
        state="unavailable"
        reportedAt={null}
        windows={[]}
        onRefresh={() => undefined}
        onSwitchUser={() => undefined}
      />,
    );
    expect(agyHeaderMarkup).toContain(">AGY usage<");
    expect(agyHeaderMarkup).toContain("whitespace-nowrap");
    expect(agyHeaderMarkup).toContain("basis-full");
    expect(agyHeaderMarkup).toContain("Account-level provider usage");
    expect(agyHeaderMarkup).not.toContain(">Antigravity usage<");

    const staleMarkup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Claude"
        state="stale"
        reportedAt="2026-07-30T15:00:00.000Z"
        windows={[{ key: "seven_day", label: "Weekly", usedPercent: 44, resetAt: null }]}
      />,
    );
    expect(staleMarkup).toContain('data-provider-usage-state="stale"');
    expect(staleMarkup).toContain(">Stale<");
    expect(staleMarkup).toContain("Last reported");
  });

  it("opens New Thread usage details into the viewport and exposes stale refresh state", () => {
    expect(providerUsageDetailsSide(true)).toBe("bottom");
    expect(providerUsageDetailsSide(false)).toBe("top");

    const idleMarkup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Claude"
        state="stale"
        reportedAt="2026-07-29T15:00:00.000Z"
        windows={[{ key: "seven_day", label: "Weekly", usedPercent: 78, resetAt: null }]}
        onRefresh={() => undefined}
      />,
    );
    expect(idleMarkup).toContain('aria-label="Refresh Claude usage"');
    expect(idleMarkup).toContain(">Refresh<");

    const loadingMarkup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Claude"
        state="stale"
        reportedAt="2026-07-29T15:00:00.000Z"
        windows={[{ key: "seven_day", label: "Weekly", usedPercent: 78, resetAt: null }]}
        onRefresh={() => undefined}
        isRefreshing
      />,
    );
    expect(loadingMarkup).toContain('aria-busy="true"');
    expect(loadingMarkup).toContain("animate-spin");
    // The label stays put: "Refreshing…" is wider than "Refresh", so the button
    // grew and dragged the badge beside it sideways every time usage refreshed.
    expect(loadingMarkup).toContain(">Refresh<");
    expect(loadingMarkup).not.toContain("Refreshing…");
  });

  it("changes nothing but the refresh button while refreshing", () => {
    // The point of the corner refresh is that the figures it updates hold
    // still. Render the same card idle and in-flight, neutralise only the
    // button's own busy affordances, and the two must be identical - anything
    // left over is a layout shift the user watches happen.
    const card = (isRefreshing: boolean) =>
      renderToStaticMarkup(
        <ProviderUsageDetails
          name="Claude"
          state="stale"
          reportedAt="2026-07-29T15:00:00.000Z"
          windows={[{ key: "seven_day", label: "Weekly", usedPercent: 78, resetAt: null }]}
          onRefresh={() => undefined}
          isRefreshing={isRefreshing}
        />,
      );
    const neutralise = (markup: string) =>
      markup
        .replaceAll(' disabled=""', "")
        .replaceAll(' aria-busy="true"', "")
        .replaceAll(' aria-busy="false"', "")
        .replaceAll(" animate-spin", "")
        .replaceAll('data-provider-usage-state="loading"', 'data-provider-usage-state="stale"');
    expect(neutralise(card(true))).toBe(neutralise(card(false)));
  });

  it("places draft usage at the padded pane top and keeps active usage in the footer", () => {
    expect(resolveProviderUsagePlacement(true)).toBe("draft-pane-top");
    expect(resolveProviderUsagePlacement(false)).toBe("active-footer");

    const draftMarkup = renderToStaticMarkup(
      <ProviderUsagePlacementRow placement="draft-pane-top">
        <span>Usage</span>
      </ProviderUsagePlacementRow>,
    );
    expect(draftMarkup).toContain('data-chat-draft-provider-usage="true"');
    expect(draftMarkup).toContain("pt-3 sm:pt-4");
    expect(draftMarkup).not.toContain("data-chat-footer-provider-usage");

    const activeMarkup = renderToStaticMarkup(
      <ProviderUsagePlacementRow placement="active-footer">
        <span>Usage</span>
      </ProviderUsagePlacementRow>,
    );
    expect(activeMarkup).toContain('data-chat-footer-provider-usage="true"');
    expect(activeMarkup).not.toContain("data-chat-draft-provider-usage");
  });

  it("does not add Claude quota placeholders to Codex", () => {
    const markup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Codex"
        state="available"
        reportedAt="2026-07-29T15:00:00.000Z"
        windows={[{ key: "secondary", label: "Weekly", usedPercent: 12, resetAt: null }]}
      />,
    );

    expect(markup).not.toContain("Current session");
    expect(markup).not.toContain("Fable");
  });

  it("renders clear unavailable detail state without a fabricated progress value", () => {
    const markup = renderToStaticMarkup(
      <ProviderUsageDetails name="Codex" state="unavailable" reportedAt={null} windows={[]} />,
    );

    expect(markup).toContain("Usage has not been reported for this provider account yet.");
    expect(markup).not.toContain('role="progressbar"');
  });

  it("offers the existing account switch flow from the usage popup", () => {
    const summary = {
      provider: { ...makeProvider("codex"), supportsAccountSwitch: true },
      state: "available" as const,
      windows: [],
      reportedAt: null,
    };
    const markup = renderToStaticMarkup(
      <ProviderUsageBadgeDetails summary={summary} onSwitchUser={() => undefined} />,
    );

    expect(markup).toContain(">Switch user<");
  });

  it("renders only icon, percent used, and matching bars while keeping metric names accessible", () => {
    const providers = [makeProvider("claudeAgent"), makeProvider("codex")];
    const activities = [
      usageActivity("claude-render", "claudeAgent", "claudeAgent", {
        rate_limits: {
          current_session: { utilization: 2 },
          seven_day: { utilization: 79 },
          seven_day_fable: { utilization: 91 },
        },
      }),
      usageActivity("codex-render", "codex", "codex", {
        rateLimits: {
          secondary: { usedPercent: 38, windowDurationMins: 10_080 },
          credits: { hasCredits: true, unlimited: false, balance: "42" },
        },
      }),
    ];
    const markup = renderToStaticMarkup(
      <ProviderUsageBar
        environmentId={localEnvironmentId}
        providers={providers}
        activities={activities}
        selectedModelSelection={{
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-fable-5",
        }}
      />,
    );

    expect(markup).toContain('aria-label="Provider usage"');
    expect(markup).toContain("shrink-0");
    expect(markup).not.toContain("overflow-x-auto");
    // A phone fits ~390px and four chips wanted ~412, so the fourth meter was
    // sliced off the right edge. The strip is bounded by its row and wraps
    // rather than clipping; a sideways scroller was rejected above, and this
    // keeps that decision.
    expect(markup).toContain("max-w-full");
    expect(markup).toContain("flex-wrap");
    expect(markup).toContain('aria-label="Show Claude usage details; Claude Fable: 91% used"');
    expect(markup).toContain(
      'aria-label="Show Codex account usage details; Codex Weekly: 38% used"',
    );
    // No native `title`: it doubled up with the custom hover popover, showing
    // two tooltips at once. The aria-label above keeps the text accessible.
    expect(markup).not.toContain('title="Claude Fable: 91% used"');
    expect(markup).not.toContain('title="Codex Weekly: 38% used"');
    expect(markup).toContain('data-provider-usage-compact-driver="claudeAgent"');
    expect(markup).toContain('data-provider-usage-compact-driver="codex"');
    expect(markup).not.toContain(">Current session<");
    expect(markup).not.toContain(">Weekly<");
    expect(markup).toContain(">91%<");
    expect(markup).toContain(">38%<");
    expect(markup).not.toContain('role="progressbar"');
    expect(markup).toContain("width:91%");
    expect(markup).toContain("width:38%");
    expect(markup).not.toContain(">Claude<");
    expect(markup).not.toContain(">Codex<");
    expect(markup).not.toContain(">Credits<");
    expect(markup).not.toContain(">79%<");
    expect(markup).not.toContain("% left");
  });

  it("does not force the desktop usage popup open on focus after click-away", () => {
    expect(providerUsageBadgeTriggerOpen(true)).toEqual({ openOnHover: true });
    expect(providerUsageBadgeTriggerOpen(false)).toEqual({ openOnHover: false });
    expect(providerUsageBadgeTriggerOpen(true)).not.toHaveProperty("onFocus");
  });

  it("uses the highest reported compact usage limit and ignores unreported limits", () => {
    const provider = makeProvider("claudeAgent");
    const metric = compactProviderUsageMetric({
      provider,
      state: "available",
      reportedAt: null,
      windows: [
        { key: "current_session", label: "Current session", usedPercent: 74, resetAt: null },
        { key: "seven_day", label: "Weekly", usedPercent: 81, resetAt: null },
        {
          key: "fable",
          label: "Fable",
          usedPercent: null,
          resetAt: null,
          detail: "Not reported",
        },
      ],
    });

    expect(metric).toEqual({
      label: "Weekly",
      window: expect.objectContaining({ key: "seven_day", usedPercent: 81 }),
    });
  });

  it("adds Fable to the current-session and weekly limits only while Fable is selected", () => {
    const provider = makeProvider("claudeAgent");
    const summary = {
      provider,
      state: "available" as const,
      reportedAt: null,
      windows: [
        { key: "current_session", label: "Current session", usedPercent: 74, resetAt: null },
        { key: "seven_day", label: "Weekly", usedPercent: 81, resetAt: null },
        { key: "fable", label: "Fable", usedPercent: 86, resetAt: null },
        { key: "overage", label: "Overage", usedPercent: 100, resetAt: null },
      ],
    };

    expect(compactProviderUsageMetric(summary)).toEqual({
      label: "Weekly",
      window: expect.objectContaining({ key: "seven_day", usedPercent: 81 }),
    });
    expect(
      compactProviderUsageMetric(summary, {
        instanceId: provider.instanceId,
        model: "claude-fable-5",
      }),
    ).toEqual({
      label: "Fable",
      window: expect.objectContaining({ key: "fable", usedPercent: 86 }),
    });
    expect(
      compactProviderUsageMetric(
        {
          ...summary,
          windows: summary.windows.map((window) =>
            window.key === "current_session" ? { ...window, usedPercent: 92 } : window,
          ),
        },
        {
          instanceId: provider.instanceId,
          model: "claude-fable-5",
        },
      ),
    ).toEqual({
      label: "Current session",
      window: expect.objectContaining({ key: "current_session", usedPercent: 92 }),
    });
    expect(
      compactProviderUsageMetric({
        ...summary,
        windows: summary.windows.map((window) =>
          window.key === "seven_day" ? { ...window, usedPercent: 95 } : window,
        ),
      }),
    ).toEqual({
      label: "Weekly",
      window: expect.objectContaining({ key: "seven_day", usedPercent: 95 }),
    });
    expect(
      compactProviderUsageMetric(
        {
          ...summary,
          windows: summary.windows.map((window) =>
            window.key === "seven_day" ? { ...window, usedPercent: 95 } : window,
          ),
        },
        {
          instanceId: provider.instanceId,
          model: "claude-fable-5",
        },
      ),
    ).toEqual({
      label: "Weekly",
      window: expect.objectContaining({ key: "seven_day", usedPercent: 95 }),
    });
    expect(
      compactProviderUsageMetric(summary, {
        instanceId: ProviderInstanceId.make("another-claude-account"),
        model: "claude-fable-5",
      }),
    ).toEqual({
      label: "Weekly",
      window: expect.objectContaining({ key: "seven_day", usedPercent: 81 }),
    });
  });

  it("shows weekly when it exceeds Fable for a Fable-selected Claude session", () => {
    const provider = makeProvider("claudeAgent");
    const metric = compactProviderUsageMetric(
      {
        provider,
        state: "available",
        reportedAt: null,
        windows: [
          { key: "current_session", label: "Current session", usedPercent: 0, resetAt: null },
          { key: "seven_day", label: "Weekly", usedPercent: 98, resetAt: null },
          { key: "fable", label: "Fable", usedPercent: 61, resetAt: null },
        ],
      },
      {
        instanceId: provider.instanceId,
        model: "claude-fable-5",
      },
    );

    expect(metric).toEqual({
      label: "Weekly",
      window: expect.objectContaining({ key: "seven_day", usedPercent: 98 }),
    });
  });
});

describe("usage read before the current account signed in", () => {
  it("is never counted as the current account's", () => {
    const provider: ServerProvider = {
      ...makeProvider("codex", "codex", "new@example.com"),
      accountSince: "2026-07-29T15:00:00.000Z",
      pastAccounts: [
        {
          id: "past-1",
          email: "old@example.com",
          windows: [{ key: "weekly", label: "Weekly", usedPercent: 97, resetAt: null }],
          usageReportedAt: "2026-07-29T14:50:00.000Z",
          lastSignedInAt: "2026-07-29T14:55:00.000Z",
        },
      ],
    };
    const weekly = (usedPercent: number) => ({
      rateLimits: { secondary: { usedPercent, windowDurationMins: 10_080 } },
    });
    const before = usageActivity(
      "before",
      "codex",
      "codex",
      weekly(97),
      "2026-07-29T14:50:00.000Z",
    );
    const after = usageActivity("after", "codex", "codex", weekly(4), "2026-07-29T15:10:00.000Z");
    expect(deriveProviderUsageReports([provider], [before])).toEqual({});
    const [unread] = deriveProviderUsageSummaries([provider], [before], {});
    expect(unread?.windows).toEqual([]);
    const [summary] = deriveProviderUsageSummaries([provider], [before, after], {});
    expect(summary?.windows).toEqual([expect.objectContaining({ key: "weekly", usedPercent: 4 })]);
  });

  it("is never counted as an API key's, nor one API key's as the next one's", () => {
    const { auth: _auth, ...codex } = makeProvider("codex", "codex");
    const signedInAt = (accountSince: string): ServerProvider => ({
      ...codex,
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
      accountSince,
    });
    const weekly = (id: string, usedPercent: number, createdAt: string) =>
      usageActivity(
        id,
        "codex",
        "codex",
        { rateLimits: { secondary: { usedPercent, windowDurationMins: 10_080 } } },
        createdAt,
      );
    const before = weekly("before", 97, "2026-07-29T14:50:00.000Z");
    const during = weekly("during", 60, "2026-07-29T15:10:00.000Z");

    const first = signedInAt("2026-07-29T15:00:00.000Z");
    const [unread] = deriveProviderUsageSummaries([first], [before]);
    expect(unread?.windows).toEqual([]);
    const saved = deriveProviderUsageReports([first], [before, during]);
    const [read] = deriveProviderUsageSummaries([first], [], saved);
    expect(read?.windows).toEqual([expect.objectContaining({ usedPercent: 60 })]);

    const next = signedInAt("2026-07-29T16:00:00.000Z");
    const [replaced] = deriveProviderUsageSummaries([next], [before, during], saved);
    expect(replaced?.windows).toEqual([]);

    // The browser keeps one reading for it, not one for every key ever used.
    const after = weekly("after", 8, "2026-07-29T16:10:00.000Z");
    useProviderUsageStore.setState({ byAccountKey: {} });
    for (const reports of [saved, deriveProviderUsageReports([next], [after])]) {
      Object.values(reports).forEach(useProviderUsageStore.getState().record);
    }
    expect(Object.keys(useProviderUsageStore.getState().byAccountKey)).toEqual([
      providerUsageAccountKey(next),
    ]);
    useProviderUsageStore.setState({ byAccountKey: {} });
  });
});

describe("resolveUsageWindowElapsedPercent", () => {
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
  // A window that started at t=0 and resets five hours later.
  const resetAt = FIVE_HOURS_MS;

  it("reports elapsed time as a share of the window", () => {
    expect(
      resolveUsageWindowElapsedPercent({
        resetAt,
        windowDurationMs: FIVE_HOURS_MS,
        nowMs: FIVE_HOURS_MS / 2,
      }),
    ).toBe(50);
    expect(
      resolveUsageWindowElapsedPercent({
        resetAt,
        windowDurationMs: FIVE_HOURS_MS,
        nowMs: FIVE_HOURS_MS / 4,
      }),
    ).toBe(25);
  });

  it("omits the overlay when the window length is unknown", () => {
    // Claude never reports a length, so an unmapped key must render nothing
    // rather than imply a start time the provider never gave.
    expect(
      resolveUsageWindowElapsedPercent({ resetAt, windowDurationMs: null, nowMs: 1_000 }),
    ).toBeNull();
    expect(
      resolveUsageWindowElapsedPercent({ resetAt, windowDurationMs: undefined, nowMs: 1_000 }),
    ).toBeNull();
    expect(
      resolveUsageWindowElapsedPercent({
        resetAt: null,
        windowDurationMs: FIVE_HOURS_MS,
        nowMs: 1_000,
      }),
    ).toBeNull();
  });

  it("clamps to the track rather than overshooting it", () => {
    // A stale reset time keeps the bar pinned at full instead of running past.
    expect(
      resolveUsageWindowElapsedPercent({
        resetAt,
        windowDurationMs: FIVE_HOURS_MS,
        nowMs: FIVE_HOURS_MS * 10,
      }),
    ).toBe(100);
    // A clock behind the window start reads as not yet begun.
    expect(
      resolveUsageWindowElapsedPercent({
        resetAt,
        windowDurationMs: FIVE_HOURS_MS,
        nowMs: -FIVE_HOURS_MS,
      }),
    ).toBe(0);
  });

  it("rejects a non-positive or non-finite window length", () => {
    for (const windowDurationMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveUsageWindowElapsedPercent({ resetAt, windowDurationMs, nowMs: 1_000 }),
      ).toBeNull();
    }
  });
});

describe("usage-window pace delta", () => {
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

  it("reports positive time until elapsed pace reaches heavier usage", () => {
    const delta = resolveUsageWindowPaceDeltaMs({
      usedPercent: 80,
      resetAt: FIVE_HOURS_MS,
      windowDurationMs: FIVE_HOURS_MS,
      nowMs: 2 * 60 * 60 * 1000,
    });
    expect(delta).toBe(2 * 60 * 60 * 1000);
    expect(formatUsageWindowPaceDelta(delta)).toBe("+2h until time bar reaches usage");
  });

  it("reports negative time after elapsed pace has passed lighter usage", () => {
    const delta = resolveUsageWindowPaceDeltaMs({
      usedPercent: 25,
      resetAt: FIVE_HOURS_MS,
      windowDurationMs: FIVE_HOURS_MS,
      nowMs: 2 * 60 * 60 * 1000,
    });
    expect(delta).toBe(-45 * 60 * 1000);
    expect(formatUsageWindowPaceDelta(delta)).toBe("−45m since time bar passed usage");
  });

  it("uses seconds at the crossover and omits unknown windows", () => {
    expect(formatUsageWindowPaceDelta(0)).toBe("±0s — time and usage bars meet now");
    expect(formatUsageWindowPaceDelta(42_000)).toBe("+42s until time bar reaches usage");
    expect(
      resolveUsageWindowPaceDeltaMs({
        usedPercent: 50,
        resetAt: FIVE_HOURS_MS,
        windowDurationMs: null,
        nowMs: 0,
      }),
    ).toBeNull();
  });

  it("puts the signed pace duration on the hoverable quota line", () => {
    const nowMs = Date.now();
    const markup = renderToStaticMarkup(
      <ProviderUsageDetails
        name="Claude"
        state="available"
        reportedAt="2026-08-03T16:00:00.000Z"
        windows={[
          {
            key: "current_session",
            label: "Current session",
            usedPercent: 80,
            resetAt: nowMs + FIVE_HOURS_MS,
            windowDurationMs: FIVE_HOURS_MS,
          },
        ]}
      />,
    );

    expect(markup).toContain("until time bar reaches usage");
    expect(markup).toContain("aria-valuetext=");
    expect(markup).toContain('data-usage-window-elapsed-marker="dots"');
    expect(markup).toContain("provider-usage-elapsed-dots");
  });
});

describe("titleCaseUsageLabel", () => {
  it("capitalises every word of a provider-reported label", () => {
    expect(titleCaseUsageLabel("nimbus quill")).toBe("Nimbus Quill");
    expect(titleCaseUsageLabel("seven day overage included")).toBe("Seven Day Overage Included");
    expect(titleCaseUsageLabel("  Weekly ")).toBe("Weekly");
  });
});

describe("stale usage windows", () => {
  const window = (key: string, lastSeenAt?: string) => ({
    key,
    label: key,
    usedPercent: 10,
    resetAt: null,
    ...(lastSeenAt ? { lastSeenAt } : {}),
  });

  it("prunes windows the provider stopped reporting a week ago, keeping the current ones", () => {
    const kept = pruneStaleUsageWindows(
      [
        window("weekly", "2026-09-02T00:00:00.000Z"),
        window("nimbus quill", "2026-08-20T00:00:00.000Z"),
      ],
      new Set(["weekly"]),
      "2026-09-03T00:00:00.000Z",
      undefined,
    );
    expect(kept.map((entry) => entry.key)).toEqual(["weekly"]);
  });

  it("falls back to the previous report time for windows persisted before lastSeenAt existed", () => {
    const fresh = pruneStaleUsageWindows(
      [window("fable")],
      new Set(),
      "2026-09-03T00:00:00.000Z",
      "2026-09-01T00:00:00.000Z",
    );
    expect(fresh).toHaveLength(1);
    const stale = pruneStaleUsageWindows(
      [window("fable")],
      new Set(),
      "2026-09-03T00:00:00.000Z",
      "2026-08-01T00:00:00.000Z",
    );
    expect(stale).toHaveLength(0);
  });

  it("stamps merged windows with the report time and drops long-unseen ones on merge", () => {
    const accountKey = "env\u0000claudeAgent:test";
    const first = mergeProviderUsageEntry(
      {},
      {
        accountKey,
        driver: "claudeAgent" as never,
        reportedAt: "2026-08-01T00:00:00.000Z",
        windows: [window("weekly"), window("nimbus quill")],
      },
    );
    expect(
      first[accountKey]?.windows.every((entry) => entry.lastSeenAt === "2026-08-01T00:00:00.000Z"),
    ).toBe(true);
    const later = mergeProviderUsageEntry(first, {
      accountKey,
      driver: "claudeAgent" as never,
      reportedAt: "2026-09-03T00:00:00.000Z",
      windows: [window("weekly")],
    });
    expect(later[accountKey]?.windows.map((entry) => entry.key)).toEqual(["weekly"]);
  });
});

describe("Grok weekly usage", () => {
  const grokWith = (config: Record<string, unknown>) =>
    ({
      ...makeProvider("grok"),
      accountUsage: { config },
      accountUsageReportedAt: "2026-09-18T18:30:00.000Z",
    }) satisfies ServerProvider;
  const period = {
    type: "USAGE_PERIOD_TYPE_WEEKLY",
    start: "2026-09-15T17:24:28+00:00",
    end: "2026-09-22T17:24:28+00:00",
  };
  const windowsFor = (config: Record<string, unknown>) =>
    deriveProviderUsageSummaries(
      [grokWith(config)],
      [],
      {},
      Date.parse("2026-09-18T18:31:00.000Z"),
    )[0]?.windows ?? [];

  // 2026-09-18: xAI stopped sending creditUsagePercent the moment the account
  // could no longer serve a turn, and the bar read a confident "0%" for a
  // provider refusing everything.
  it("reports an omitted percentage as unknown rather than zero", () => {
    const [weekly] = windowsFor({ currentPeriod: period });

    expect(weekly?.usedPercent).toBeNull();
    expect(weekly?.detail).toBe("Not reported");
    expect(weekly?.resetAt).toBe(Date.parse("2026-09-22T17:24:28+00:00"));
  });

  it("still shows a genuine zero and a real percentage", () => {
    expect(windowsFor({ creditUsagePercent: 0, currentPeriod: period })[0]?.usedPercent).toBe(0);
    expect(windowsFor({ creditUsagePercent: 52, currentPeriod: period })[0]?.usedPercent).toBe(52);
  });
});

describe("several Claude logins", () => {
  const login = (instanceId: string, displayName: string): ServerProvider => ({
    ...makeProvider("claudeAgent"),
    instanceId: ProviderInstanceId.make(instanceId),
    displayName,
  });
  const main = login("claudeAgent", "Claude");
  const second = login("claude_account_2", "Claude 2");
  const codex = makeProvider("codex");

  it("keeps one strip slot: the chat's login, else the main one", () => {
    const providers = [main, second, codex];
    expect(
      providersForUsageStrip(providers, { instanceId: second.instanceId, model: "claude-opus" }),
    ).toEqual([second, codex]);
    expect(providersForUsageStrip(providers, null)).toEqual([main, codex]);
    expect(providersForUsageStrip([main, codex], null)).toEqual([main, codex]);
  });

  it("names a second login after itself", () => {
    expect(providerUsageName(main)).toBe("Claude");
    expect(providerUsageName(second)).toBe("Claude 2");
  });

  it("shows each reported limit of a login as its own meter", () => {
    const [summary] = deriveProviderUsageSummaries(
      [
        {
          ...second,
          accountUsageReportedAt: "2026-07-29T15:00:00.000Z",
          accountUsage: {
            rate_limits_available: true,
            rate_limits: { seven_day: { utilization: 34, resets_at: "2026-08-03T00:00:00Z" } },
          },
        },
      ],
      [],
      {},
      Date.parse("2026-07-29T15:01:00.000Z"),
    );
    const html = renderToStaticMarkup(<ProviderUsageAccountMeters summary={summary!} />);
    expect(html).toContain("Weekly");
    expect(html).toContain("34%");
    // No Fable reading, so no Fable meter.
    expect(html).not.toContain("Fable");
  });
});
