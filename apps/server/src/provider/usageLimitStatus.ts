/**
 * Shared usage-limit detection and agent-facing messaging across MCP toolkits,
 * spawned-chat notices, and remote consultation.
 *
 * Keeps every surface consistent on:
 * - When a thread is paused on a usage limit (or out of credits)
 * - When a target provider/account or specific model has 0% headroom left
 * - What structured metadata (`UsageLimitPauseInfo`) and actionable guidance
 *   are returned so calling agents stop retrying and switch or report to the user.
 *
 * @module provider/usageLimitStatus
 */
import {
  IsoDateTime,
  type ModelSelection,
  type OrchestrationThreadShell,
  type ServerProvider,
  type UsageLimitErrorCode,
  type UsageLimitPauseInfo,
} from "@t3tools/contracts";
import {
  accountUsageWindowsForDriver,
  isRetiredCodexFiveHourWindow,
  percentLeftForModel,
  type ProviderUsageWindow,
} from "@t3tools/shared/providerUsageWindows";
import {
  classifyThreadPause,
  isPausedFailedSession,
  isUsageLockedError,
} from "@t3tools/shared/threadPause";
import { isThreadWorking } from "@t3tools/shared/threadWorking";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  claudeExtraUsageEnabled,
  hasFallbackBalance,
  isProviderUsable,
  isWindowExhausted,
  summarizeProviderUsage,
} from "../mcp/toolkits/workspace/providerUsage.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

const MAX_DETAIL_CHARS = 300;
const MAX_ALTERNATIVE_PROVIDERS = 4;
const SESSION_SCOPED_DRIVERS: ReadonlySet<string> = new Set(["muse", "opencode"]);

const shortened = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const toIsoDateTime = (ms: number | null | undefined): IsoDateTime | undefined => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return undefined;
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
};

const parseIsoOrUndefined = (value: string | null | undefined): IsoDateTime | undefined => {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? toIsoDateTime(parsed) : undefined;
};

/**
 * Non-sensitive account label for agent messages and notices.
 *
 * Never exposes raw email addresses so plain-text tool outputs and chat notices
 * never leak emails on screen.
 */
function safeAccountLabel(provider: ServerProvider | undefined): string | undefined {
  if (!provider || provider.auth.status !== "authenticated") return undefined;
  const label = provider.auth.label?.trim();
  if (!label || label.includes("@")) return undefined;
  return label;
}

function providerDisplayName(
  provider: ServerProvider | undefined,
  fallbackInstanceId: string,
  fallbackProviderName?: string | null,
): string {
  return (
    provider?.displayName?.trim() ||
    fallbackProviderName?.trim() ||
    (provider ? String(provider.driver) : undefined) ||
    fallbackInstanceId
  );
}

function liveWindowsForProvider(
  provider: ServerProvider,
  nowMs: number,
): ReadonlyArray<ProviderUsageWindow> {
  const driver = String(provider.driver);
  if (SESSION_SCOPED_DRIVERS.has(driver)) return [];
  const reportedAt =
    provider.accountUsage !== undefined && provider.accountUsageReportedAt !== undefined
      ? provider.accountUsageReportedAt
      : null;
  if (reportedAt === null) return [];
  return accountUsageWindowsForDriver(driver, provider.accountUsage, reportedAt)
    .filter((window) => driver !== "codex" || !isRetiredCodexFiveHourWindow(window))
    .filter((window) => window.resetAt === null || window.resetAt > nowMs);
}

function latestFutureReset(
  windows: ReadonlyArray<ProviderUsageWindow>,
  nowMs: number,
): IsoDateTime | undefined {
  const future = windows
    .map((window) => window.resetAt)
    .filter((resetAt): resetAt is number => resetAt !== null && resetAt > nowMs);
  return future.length > 0 ? toIsoDateTime(Math.max(...future)) : undefined;
}

/**
 * Checks whether a provider instance (or a specific model on that instance) is
 * currently out of usage or out of credits according to live usage snapshots.
 */
