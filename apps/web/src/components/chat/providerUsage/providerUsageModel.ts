import { openCodeUsageWindows } from "@t3tools/client-runtime/state/opencode-usage";
import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationThreadActivity,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderUsageResetOutcome,
  ServerProvider,
} from "@t3tools/contracts";
import { antigravityUsageModelFamily } from "@t3tools/shared/model";
import {
  accountUsageWindowsForDriver,
  asRecord,
  claudeReportListsAccountWindows,
  epochMilliseconds,
  finiteNumber,
  isRetiredCodexFiveHourWindow,
  museUsageWindows,
} from "@t3tools/shared/providerUsageWindows";
import { providerNeedsAccountRepair } from "../providerAccountActions";
import {
  activeResetCredits,
  mergeProviderUsageEntry,
  PROVIDER_USAGE_STALE_AFTER_MS,
  providerUsageAccountKey,
  type PersistedProviderUsageEntry,
  type PersistedProviderUsageResetCredit,
  type PersistedProviderUsageResetCredits,
  type PersistedProviderUsageWindow,
} from "../../../providerUsageStore";

export type ProviderUsageWindow = PersistedProviderUsageWindow;

export { museUsageWindows };

export type ProviderUsagePlacement = "draft-pane-top" | "active-footer";

export function resolveProviderUsagePlacement(isDraftHeroState: boolean): ProviderUsagePlacement {
  return isDraftHeroState ? "draft-pane-top" : "active-footer";
}

export function providerUsageDetailsSide(isDraftHeroState: boolean): "top" | "bottom" {
  // In the New Thread view, the usage badge sits at the top of the main pane.
  // Opening downward keeps the shared details popup inside the viewport.
  return isDraftHeroState ? "bottom" : "top";
}

/**
 * Providers name their windows inconsistently ("weekly", "nimbus quill",
 * "seven day overage included"); show every word capitalised so the list
 * reads as one voice.
 */
export function titleCaseUsageLabel(label: string): string {
  return label
    .trim()
    .split(/\s+/)
    .map((word) => (word.length === 0 ? word : word.charAt(0).toLocaleUpperCase() + word.slice(1)))
    .join(" ");
}

export interface ProviderUsageSummary {
  provider: ServerProvider;
  accountKey?: string | null;
  state: "available" | "stale" | "unavailable" | "unsupported";
  windows: ProviderUsageWindow[];
  reportedAt: string | null;
  resetCredits?: ProviderUsageResetCredits | null;
  message?: string;
}

/**
 * Which account a usage reading belongs to.
 *
 * The popout answers "how much is left" but never said *whose* quota that
 * was, which is the first question with more than one account configured --
 * and the card already offers "Switch user" right beside the number.
 */
export interface ProviderUsageAccount {
  readonly email: string | null;
  /** A distinct display label, when the provider reports one that is not the email. */
  readonly label: string | null;
  /** Non-sensitive credential kind ("Google account", "DeepSeek API key"). */
  readonly type: string | null;
}

/**
 * Only an authenticated provider has an account to name. An unauthenticated or
 * unknown one gets nothing rather than a blurred placeholder over an empty
 * string, which reads as hidden information that does not exist.
 */
export function providerUsageAccount(provider: ServerProvider): ProviderUsageAccount | null {
  if (provider.auth.status !== "authenticated") return null;
  const email = provider.auth.email?.trim() || null;
  const rawLabel = provider.auth.label?.trim() || null;
  // Mirrors the settings card: a label identical to the email is not a second
  // fact, it is the same one twice.
  const label = rawLabel && rawLabel !== email ? rawLabel : null;
  const type = provider.auth.type?.trim() || null;
  if (!email && !label && !type) return null;
  return { email, label, type };
}

export type ProviderUsageResetCredit = PersistedProviderUsageResetCredit;
export type ProviderUsageResetCredits = PersistedProviderUsageResetCredits;

export interface ProviderUsageExternalLink {
  href: string;
  label: string;
}

