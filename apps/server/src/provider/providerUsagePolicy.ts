/**
 * Pure provider-level usage window scoping and exhaustion policy.
 *
 * Shared by both `usageLimitStatus` (guarding agent chat messaging/initiation)
 * and the `workspace_orchestration provider_usage` summary so both surfaces
 * apply the exact same window-filtering, fallback-credit, and exhaustion rules.
 *
 * @module provider/providerUsagePolicy
 */
import type { ServerProvider } from "@t3tools/contracts";
import {
  accountUsageWindowsForDriver,
  asRecord,
  isRetiredCodexFiveHourWindow,
  windowCoversModel,
  type ProviderUsageWindow,
} from "@t3tools/shared/providerUsageWindows";

import { providerReportsAccountLimitReached } from "./providerCapabilities.ts";

/** Same age the web bar uses before it labels a reading "Stale". */
export const PROVIDER_USAGE_STALE_AFTER_MS = 20 * 60_000;
/** The usage bar turns red here; agents get the same line. */
export const PROVIDER_USAGE_NEAR_LIMIT_PERCENT = 75;

/** Drivers whose figure is one session's spend, not an account quota. */
export const SESSION_SCOPED_DRIVERS: ReadonlySet<string> = new Set(["muse", "opencode"]);

/** Claude's limits that stop every model; the rest are per model or informational. */
export const CLAUDE_ACCOUNT_WINDOW_KEYS: ReadonlySet<string> = new Set([
  "current_session",
  "seven_day",
  "one_day",
  "daily",
]);

/**
 * Which models a window limits, when it is not the whole account's. Claude
 * meters Fable, Opus and Sonnet separately from its session and weekly limits;
 * Antigravity meters each model family on its own.
 */
export function windowModelScope(
  driver: string,
  window: ProviderUsageWindow,
): { readonly label: string } | null {
  if (driver === "claudeAgent") {
    if (window.key === "fable") return { label: "Fable models" };
    if (window.key === "seven_day_opus") return { label: "Opus models" };
    if (window.key === "seven_day_sonnet") return { label: "Sonnet models" };
    return null;
  }
  if (driver === "antigravity") return { label: `${window.label} models` };
  return null;
}

/** Claude bills past the plan limit when extra usage is on and not capped. */
export function claudeExtraUsageEnabled(raw: unknown): boolean {
  const extra = asRecord(asRecord(asRecord(raw)?.rate_limits)?.extra_usage);
  return (
    extra?.is_enabled === true &&
    extra.spend_limit_reached !== true &&
    (extra.disabled_reason === null || extra.disabled_reason === undefined)
  );
}

/**
 * Whether extra usage pays past the plan, going by the `rate_limit_info` of a live Claude
 * report, or null when it doesn't say. While extra usage pays, Claude reports the plan as
 * "rejected" with every reply it gives.
 */
export function claudeReportedExtraUsage(info: Record<string, unknown> | null): boolean | null {
  const status = info?.overageStatus;
  if (status === "rejected") return false;
  if (status === "allowed" || status === "allowed_warning") return true;
  return info?.isUsingOverage === true || info?.overageInUse === true ? true : null;
}

/** A window that is spent and has not reset yet. */
export function isWindowExhausted(window: ProviderUsageWindow, nowMs: number): boolean {
  if (window.usedPercent === null || window.usedPercent < 100) return false;
  return window.resetAt === null || window.resetAt > nowMs;
}

/**
 * Money the account can keep running on after its plan quota is spent: Codex
 * credits, Grok prepaid credit or pay-as-you-go headroom, Kimi extra usage.
 */
export function hasFallbackBalance(
  windows: ReadonlyArray<ProviderUsageWindow>,
  nowMs: number,
): boolean {
  return windows.some((window) => {
    if (window.key === "on-demand") return !isWindowExhausted(window, nowMs);
    if (window.key !== "credits" && window.key !== "extra-usage") return false;
    const detail = window.detail?.trim() ?? "";
    if (detail === "Unlimited") return true;
    const amount = Number(detail.replace(/[^0-9.]/g, ""));
    return Number.isFinite(amount) && amount > 0;
  });
}

/** Whether a turn could start on this instance right now, setting quota aside. */
export function isProviderUsable(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.auth.status !== "unauthenticated"
  );
}