export function findProviderUsageLimit(
  selection: {
    readonly instanceId: string;
    readonly model?: string | null | undefined;
  },
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
): UsageLimitPauseInfo | null {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider) return null;

  const driver = String(provider.driver);
  const summary = summarizeProviderUsage(provider, { nowMs, listAllModels: false });
  const extraUsageOn = driver === "claudeAgent" && claudeExtraUsageEnabled(provider.accountUsage);
  const accountLabel = safeAccountLabel(provider);
  const providerName = providerDisplayName(provider, provider.instanceId);
  const model = selection.model?.trim() || undefined;

  if (summary.status === "exhausted" && !extraUsageOn) {
    const outOfCredits =
      driver === "deepcode" &&
      summary.windows.some((window) => window.detail === "Insufficient credit");
    const exhaustedLabels = summary.windows
      .filter((window) => window.exhausted === true)
      .map((window) =>
        window.usedPercent !== null
          ? `${window.label} at ${window.usedPercent}%`
          : `${window.label} exhausted`,
      );
    const fallbackResetMs = summary.windows
      .filter(
        (window) =>
          window.resetsAt !== null &&
          (window.exhausted === true || (window.usedPercent !== null && window.usedPercent >= 95)),
      )
      .map((window) => Date.parse(window.resetsAt!))
      .filter((ms) => Number.isFinite(ms) && ms > nowMs);
    const resetsAt =
      parseIsoOrUndefined(summary.usableAgainAt) ??
      (fallbackResetMs.length > 0 ? toIsoDateTime(Math.max(...fallbackResetMs)) : undefined);
    const detail =
      exhaustedLabels.length > 0
        ? exhaustedLabels.join(", ")
        : summary.message
          ? shortened(summary.message, MAX_DETAIL_CHARS)
          : undefined;
    return {
      reason: outOfCredits ? "out-of-credits" : "usage-limit",
      providerInstanceId: provider.instanceId,
      providerName,
      ...(accountLabel ? { accountLabel } : {}),
      ...(model ? { model } : {}),
      ...(resetsAt ? { resetsAt } : {}),
      ...(detail ? { detail } : {}),
      source: "provider-exhausted",
    };
  }

  // Per-model pool exhaustion (e.g., Antigravity model families or Claude Opus/Fable pools)
  // while the rest of the account still has headroom.
  if (model && summary.status !== "session_scoped" && !extraUsageOn) {
    const live = liveWindowsForProvider(provider, nowMs);
    if (live.length > 0 && !hasFallbackBalance(live, nowMs)) {
      const percentLeft = percentLeftForModel(live, model, nowMs);
      if (percentLeft === 0) {
        const exhaustedForModel = live.filter(
          (window) =>
            isWindowExhausted(window, nowMs) && percentLeftForModel([window], model, nowMs) === 0,
        );
        const resetsAt = latestFutureReset(exhaustedForModel, nowMs);
        const detail =
          exhaustedForModel.length > 0
            ? exhaustedForModel
                .map((window) =>
                  window.usedPercent !== null
                    ? `${window.label} at ${Math.round(window.usedPercent)}%`
                    : `${window.label} exhausted`,
                )
                .join(", ")
            : undefined;
        return {
          reason: "usage-limit",
          providerInstanceId: provider.instanceId,
          providerName,
          ...(accountLabel ? { accountLabel } : {}),
          model,
          ...(resetsAt ? { resetsAt } : {}),
          ...(detail ? { detail } : {}),
          source: "provider-exhausted",
        };
      }
    }
  }

  return null;
}

/**
 * Detects whether an existing thread is currently paused on a usage limit
 * (from its session error) or idle on an exhausted provider/model.
 *
 * When a paused thread has already been switched to a different provider
 * instance (`session.providerInstanceId !== modelSelection.instanceId`), the
 * old instance's error no longer blocks the next turn; instead, the new
 * `modelSelection` is checked against live provider headroom.
 */