export function providerUsageExternalLink(
  driver: ProviderDriverKind,
): ProviderUsageExternalLink | null {
  if (driver === "deepcode")
    return {
      href: "https://platform.deepseek.com/usage",
      label: "View DeepSeek balance and usage",
    };
  // Muse serves no billed amount anywhere the CLI can reach: `/status` shows
  // only the billing mode ("Pay-as-you-go"), `/upgrade` the subscription
  // state, `/usage` and `/cost` the session's own estimate. The running charge
  // lives in Meta's Account Center, so that is where the card points.
  if (driver === "muse")
    return {
      href: "https://accountscenter.meta.com/muse_code/",
      label: "View Muse billing in Meta Account Center",
    };
  // Kimi's quota lives behind the CLI's OAuth session, with no account page
  // the CLI links to; its own docs page explains the plan limits it reports.
  if (driver === "kimi")
    return {
      href: "https://www.kimi.com/code/docs/en/kimi-code/membership.html",
      label: "View Kimi Code plans and limits",
    };
  if (driver !== "grok") return null;
  return {
    href: "https://grok.com/automations?_s=usage",
    label: "View Grok usage and resets",
  };
}

const SUPPORTED_USAGE_DRIVERS = new Set([
  "codex",
  "claudeAgent",
  "grok",
  "antigravity",
  "deepcode",
  "muse",
  "opencode",
  "kimi",
]);

/**
 * Drivers whose usage figure belongs to ONE provider session (a thread), not
 * the account. Muse reports the spend of the session it is running for; the
 * server keeps the last report of every Muse session in the same per-provider
 * slot, so read across threads it is whichever session spoke last. Such a
 * figure is taken only from the current thread's own activities, never from
 * the shared provider slot or the persisted (cross-thread) store.
 */
const SESSION_SCOPED_USAGE_DRIVERS: ReadonlySet<string> = new Set(["muse", "opencode"]);

export function isSessionScopedUsageDriver(driver: string): boolean {
  return SESSION_SCOPED_USAGE_DRIVERS.has(driver);
}

function usageResetCredits(raw: unknown): ProviderUsageResetCredits | null {
  const envelope = asRecord(raw);
  const summary = asRecord(envelope?.rateLimitResetCredits);
  const availableCount = finiteNumber(summary?.availableCount);
  if (!summary || availableCount === null || availableCount <= 0) return null;

  const credits = Array.isArray(summary.credits)
    ? summary.credits.flatMap((rawCredit): ProviderUsageResetCredit[] => {
        const credit = asRecord(rawCredit);
        if (!credit || credit.status !== "available" || typeof credit.id !== "string") return [];
        const title = typeof credit.title === "string" ? credit.title.trim() : "";
        const description =
          typeof credit.description === "string" && credit.description.trim()
            ? credit.description.trim()
            : null;
        return [
          {
            id: credit.id,
            title: title || "Full reset",
            description,
            expiresAt: epochMilliseconds(credit.expiresAt),
          },
        ];
      })
    : [];

  // The backend may report only the count, or cap the detail rows. Codex's
  // consume RPC intentionally accepts no credit id and selects the next one.
  if (credits.length === 0) {
    credits.push({
      id: null,
      title: availableCount === 1 ? "Full reset" : `${availableCount} full resets`,
      description: null,
      expiresAt: null,
    });
  }

  return {
    availableCount: Math.floor(availableCount),
    credits,
  };
}

/**
 * How far through its window a quota is, by wall clock rather than consumption.
 *
 * Paired with `usedPercent` this is the pace read: usage ahead of elapsed time
 * means the quota is burning faster than it refills. Returns null when the
 * window length is unknown, which callers render as no overlay at all.
 */
