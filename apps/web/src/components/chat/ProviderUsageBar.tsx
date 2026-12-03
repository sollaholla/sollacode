import {
  accountUsageWindowsForDriver,
  asRecord,
  claudeReportListsAccountWindows,
  epochMilliseconds,
  finiteNumber,
  isRetiredCodexFiveHourWindow,
  MINUTE_MS,
  museUsageWindows,
} from "@t3tools/shared/providerUsageWindows";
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
import { ChevronLeftIcon, ExternalLinkIcon, RefreshCwIcon, UserRoundIcon } from "lucide-react";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { randomUUID } from "../../lib/utils";
import {
  activeResetCredits,
  mergeProviderUsageEntry,
  providerUsageAccountKey,
  PROVIDER_USAGE_STALE_AFTER_MS,
  type PersistedProviderUsageEntry,
  type PersistedProviderUsageResetCredit,
  type PersistedProviderUsageResetCredits,
  type PersistedProviderUsageWindow,
  useProviderUsageStore,
} from "../../providerUsageStore";
import { isProviderUsageRefreshEligible } from "../settings/providerUsageRefresh";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export type ProviderUsageWindow = PersistedProviderUsageWindow;

export { museUsageWindows };

export type ProviderUsagePlacement = "draft-pane-top" | "active-footer";

export function resolveProviderUsagePlacement(isDraftHeroState: boolean): ProviderUsagePlacement {
  return isDraftHeroState ? "draft-pane-top" : "active-footer";
}

export function ProviderUsagePlacementRow(props: {
  readonly placement: ProviderUsagePlacement;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  if (props.placement === "draft-pane-top") {
    return (
      <div
        data-chat-draft-provider-usage="true"
        className={`pointer-events-none relative z-10 flex shrink-0 justify-center px-2 pt-3 sm:pt-4${
          props.className ? ` ${props.className}` : ""
        }`}
      >
        {props.children}
      </div>
    );
  }

  return (
    <div
      data-chat-footer-provider-usage="true"
      className="pointer-events-none relative z-20 flex justify-center px-2 pb-1"
    >
      {props.children}
    </div>
  );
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

/**
 * Re-render on a slow cadence so the elapsed overlay keeps advancing while the
 * app sits idle. Windows run hours to days, so a minute is already far finer
 * than the bar can show and costs a single render.
 */
function useMinuteTick(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, []);
  return nowMs;
}

/**
 * The animated dotted marker showing how much of the quota window has elapsed.
 *
 * It shares the usage track so their endpoints remain directly comparable,
 * while the moving dot pattern stays visually distinct from the solid usage
 * fill. CSS disables the movement when reduced motion is requested.
 */
function UsageWindowElapsedOverlay({ elapsedPercent }: { elapsedPercent: number }) {
  return (
    <span
      aria-hidden="true"
      data-usage-window-elapsed-marker="dots"
      className="provider-usage-elapsed-dots pointer-events-none absolute inset-y-0 left-0 rounded-full"
      style={{ width: `${elapsedPercent}%` }}
    />
  );
}

function UsageWindowProgressLine({
  name,
  window,
  elapsedPercent,
  paceDelta,
  paceDescription,
}: {
  readonly name: string;
  readonly window: ProviderUsageWindow & { readonly usedPercent: number };
  readonly elapsedPercent: number | null;
  readonly paceDelta: string | null;
  readonly paceDescription: string | null;
}) {
  const line = (
    <span
      role="progressbar"
      aria-label={`${name} ${window.label} used`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(window.usedPercent)}
      {...(paceDescription === null
        ? {}
        : // aria-valuetext only — a native `title` here doubles up with the
          // custom Tooltip below and both render at once.
          { "aria-valuetext": paceDescription })}
      className="relative block h-1.5 overflow-hidden rounded-full bg-foreground/8"
    >
      <span
        className={`block h-full rounded-full ${usageProgressClass(window.usedPercent)}`}
        style={{ width: `${window.usedPercent}%` }}
      />
      {elapsedPercent === null ? null : (
        <UsageWindowElapsedOverlay elapsedPercent={elapsedPercent} />
      )}
    </span>
  );

  if (paceDelta === null) return line;

  return (
    <Tooltip>
      <TooltipTrigger render={line} />
      <TooltipPopup side="top" sideOffset={6}>
        {paceDelta}
      </TooltipPopup>
    </Tooltip>
  );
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
    record(provider, payload.rateLimits, activity.createdAt);
  }

  return reports;
}