export function detectThreadUsageLimit(
  thread: Pick<
    OrchestrationThreadShell,
    "modelSelection" | "session" | "pendingWork" | "latestTurn" | "isSideChat" | "backgroundTasks"
  >,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  options: { readonly checkProviderHeadroom?: boolean } = {},
): UsageLimitPauseInfo | null {
  const switchedInstance =
    thread.session?.providerInstanceId != null &&
    thread.session.providerInstanceId !== thread.modelSelection.instanceId;

  if (
    !switchedInstance &&
    isPausedFailedSession(thread) &&
    isUsageLockedError(thread.session?.lastError)
  ) {
    const lastError = thread.session!.lastError!.trim();
    const pauseReason = classifyThreadPause(lastError);
    const reason = pauseReason === "out-of-credits" ? "out-of-credits" : "usage-limit";
    const instanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    const providerLimit = findProviderUsageLimit(
      { instanceId, model: thread.modelSelection.model },
      providers,
      nowMs,
    );
    const fallbackReset =
      providerLimit?.resetsAt ??
      (provider ? latestFutureReset(liveWindowsForProvider(provider, nowMs), nowMs) : undefined);
    const accountLabel = safeAccountLabel(provider);
    const model = thread.modelSelection.model?.trim() || undefined;
    return {
      reason,
      providerInstanceId: instanceId,
      providerName: providerDisplayName(provider, instanceId, thread.session?.providerName),
      ...(accountLabel ? { accountLabel } : {}),
      ...(model ? { model } : {}),
      ...(fallbackReset ? { resetsAt: fallbackReset } : {}),
      detail: shortened(lastError, MAX_DETAIL_CHARS),
      source: "session-paused",
    };
  }

  if (options.checkProviderHeadroom !== false && !isThreadWorking(thread, nowMs)) {
    return findProviderUsageLimit(thread.modelSelection, providers, nowMs);
  }

  return null;
}

/**
 * Formats up to {@link MAX_ALTERNATIVE_PROVIDERS} usable alternative provider
 * instances that are not currently exhausted.
 */
export function availableAlternativeProviders(
  providers: ReadonlyArray<ServerProvider>,
  excludedInstanceId: string,
  nowMs: number,
): ReadonlyArray<string> {
  const alternatives: string[] = [];
  for (const provider of providers) {
    if (provider.instanceId === excludedInstanceId) continue;
    if (!isProviderUsable(provider)) continue;
    if (findProviderUsageLimit({ instanceId: provider.instanceId }, providers, nowMs) !== null) {
      continue;
    }
    const name = providerDisplayName(provider, provider.instanceId);
    const label =
      name === provider.instanceId ? provider.instanceId : `${name} (${provider.instanceId})`;
    alternatives.push(label);
    if (alternatives.length >= MAX_ALTERNATIVE_PROVIDERS) break;
  }
  return alternatives;
}

export const usageLimitErrorCode = (info: UsageLimitPauseInfo): UsageLimitErrorCode =>
  info.reason === "out-of-credits" ? "out_of_credits" : "usage_limit";

export function describeUsageLimitProvider(info: UsageLimitPauseInfo): string {
  const parts: string[] = [
    info.providerName === info.providerInstanceId
      ? info.providerInstanceId
      : `${info.providerName} (${info.providerInstanceId})`,
  ];
  if (info.accountLabel) parts.push(`account ${info.accountLabel}`);
  if (info.model) parts.push(`model ${info.model}`);
  return parts.join(", ");
}

function usageLimitSuffix(
  info: UsageLimitPauseInfo,
  alternatives: ReadonlyArray<string>,
  guidance: string,
): string {
  const sentences: string[] = [];
  if (info.resetsAt) {
    sentences.push(`Usage resets at ${info.resetsAt}.`);
  }
  if (info.detail) {
    sentences.push(`Provider detail: ${shortened(info.detail, MAX_DETAIL_CHARS)}.`);
  }
  sentences.push(guidance);
  if (alternatives.length > 0) {
    sentences.push(`Available alternative provider(s): ${alternatives.join(", ")}.`);
  }
  return sentences.join(" ");
}

/** Explicit refusal message when messaging an already-paused or exhausted existing chat. */
export function formatMessageUsageLimitRefusal(input: {
  readonly targetLabel: string;
  readonly usageLimit: UsageLimitPauseInfo;
  readonly alternatives?: ReadonlyArray<string>;
  readonly canSwitchTargetModel?: boolean;
}): string {
  const provider = describeUsageLimitProvider(input.usageLimit);
  const condition =
    input.usageLimit.source === "session-paused"
      ? input.usageLimit.reason === "out-of-credits"
        ? `is paused because its provider/account (${provider}) is out of credits`
        : `is paused on a usage limit on ${provider}`
      : input.usageLimit.reason === "out-of-credits"
        ? `cannot run because its provider/account (${provider}) is out of credits`
        : `cannot run because its provider/account (${provider}) is out of usage`;
  const guidance =
    input.canSwitchTargetModel === true
      ? "Do not keep retrying this chat on the same out-of-usage provider. Check workspace_orchestration provider_usage and switch the chat to an available alternative provider/model with set_thread_model, or report the usage limit to the user."
      : "Do not keep retrying this chat or provider while it is out of usage. Use an available alternative provider/model (check workspace_orchestration provider_usage) or report the usage limit to the user so they can switch accounts or wait for usage to reset.";
  return `Cannot message ${input.targetLabel}: it ${condition}. ${usageLimitSuffix(
    input.usageLimit,
    input.alternatives ?? [],
    guidance,
  )}`;
}