export function resolveUsageWindowElapsedPercent({
  resetAt,
  windowDurationMs,
  nowMs,
}: {
  readonly resetAt: number | null | undefined;
  readonly windowDurationMs: number | null | undefined;
  readonly nowMs: number;
}): number | null {
  if (resetAt === null || resetAt === undefined) return null;
  if (windowDurationMs === null || windowDurationMs === undefined) return null;
  if (!Number.isFinite(resetAt) || !Number.isFinite(windowDurationMs)) return null;
  if (!Number.isFinite(nowMs) || windowDurationMs <= 0) return null;
  const elapsed = nowMs - (resetAt - windowDurationMs);
  // A stale reset time (or a clock skewed past it) must not overshoot the track.
  if (elapsed <= 0) return 0;
  if (elapsed >= windowDurationMs) return 100;
  return (elapsed / windowDurationMs) * 100;
}

/**
 * Signed wall-clock distance between the elapsed-time overlay and the current
 * usage fill. Positive means the overlay has not reached usage yet; negative
 * means it passed that point already.
 */
export function resolveUsageWindowPaceDeltaMs({
  usedPercent,
  resetAt,
  windowDurationMs,
  nowMs,
}: {
  readonly usedPercent: number | null | undefined;
  readonly resetAt: number | null | undefined;
  readonly windowDurationMs: number | null | undefined;
  readonly nowMs: number;
}): number | null {
  if (usedPercent === null || usedPercent === undefined) return null;
  if (resetAt === null || resetAt === undefined) return null;
  if (windowDurationMs === null || windowDurationMs === undefined) return null;
  if (
    !Number.isFinite(usedPercent) ||
    !Number.isFinite(resetAt) ||
    !Number.isFinite(windowDurationMs) ||
    !Number.isFinite(nowMs) ||
    windowDurationMs <= 0
  ) {
    return null;
  }

  const boundedUsedPercent = Math.max(0, Math.min(100, usedPercent));
  const windowStartAt = resetAt - windowDurationMs;
  const usagePositionAt = windowStartAt + (boundedUsedPercent / 100) * windowDurationMs;
  return usagePositionAt - nowMs;
}

export function formatUsageWindowPaceDelta(deltaMs: number | null): string | null {
  if (deltaMs === null || !Number.isFinite(deltaMs)) return null;

  const absoluteSeconds = Math.round(Math.abs(deltaMs) / 1_000);
  if (absoluteSeconds === 0) {
    return "±0s — time and usage bars meet now";
  }

  const sign = deltaMs > 0 ? "+" : "−";
  let duration: string;
  if (absoluteSeconds < 60) {
    duration = `${absoluteSeconds}s`;
  } else {
    const absoluteMinutes = Math.round(absoluteSeconds / 60);
    if (absoluteMinutes < 60) {
      duration = `${absoluteMinutes}m`;
    } else {
      const hours = Math.floor(absoluteMinutes / 60);
      const minutes = absoluteMinutes % 60;
      duration = `${hours}h${minutes === 0 ? "" : ` ${minutes}m`}`;
    }
  }

  return deltaMs > 0
    ? `${sign}${duration} until time bar reaches usage`
    : `${sign}${duration} since time bar passed usage`;
}

function usageWindowsForDriver(
  driver: ProviderDriverKind,
  raw: unknown,
  reportedAt: string,
): ProviderUsageWindow[] {
  if (driver === "opencode") return openCodeUsageWindows(raw);
  return accountUsageWindowsForDriver(driver, raw, reportedAt);
}