/** Whether a window is an account-wide blocking limit for `driver`. */
export function isBlockingAccountWindow(driver: string, window: ProviderUsageWindow): boolean {
  if (windowModelScope(driver, window) !== null) return false;
  return driver !== "claudeAgent" || CLAUDE_ACCOUNT_WINDOW_KEYS.has(window.key);
}

/** Whether a window can block turns on `model` (either account-wide or matching model scope). */
export function isBlockingWindowForModel(
  driver: string,
  window: ProviderUsageWindow,
  model: string | null | undefined,
): boolean {
  if (isBlockingAccountWindow(driver, window)) return true;
  if (!model) return false;
  return windowModelScope(driver, window) !== null && windowCoversModel(window, model);
}

export interface ScopedUsageWindow {
  readonly window: ProviderUsageWindow;
  readonly scope: { readonly label: string } | null;
}

export interface ProviderUsageAssessment {
  readonly driver: string;
  readonly sessionScoped: boolean;
  readonly reportedAt: string | null;
  readonly windows: ReadonlyArray<ProviderUsageWindow>;
  readonly live: ReadonlyArray<ProviderUsageWindow>;
  readonly scoped: ReadonlyArray<ScopedUsageWindow>;
  readonly accountWindows: ReadonlyArray<ProviderUsageWindow>;
  readonly exhaustedAccountWindows: ReadonlyArray<ProviderUsageWindow>;
  readonly fallbackBalance: boolean;
  readonly scopedOnly: boolean;
  readonly everyScopeExhausted: boolean;
  readonly deepCodeOutOfCredit: boolean;
  readonly claudeExtraUsage: boolean;
  readonly exhausted: boolean;
}

/**
 * Evaluates one provider snapshot's parsed windows and account-level exhaustion
 * state under the canonical Solla usage rules.
 */
export function assessProviderUsage(
  provider: ServerProvider,
  nowMs: number,
): ProviderUsageAssessment {
  const driver = String(provider.driver);
  const sessionScoped = SESSION_SCOPED_DRIVERS.has(driver);
  const reportedAt =
    provider.accountUsage !== undefined && provider.accountUsageReportedAt !== undefined
      ? provider.accountUsageReportedAt
      : null;
  const windows =
    reportedAt === null || sessionScoped
      ? []
      : accountUsageWindowsForDriver(driver, provider.accountUsage, reportedAt).filter(
          (window) => driver !== "codex" || !isRetiredCodexFiveHourWindow(window),
        );
  const live = windows.filter((window) => window.resetAt === null || window.resetAt > nowMs);
  const scoped: ReadonlyArray<ScopedUsageWindow> = live.map((window) => ({
    window,
    scope: windowModelScope(driver, window),
  }));
  const accountWindows = scoped
    .filter(({ window }) => isBlockingAccountWindow(driver, window))
    .map(({ window }) => window);
  const exhaustedAccountWindows = accountWindows.filter((window) =>
    isWindowExhausted(window, nowMs),
  );
  const fallbackBalance = hasFallbackBalance(live, nowMs);
  const scopedOnly = accountWindows.length === 0 && scoped.some(({ scope }) => scope !== null);
  const everyScopeExhausted =
    scopedOnly &&
    scoped.every(({ window, scope }) => scope === null || isWindowExhausted(window, nowMs));
  const deepCodeOutOfCredit =
    driver === "deepcode" &&
    windows.some((window) => window.key === "billing" && window.detail === "Insufficient credit");
  const exhausted =
    deepCodeOutOfCredit ||
    everyScopeExhausted ||
    (!fallbackBalance &&
      (exhaustedAccountWindows.length > 0 ||
        providerReportsAccountLimitReached(driver, provider.accountUsage)));
  const claudeExtraUsage =
    driver === "claudeAgent" && exhausted && claudeExtraUsageEnabled(provider.accountUsage);

  return {
    driver,
    sessionScoped,
    reportedAt,
    windows,
    live,
    scoped,
    accountWindows,
    exhaustedAccountWindows,
    fallbackBalance,
    scopedOnly,
    everyScopeExhausted,
    deepCodeOutOfCredit,
    claudeExtraUsage,
    exhausted,
  };
}