/** Explicit refusal message when initiating a new chat, side chat, or delegation on an exhausted provider. */
export function formatStartUsageLimitRefusal(input: {
  readonly actionLabel: string;
  readonly usageLimit: UsageLimitPauseInfo;
  readonly alternatives?: ReadonlyArray<string>;
  readonly canChooseModel?: boolean;
}): string {
  const provider = describeUsageLimitProvider(input.usageLimit);
  const reason =
    input.usageLimit.reason === "out-of-credits" ? "is out of credits" : "is out of usage";
  const guidance =
    input.canChooseModel === true
      ? "Do not keep retrying this provider/account while it is out of usage. Pass an available alternative provider/model (check workspace_orchestration provider_usage) or report the usage limit to the user."
      : "Do not keep retrying this provider/account while it is out of usage. Use an available alternative provider/model (check workspace_orchestration provider_usage) or report the usage limit to the user so they can switch accounts or wait for usage to reset.";
  return `Cannot ${input.actionLabel}: ${provider} ${reason}. ${usageLimitSuffix(
    input.usageLimit,
    input.alternatives ?? [],
    guidance,
  )}`;
}

/** Status message when a target chat hits a usage limit mid-wait (e.g. `workspace_consult ask`). */
export function formatMidWaitUsageLimitStatus(input: {
  readonly targetLabel: string;
  readonly usageLimit: UsageLimitPauseInfo;
  readonly alternatives?: ReadonlyArray<string>;
}): string {
  const provider = describeUsageLimitProvider(input.usageLimit);
  const reason =
    input.usageLimit.reason === "out-of-credits"
      ? `paused because ${provider} is out of credits`
      : `paused on a usage limit on ${provider}`;
  const guidance =
    "Stopped waiting immediately. Do not keep retrying this chat or provider while it is out of usage. Use an available alternative provider/model (check workspace_orchestration provider_usage) or report the usage limit to the user so they can switch accounts or wait for usage to reset.";
  return `${input.targetLabel} ${reason} before replying. ${usageLimitSuffix(
    input.usageLimit,
    input.alternatives ?? [],
    guidance,
  )}`;
}

/** Concise warning appended to inspection tool `status` lines (`read_thread`, `read_work`). */
export function formatInspectUsageLimitWarning(input: {
  readonly usageLimit: UsageLimitPauseInfo;
  readonly alternatives?: ReadonlyArray<string>;
}): string {
  const provider = describeUsageLimitProvider(input.usageLimit);
  const state =
    input.usageLimit.source === "session-paused"
      ? input.usageLimit.reason === "out-of-credits"
        ? `This chat is paused because ${provider} is out of credits.`
        : `This chat is paused on a usage limit on ${provider}.`
      : input.usageLimit.reason === "out-of-credits"
        ? `This chat's provider (${provider}) is currently out of credits.`
        : `This chat's provider (${provider}) is currently out of usage.`;
  const guidance =
    "Do not keep retrying this chat or provider while it is out of usage; use an available alternative provider/model or report the usage limit to the user.";
  return `${state} ${usageLimitSuffix(input.usageLimit, input.alternatives ?? [], guidance)}`;
}

/** Reads current provider snapshots from {@link ProviderRegistry}, falling back to empty on error. */
export const readProviderSnapshots = Effect.fn("UsageLimitStatus.readProviderSnapshots")(
  function* () {
    const registry = yield* ProviderRegistry;
    return yield* registry.getProviders.pipe(
      Effect.orElseSucceed((): ReadonlyArray<ServerProvider> => []),
    );
  },
);

export type UsageLimitSelection = Pick<ModelSelection, "instanceId" | "model">;