export function deriveProviderUsageSummaries(
  providers: ReadonlyArray<ServerProvider>,
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  persistedByAccountKey: Readonly<Record<string, PersistedProviderUsageEntry>> = {},
  now = Date.now(),
  environmentId?: EnvironmentId,
): ProviderUsageSummary[] {
  const enabledProviders = providers.filter((provider) => provider.enabled);
  const reportsByAccountKey = deriveProviderUsageReports(
    enabledProviders,
    activities,
    environmentId,
  );

  return enabledProviders.map((provider) => {
    const accountKey = providerUsageAccountKey(provider, environmentId);
    const currentReport = accountKey === null ? undefined : reportsByAccountKey[accountKey];
    const effectiveReports = isSessionScopedUsageDriver(provider.driver)
      ? currentReport === undefined || accountKey === null
        ? {}
        : { [accountKey]: currentReport }
      : currentReport === undefined
        ? persistedByAccountKey
        : mergeProviderUsageEntry(persistedByAccountKey, currentReport);
    const report = accountKey === null ? undefined : effectiveReports[accountKey];
    const windows = [...(report?.windows ?? [])].filter(
      (window) => provider.driver !== "codex" || !isRetiredCodexFiveHourWindow(window),
    );
    const supported = SUPPORTED_USAGE_DRIVERS.has(provider.driver);
    // Age decides staleness; a failed refresh only explains it. Marking the
    // reading stale the moment one refresh failed painted "Stale" on a number
    // thirty seconds old after a single slow round trip -- the exact label
    // the freshness work set out to remove. The failure still reaches the
    // card through `message`.
    const stale =
      provider.driver !== "opencode" &&
      report !== undefined &&
      now - Date.parse(report.reportedAt) > PROVIDER_USAGE_STALE_AFTER_MS;
    const resetCredits = activeResetCredits(report?.resetCredits, now);
    return {
      provider,
      accountKey,
      // A reading wins over the probe's verdict. `unsupported` means the
      // probe cannot ASK for usage; Muse's probe cannot, yet its runtime still
      // reports spend, and a card carrying a real figure under an
      // "Unsupported" badge would be arguing with itself.
      state:
        windows.length > 0 || resetCredits !== null
          ? stale
            ? "stale"
            : "available"
          : provider.driver !== "opencode" && provider.accountUsageStatus?.state === "unsupported"
            ? "unsupported"
            : supported
              ? "unavailable"
              : "unsupported",
      windows,
      ...(provider.driver === "opencode"
        ? {
            message:
              "OpenCode reports a session cost estimate when connected to a thread. Check your model provider for account credit and limits.",
          }
        : provider.accountUsageStatus?.message
          ? { message: provider.accountUsageStatus.message }
          : {}),
      reportedAt: report?.reportedAt ?? null,
      resetCredits,
    };
  });
}

export function deriveProviderUsageReports(
  providers: ReadonlyArray<ServerProvider>,
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  environmentId?: EnvironmentId,
): Readonly<Record<string, PersistedProviderUsageEntry>> {
  const enabledProviders = providers.filter((provider) => provider.enabled);
  let reports: Readonly<Record<string, PersistedProviderUsageEntry>> = {};
  const record = (provider: ServerProvider, raw: unknown, reportedAt: string) => {
    const accountKey = providerUsageAccountKey(provider, environmentId);
    if (accountKey === null) return;
    const windows = usageWindowsForDriver(provider.driver, raw, reportedAt);
    // Codex always answers about its resets. Claude's bank rides only on the
    // health check's usage, so its live rate-limit events say nothing either
    // way. `null` is the provider answering "none" and must be sent through;
    // omitting the key keeps "no reset data in this report" distinct from
    // "there are no resets", which is what the merge keys its hysteresis on.
    const reportsResets =
      provider.driver === "codex" ||
      (provider.driver === "claudeAgent" && asRecord(raw)?.rateLimitResetCredits !== undefined);
    const resetCredits = reportsResets ? usageResetCredits(raw) : null;
    if (windows.length === 0 && resetCredits === null) return;
    reports = mergeProviderUsageEntry(reports, {
      accountKey,
      driver: provider.driver,
      windows,
      reportedAt,
      ...(reportsResets ? { resetCredits } : {}),
      ...(provider.driver === "claudeAgent" && claudeReportListsAccountWindows(raw, windows)
        ? { accountWindowsListedAt: reportedAt }
        : {}),
    });
  };

  for (const provider of enabledProviders) {
    if (isSessionScopedUsageDriver(provider.driver)) continue;
    if (provider.accountUsage !== undefined && provider.accountUsageReportedAt !== undefined) {
      record(provider, provider.accountUsage, provider.accountUsageReportedAt);
    }
  }

  const sortedActivities = activities
    .filter((activity) => activity.kind === "provider.usage.updated")
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));

  for (const activity of sortedActivities) {
    const payload = asRecord(activity.payload);
    if (!payload) continue;
    const rawDriver = payload?.provider;
    if (typeof rawDriver !== "string") continue;
    const explicitInstanceId =
      typeof payload.providerInstanceId === "string"
        ? (payload.providerInstanceId as ProviderInstanceId)
        : null;
    const matchingDriverProviders = enabledProviders.filter(
      (candidate) => candidate.driver === rawDriver,
    );
    const provider = explicitInstanceId
      ? matchingDriverProviders.find((candidate) => candidate.instanceId === explicitInstanceId)
      : matchingDriverProviders.length === 1
        ? matchingDriverProviders[0]
        : undefined;
    if (!provider) continue;
    // Read under the login before this one: it is that account's usage.
    if (provider.accountSince && activity.createdAt < provider.accountSince) continue;
    record(provider, payload.rateLimits, activity.createdAt);
  }

  return reports;
}

