// @effect-diagnostics globalDate:off - formats timestamps providers reported; the clock is passed in.
import type {
  ModelSelection,
  ProviderOptionSelection,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  EFFORT_OPTION_DESCRIPTOR_IDS,
  findEffortOptionDescriptor,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  accountUsageWindowsForDriver,
  asRecord,
  isRetiredCodexFiveHourWindow,
  percentLeftForModel,
  type ProviderUsageWindow,
} from "@t3tools/shared/providerUsageWindows";

import type {
  ProviderUsageModelSummary,
  ProviderUsageStatus,
  ProviderUsageSummary,
  ProviderUsageWindowSummary,
} from "./types.ts";

/**
 * Agent-facing reading of the same account usage the usage bar shows.
 *
 * Source: `ServerProvider.accountUsage`, which the registry keeps current from
 * health probes and from live `account.rate-limits.updated` events. Windows are
 * parsed by `@t3tools/shared/providerUsageWindows`, the parser the web bar uses,
 * so "35%" here is the 35% on screen.
 */

/** Same age the web bar uses before it labels a reading "Stale". */
export const PROVIDER_USAGE_STALE_AFTER_MS = 20 * 60_000;
/** The usage bar turns red here; agents get the same line. */
export const PROVIDER_USAGE_NEAR_LIMIT_PERCENT = 75;
/** Without a filter each instance lists this many models; `instanceId` lifts it. */
export const PROVIDER_USAGE_MODEL_LIMIT = 25;
const PROVIDER_USAGE_MODEL_LIMIT_FILTERED = 200;

/** Drivers whose figure is one session's spend, not an account quota. */
const SESSION_SCOPED_DRIVERS: ReadonlySet<string> = new Set(["muse", "opencode"]);

const toIso = (ms: number | null): string | null =>
  ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString();

/**
 * Which models a window limits, when it is not the whole account's. Claude
 * meters Fable, Opus and Sonnet separately from its session and weekly limits;
 * Antigravity meters each model family on its own.
 */
