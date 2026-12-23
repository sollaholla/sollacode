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
import { windowCoversModel, type ProviderUsageWindow } from "@t3tools/shared/providerUsageWindows";
import {
  classifyThreadPause,
  isPausedFailedSession,
  isUsageLockedError,
} from "@t3tools/shared/threadPause";
import { isThreadWorking } from "@t3tools/shared/threadWorking";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  assessProviderUsage,
  isBlockingWindowForModel,
  isProviderUsable,
  isWindowExhausted,
} from "./providerUsagePolicy.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

const MAX_DETAIL_CHARS = 300;
const MAX_ALTERNATIVE_PROVIDERS = 4;
/** Threshold for matching a cached window's reset time to a newly paused session. */
const PAUSED_SESSION_RESET_FALLBACK_PERCENT = 95;

const shortened = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const toIsoDateTime = (ms: number | null | undefined): IsoDateTime | undefined => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return undefined;
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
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

function latestFutureReset(
  windows: ReadonlyArray<ProviderUsageWindow>,
  nowMs: number,
): IsoDateTime | undefined {
  const future = windows
    .map((window) => window.resetAt)
    .filter((resetAt): resetAt is number => resetAt !== null && resetAt > nowMs);
  return future.length > 0 ? toIsoDateTime(Math.max(...future)) : undefined;
}