const USAGE_CARD_ACTION_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--line)] bg-surface-row px-2.5 font-medium text-[11px] text-foreground/80 transition-[background-color,border-color,color] duration-150 hover:border-gold-500/50 hover:bg-gold-500/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-500/40 disabled:cursor-wait disabled:opacity-60";

function formatRemaining(resetAt: number | null, nowMs: number): string | null {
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

function formatReset(resetAt: number | null): string | null {
  if (resetAt === null) return null;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(resetAt));
}

function usageResetOutcomeResult(outcome: ProviderUsageResetOutcome): {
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

function formatReportedAt(reportedAt: string): string {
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

function usageProgressClass(usedPercent: number): string {
  switch (usageThreshold(usedPercent)) {
    case "critical":
      return "bg-red-600 dark:bg-red-400";
    case "warning":
      return "bg-amber-500 dark:bg-amber-400";
    case "neutral":
      return "bg-gold-500";
  }
}

function usageValueClass(usedPercent: number): string {
  switch (usageThreshold(usedPercent)) {
    case "critical":
      return "text-red-700 dark:text-red-300";
    case "warning":
      return "text-amber-700 dark:text-amber-300";
    case "neutral":
      return "text-foreground/80";
  }
}

function usageDetail(window: ProviderUsageWindow): string {
  return window.usedPercent === null
    ? (window.detail ?? "Available")
    : `${Math.round(window.usedPercent)}% used`;
}

interface CompactProviderUsageMetric {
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
    if (summary.provider.auth.status !== "authenticated") return null;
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

export function ProviderUsageDetails({
  name,
  state,
  windows,
  reportedAt,
  onRefresh,
  isRefreshing = false,
  refreshError = null,
  onSwitchUser,
  switchAccountLabel = "Switch user",
  resetCredits = null,
  onUseReset,
  onDismissResetCredit,
  externalUsageLink = null,
  creditsOnly = false,
  account = null,
  message,
  scope = "account",
}: Pick<ProviderUsageSummary, "state" | "windows" | "reportedAt" | "message"> & {
  name: string;
  scope?: "account" | "session";
  /** Whose quota this is. Blurred until the reader asks for it. */
  account?: ProviderUsageAccount | null;
  /** Skip the header and window bars; render only reset credits and the external link. */
  creditsOnly?: boolean;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  refreshError?: string | null;
  onSwitchUser?: () => void;
  switchAccountLabel?: string;
  resetCredits?: ProviderUsageResetCredits | null;
  externalUsageLink?: ProviderUsageExternalLink | null;
  onUseReset?: (
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  onDismissResetCredit?: (credit: ProviderUsageResetCredit) => void;
}) {
  const nowMs = useMinuteTick();
  const [pendingResetAttempt, setPendingResetAttempt] = useState<{
    readonly credit: ProviderUsageResetCredit;
    readonly idempotencyKey: string;
  } | null>(null);
  const [resetRequestState, setResetRequestState] = useState<
    | { readonly status: "idle"; readonly message: null }
    | { readonly status: "loading"; readonly message: null }
    | { readonly status: "success" | "error"; readonly message: string }
  >({ status: "idle", message: null });
  const confirmUsageReset = () => {
    if (!onUseReset || !pendingResetAttempt || resetRequestState.status === "loading") return;
    setResetRequestState({ status: "loading", message: null });
    void onUseReset(
      pendingResetAttempt.credit.id ?? undefined,
      pendingResetAttempt.idempotencyKey,
    ).then(
      (outcome) => {
        onDismissResetCredit?.(pendingResetAttempt.credit);
        setResetRequestState(usageResetOutcomeResult(outcome));
        setPendingResetAttempt(null);
      },
      () => {
        setResetRequestState({
          status: "error",
          message: "Usage reset was not confirmed. Retry to safely check the same request.",
        });
      },
    );
  };
  const hasUsage = windows.length > 0;
  const visibleState = isRefreshing ? "loading" : state;
  // Deliberately read `state`, not `visibleState`: a refresh must not add,
  // remove or relabel this badge. Every one of those reflows the header and
  // shoves the numbers underneath it around, which is the whole reason the
  // refresh lives in a corner instead of over the figures it is updating.
  const statusLabel =
    state === "stale"
      ? "Stale"
      : state === "unavailable"
        ? "Unavailable"
        : state === "unsupported"
          ? "Unsupported"
          : null;
  return (
    <div
      // Fills whichever container it is placed in rather than carrying its own
      // fixed width. The popover wrapper is `w-80`, so a `w-72` here left 32px
      // of dead space down the right-hand side on top of the viewport padding,
      // making the card look badly misaligned. In settings it was likewise
      // narrower than the section holding it.
      className="w-full"
      data-provider-usage-state={visibleState}
      aria-busy={isRefreshing || undefined}
    >
      {creditsOnly ? null : (
        <>
          <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <h3 className="shrink-0 whitespace-nowrap font-semibold text-[13px] text-foreground leading-tight tracking-[-0.01em]">
              {name} usage
            </h3>
            <div className="flex shrink-0 items-center gap-1.5">
              {statusLabel ? (
                <span
                  className={`inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full px-2 font-medium text-[11px] ${
                    state === "stale"
                      ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                      : "bg-foreground/6 text-muted-foreground"
                  }`}
                >
                  {statusLabel}
                </span>
              ) : null}
              {onRefresh ? (
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={isRefreshing}
                  aria-label={`Refresh ${name} usage`}
                  aria-busy={isRefreshing}
                  className={USAGE_CARD_ACTION_CLASS}
                >
                  <RefreshCwIcon
                    className={`size-3 ${isRefreshing ? "animate-spin" : ""}`}
                    aria-hidden
                  />
                  <span>Refresh</span>
                </button>
              ) : null}
              {onSwitchUser ? (
                <button type="button" onClick={onSwitchUser} className={USAGE_CARD_ACTION_CLASS}>
                  <UserRoundIcon className="size-3" aria-hidden />
                  <span>{switchAccountLabel}</span>
                </button>
              ) : null}
            </div>
            <p className="mt-0.5 w-full basis-full text-[11px] text-muted-foreground leading-snug">
              {reportedAt
                ? `${state === "stale" ? "Last reported" : "Reported"} ${formatReportedAt(reportedAt)}`
                : scope === "session"
                  ? "Session usage"
                  : "Account-level provider usage"}
            </p>
            {account ? (
              <div className="flex w-full min-w-0 basis-full flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground leading-snug">
                <UserRoundIcon className="size-3 shrink-0" aria-hidden />
                {account.email || account.label ? (
                  <RedactedSensitiveText
                    value={account.email ?? account.label}
                    ariaLabel={`${name} account`}
                    revealTooltip="Reveal account"
                    confirmationMode="inline"
                    hideTooltip="Hide account"
                    confirmationMessage="Reveal the signed-in account? Make sure nobody else can see your screen."
                    className="truncate"
                  />
                ) : null}
                {account.type ? (
                  <span className="shrink-0 truncate text-muted-foreground/80">
                    {account.email || account.label ? `· ${account.type}` : account.type}
                  </span>
                ) : null}
              </div>
            ) : null}
          </header>
          {refreshError ? (
            <p
              className="mt-2 rounded-[8px] border border-red-500/30 bg-red-500/8 px-2.5 py-1.5 text-[11px] text-red-700 leading-snug dark:text-red-300"
              role="alert"
            >
              {refreshError}
            </p>
          ) : null}
          {message && hasUsage ? (
            <p className="mt-2 text-[11.5px] text-muted-foreground leading-snug">{message}</p>
          ) : null}
          {hasUsage ? (
            <ul className="mt-3 space-y-2" aria-label={`${name} usage windows`}>
              {windows.map((window) => {
                const reset = formatReset(window.resetAt);
                const remaining = formatRemaining(window.resetAt, nowMs);
                const detail = usageDetail(window);
                const elapsedPercent = resolveUsageWindowElapsedPercent({
                  resetAt: window.resetAt,
                  windowDurationMs: window.windowDurationMs,
                  nowMs,
                });
                const paceDelta = formatUsageWindowPaceDelta(
                  resolveUsageWindowPaceDeltaMs({
                    usedPercent: window.usedPercent,
                    resetAt: window.resetAt,
                    windowDurationMs: window.windowDurationMs,
                    nowMs,
                  }),
                );
                const paceDescription =
                  elapsedPercent === null
                    ? null
                    : `${Math.round(window.usedPercent ?? 0)}% used · ${Math.round(elapsedPercent)}% of the window elapsed${paceDelta === null ? "" : ` · ${paceDelta}`}`;
                return (
                  <li
                    key={window.key}
                    className="rounded-[10px] border border-[var(--line)] bg-surface-row/60 px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <span className="min-w-0 break-words font-medium text-[12.5px] text-foreground leading-snug">
                        {titleCaseUsageLabel(window.label)}
                      </span>
                      <span
                        className={`shrink-0 whitespace-nowrap font-mono text-[12px] tabular-nums ${
                          window.usedPercent === null
                            ? "text-muted-foreground"
                            : usageValueClass(window.usedPercent)
                        }`}
                      >
                        {detail}
                      </span>
                    </div>
                    {window.description ? (
                      <p className="mt-1 text-[11px] text-muted-foreground leading-snug">
                        {window.description}
                      </p>
                    ) : null}
                    {window.usedPercent !== null ? (
                      <div className="mt-2">
                        <UsageWindowProgressLine
                          name={name}
                          window={{ ...window, usedPercent: window.usedPercent }}
                          elapsedPercent={elapsedPercent}
                          paceDelta={paceDelta}
                          paceDescription={paceDescription}
                        />
                      </div>
                    ) : null}
                    {reset ? (
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                        <span>{remaining ?? ""}</span>
                        <span className="whitespace-nowrap">Resets {reset}</span>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-3 rounded-[10px] border border-[var(--line)] border-dashed px-3 py-3 text-center text-[11.5px] text-muted-foreground leading-snug">
              {message ??
                (state === "unsupported"
                  ? "This provider does not expose account usage."
                  : "Usage has not been reported for this provider account yet.")}
            </p>
          )}
        </>
      )}
      {resetCredits ? (
        <section
          className="mt-4 border-[var(--line)] border-t pt-3"
          aria-label={`${name} usage resets`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h4 className="font-medium text-[12.5px] text-foreground">Usage limit resets</h4>
              <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                {resetCredits.availableCount} available
              </p>
            </div>
          </div>
          <ul className="mt-2 space-y-2">
            {resetCredits.credits.map((credit, index) => {
              const expires = formatReset(credit.expiresAt);
              return (
                <li
                  key={credit.id ?? `next-reset-${index}`}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[10px] border border-[var(--line)] bg-surface-row/60 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground text-xs">
                      {credit.title}
                    </div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      {expires ? `Expires ${expires}` : (credit.description ?? "Ready to redeem")}
                    </div>
                  </div>
                  {onUseReset ? (
                    pendingResetAttempt?.credit === credit ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={resetRequestState.status === "loading"}
                          onClick={() => setPendingResetAttempt(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={resetRequestState.status === "loading"}
                          onClick={confirmUsageReset}
                        >
                          {resetRequestState.status === "loading" ? "Using…" : "Confirm"}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={resetRequestState.status === "loading"}
                        onClick={() => {
                          setPendingResetAttempt({ credit, idempotencyKey: randomUUID() });
                          setResetRequestState({ status: "idle", message: null });
                        }}
                      >
                        Use reset
                      </Button>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
          {resetRequestState.message ? (
            <p
              className={`mt-2 text-xs ${
                resetRequestState.status === "error"
                  ? "text-red-700 dark:text-red-300"
                  : "text-emerald-700 dark:text-emerald-300"
              }`}
              role={resetRequestState.status === "error" ? "alert" : "status"}
            >
              {resetRequestState.message}
            </p>
          ) : null}
        </section>
      ) : null}
      {externalUsageLink ? (
        <Button
          size="xs"
          variant="link"
          className="mt-3 h-auto justify-start px-0 text-[11.5px] text-gold-700 hover:text-gold-800 dark:text-gold-300 dark:hover:text-gold-200"
          render={
            <a
              href={externalUsageLink.href}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${externalUsageLink.label} (opens in a new tab)`}
            />
          }
        >
          {externalUsageLink.label}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}

/** Renders a provider's account list; `close` shuts the popup it sits in. */
export type RenderProviderAccounts = (provider: ServerProvider, close: () => void) => ReactNode;

export function ProviderUsageBadgeDetails(props: {
  readonly summary: ProviderUsageSummary;
  readonly onRefreshProvider?: (provider: ServerProvider) => Promise<void>;
  readonly onSwitchUser?: (instanceId: ProviderInstanceId) => void;
  readonly onUseReset?: (
    provider: ServerProvider,
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  readonly onDismissResetCredit?: (credit: ProviderUsageResetCredit) => void;
  /**
   * Claude's account list. Given, Switch account shows it in place of the
   * usage, so a Claude login is picked the same way as from the composer.
   */
  readonly renderAccounts?: RenderProviderAccounts;
  /** Closes the popup this card sits in. */
  readonly onClose?: () => void;
}) {
  const { summary, onRefreshProvider, onSwitchUser, onUseReset, onDismissResetCredit } = props;
  const [accountsOpen, setAccountsOpen] = useState(false);
  const { provider } = summary;
  const name = providerUsageName(provider);
  const windows =
    provider.driver === "claudeAgent" ? claudePopupWindows(summary.windows) : summary.windows;
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refreshInFlightRef = useRef(false);
  // Same gate the settings card applies. Offering Refresh on a provider that
  // has nothing to refresh -- Muse reports usage from its own runtime and has
  // no quota call to make -- put a red "Couldn't refresh right now" on a card
  // whose own next line said usage arrives once a turn runs (seen on a phone,
  // 2026-09-12). A control that can only fail is not a control.
  const canRefresh =
    onRefreshProvider !== undefined && isProviderUsageRefreshEligible(summary.provider);
  useEffect(() => {
    setRefreshError(null);
  }, [summary.reportedAt]);
  // Read at await-resolution time, not render time: the closure above captures
  // the summary from the render that created it, which is by definition the
  // pre-refresh one.
  const summaryReportedAtRef = useRef(summary.reportedAt);
  summaryReportedAtRef.current = summary.reportedAt;
  const refreshUsage = async () => {
    if (!onRefreshProvider || !canRefresh || refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setIsRefreshing(true);
    setRefreshError(null);
    // A refresh whose probe fails resolves successfully and re-publishes the
    // SAME reading with its old timestamp, so the button spun, the card did
    // not move, and nothing said why. Compare the timestamp we started from.
    const reportedAtBefore = summary.reportedAt;
    try {
      await onRefreshProvider(provider);
      if (summaryReportedAtRef.current === reportedAtBefore && reportedAtBefore !== null) {
        setRefreshError(
          "The provider returned the same reading, so its usage is still as old as the timestamp above. Its CLI may not be reporting usage right now.",
        );
      }
    } catch {
      setRefreshError(
        "Couldn’t refresh right now. Showing the last confirmed usage while Solla Code retries.",
      );
    } finally {
      refreshInFlightRef.current = false;
      setIsRefreshing(false);
    }
  };

  const renderAccounts = provider.driver === "claudeAgent" ? props.renderAccounts : undefined;
  if (renderAccounts && accountsOpen) {
    return (
      <div
        data-provider-usage-accounts
        className="flex max-h-[min(36rem,calc(100vh-2rem))] w-[min(21rem,calc(100vw-1rem))] flex-col gap-2 overflow-y-auto"
      >
        <button
          type="button"
          onClick={() => setAccountsOpen(false)}
          className="flex items-center gap-1 self-start rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <ChevronLeftIcon className="size-3.5" aria-hidden />
          Usage
        </button>
        {renderAccounts(provider, props.onClose ?? (() => setAccountsOpen(false)))}
      </div>
    );
  }

  return (
    <div
      data-provider-usage-card-count="1"
      className="max-h-[min(36rem,calc(100vh-2rem))] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto"
    >
      <section data-provider-usage-card={name} data-provider-instance-id={provider.instanceId}>
        <ProviderUsageDetails
          name={name}
          scope={isSessionScopedUsageDriver(provider.driver) ? "session" : "account"}
          state={summary.state}
          windows={[...windows]}
          reportedAt={summary.reportedAt}
          {...(summary.message ? { message: summary.message } : {})}
          resetCredits={summary.resetCredits ?? null}
          account={providerUsageAccount(provider)}
          switchAccountLabel={
            provider.driver === "deepcode" || renderAccounts ? "Switch account" : "Switch user"
          }
          externalUsageLink={providerUsageExternalLink(provider.driver)}
          isRefreshing={isRefreshing}
          refreshError={refreshError}
          {...(canRefresh ? { onRefresh: () => void refreshUsage() } : {})}
          {...(renderAccounts
            ? { onSwitchUser: () => setAccountsOpen(true) }
            : onSwitchUser
              ? { onSwitchUser: () => onSwitchUser(provider.instanceId) }
              : {})}
          {...(onUseReset
            ? {
                onUseReset: (creditId: string | undefined, idempotencyKey: string) =>
                  onUseReset(provider, creditId, idempotencyKey),
              }
            : {})}
          {...(onDismissResetCredit ? { onDismissResetCredit } : {})}
        />
      </section>
    </div>
  );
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

function ProviderUsageBadge({
  summary,
  compactMetric,
  detailsSide,
  onRefreshProvider,
  onSwitchUser,
  onUseReset,
  onDismissResetCredit,
  renderAccounts,
}: {
  summary: ProviderUsageSummary;
  compactMetric: CompactProviderUsageMetric;
  renderAccounts?: RenderProviderAccounts;
  detailsSide: "top" | "bottom";
  onRefreshProvider?: (provider: ServerProvider) => Promise<void>;
  onSwitchUser?: (instanceId: ProviderInstanceId) => void;
  onUseReset?: (
    provider: ServerProvider,
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  onDismissResetCredit?: (credit: ProviderUsageResetCredit) => void;
}) {
  const nowMs = useMinuteTick();
  const [open, setOpen] = useState(false);
  const hoverCapable = useMediaQuery("(hover: hover) and (pointer: fine)");
  const triggerOpen = providerUsageBadgeTriggerOpen(hoverCapable);
  const { provider } = summary;
  const name = providerUsageName(provider);
  const usageDetailsLabel =
    provider.driver === "claudeAgent"
      ? "Claude usage details"
      : `${name} ${isSessionScopedUsageDriver(provider.driver) ? "session" : "account"} usage details`;
  const compactUsedPercent = compactMetric.window?.usedPercent ?? null;
  const compactRoundedUsedPercent =
    compactUsedPercent === null ? null : Math.round(compactUsedPercent);
  const compactElapsedPercent = resolveUsageWindowElapsedPercent({
    resetAt: compactMetric.window?.resetAt ?? null,
    windowDurationMs: compactMetric.window?.windowDurationMs ?? null,
    nowMs,
  });
  const compactPaceDelta = formatUsageWindowPaceDelta(
    resolveUsageWindowPaceDeltaMs({
      usedPercent: compactUsedPercent,
      resetAt: compactMetric.window?.resetAt ?? null,
      windowDurationMs: compactMetric.window?.windowDurationMs ?? null,
      nowMs,
    }),
  );
  const compactUsageLabel = `${name} ${compactMetric.label}`;
  const compactStatus =
    compactRoundedUsedPercent === null
      ? (compactMetric.window?.detail ?? "not reported")
      : `${compactRoundedUsedPercent}% used`;
  // The overlay encodes pace visually; state it in text too, so the comparison
  // is available to screen readers and on hover rather than by color alone.
  const compactStatusWithPace =
    compactElapsedPercent === null
      ? compactStatus
      : `${compactStatus}, ${Math.round(compactElapsedPercent)}% of the window elapsed${
          compactPaceDelta === null ? "" : `, ${compactPaceDelta}`
        }`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover={triggerOpen.openOnHover}
        delay={150}
        closeDelay={150}
        aria-label={`Show ${usageDetailsLabel}; ${compactUsageLabel}: ${compactStatusWithPace}`}
        data-provider-usage-compact-driver={provider.driver}
        className="flex min-h-6 shrink-0 items-center gap-1 rounded-full px-0.5 outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring sm:gap-1.5 sm:px-1"
      >
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={name}
          accentColor={provider.accentColor}
          className="size-4"
          iconClassName="size-3.5"
        />
        <span
          className={`font-medium tabular-nums ${
            compactUsedPercent === null
              ? "text-muted-foreground/70"
              : usageValueClass(compactUsedPercent)
          }`}
        >
          {compactRoundedUsedPercent === null
            ? compactMetric.window?.detail === "Not reported"
              ? "—"
              : (compactMetric.window?.detail ?? "—")
            : `${compactRoundedUsedPercent}%`}
        </span>
        {compactUsedPercent !== null && compactRoundedUsedPercent !== null ? (
          <span
            role="progressbar"
            aria-label={`${compactUsageLabel} used`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(compactUsedPercent)}
            // Narrowed rather than hidden below sm: the bar carries the pace
            // overlay, which the percentage alone does not say.
            className="relative h-1 w-5 overflow-hidden rounded-full bg-foreground/10 sm:w-8"
          >
            <span
              className={`block h-full rounded-full ${usageProgressClass(compactUsedPercent)}`}
              style={{ width: `${compactUsedPercent}%` }}
            />
            {compactElapsedPercent === null ? null : (
              <UsageWindowElapsedOverlay elapsedPercent={compactElapsedPercent} />
            )}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        side={detailsSide}
        sideOffset={8}
        aria-label={usageDetailsLabel}
        className="border border-gold-500/30 bg-popover shadow-[0_24px_64px_-24px_rgba(0,0,0,0.75),0_0_0_1px_color-mix(in_srgb,var(--gold-500)_6%,transparent)]"
      >
        <ProviderUsageBadgeDetails
          summary={summary}
          {...(onRefreshProvider ? { onRefreshProvider } : {})}
          {...(onSwitchUser
            ? {
                // Switching account opens the account screen behind this
                // popup, so the popup has to get out of the way: left open it
                // covers the very form it just sent the person to.
                onSwitchUser: (instanceId: ProviderInstanceId) => {
                  setOpen(false);
                  onSwitchUser(instanceId);
                },
              }
            : {})}
          {...(onUseReset ? { onUseReset } : {})}
          {...(onDismissResetCredit ? { onDismissResetCredit } : {})}
          {...(renderAccounts ? { renderAccounts } : {})}
          onClose={() => setOpen(false)}
        />
      </PopoverPopup>
    </Popover>
  );
}

/**
 * One account's limits as small labelled meters, for a list of accounts where
 * each needs its own reading at a glance. Only limits the provider reported
 * get a meter; an account with none says so in one quiet line.
 */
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

export function ProviderUsageAccountMeters({
  summary,
}: {
  readonly summary: ProviderUsageSummary;
}) {
  const nowMs = useMinuteTick();
  const name = providerUsageName(summary.provider);
  const windows = accountMeterWindows(summary);
  if (windows.length === 0) {
    return (
      <span
        className="text-[11px] text-muted-foreground/70"
        data-provider-usage-account-meters="none"
      >
        {summary.state === "unsupported" ? "Usage not reported" : "Usage not read yet"}
      </span>
    );
  }
  return (
    <span
      className="grid w-full grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-x-3 gap-y-1"
      data-provider-usage-account-meters={windows.length}
    >
      {windows.map((window) => {
        const remaining = formatRemaining(window.resetAt, nowMs);
        const elapsedPercent = resolveUsageWindowElapsedPercent({
          resetAt: window.resetAt,
          windowDurationMs: window.windowDurationMs ?? null,
          nowMs,
        });
        return (
          <span key={window.key} className="flex min-w-0 flex-col gap-1">
            <span className="flex items-baseline justify-between gap-2 text-[11px] leading-none">
              <span className="truncate text-muted-foreground">{window.label}</span>
              <span className={`font-medium tabular-nums ${usageValueClass(window.usedPercent)}`}>
                {Math.round(window.usedPercent)}%
              </span>
            </span>
            <span
              role="progressbar"
              aria-label={`${name} ${window.label} used`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(window.usedPercent)}
              {...(remaining === null
                ? {}
                : { "aria-valuetext": `${Math.round(window.usedPercent)}% used, ${remaining}` })}
              className="relative block h-1 overflow-hidden rounded-full bg-foreground/8"
            >
              <span
                className={`block h-full rounded-full ${usageProgressClass(window.usedPercent)}`}
                style={{ width: `${window.usedPercent}%` }}
              />
              {elapsedPercent === null ? null : (
                <UsageWindowElapsedOverlay elapsedPercent={elapsedPercent} />
              )}
            </span>
          </span>
        );
      })}
    </span>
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

export function ProviderUsageBar(props: {
  environmentId: EnvironmentId;
  providers: ReadonlyArray<ServerProvider>;
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  selectedModelSelection?: ModelSelection | null;
  detailsSide?: "top" | "bottom";
  onRefreshProvider?: (provider: ServerProvider) => Promise<void>;
  onSwitchUser?: (instanceId: ProviderInstanceId) => void;
  onUseReset?: (
    provider: ServerProvider,
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  renderAccounts?: RenderProviderAccounts;
}) {
  const persistedByAccountKey = useProviderUsageStore((state) => state.byAccountKey);
  const recordUsage = useProviderUsageStore((state) => state.record);
  const dismissResetCredit = useProviderUsageStore((state) => state.dismissResetCredit);
  const reports = useMemo(
    () => deriveProviderUsageReports(props.providers, props.activities, props.environmentId),
    [props.activities, props.environmentId, props.providers],
  );
  useEffect(() => {
    for (const report of Object.values(reports)) {
      if (isSessionScopedUsageDriver(report.driver)) continue;
      recordUsage(report);
    }
  }, [recordUsage, reports]);
  const summaries = deriveProviderUsageSummaries(
    providersForUsageStrip(props.providers, props.selectedModelSelection ?? null),
    props.activities,
    persistedByAccountKey,
    Date.now(),
    props.environmentId,
  );
  const compactEntries = summaries.flatMap((summary) => {
    const compactMetric = compactProviderUsageMetric(summary, props.selectedModelSelection ?? null);
    return compactMetric ? [{ summary, compactMetric }] : [];
  });
  if (compactEntries.length === 0) return null;

  return (
    <section
      aria-label="Provider usage"
      data-chat-composer-provider-usage="true"
      // `w-fit` with no wrap ran the strip straight off a phone: four providers
      // need ~412px and an iPhone portrait viewport is 390, so the last meter
      // was sliced in half. `max-w-full` bounds it to the row and `flex-wrap`
      // spills onto a second line instead of clipping, which also keeps a
      // fifth or sixth provider readable rather than invisible.
      className="pointer-events-auto mx-auto flex w-fit max-w-full shrink-0 flex-wrap items-center justify-center gap-x-1 gap-y-0.5 rounded-2xl border border-border/65 bg-background/95 px-1.5 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur sm:gap-x-1.5 sm:rounded-full sm:px-2"
    >
      {compactEntries.map(({ summary, compactMetric }) => (
        <ProviderUsageBadge
          key={summary.provider.instanceId}
          summary={summary}
          compactMetric={compactMetric}
          detailsSide={props.detailsSide ?? "top"}
          {...(props.onRefreshProvider ? { onRefreshProvider: props.onRefreshProvider } : {})}
          {...(props.onSwitchUser ? { onSwitchUser: props.onSwitchUser } : {})}
          {...(props.onUseReset ? { onUseReset: props.onUseReset } : {})}
          {...(props.renderAccounts ? { renderAccounts: props.renderAccounts } : {})}
          {...(summary.accountKey
            ? {
                onDismissResetCredit: (credit: ProviderUsageResetCredit) => {
                  if (summary.accountKey) dismissResetCredit(summary.accountKey, credit);
                },
              }
            : {})}
        />
      ))}
    </section>
  );
}
