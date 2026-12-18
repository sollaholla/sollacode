// @effect-diagnostics globalDate:off - parses timestamps providers sent; callers pass the clock.
import { deepCodeUsageWindows } from "./deepcodeUsage.ts";
import { kimiUsageWindows } from "./kimiUsage.ts";

/**
 * One quota window as the usage bar shows it: `usedPercent` is the figure on
 * the bar (null when the provider reports a balance rather than a fraction),
 * `resetAt` is epoch milliseconds.
 */
export interface ProviderUsageWindow {
  readonly key: string;
  readonly label: string;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
  /**
   * Length of the quota window. Providers report only when a window *resets*, so
   * this is what lets the UI recover when it started (`resetAt - duration`) and
   * chart elapsed time against consumption. Null when the length is unknown.
   */
  readonly windowDurationMs?: number | null;
  readonly detail?: string;
  readonly description?: string;
}

/**
 * A cold Codex app-server answers with unfilled stand-in windows: 0% used and
 * a reset sitting exactly one window-length after the report itself. The
 * server strips those before publishing (see `codexRateLimitPlaceholders`),
 * but clients persisted some before it did, and a window that was stored as
 * "0% used, resets a week from now" would otherwise sit on the card until a
 * real reading overwrote it. Same tolerance as the server.
 */
export const CODEX_SYNTHETIC_WINDOW_TOLERANCE_MS = 90_000;

export function isSyntheticCodexUsageWindow(
  window: Pick<ProviderUsageWindow, "usedPercent" | "resetAt" | "windowDurationMs">,
  reportedAtMs: number,
): boolean {
  if (window.usedPercent !== 0) return false;
  if (typeof window.resetAt !== "number" || typeof window.windowDurationMs !== "number") {
    return false;
  }
  if (!Number.isFinite(reportedAtMs)) return false;
  return (
    Math.abs(window.resetAt - (reportedAtMs + window.windowDurationMs)) <=
    CODEX_SYNTHETIC_WINDOW_TOLERANCE_MS
  );
}

/**
 * Muse's usage, as Muse can report it: what the session has spent.
 *
 * Muse exposes no balance, credit or quota anywhere the CLI or MSP can reach;
 * its own TUI shows session cost from catalog prices, and so does this. One
 * window, with no percentage: there is no allowance for it to be a fraction
 * of. A "+" marks a figure that could not price every completion.
 */