function windowModelScope(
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

/** Claude's limits that stop every model; the rest are per model or informational. */
const CLAUDE_ACCOUNT_WINDOW_KEYS: ReadonlySet<string> = new Set([
  "current_session",
  "seven_day",
  "one_day",
  "daily",
]);

/** Claude bills past the plan limit when extra usage is on and not capped. */
function claudeExtraUsageEnabled(raw: unknown): boolean {
  const extra = asRecord(asRecord(asRecord(raw)?.rate_limits)?.extra_usage);
  return (
    extra?.is_enabled === true &&
    extra.spend_limit_reached !== true &&
    (extra.disabled_reason === null || extra.disabled_reason === undefined)
  );
}

/** A window that is spent and has not reset yet. */
function isWindowExhausted(window: ProviderUsageWindow, nowMs: number): boolean {
  if (window.usedPercent === null || window.usedPercent < 100) return false;
  return window.resetAt === null || window.resetAt > nowMs;
}

/**
 * Money the account can keep running on after its plan quota is spent: Codex
 * credits, Grok prepaid credit or pay-as-you-go headroom, Kimi extra usage.
 */
function hasFallbackBalance(windows: ReadonlyArray<ProviderUsageWindow>, nowMs: number): boolean {
  return windows.some((window) => {
    if (window.key === "on-demand") return !isWindowExhausted(window, nowMs);
    if (window.key !== "credits" && window.key !== "extra-usage") return false;
    const detail = window.detail?.trim() ?? "";
    if (detail === "Unlimited") return true;
    const amount = Number(detail.replace(/[^0-9.]/g, ""));
    return Number.isFinite(amount) && amount > 0;
  });
}

/** Codex says outright when a limit has been reached, before any window reads 100%. */
function codexReportsLimitReached(raw: unknown): boolean {
  const envelope = asRecord(raw);
  const snapshot = asRecord(envelope?.rateLimits) ?? envelope;
  if (!snapshot) return false;
  const reached = snapshot.rateLimitReachedType;
  return (
    (typeof reached === "string" && reached.length > 0) || snapshot.spendControlReached === true
  );
}

function providerAccountLabel(provider: ServerProvider): string | null {
  if (provider.auth.status !== "authenticated") return null;
  return provider.auth.email?.trim() || provider.auth.label?.trim() || null;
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

function effortSummary(model: ServerProviderModel): {
  readonly efforts?: ReadonlyArray<string>;
  readonly defaultEffort?: string;
} {
  const descriptor = findEffortOptionDescriptor(model.capabilities);
  if (!descriptor) return {};
  const efforts = descriptor.options
    .map((option) => option.id)
    .filter((id) => !(descriptor.promptInjectedValues ?? []).includes(id));
  const defaultEffort =
    descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  return {
    ...(efforts.length > 0 ? { efforts } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
  };
}

export function summarizeProviderUsage(
  provider: ServerProvider,
  input: { readonly nowMs: number; readonly listAllModels: boolean },
): ProviderUsageSummary {
  const { nowMs } = input;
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
  const reportedAtMs = reportedAt === null ? Number.NaN : Date.parse(reportedAt);
  const stale =
    Number.isFinite(reportedAtMs) && nowMs - reportedAtMs > PROVIDER_USAGE_STALE_AFTER_MS;

  // A window whose reset has passed says nothing about now (same rule as the
  // pause card's percentLeftForModel), so it neither blocks nor counts.
  const live = windows.filter((window) => window.resetAt === null || window.resetAt > nowMs);
  const scoped = live.map((window) => ({ window, scope: windowModelScope(driver, window) }));
  // The limits that stop every turn on the account. For Claude that is the
  // session and weekly limits the usage chip reads, not OAuth-app or unknown
  // rows; elsewhere every row without a model scope.
  const accountWindows = scoped
    .filter(
      ({ scope, window }) =>
        scope === null && (driver !== "claudeAgent" || CLAUDE_ACCOUNT_WINDOW_KEYS.has(window.key)),
    )
    .map(({ window }) => window);
  const exhaustedAccountWindows = accountWindows.filter((window) =>
    isWindowExhausted(window, nowMs),
  );
  const fallbackBalance = hasFallbackBalance(live, nowMs);
  // An instance whose every limit is per model (Antigravity) is out only when
  // every family is.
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
        (driver === "codex" && codexReportsLimitReached(provider.accountUsage))));

  const highest = (rows: ReadonlyArray<ProviderUsageWindow>) =>
    rows.reduce<number | null>(
      (top, window) =>
        window.usedPercent === null || (top !== null && top >= window.usedPercent)
          ? top
          : window.usedPercent,
      null,
    );
  const highestUsedPercent = highest(live);
  // With only per-model pools, the account is as constrained as its roomiest
  // pool: a chat can always move to that one.
  const poolPercents = scoped.flatMap(({ window, scope }) =>
    scope === null || window.usedPercent === null ? [] : [window.usedPercent],
  );
  const highestAccountPercent = scopedOnly
    ? poolPercents.length === 0
      ? null
      : Math.min(...poolPercents)
    : highest(accountWindows);

  const status: ProviderUsageStatus = sessionScoped
    ? "session_scoped"
    : exhausted
      ? "exhausted"
      : highestAccountPercent !== null
        ? highestAccountPercent >= PROVIDER_USAGE_NEAR_LIMIT_PERCENT
          ? "near_limit"
          : "ok"
        : (driver === "deepcode" && windows.length > 0) || fallbackBalance
          ? "ok"
          : "unknown";

  // When it is usable again: the latest reset among the limits that stop it.
  const blockingResets = (
    everyScopeExhausted ? scoped.map(({ window }) => window) : exhaustedAccountWindows
  ).flatMap((window) => (window.resetAt === null ? [] : [window.resetAt]));
  const usableAgainAt =
    status === "exhausted" && blockingResets.length > 0 ? toIso(Math.max(...blockingResets)) : null;

  const windowSummaries: ReadonlyArray<ProviderUsageWindowSummary> = windows.map((window) => {
    const scope = windowModelScope(driver, window);
    const reset = window.resetAt !== null && window.resetAt <= nowMs;
    return {
      label: window.label,
      usedPercent: window.usedPercent === null ? null : Math.round(window.usedPercent),
      resetsAt: toIso(window.resetAt),
      ...(reset
        ? { detail: "Reset since this reading" }
        : window.detail
          ? { detail: window.detail }
          : {}),
      ...(scope ? { appliesTo: scope.label } : {}),
      ...(isWindowExhausted(window, nowMs) ? { exhausted: true } : {}),
    };
  });

  const modelLimit = input.listAllModels
    ? PROVIDER_USAGE_MODEL_LIMIT_FILTERED
    : PROVIDER_USAGE_MODEL_LIMIT;
  const models: ReadonlyArray<ProviderUsageModelSummary> = provider.models
    .slice(0, modelLimit)
    .map((model) => {
      const percentLeft = sessionScoped ? null : percentLeftForModel(windows, model.slug, nowMs);
      return {
        slug: model.slug,
        name: model.name,
        ...effortSummary(model),
        ...(model.isDefault ? { isDefault: true } : {}),
        percentLeft,
      };
    });

  const claudeExtraUsage =
    driver === "claudeAgent" &&
    status === "exhausted" &&
    claudeExtraUsageEnabled(provider.accountUsage);
  const message =
    status === "session_scoped"
      ? "Reports one session's spend, not an account quota; check the model provider for credit."
      : claudeExtraUsage
        ? "Plan limit reached. Extra usage is on, so turns may continue at extra cost."
        : provider.accountUsageStatus?.message;

  return {
    instanceId: provider.instanceId,
    driver,
    name: provider.displayName?.trim() || driver,
    account: providerAccountLabel(provider),
    usable: isProviderUsable(provider),
    authStatus: provider.auth.status,
    status,
    ...(message ? { message } : {}),
    highestUsedPercent: highestUsedPercent === null ? null : Math.round(highestUsedPercent),
    usableAgainAt,
    reportedAt,
    stale,
    windows: windowSummaries,
    models,
    modelCount: provider.models.length,
  };
}

/** Why a model switch was refused, phrased for the agent that asked. */
export type ModelSwitchRefusal = { readonly refused: string };

/**
 * The selection a switch writes: the requested model, its default options, and
 * the requested effort. Options are rebuilt from the model's own descriptors on
 * a model change so another model's settings never travel along; on the same
 * model only the effort moves.
 */
export function resolveModelSwitch(input: {
  readonly provider: ServerProvider | undefined;
  readonly instanceId: string;
  readonly model: string;
  readonly effort: string | undefined;
  readonly current: ModelSelection;
}): ModelSelection | ModelSwitchRefusal {
  const { provider } = input;
  if (provider === undefined) {
    return {
      refused: `No provider instance '${input.instanceId}'. Use provider_usage to see the instances and their models.`,
    };
  }
  if (!isProviderUsable(provider)) {
    return {
      refused:
        provider.auth.status === "unauthenticated"
          ? `${provider.displayName ?? provider.instanceId} is signed out, so a chat moved onto it could not run.`
          : `${provider.displayName ?? provider.instanceId} is not enabled or not available on this computer.`,
    };
  }
  const model = provider.models.find((candidate) => candidate.slug === input.model);
  if (model === undefined) {
    return {
      refused: `'${input.model}' is not a model on ${provider.instanceId}. Use provider_usage with instanceId to list its models.`,
    };
  }

  const sameModel =
    input.current.instanceId === provider.instanceId && input.current.model === model.slug;
  const capabilities = model.capabilities ?? { optionDescriptors: [] };
  const baseSelections: ReadonlyArray<ProviderOptionSelection> =
    (sameModel
      ? input.current.options
      : buildProviderOptionSelectionsFromDescriptors(
          getProviderOptionDescriptors({ caps: capabilities }),
        )) ?? [];

  let options = baseSelections;
  if (input.effort !== undefined) {
    const descriptor = findEffortOptionDescriptor(model.capabilities);
    const allowed = descriptor
      ? descriptor.options
          .map((option) => option.id)
          .filter((id) => !(descriptor.promptInjectedValues ?? []).includes(id))
      : [];
    if (!descriptor || allowed.length === 0) {
      return { refused: `${model.name} has no reasoning-effort setting; leave effort out.` };
    }
    if (!allowed.includes(input.effort)) {
      return {
        refused: `${model.name} does not support effort '${input.effort}'. Supported: ${allowed.join(", ")}.`,
      };
    }
    options = [
      ...baseSelections.filter((selection) => selection.id !== descriptor.id),
      { id: descriptor.id, value: input.effort },
    ];
  }

  return {
    instanceId: provider.instanceId,
    model: model.slug,
    ...(options.length > 0 ? { options } : {}),
  };
}

/** The effort a selection runs at, by the model's own effort option id. */
export function selectionEffort(selection: ModelSelection): string | undefined {
  const value = selection.options?.find((option) =>
    EFFORT_OPTION_DESCRIPTOR_IDS.includes(option.id),
  )?.value;
  return typeof value === "string" ? value : undefined;
}