function formatExhaustedWindowLabels(
  windows: ReadonlyArray<ProviderUsageWindow>,
): string | undefined {
  if (windows.length === 0) return undefined;
  return windows
    .map((window) =>
      window.usedPercent !== null
        ? `${window.label} at ${Math.round(window.usedPercent)}%`
        : `${window.label} exhausted`,
    )
    .join(", ");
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

  const assessment = assessProviderUsage(provider, nowMs);
  if (assessment.sessionScoped) return null;

  const accountLabel = safeAccountLabel(provider);
  const providerName = providerDisplayName(provider, provider.instanceId);
  const model = selection.model?.trim() || undefined;

  if (assessment.exhausted && !assessment.claudeExtraUsage) {
    const blockingWindows = assessment.everyScopeExhausted
      ? assessment.scoped.map(({ window }) => window)
      : assessment.exhaustedAccountWindows;
    const nearLimitAccountWindows = assessment.accountWindows.filter(
      (window) =>
        window.usedPercent !== null && window.usedPercent >= PAUSED_SESSION_RESET_FALLBACK_PERCENT,
    );
    const resetsAt =
      latestFutureReset(blockingWindows, nowMs) ??
      latestFutureReset(nearLimitAccountWindows, nowMs);
    const detail =
      formatExhaustedWindowLabels(blockingWindows) ??
      (provider.accountUsageStatus?.message
        ? shortened(provider.accountUsageStatus.message, MAX_DETAIL_CHARS)
        : undefined);
    return {
      reason: assessment.deepCodeOutOfCredit ? "out-of-credits" : "usage-limit",
      providerInstanceId: provider.instanceId,
      providerName,
      ...(accountLabel ? { accountLabel } : {}),
      ...(model ? { model } : {}),
      ...(resetsAt ? { resetsAt } : {}),
      ...(detail ? { detail } : {}),
      source: "provider-exhausted",
    };
  }

  // Per-model pool exhaustion (e.g., Antigravity model families or Claude Fable/Opus/Sonnet
  // pools) while the rest of the account still has headroom. Account-wide windows are already
  // handled above, so only explicitly model-scoped windows are checked here (preventing
  // non-blocking Claude windows such as `overage` or `seven_day_oauth_apps` from blocking turns),
  // and exhaustion requires `isWindowExhausted` (`usedPercent >= 100`) rather than rounded `0%`.
  if (model && !assessment.fallbackBalance && !assessment.claudeExtraUsage) {
    const exhaustedForModel = assessment.scoped
      .filter(
        ({ scope, window }) =>
          scope !== null && isWindowExhausted(window, nowMs) && windowCoversModel(window, model),
      )
      .map(({ window }) => window);
    if (exhaustedForModel.length > 0) {
      const resetsAt = latestFutureReset(exhaustedForModel, nowMs);
      const detail = formatExhaustedWindowLabels(exhaustedForModel);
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

  return null;
}

/**
 * Why a message from another chat can't be sent, or null when it can. An idle
 * chat is woken by it, the same as by a message the person types. Readiness is
 * independent of quota. Never echo provider diagnostics or account data.
 */
export function consultSendBlock(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  thread?: OrchestrationThreadShell,
  /** See `ProjectionSnapshotQueryShape.isThreadStoppedByPerson`. */
  stoppedByPerson = false,
): string | null {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider) return "the selected provider is missing";
  if (!provider.enabled || provider.status === "disabled")
    return "the selected provider is disabled";
  if (!provider.installed) return "the selected provider is not installed";
  if (provider.auth.status === "unauthenticated") return "the selected provider is signed out";
  if (!isProviderUsable(provider) || provider.status === "error" || provider.modelAccess) {
    return "the selected provider is unavailable";
  }
  if (!thread || thread.settledOverride === "settled") return null;
  const session = thread.session;
  if (session?.providerInstanceId && session.providerInstanceId !== selection.instanceId)
    return null;
  if (isPausedFailedSession(thread)) {
    const reason = classifyThreadPause(session?.lastError?.slice(0, 4096) ?? "");
    return "the chat is paused (" + reason.replaceAll("-", " ") + ")";
  }
  // `stopped` alone only says that no provider process runs: every idle chat ends
  // up there, and the next message starts one again.
  if (session?.status === "stopped" && !session.activeTurnId && !thread.pendingWork) {
    if (stoppedByPerson) return "the chat was stopped and nobody has continued it";
    if (thread.latestTurn?.state === "error") return "the chat's last turn failed";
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
  > & {
    readonly settledOverride?: OrchestrationThreadShell["settledOverride"];
  },
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  options: { readonly checkProviderHeadroom?: boolean } = {},
): UsageLimitPauseInfo | null {
  const switchedInstance =
    thread.session?.providerInstanceId != null &&
    thread.session.providerInstanceId !== thread.modelSelection.instanceId;

  if (
    thread.settledOverride !== "settled" &&
    !switchedInstance &&
    isPausedFailedSession(thread) &&
    isUsageLockedError(thread.session?.lastError)
  ) {
    const lastError = thread.session!.lastError!.trim();
    const pauseReason = classifyThreadPause(lastError);
    const reason = pauseReason === "out-of-credits" ? "out-of-credits" : "usage-limit";
    const instanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    const model = thread.modelSelection.model?.trim() || undefined;
    const providerLimit = findProviderUsageLimit({ instanceId, model }, providers, nowMs);

    // Only fall back to reset timestamps from blocking-eligible windows covering this
    // thread's model that are already exhausted or near-exhausted (>= 95%), so a healthy
    // weekly window never fabricates a multi-day reset time for a 5-hour session pause.
    let resetsAt = providerLimit?.resetsAt;
    if (resetsAt === undefined && provider !== undefined) {
      const assessment = assessProviderUsage(provider, nowMs);
      const blockingLive = assessment.live.filter((window) =>
        isBlockingWindowForModel(assessment.driver, window, model),
      );
      const exhaustedBlocking = blockingLive.filter((window) => isWindowExhausted(window, nowMs));
      const nearLimitBlocking = blockingLive.filter(
        (window) =>
          window.usedPercent !== null &&
          window.usedPercent >= PAUSED_SESSION_RESET_FALLBACK_PERCENT,
      );
      resetsAt =
        latestFutureReset(exhaustedBlocking, nowMs) ?? latestFutureReset(nearLimitBlocking, nowMs);
    }

    const accountLabel = safeAccountLabel(provider);
    return {
      reason,
      providerInstanceId: instanceId,
      providerName: providerDisplayName(provider, instanceId, thread.session?.providerName),
      ...(accountLabel ? { accountLabel } : {}),
      ...(model ? { model } : {}),
      ...(resetsAt ? { resetsAt } : {}),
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
