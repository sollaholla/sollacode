/**
 * How shared mode waits out an account's usage limit.
 *
 * Every chat on an account shares one conversation, so a limit stops all of them at
 * once. The adapter holds them together until the limit clears instead of letting each
 * chat retry on its own; this module decides how long, and what the chats are told.
 */
import type { ServerProvider, ThreadId } from "@t3tools/contracts";
import { isTerminalProviderRefusal } from "@t3tools/shared/agentMode";
import {
  accountUsageWindowsForDriver,
  asRecord,
  epochMilliseconds,
  type ProviderUsageWindow,
} from "@t3tools/shared/providerUsageWindows";
import { classifyThreadPause, isUsageLockedError } from "@t3tools/shared/threadPause";
import * as DateTime from "effect/DateTime";

import { hasFallbackBalance, isBlockingWindowForModel } from "./providerUsagePolicy.ts";

export interface SharedUsageHold {
  readonly startedAt: number;
  /** The model that was refused. Another one may have its own allowance. */
  readonly model: string | undefined;
  readonly notice: string;
  /** Chats that already have the notice. */
  readonly told: Set<ThreadId>;
  readonly resumeAt: number;
}

/** A session window is at most five hours long. Anything longer is for the person to decide. */
const MAX_HOLD_MS = 6 * 60 * 60_000;
/** Reset times are rounded, so ask a little later than the provider said. */
const RESET_MARGIN_MS = 30_000;
/** Waits when the provider gives no reset time: one request each, then the person decides. */
const UNKNOWN_RESET_WAITS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** Usage readings are cached and rounded; a refusal explains one that is nearly full. */
const NEARLY_SPENT_PERCENT = 95;
/** How often held chats show a sign of life and the account's usage is read again. */
export const SHARED_USAGE_HOLD_CHECK_MS = 5 * 60_000;

/** When the limit on `model` clears, or null when no reading says. */
export function usageLimitResetAt(
  driver: string,
  windows: ReadonlyArray<ProviderUsageWindow>,
  model: string | undefined,
  nowMs: number,
): number | null {
  // An account running on credits was refused for something else, such as sending too fast.
  if (hasFallbackBalance(windows, nowMs)) return null;
  const resetsAfter = (percent: number) =>
    windows.flatMap((window) =>
      window.resetAt !== null &&
      window.resetAt > nowMs &&
      (window.usedPercent ?? 0) >= percent &&
      isBlockingWindowForModel(driver, window, model)
        ? [window.resetAt]
        : [],
    );
  const spent = resetsAfter(100);
  const resets = spent.length > 0 ? spent : resetsAfter(NEARLY_SPENT_PERCENT);
  return resets.length > 0 ? Math.max(...resets) : null;
}

/** The reset time in a report that arrived with a refused request. */
export function reportedLimitResetAt(
  driver: string,
  raw: unknown,
  model: string | undefined,
  nowMs: number,
): number | null {
  // Claude names the window it refused on, which its percentages may not show yet.
  const info = driver === "claudeAgent" ? asRecord(asRecord(raw)?.rate_limit_info) : null;
  const named = info?.status === "rejected" ? epochMilliseconds(info.resetsAt) : null;
  if (named !== null && named > nowMs) return named;
  const reportedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  return usageLimitResetAt(
    driver,
    accountUsageWindowsForDriver(driver, raw, reportedAt),
    model,
    nowMs,
  );
}

const snapshotWindows = (provider: ServerProvider): ReadonlyArray<ProviderUsageWindow> =>
  provider.accountUsage === undefined || provider.accountUsageReportedAt === undefined
    ? []
    : accountUsageWindowsForDriver(
        String(provider.driver),
        provider.accountUsage,
        provider.accountUsageReportedAt,
      );

export const snapshotLimitResetAt = (
  provider: ServerProvider,
  model: string | undefined,
  nowMs: number,
): number | null =>
  usageLimitResetAt(String(provider.driver), snapshotWindows(provider), model, nowMs);

/**
 * Whether a usage reading taken during the hold shows allowance again, for example after
 * the account was switched, topped up or reset early.
 */
export function usageCameBack(provider: ServerProvider, hold: SharedUsageHold): boolean {
  const reportedAt = epochMilliseconds(provider.accountUsageReportedAt);
  if (reportedAt === null || reportedAt <= hold.startedAt) return false;
  const used = snapshotWindows(provider).flatMap((window) =>
    window.usedPercent !== null &&
    isBlockingWindowForModel(String(provider.driver), window, hold.model)
      ? [window.usedPercent]
      : [],
  );
  return used.length > 0 && Math.max(...used) < NEARLY_SPENT_PERCENT;
}

/**
 * When to ask the provider again after it refused with `detail`, or null when waiting
 * cannot help: it was no usage limit, the limit lasts for days, or the tries are spent.
 */
export function usageHoldUntil(input: {
  readonly detail: string;
  readonly resetAt: number | null;
  /** Times a hold ended without the provider answering since. */
  readonly attempts: number;
  readonly nowMs: number;
}): number | null {
  if (input.attempts >= UNKNOWN_RESET_WAITS_MS.length || !isUsageLockedError(input.detail)) {
    return null;
  }
  if (input.resetAt !== null) {
    return input.resetAt - input.nowMs <= MAX_HOLD_MS ? input.resetAt + RESET_MARGIN_MS : null;
  }
  // Without a reset time, spent credits only come back when somebody buys more.
  if (classifyThreadPause(input.detail) !== "usage-limit") return null;
  return input.nowMs + UNKNOWN_RESET_WAITS_MS[input.attempts]!;
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${minutes} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** The one line each waiting chat gets. Timeline rows are cut at 120 characters. */
export const usageHoldNotice = (waitMs: number, resetKnown: boolean): string =>
  `Usage limit reached on this account. ${resetKnown ? "Continues" : "Tries again"} by itself in about ${duration(waitMs)}.`;

/**
 * The provider's own words for a limit nobody can wait out here. The server stops
 * retrying only when it recognizes them, so an unfamiliar wording gets a plain opening.
 */
export function usageLimitFailure(detail: string): string {
  const text = detail.replaceAll(/\s+/g, " ").trim().slice(0, 300);
  return isTerminalProviderRefusal(text) && isUsageLockedError(text)
    ? text
    : `You've hit your usage limit. ${text}`;
}