export function formatRemaining(resetAt: number | null, nowMs: number): string | null {
  if (resetAt === null) return null;
  const remainingMs = resetAt - nowMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h left`;
  if (hours > 0) return `${hours}h ${minutes}m left`;
  return `${minutes}m left`;
}

export function formatReset(resetAt: number | null): string | null {
  if (resetAt === null) return null;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(resetAt));
}

export function usageResetOutcomeResult(outcome: ProviderUsageResetOutcome): {
  readonly status: "success" | "error";
  readonly message: string;
} {
  switch (outcome) {
    case "reset":
      return { status: "success", message: "Usage limits reset successfully." };
    case "nothingToReset":
      return {
        status: "success",
        message: "Your usage is already available, so the reset was not spent.",
      };
    case "noCredit":
      return { status: "error", message: "No usage reset is currently available." };
    case "alreadyRedeemed":
      return { status: "error", message: "That usage reset was already redeemed." };
  }
}

export function formatReportedAt(reportedAt: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(reportedAt));
}

export type UsageThreshold = "neutral" | "warning" | "critical";

export function usageThreshold(usedPercent: number): UsageThreshold {
  if (usedPercent >= 75) return "critical";
  if (usedPercent >= 50) return "warning";
  return "neutral";
}

export function usageProgressClass(usedPercent: number): string {
  switch (usageThreshold(usedPercent)) {
    case "critical":
      return "bg-red-600 dark:bg-red-400";
    case "warning":
      return "bg-amber-500 dark:bg-amber-400";
    case "neutral":
      return "bg-gold-500";
  }
}

export function usageValueClass(usedPercent: number): string {
  switch (usageThreshold(usedPercent)) {
    case "critical":
      return "text-red-700 dark:text-red-300";
    case "warning":
      return "text-amber-700 dark:text-amber-300";
    case "neutral":
      return "text-foreground/80";
  }
}

export function usageDetail(window: ProviderUsageWindow): string {
  return window.usedPercent === null
    ? (window.detail ?? "Available")
    : `${Math.round(window.usedPercent)}% used`;
}

export interface CompactProviderUsageMetric {
  label: string;
  window: ProviderUsageWindow | null;
}

function maxReportedUsageWindow(
  left: ProviderUsageWindow | null,
  right: ProviderUsageWindow | null,
): ProviderUsageWindow | null {
  if (left === null || left.usedPercent === null) {
    return right === null || right.usedPercent === null ? null : right;
  }
  if (right === null || right.usedPercent === null) return left;
  return right.usedPercent > left.usedPercent ? right : left;
}

export function compactProviderUsageMetric(
  summary: ProviderUsageSummary,
  selectedModelSelection: ModelSelection | null = null,
): CompactProviderUsageMetric | null {
  if (summary.provider.driver === "opencode") {
    return {
      label: "Cost",
      window: summary.windows.find((window) => window.key === "session-cost") ?? null,
    };
  }
  if (summary.provider.driver === "deepcode") {
    const billing = summary.windows.find((window) => window.key === "billing");
    const balance =
      summary.windows.find((window) => window.key === "balance-USD") ??
      summary.windows.find((window) => window.key.startsWith("balance-"));
    return {
      label: "Credit",
      window: balance ?? billing ?? null,
    };
  }
  // Muse has no account quota to report: neither `muse --help` nor the MSP
  // schema the binary exports carries a credit, balance or limit call, because
  // Meta serves those to its dashboard. That is a reason to SAY so in the row
  // rather than to leave the provider out of it -- a chip that is simply
  // absent reads as a provider that is not working, which is how a signed-in
  // Muse account looked next to four providers that each showed a number. The
  // badge renders a window-less metric as "not reported", and its popover is
  // where the account card explains where the credits actually live.
  // Muse has no account usage anywhere the CLI or MSP can reach; its card says
  // where the credits live. Tokens and context are the context-window
  // component's business, not this strip's, so nothing is invented here: a
  // signed-in Muse shows a chip with no number rather than no chip at all.
  if (summary.provider.driver === "muse") {
    if (
      summary.provider.auth.status !== "authenticated" &&
      !providerNeedsAccountRepair(summary.provider)
    ) {
      return null;
    }
    const spend = summary.windows.find((window) => window.key === "session-spend");
    return spend ? { label: "Spend", window: spend } : { label: "usage", window: null };
  }
  if (
    summary.provider.driver !== "claudeAgent" &&
    summary.provider.driver !== "codex" &&
    summary.provider.driver !== "grok" &&
    summary.provider.driver !== "antigravity" &&
    summary.provider.driver !== "kimi"
  ) {
    return null;
  }

  if (summary.provider.driver === "antigravity") {
    // Gemini is the default chip. Other pools apply only when this instance's
    // selected model uses them; missing readings must not borrow another pool.
    const family =
      (selectedModelSelection?.instanceId === summary.provider.instanceId
        ? antigravityUsageModelFamily(selectedModelSelection.model)
        : null) ?? "gemini";
    // A family has a weekly window (keyed by the family alone) and others keyed
    // `<family>:<limit>`, such as `gemini:five-hour`. The chip shows whichever
    // is closest to running out, named by the family.
    const pool = summary.windows.filter(
      (window) => window.key === family || window.key.startsWith(`${family}:`),
    );
    const highestReportedWindow = pool.reduce<ProviderUsageWindow | null>(
      (highest, candidate) => maxReportedUsageWindow(highest, candidate),
      null,
    );
    return {
      label: family === "gemini" ? "Gemini" : "Claude and GPT",
      window: highestReportedWindow,
    };
  }

  if (summary.provider.driver === "claudeAgent") {
    const popupWindows = claudePopupWindows(summary.windows);
    const currentSession = popupWindows.find((window) => window.key === "current_session");
    const weekly = popupWindows.find((window) => window.key === "seven_day");
    const fable = popupWindows.find((window) => window.key === "fable");
    const fableSelected =
      selectedModelSelection?.instanceId === summary.provider.instanceId &&
      isClaudeFableModel(selectedModelSelection.model);
    // Account-wide limits apply to every Claude model, whichever Claude reports. Fable
    // adds a model-scoped limit; it never replaces the account-wide weekly
    // limit. Show whichever applicable quota is closest to exhaustion.
    const highestAccountWindow = maxReportedUsageWindow(currentSession ?? null, weekly ?? null);
    const highestClaudeWindow = fableSelected
      ? maxReportedUsageWindow(highestAccountWindow, fable ?? null)
      : highestAccountWindow;
    return {
      label: highestClaudeWindow?.label ?? "Weekly",
      window: highestClaudeWindow,
    };
  }

  const highestReportedWindow = summary.windows.reduce<ProviderUsageWindow | null>(
    (highest, candidate) => maxReportedUsageWindow(highest, candidate),
    null,
  );
  if (highestReportedWindow) {
    return {
      label: highestReportedWindow.label,
      window: highestReportedWindow,
    };
  }

  const weekly =
    summary.windows.find((window) => window.label.trim().toLowerCase() === "weekly") ?? null;
  return {
    label: "Weekly",
    window: weekly,
  };
}

/** Exported so the voice orchestrator names a provider the same way this does. */
export function providerUsageName(provider: ServerProvider): string {
  // A second login is named after itself ("Claude 2"); the main one stays "Claude".
  if (provider.driver === "claudeAgent") {
    return provider.instanceId === "claudeAgent"
      ? "Claude"
      : provider.displayName?.trim() || "Claude";
  }
  if (provider.driver === "antigravity") {
    return provider.badgeLabel?.trim() || "AGY";
  }
  return provider.displayName?.trim() || String(provider.driver);
}

/**
 * Claude meters the Fable family (`claude-fable-5`, `claude-fable-5-1`, and a
 * hand-typed custom id such as `fable-5.1`) against its own quota window.
 */
export function isClaudeFableModel(model: string): boolean {
  return model.trim().toLowerCase().includes("fable");
}

export function claudePopupWindows(
  windows: ReadonlyArray<ProviderUsageWindow>,
): ProviderUsageWindow[] {
  const currentSession = windows.find((window) => window.key === "current_session");
  const weekly = windows.find(
    (window) => window.key === "seven_day" || window.label.trim().toLowerCase() === "weekly",
  );
  const fable = windows.find(
    (window) => window.key === "fable" || window.label.trim().toLowerCase() === "fable",
  );
  return [
    // Only a limit Claude reports gets a row. The short session limit came and
    // went without notice, so its absence is an answer, not a missing value.
    ...(currentSession ? [currentSession] : []),
    weekly ?? {
      key: "seven_day",
      label: "Weekly",
      usedPercent: null,
      resetAt: null,
      detail: "Not reported",
    },
    fable ?? {
      key: "fable",
      label: "Fable",
      usedPercent: null,
      resetAt: null,
      detail: "Not reported",
    },
  ];
}

/**
 * Desktop may open the usage popup on hover. It must not open on focus:
 * dismissing it returns focus to the chip, which would immediately reopen
 * the popup until the chip is clicked again. Coarse pointers stay tap-to-toggle.
 */
export function providerUsageBadgeTriggerOpen(hoverCapable: boolean): {
  readonly openOnHover: boolean;
} {
  return { openOnHover: hoverCapable };
}

/** The limits an account's meters draw: those with a reading. */
export function accountMeterWindows(
  summary: ProviderUsageSummary,
): Array<ProviderUsageWindow & { readonly usedPercent: number }> {
  return (
    summary.provider.driver === "claudeAgent"
      ? claudePopupWindows(summary.windows)
      : summary.windows
  ).filter(
    (window): window is ProviderUsageWindow & { readonly usedPercent: number } =>
      window.usedPercent !== null,
  );
}

/**
 * Several Claude logins share one strip slot: the chat's own account. The
 * others' readings live in the account switcher, where they can be compared.
 */
export function providersForUsageStrip(
  providers: ReadonlyArray<ServerProvider>,
  selectedModelSelection: ModelSelection | null,
): ReadonlyArray<ServerProvider> {
  const claude = providers.filter(
    (provider) => provider.enabled && provider.driver === "claudeAgent",
  );
  if (claude.length <= 1) return providers;
  const kept =
    claude.find((provider) => provider.instanceId === selectedModelSelection?.instanceId) ??
    claude.find((provider) => provider.instanceId === "claudeAgent") ??
    claude[0];
  return providers.filter((provider) => provider.driver !== "claudeAgent" || provider === kept);
}
