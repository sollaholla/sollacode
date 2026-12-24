/**
 * When shared mode holds background work back so that an account's usage lasts.
 *
 * Background work stops starting new turns before a usage window is spent. The rest stays free
 * for the chats a person writes in, which are never paced. Running turns are never stopped, and
 * a refusal by the provider is handled separately, in `sharedUsageHold.ts`.
 */
import type { ServerProvider } from "@t3tools/contracts";
import {
  epochMilliseconds,
  isRetiredCodexFiveHourWindow,
  type ProviderUsageWindow,
} from "@t3tools/shared/providerUsageWindows";

import {
  isBlockingWindowForModel,
  PROVIDER_USAGE_NEAR_LIMIT_PERCENT,
  PROVIDER_USAGE_STALE_AFTER_MS,
  SESSION_SCOPED_DRIVERS,
} from "./providerUsagePolicy.ts";
import {
  reportWindows,
  snapshotWindows,
  waitDuration,
  type UsageReport,
} from "./sharedUsageHold.ts";

/** Leaves more of a short window free, because one long turn can use a good part of it. */
const LONG_WINDOW_LIMIT_PERCENT = 90;
/** The longest window that still counts as short. Session windows last five hours. */
const SHORT_WINDOW_MAX_MS = 6 * 60 * 60_000;

export interface UsagePacing {
  readonly window: ProviderUsageWindow;
  /** When background work fits again without a new reading, or null when only one can tell. */
  readonly resumeAt: number | null;
}

/** How much of a window may be used before background work waits, in percent. */
export function backgroundLimitPercent(window: ProviderUsageWindow, nowMs: number): number {
  const lengthMs =
    window.windowDurationMs ?? (window.resetAt === null ? 0 : window.resetAt - nowMs);
  return lengthMs > SHORT_WINDOW_MAX_MS
    ? LONG_WINDOW_LIMIT_PERCENT
    : PROVIDER_USAGE_NEAR_LIMIT_PERCENT;
}

/** Each window's newest reading, from the stored account usage and the last live report. */
function newestWindows(
  driver: string,
  account: ServerProvider | undefined,
  report: UsageReport | undefined,
): ReadonlyArray<{ readonly window: ProviderUsageWindow; readonly at: number }> {
  const storedAt = epochMilliseconds(account?.accountUsageReportedAt) ?? 0;
  const newest = new Map<string, { window: ProviderUsageWindow; at: number }>();
  const add = (windows: ReadonlyArray<ProviderUsageWindow>, at: number) => {
    for (const window of windows) {
      if (window.usedPercent === null) continue;
      const known = newest.get(window.key);
      if (!known || at >= known.at) newest.set(window.key, { window, at });
    }
  };
  if (account) add(snapshotWindows(account), storedAt);
  if (report) add(reportWindows(driver, report), report.at);
  return [...newest.values()];
}

/**
 * The window that background work has to wait for, or null when it may start. An account
 * that reports no usage windows is never paced: there is nothing to go by, and the hold
 * after a refusal still protects it.
 */
export function paceBackgroundWork(input: {
  readonly driver: string;
  readonly account: ServerProvider | undefined;
  readonly report: UsageReport | undefined;
  readonly model: string | undefined;
  readonly nowMs: number;
}): UsagePacing | null {
  const { driver, account, report, model, nowMs } = input;
  if (SESSION_SCOPED_DRIVERS.has(driver)) return null;
  let longest: UsagePacing | null = null;
  for (const { window, at } of newestWindows(driver, account, report)) {
    if (driver === "codex" && isRetiredCodexFiveHourWindow(window)) continue;
    if (!isBlockingWindowForModel(driver, window, model)) continue;
    if ((window.usedPercent ?? 0) < backgroundLimitPercent(window, nowMs)) continue;
    // Usage only falls when its window resets, so an old reading still counts until then.
    // Without a reset time nothing would ever end the pause, so only a fresh one counts.
    const { resetAt } = window;
    if (resetAt === null ? nowMs - at > PROVIDER_USAGE_STALE_AFTER_MS : resetAt <= nowMs) continue;
    if (longest === null || (resetAt ?? 0) > (longest.resumeAt ?? 0)) {
      longest = { window, resumeAt: resetAt };
    }
  }
  return longest;
}

/** The one line a paced chat gets. Timeline rows are cut at 120 characters. */
export function usagePacingNotice(pacing: UsagePacing, nowMs: number): string {
  const { window, resumeAt } = pacing;
  const when =
    resumeAt === null
      ? "Continues by itself."
      : `Continues by itself in about ${waitDuration(resumeAt - nowMs)}.`;
  return `Paused to save usage for your chats. ${window.label} limit ${Math.floor(window.usedPercent ?? 0)}% used. ${when}`;
}
