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
  claudeWindows,
  epochMilliseconds,
  type ProviderUsageWindow,
} from "@t3tools/shared/providerUsageWindows";
import { classifyThreadPause, isUsageLockedError } from "@t3tools/shared/threadPause";
import * as DateTime from "effect/DateTime";

import {
  claudeExtraUsageEnabled,
  claudeReportedExtraUsage,
  hasFallbackBalance,
  isBlockingWindowForModel,
} from "./providerUsagePolicy.ts";

export interface SharedUsageHold {
  readonly startedAt: number;
  /** The model that was refused. Another one may have its own allowance. */
  readonly model: string | undefined;
  readonly notice: string;
  /** Chats that already have the notice. */
  readonly told: Set<ThreadId>;
  readonly resumeAt: number;
  /** Whether `resumeAt` is when the limit resets, and not just the next short try. */
  readonly untilReset: boolean;
  /** Whether the account's usage has read as used up, so that a lower reading means it is back. */
  readSpent: boolean;
}

/** When a limit clears, going by one source. */
export interface UsageReset {
  readonly at: number;
  /**
   * The provider named this limit, or its window reads 100% used. Otherwise the window is only
   * nearly full or extra usage pays past it, and the refusal may be a brief "too many requests"
   * that has nothing to do with it.
   */
  readonly certain: boolean;
}

/** A rate-limit report the provider sent while the conversation ran, and when it came. */
export interface UsageReport {
  readonly raw: unknown;
  readonly at: number;
}

/** A session window is at most five hours long. Anything longer is for the person to decide. */
const MAX_HOLD_MS = 6 * 60 * 60_000;
/** Reset times are rounded, so ask a little later than the provider said. */
const RESET_MARGIN_MS = 30_000;
/** Waits while no source is certain of a reset time. Each ends with one request. */
const UNKNOWN_RESET_WAITS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** Usage readings are cached and rounded, so a spent window can read a little under full. */
const NEARLY_SPENT_PERCENT = 95;
/** How often held chats show a sign of life and the account's usage is read again. */
export const SHARED_USAGE_HOLD_CHECK_MS = 5 * 60_000;

/** When the limit on `model` clears, or null when every window has allowance to spare. */
function windowsReset(
  driver: string,
  windows: ReadonlyArray<ProviderUsageWindow>,
  extraUsage: boolean,
  model: string | undefined,
  nowMs: number,
): UsageReset | null {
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
  return resets.length > 0
    ? { at: Math.max(...resets), certain: spent.length > 0 && !extraUsage }
    : null;
}

const claudeLimitInfo = (driver: string, raw: unknown) =>
  driver === "claudeAgent" ? asRecord(asRecord(raw)?.rate_limit_info) : null;

/**
 * Whether a report says anything about the account's limits. Claude also sends one for a
 * brief 429, with only "rejected" in it, and the report before that one still holds.
 */
export function saysWhichLimit(driver: string, raw: unknown): boolean {
  const info = claudeLimitInfo(driver, raw);
  return (
    info?.status !== "rejected" ||
    info.rateLimitType !== undefined ||
    info.resetsAt !== undefined ||
    claudeReportedExtraUsage(info) !== null ||
    claudeWindows(raw).length > 0
  );
}

export const reportWindows = (driver: string, report: UsageReport) =>
  accountUsageWindowsForDriver(
    driver,
    report.raw,
    DateTime.formatIso(DateTime.makeUnsafe(report.at)),
  );

export const snapshotWindows = (provider: ServerProvider): ReadonlyArray<ProviderUsageWindow> =>
  provider.accountUsage === undefined || provider.accountUsageReportedAt === undefined
    ? []
    : accountUsageWindowsForDriver(
        String(provider.driver),
        provider.accountUsage,
        provider.accountUsageReportedAt,
      );

/**
 * The reset to go by after a refusal, from the last live report and the account's stored
 * usage: one that is certain, else the report's.
 */
