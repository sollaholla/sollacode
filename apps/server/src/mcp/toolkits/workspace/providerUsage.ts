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
  percentLeftForModel,
  type ProviderUsageWindow,
} from "@t3tools/shared/providerUsageWindows";

import {
  assessProviderUsage,
  isProviderUsable,
  isWindowExhausted,
  PROVIDER_USAGE_NEAR_LIMIT_PERCENT,
  PROVIDER_USAGE_STALE_AFTER_MS,
  windowModelScope,
} from "../../../provider/providerUsagePolicy.ts";
import type {
  ProviderUsageModelSummary,
  ProviderUsageStatus,
  ProviderUsageSummary,
  ProviderUsageWindowSummary,
} from "./types.ts";

export { isProviderUsable, PROVIDER_USAGE_NEAR_LIMIT_PERCENT, PROVIDER_USAGE_STALE_AFTER_MS };

/**
 * Agent-facing reading of the same account usage the usage bar shows.
 *
 * Source: `ServerProvider.accountUsage`, which the registry keeps current from
 * health probes and from live `account.rate-limits.updated` events. Windows are
 * parsed by `@t3tools/shared/providerUsageWindows`, the parser the web bar uses,
 * so "35%" here is the 35% on screen.
 */

/** Without a filter each instance lists this many models; `instanceId` lifts it. */
export const PROVIDER_USAGE_MODEL_LIMIT = 25;
const PROVIDER_USAGE_MODEL_LIMIT_FILTERED = 200;

const toIso = (ms: number | null): string | null =>
  ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString();

function providerAccountLabel(provider: ServerProvider): string | null {
  if (provider.auth.status !== "authenticated") return null;
  return provider.auth.email?.trim() || provider.auth.label?.trim() || null;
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
  const {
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
    claudeExtraUsage,
    exhausted,
  } = assessProviderUsage(provider, nowMs);
  const reportedAtMs = reportedAt === null ? Number.NaN : Date.parse(reportedAt);
  const stale =
    Number.isFinite(reportedAtMs) && nowMs - reportedAtMs > PROVIDER_USAGE_STALE_AFTER_MS;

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
