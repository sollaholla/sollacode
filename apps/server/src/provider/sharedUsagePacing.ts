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

interface UsageReading {
  readonly window: ProviderUsageWindow;
  readonly at: number;
}

/**
 * The newest reading of each usage window. A live report often covers one window only, so the
 * last report alone would forget that another window is nearly spent.
 */
export type UsageReadings = Map<string, UsageReading>;

export function addUsageReport(readings: UsageReadings, driver: string, report: UsageReport): void {
  addReadings(readings, reportWindows(driver, report), report.at);
}

function addReadings(
  readings: UsageReadings,
  windows: ReadonlyArray<ProviderUsageWindow>,
  at: number,
) {
  for (const window of windows) {
    if (window.usedPercent === null) continue;
    const known = readings.get(window.key);
    if (!known || at >= known.at) readings.set(window.key, { window, at });
  }
}

/** Limits on extra spending. The plan's own windows decide when background work waits. */
const isSpendingCap = (window: ProviderUsageWindow) => window.key === "on-demand";

/**
 * The window that background work has to wait for, or null when it may start. An account
 * that reports no usage windows is never paced: there is nothing to go by, and the hold
 * after a refusal still protects it.
 */
export function paceBackgroundWork(input: {
  readonly driver: string;
  /** The stored status, which can be old while no client is open. */
  readonly account: ServerProvider | undefined;
  readonly readings: UsageReadings;
  readonly model: string | undefined;
  readonly nowMs: number;
}): UsagePacing | null {
  const { driver, account, model, nowMs } = input;
  if (SESSION_SCOPED_DRIVERS.has(driver)) return null;
  const readings: UsageReadings = new Map(input.readings);
  if (account) {
    const reportedAt = epochMilliseconds(account.accountUsageReportedAt) ?? 0;
    addReadings(readings, snapshotWindows(account), reportedAt);
  }
  let longest: UsagePacing | null = null;
  for (const { window, at } of readings.values()) {
    if (isSpendingCap(window) || !isBlockingWindowForModel(driver, window, model)) continue;
    if (driver === "codex" && isRetiredCodexFiveHourWindow(window)) continue;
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