export function limitReset(input: {
  readonly driver: string;
  readonly report: UsageReport | undefined;
  readonly account: ServerProvider | undefined;
  readonly model: string | undefined;
  readonly nowMs: number;
}): UsageReset | null {
  const { driver, report, account, model, nowMs } = input;
  const info = claudeLimitInfo(driver, report?.raw);
  const reportedExtraUsage = claudeReportedExtraUsage(info);
  // The live report is the newer source, and covers readings that leave extra usage out. An
  // account without a full reading has its last live report stored instead.
  const extraUsage =
    reportedExtraUsage ??
    claudeReportedExtraUsage(claudeLimitInfo(driver, account?.accountUsage)) ??
    (driver === "claudeAgent" && claudeExtraUsageEnabled(account?.accountUsage));
  const read = (windows: ReadonlyArray<ProviderUsageWindow>) =>
    windowsReset(driver, windows, extraUsage, model, nowMs);

  // Claude names the window it refused on, which its percentages may not show yet.
  const named = info?.status === "rejected" ? epochMilliseconds(info.resetsAt) : null;
  const reported =
    named !== null && named > nowMs
      ? { at: named, certain: reportedExtraUsage !== true }
      : read(report ? reportWindows(driver, report) : []);
  const stored = read(account ? snapshotWindows(account) : []);
  return stored?.certain && !reported?.certain ? stored : (reported ?? stored);
}

/** How full the fullest window that can stop `model` reads, leaving out those since reset. */
function highestUse(
  provider: ServerProvider,
  model: string | undefined,
  nowMs: number,
): number | null {
  const used = snapshotWindows(provider).flatMap((window) =>
    window.usedPercent !== null &&
    (window.resetAt === null || window.resetAt > nowMs) &&
    isBlockingWindowForModel(String(provider.driver), window, model)
      ? [window.usedPercent]
      : [],
  );
  return used.length > 0 ? Math.max(...used) : null;
}

export const accountReadsSpent = (
  provider: ServerProvider,
  model: string | undefined,
  nowMs: number,
): boolean => (highestUse(provider, model, nowMs) ?? 0) >= NEARLY_SPENT_PERCENT;

/**
 * Whether a usage reading taken during the hold shows allowance again, for example after
 * the account was switched, topped up or reset early. An account that never read as used up
 * was refused for a reason its usage doesn't show, so a healthy reading says nothing.
 */
export function usageCameBack(
  provider: ServerProvider,
  hold: SharedUsageHold,
  nowMs: number,
): boolean {
  const reportedAt = epochMilliseconds(provider.accountUsageReportedAt);
  if (!hold.readSpent || reportedAt === null || reportedAt <= hold.startedAt) return false;
  const used = highestUse(provider, hold.model, nowMs);
  return used !== null && used < NEARLY_SPENT_PERCENT;
}

/**
 * When to ask the provider again after it refused with `detail`, or null when waiting
 * cannot help: it was no usage limit, the limit lasts for days, or the tries are spent.
 * `known` says that the time is the limit's own reset. A reset that isn't certain is only
 * believed once the short tries were refused too.
 */
export function usageHoldUntil(input: {
  readonly detail: string;
  readonly reset: UsageReset | null;
  /** Times a hold ended without the provider answering since. */
  readonly attempts: number;
  readonly nowMs: number;
}): { readonly at: number; readonly known: boolean } | null {
  const { reset, attempts, nowMs } = input;
  if (attempts > UNKNOWN_RESET_WAITS_MS.length || !isUsageLockedError(input.detail)) return null;
  const shortWait = UNKNOWN_RESET_WAITS_MS[attempts];
  if (reset !== null && (reset.certain || shortWait === undefined)) {
    return reset.at - nowMs <= MAX_HOLD_MS ? { at: reset.at + RESET_MARGIN_MS, known: true } : null;
  }
  if (shortWait === undefined) return null;
  // Without any sign of a reset, spent credits only come back when somebody buys more.
  if (reset === null && classifyThreadPause(input.detail) !== "usage-limit") return null;
  return { at: nowMs + shortWait, known: false };
}

/** A wait in words, such as "40 min", "2 h 5 min" or "3 days". */
export function waitDuration(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} days`;
  const rest = minutes % 60;
  if (hours === 0) return `${minutes} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** The one line each waiting chat gets. Timeline rows are cut at 120 characters. */
export const usageHoldNotice = (waitMs: number, resetKnown: boolean): string =>
  `Usage limit reached on this account. ${resetKnown ? "Continues" : "Tries again"} by itself in about ${waitDuration(waitMs)}.`;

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