export function museUsageWindows(raw: unknown): ProviderUsageWindow[] {
  const envelope = asRecord(raw);
  if (!envelope || envelope.source !== "muse-spend") return [];
  const spend = typeof envelope.sessionSpend === "string" ? Number(envelope.sessionSpend) : NaN;
  if (!Number.isFinite(spend) || spend < 0) return [];
  const unpriced = finiteNumber(envelope.unpricedCompletions) ?? 0;
  const currency = typeof envelope.currency === "string" ? envelope.currency : "USD";
  const symbol = currency === "USD" ? "$" : `${currency} `;
  const amount = spend < 0.01 && spend > 0 ? "<0.01" : spend.toFixed(2);
  return [
    {
      key: "session-spend",
      label: "Session spend",
      usedPercent: null,
      resetAt: null,
      detail: `${symbol}${amount}${unpriced > 0 ? "+" : ""}`,
      description:
        unpriced > 0
          ? `Priced from Muse's catalog; ${unpriced} completion${unpriced === 1 ? "" : "s"} had no listed price.`
          : "Priced from Muse's catalog. The billed amount is in Meta Account Center.",
    },
  ];
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function clampPercentage(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function epochMilliseconds(value: unknown): number | null {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const numeric = finiteNumber(value);
  if (numeric === null || numeric <= 0) return null;
  return numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric;
}

function durationLabel(durationMinutes: number | null, fallback: string): string {
  if (durationMinutes === null) return fallback;
  if (durationMinutes >= 9_000 && durationMinutes <= 11_000) return "Weekly";
  if (durationMinutes >= 270 && durationMinutes <= 330) return "5 hour";
  if (durationMinutes % 1_440 === 0) return `${durationMinutes / 1_440} day`;
  if (durationMinutes % 60 === 0) return `${durationMinutes / 60} hour`;
  return `${durationMinutes} min`;
}

export function isRetiredCodexFiveHourWindow(window: ProviderUsageWindow): boolean {
  return window.label.trim().toLowerCase() === "5 hour";
}

export function codexWindows(raw: unknown, reportedAtMs: number): ProviderUsageWindow[] {
  const envelope = asRecord(raw);
  const snapshot = asRecord(envelope?.rateLimits) ?? envelope;
  if (!snapshot) return [];

  // Notifications for model-specific limits share the same primary/secondary
  // shape as the account-wide Codex quota. They are separate buckets, though,
  // and must not replace the account's Weekly row. In particular, an unused
  // model bucket commonly reports 0% with a rolling `now + duration` reset.
  // The account-wide snapshot is identified by `codex`; payloads without an id
  // remain supported for older app-server versions.
  if (typeof snapshot.limitId === "string" && snapshot.limitId !== "codex") return [];

  const windows: ProviderUsageWindow[] = [];
  for (const [key, fallback] of [
    ["primary", "Primary"],
    ["secondary", "Secondary"],
  ] as const) {
    const value = asRecord(snapshot[key]);
    const usedPercent = finiteNumber(value?.usedPercent);
    if (!value || usedPercent === null) continue;
    const durationMinutes = finiteNumber(value.windowDurationMins);
    // Codex retired its five-hour limit. Older cached/provider payloads can still
    // contain the former primary window, but presenting it would be misleading.
    if (durationMinutes !== null && durationMinutes >= 270 && durationMinutes <= 330) continue;
    // A cold app-server's unfilled stand-in: 0% used, reset one window from
    // the report. Not a reading; see `isSyntheticCodexUsageWindow`.
    if (
      isSyntheticCodexUsageWindow(
        {
          usedPercent,
          resetAt: epochMilliseconds(value.resetsAt),
          windowDurationMs: durationMinutes === null ? null : durationMinutes * MINUTE_MS,
        },
        reportedAtMs,
      )
    ) {
      continue;
    }
    windows.push({
      // Codex has moved the weekly quota between `primary` and `secondary`
      // across app-server versions. Use the semantic window as the identity so
      // the same quota cannot duplicate or appear to reset during an upgrade.
      key:
        durationMinutes !== null && durationMinutes >= 9_000 && durationMinutes <= 11_000
          ? "weekly"
          : key,
      label: durationLabel(durationMinutes, fallback),
      usedPercent: clampPercentage(usedPercent),
      resetAt: epochMilliseconds(value.resetsAt),
      windowDurationMs: durationMinutes === null ? null : durationMinutes * MINUTE_MS,
    });
  }

  const individualLimit = asRecord(snapshot.individualLimit);
  const remainingPercent = finiteNumber(individualLimit?.remainingPercent);
  if (individualLimit && remainingPercent !== null) {
    const limit = typeof individualLimit.limit === "string" ? individualLimit.limit : null;
    const used = typeof individualLimit.used === "string" ? individualLimit.used : null;
    windows.push({
      key: "individual-limit",
      label: "Spend limit",
      usedPercent: clampPercentage(100 - remainingPercent),
      resetAt: epochMilliseconds(individualLimit.resetsAt),
      ...(limit && used ? { detail: `${used} of ${limit}` } : {}),
    });
  }

  const credits = asRecord(snapshot.credits);
  const creditBalance = typeof credits?.balance === "string" ? credits.balance.trim() : "";
  if (credits && (credits.unlimited === true || creditBalance)) {
    windows.push({
      key: "credits",
      label: "Credits",
      usedPercent: null,
      resetAt: null,
      detail: credits.unlimited === true ? "Unlimited" : creditBalance,
    });
  }
  return windows;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Quota windows are fixed-length, but providers only report when one *resets* —
 * so a window's start is recovered as `resetAt - duration`. Codex sends its
 * length outright; Claude never does, and instead the window key implies it.
 *
 * A key absent from this map has no known length, and the elapsed overlay is
 * omitted rather than guessed — a bar drawn from a wrong start would misreport
 * pace, which is the one thing it exists to show.
 */
export const CLAUDE_WINDOW_DURATIONS_MS: Record<string, number> = {
  current_session: 5 * HOUR_MS,
  one_day: DAY_MS,
  daily: DAY_MS,
  seven_day: 7 * DAY_MS,
  seven_day_oauth_apps: 7 * DAY_MS,
  seven_day_opus: 7 * DAY_MS,
  seven_day_sonnet: 7 * DAY_MS,
  // Every Fable alias normalizes to this key, and all of them are weekly.
  fable: 7 * DAY_MS,
};

const CLAUDE_WINDOW_LABELS: Record<string, string> = {
  one_day: "Day",
  daily: "Day",
  current_session: "Current session",
  seven_day: "Weekly",
  seven_day_oauth_apps: "OAuth apps weekly",
  seven_day_opus: "Opus weekly",
  seven_day_sonnet: "Sonnet weekly",
  seven_day_fable: "Fable",
  model_scoped: "Fable",
  fable: "Fable",
  fable_usage: "Fable",
  overage: "Overage",
};

export function normalizeClaudeWindowKey(key: string): string {
  const normalized = key
    .trim()
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replaceAll(/[\s-]+/g, "_")
    .toLowerCase();
  // Claude has used both names for the same short account-usage window. The
  // interactive /usage UI calls it "Current session", so use that user-facing
  // terminology while retaining compatibility with older typed events.
  if (normalized === "five_hour") return "current_session";
  if (
    normalized === "seven_day_fable" ||
    normalized === "model_scoped" ||
    normalized === "fable" ||
    normalized === "fable_usage"
  ) {
    return "fable";
  }
  return normalized;
}

function claudeWindowLabel(key: string): string {
  if (CLAUDE_WINDOW_LABELS[key]) return CLAUDE_WINDOW_LABELS[key];
  if (key.toLowerCase().includes("fable")) return "Fable";
  return key.replaceAll("_", " ");
}

/** Live events list every account-wide window Claude has right now. */
function claudeUnifiedWindows(info: Record<string, unknown> | null): ProviderUsageWindow[] {
  const unified = asRecord(info?.unifiedWindows);
  if (!unified) return [];
  return Object.entries(unified).flatMap(([rawKey, rawWindow]) => {
    const window = asRecord(rawWindow);
    const utilization = finiteNumber(window?.utilization);
    if (!window || utilization === null) return [];
    const key = normalizeClaudeWindowKey(rawKey);
    return [
      {
        key,
        label: claudeWindowLabel(key),
        usedPercent: clampPercentage(utilization <= 1 ? utilization * 100 : utilization),
        resetAt: epochMilliseconds(window.resetsAt ?? window.resets_at),
        windowDurationMs: CLAUDE_WINDOW_DURATIONS_MS[key] ?? null,
      },
    ];
  });
}

/**
 * Whether this report is Claude's full list of account-wide windows, so anything
 * it leaves out is gone. A refused request (`rate_limits: { error }`) lists nothing
 * and proves nothing.
 */
export function claudeReportListsAccountWindows(
  raw: unknown,
  windows: ReadonlyArray<unknown>,
): boolean {
  if (windows.length === 0) return false;
  const envelope = asRecord(raw);
  return (
    asRecord(envelope?.rate_limits) !== null ||
    asRecord(asRecord(envelope?.rate_limit_info)?.unifiedWindows) !== null
  );
}

export function claudeWindows(raw: unknown): ProviderUsageWindow[] {
  const envelope = asRecord(raw);
  const structuredRateLimits = asRecord(envelope?.rate_limits);
  if (structuredRateLimits) {
    const windows: ProviderUsageWindow[] = [];
    for (const [rawKey, rawWindow] of Object.entries(structuredRateLimits)) {
      const window = asRecord(rawWindow);
      if (!window) continue;
      const key = normalizeClaudeWindowKey(rawKey);
      const utilization = finiteNumber(window.utilization);
      const rejected = window.status === "rejected";
      if (utilization === null && !rejected) continue;
      windows.push({
        key,
        label: claudeWindowLabel(key),
        usedPercent: utilization === null ? 100 : clampPercentage(utilization),
        resetAt: epochMilliseconds(window.resets_at),
        windowDurationMs: CLAUDE_WINDOW_DURATIONS_MS[key] ?? null,
      });
    }
    const hasFableWindow = () => windows.some((window) => window.key === "fable");
    const modelScoped = structuredRateLimits.model_scoped;
    if (Array.isArray(modelScoped)) {
      for (const rawWindow of modelScoped) {
        const window = asRecord(rawWindow);
        const displayName =
          typeof window?.display_name === "string" ? window.display_name.trim() : "";
        if (!window || !/fable/i.test(displayName) || hasFableWindow()) continue;
        const utilization = finiteNumber(window.utilization);
        if (utilization === null) continue;
        windows.push({
          key: "fable",
          label: "Fable",
          usedPercent: clampPercentage(utilization),
          resetAt: epochMilliseconds(window.resets_at),
          windowDurationMs: CLAUDE_WINDOW_DURATIONS_MS.fable ?? null,
        });
      }
    }
    // Claude Code 2.1.220 also reports model-scoped limits through a generic
    // `limits` array. Keep this as a fallback because the experimental usage
    // response can expose one representation before the other.
    const limits = structuredRateLimits.limits;
    if (Array.isArray(limits) && !hasFableWindow()) {
      for (const rawLimit of limits) {
        const limit = asRecord(rawLimit);
        const scope = asRecord(limit?.scope);
        const model = asRecord(scope?.model);
        const displayName =
          typeof model?.display_name === "string" ? model.display_name.trim() : "";
        if (!limit || !/fable/i.test(displayName)) continue;
        const percent = finiteNumber(limit.percent);
        if (percent === null) continue;
        windows.push({
          key: "fable",
          label: "Fable",
          usedPercent: clampPercentage(percent),
          resetAt: epochMilliseconds(limit.resets_at),
          windowDurationMs: CLAUDE_WINDOW_DURATIONS_MS.fable ?? null,
        });
        break;
      }
    }
    return windows;
  }
  const info = asRecord(envelope?.rate_limit_info);
  const unified = claudeUnifiedWindows(info);
  if (unified.length > 0) return unified;
  const key =
    typeof info?.rateLimitType === "string" ? normalizeClaudeWindowKey(info.rateLimitType) : null;
  const utilization = finiteNumber(info?.utilization);
  const rejected = info?.status === "rejected";
  if (!key || (utilization === null && !rejected)) return [];
  const normalizedUtilization =
    utilization === null ? 100 : utilization <= 1 ? utilization * 100 : utilization;
  return [
    {
      key,
      label: claudeWindowLabel(key),
      usedPercent: clampPercentage(normalizedUtilization),
      resetAt: epochMilliseconds(info?.resetsAt ?? info?.overageResetsAt),
      windowDurationMs: CLAUDE_WINDOW_DURATIONS_MS[key] ?? null,
    },
  ];
}

function grokMoneyValue(value: unknown): number | null {
  const record = asRecord(value);
  return finiteNumber(record?.val) ?? finiteNumber(value);
}

function grokBillingConfig(raw: unknown): Record<string, unknown> | null {
  const envelope = asRecord(raw);
  if (!envelope) return null;
  return asRecord(envelope.config) ?? envelope;
}

function grokPeriodDurationMs(period: Record<string, unknown> | null): number | null {
  if (!period) return null;
  const start = epochMilliseconds(period.start);
  const end = epochMilliseconds(period.end);
  if (start === null || end === null || end <= start) return null;
  return end - start;
}

function grokPeriodLabel(period: Record<string, unknown> | null): string {
  const type = typeof period?.type === "string" ? period.type.toLowerCase() : "";
  if (type.includes("month")) return "Monthly";
  return "Weekly";
}

export function grokWindows(raw: unknown): ProviderUsageWindow[] {
  const config = grokBillingConfig(raw);
  if (!config) return [];

  const windows: ProviderUsageWindow[] = [];
  const period = asRecord(config.currentPeriod);
  // Grok omits protobuf scalar defaults from JSON, so a real 0% arrives as a
  // missing field — but so does an account that has run out: on 2026-09-18 the
  // same CLI build reported 47, 48, 49 then 52 all afternoon and stopped
  // sending the field entirely from the moment every prompt began failing with
  // "Grok Build usage balance exhausted". Reading the omission as 0% put a
  // confident, wrong "0%" on the bar for a provider refusing every turn.
  // Unknown is its own state, and the window is still published so a finished
  // billing period cannot stay stuck in persisted UI state.
  const usedPercent = finiteNumber(config.creditUsagePercent) ?? null;
  const resetAt =
    epochMilliseconds(period?.end) ??
    epochMilliseconds(config.billingPeriodEnd) ??
    epochMilliseconds(config.billingPeriodStart);
  if (usedPercent !== null || period !== null) {
    windows.push({
      key: "weekly",
      label: grokPeriodLabel(period),
      usedPercent: usedPercent === null ? null : clampPercentage(usedPercent),
      ...(usedPercent === null ? { detail: "Not reported" } : {}),
      resetAt,
      windowDurationMs: grokPeriodDurationMs(period) ?? 7 * DAY_MS,
    });
  }

  const prepaid = grokMoneyValue(config.prepaidBalance);
  if (prepaid !== null && prepaid > 0) {
    windows.push({
      key: "credits",
      label: "Credits",
      usedPercent: null,
      resetAt: null,
      detail: `$${prepaid}`,
    });
  }

  const onDemandUsed = grokMoneyValue(config.onDemandUsed);
  const onDemandCap = grokMoneyValue(config.onDemandCap);
  if (onDemandUsed !== null && onDemandCap !== null && onDemandCap > 0) {
    windows.push({
      key: "on-demand",
      label: "Pay as you go",
      usedPercent: clampPercentage((onDemandUsed / onDemandCap) * 100),
      resetAt: null,
      detail: `$${onDemandUsed} of $${onDemandCap}`,
    });
  }

  return windows;
}

export function antigravityWindows(raw: unknown): ProviderUsageWindow[] {
  const envelope = asRecord(raw);
  const rows = Array.isArray(envelope?.windows) ? envelope.windows : [];
  const windows: ProviderUsageWindow[] = [];
  for (const row of rows) {
    const window = asRecord(row);
    const key = typeof window?.key === "string" ? window.key.trim() : "";
    const label = typeof window?.label === "string" ? window.label.trim() : "";
    if (!window || !key || !label) continue;
    const remainingPercent = finiteNumber(window.remainingPercent);
    const usedPercent =
      finiteNumber(window.usedPercent) ??
      (remainingPercent === null ? null : clampPercentage(100 - remainingPercent));
    if (usedPercent === null) continue;
    windows.push({
      key,
      label,
      usedPercent: clampPercentage(usedPercent),
      resetAt: epochMilliseconds(window.resetsAt),
      windowDurationMs: finiteNumber(window.windowDurationMs),
    });
  }
  return windows;
}

/**
 * Usage windows parsed from one account-usage report (`ServerProvider.accountUsage`
 * or a live `provider.usage.updated` payload). This is the one parser: the web
 * usage bar and the server's `provider_usage` MCP action both read through it.
 * OpenCode's session cost is parsed by client-runtime and is not handled here.
 */
export function accountUsageWindowsForDriver(
  driver: string,
  raw: unknown,
  reportedAt: string,
): ProviderUsageWindow[] {
  if (driver === "deepcode") return deepCodeUsageWindows(raw);
  if (driver === "codex") return codexWindows(raw, Date.parse(reportedAt));
  if (driver === "claudeAgent") return claudeWindows(raw);
  if (driver === "grok") return grokWindows(raw);
  if (driver === "antigravity") return antigravityWindows(raw);
  if (driver === "muse") return museUsageWindows(raw);
  if (driver === "kimi") return kimiUsageWindows(raw);
  return [];
}

/** Quota pools that belong to one model family rather than the whole account. */
const MODEL_FAMILIES = ["fable", "opus", "sonnet", "haiku", "gemini", "claude"] as const;

function familyOf(text: string): string | null {
  const lower = text.toLowerCase();
  return MODEL_FAMILIES.find((family) => lower.includes(family)) ?? null;
}

/** Whether a quota window is one this model draws on. */
export function windowCoversModel(window: ProviderUsageWindow, model: string): boolean {
  const family = familyOf(`${window.key} ${window.label}`);
  return family === null || model.toLowerCase().includes(family);
}

/**
 * The tightest reading across the windows a model draws on. A window that has
 * already reset says nothing about now, and no reading at all stays unknown
 * instead of reading as full.
 */
export function percentLeftForModel(
  windows: ReadonlyArray<ProviderUsageWindow>,
  model: string,
  nowMs: number,
): number | null {
  const used = windows
    .filter((window) => window.resetAt === null || window.resetAt > nowMs)
    .filter((window) => windowCoversModel(window, model))
    .flatMap((window) => (window.usedPercent === null ? [] : [window.usedPercent]));
  if (used.length === 0) return null;
  return Math.max(0, Math.round(100 - Math.max(...used)));
}
