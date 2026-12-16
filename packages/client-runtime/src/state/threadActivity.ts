import {
  ApprovalRequestId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ServerConfig,
  type ServerProvider,
  type ThreadId,
  type TurnId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import {
  parseContactChangeRequest,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import { parseCredentialRequest, type CredentialRequest } from "@t3tools/shared/credentialRequest";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  parseResponseApprovalPrompt,
  type ResponseApprovalPrompt,
} from "@t3tools/shared/responseApprovalPrompt";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import {
  classifyThreadPause,
  isChatPauseUiSuppressed,
  isPausedFailedSession,
  isUsageLockedError,
  isUsageLockedPauseReason,
  type ThreadPauseReason,
} from "@t3tools/shared/threadPause";
import { threadNextTurnInstanceId } from "@t3tools/shared/threadAssignment";

export { threadNextTurnInstanceId };
import {
  isStalePendingRequestFailureDetail,
  isStaleUserInputFailureDetail,
} from "@t3tools/shared/pendingRequests";

import { modelClassOf } from "./modelClass.ts";
import { selectModelWithHighEffort } from "./modelSelection.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  isSharedBackendPoolThread,
  resolveSharedBackendModelSelection,
  type SharedBackendThreadKindLike,
} from "./sharedBackendSelectors.ts";
import {
  assignableProvider,
  isBulkSwitchableThread,
  providerAllowedForThread,
} from "./threadProviderAssignments.ts";

function inputActivityRequestId(activity: { readonly payload: unknown }): string | null {
  const payload = activity.payload;
  return typeof payload === "object" &&
    payload !== null &&
    "requestId" in payload &&
    typeof payload.requestId === "string"
    ? payload.requestId
    : null;
}

export function withoutRedundantAutoAnswerResolutions<
  Activity extends { readonly kind: string; readonly payload: unknown },
>(activities: readonly Activity[]): readonly Activity[] {
  const answered = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== "user-input.auto-answered") continue;
    const requestId = inputActivityRequestId(activity);
    if (requestId !== null) answered.add(requestId);
  }
  if (answered.size === 0) return activities;
  return activities.filter((activity) => {
    if (activity.kind !== "user-input.resolved") return true;
    const requestId = inputActivityRequestId(activity);
    return requestId === null || !answered.has(requestId);
  });
}

/** Generic reasoning receipts have no transcript body; the Working row owns that status. */
export function isReasoningStatusPlaceholder(activity: {
  readonly kind: string;
  readonly summary: string;
  readonly payload?: unknown;
}): boolean {
  if (activity.kind !== "reasoning.updated") return false;
  const isPlaceholder = (value: string) => /^(?:thinking|generating)?$/i.test(value.trim());
  if (!isPlaceholder(activity.summary)) return false;
  const payload = activity.payload;
  if (typeof payload !== "object" || payload === null) return true;
  const title = "title" in payload && typeof payload.title === "string" ? payload.title : "";
  const detail = "detail" in payload && typeof payload.detail === "string" ? payload.detail : "";
  return isPlaceholder(title) && isPlaceholder(detail);
}

/**
 * A persisted "Runtime error: Aborted" is the provider acknowledging our own
 * interrupt (OpenCode answers `session.abort` with a MessageAbortedError), not
 * a failure. 0.1.600 stopped recording new ones; rows written before it still
 * sat in threads as error cards, which read as "still getting the aborted error".
 */
export function isProviderInterruptionErrorActivity(activity: {
  readonly kind: string;
  readonly payload?: unknown;
}): boolean {
  if (activity.kind !== "runtime.error") {
    return false;
  }
  const message = (activity.payload as { readonly message?: unknown } | null | undefined)?.message;
  return typeof message === "string" && message.trim().toLowerCase() === "aborted";
}

/**
 * Failures a provider reported. The thread pauses for them and says so once, in
 * the pause card, so these rows stay out of the transcript, old ones included.
 */
export function isPausedProviderFailureActivity(activity: { readonly kind: string }): boolean {
  return (
    activity.kind === "runtime.error" ||
    activity.kind === "provider.turn.start.failed" ||
    activity.kind.startsWith("provider.failover.") ||
    activity.kind.startsWith("usage-guard.")
  );
}

export {
  classifyThreadPause,
  isChatPauseUiSuppressed,
  isPausedFailedSession,
  isUsageLockedError,
  isUsageLockedPauseReason,
  type ThreadPauseReason,
};

/** One short line for the pause card. `provider` is the name the person knows it by. */
export function describeThreadPause(reason: ThreadPauseReason, provider: string): string {
  switch (reason) {
    case "usage-limit":
      return `${provider} is out of usage`;
    case "out-of-credits":
      return `${provider} is out of credits`;
    case "access-refused":
      return `${provider} refused this request`;
    case "signed-out":
      return `${provider} isn't signed in`;
    case "model-unavailable":
      return "This model isn't available";
    case "provider-unavailable":
      return `${provider} isn't responding`;
    case "stopped":
      return `${provider} stopped`;
  }
}

export {
  hasPendingThreadWork,
  isSideChatSessionPreparing,
  isThreadSessionWorking,
  isThreadWorking,
  liveBackgroundTasks,
} from "@t3tools/shared/threadWorking";

/**
 * The transcript's working row while the turn has settled but the tasks it
 * started are still running, so the thread does not read as finished.
 */
export function describeRunningBackgroundTasks(count: number): string {
  return count === 1 ? "1 background task running" : `${count} background tasks running`;
}

/**
 * A persisted session failure is actionable even when no turn or output
 * survived. This is what a paused thread is: every provider failure ends here,
 * and the person chooses what happens next.
 *
 * Vibe-managed threads (whose lifecycle, retry, and model switching belong to
 * Vibe) and explicitly settled threads are excluded from user-facing pause UI
 * and chat-level usage-limit notifications.
 */
export function canResumeFailedThreadSession(
  thread:
    | {
        readonly id?: string | null | undefined;
        readonly settledOverride?: string | null | undefined;
        readonly session?:
          | {
              readonly threadId?: string | null | undefined;
              readonly status: string;
              readonly activeTurnId?: string | null | undefined;
              readonly lastError?: string | null | undefined;
            }
          | null
          | undefined;
        readonly pendingWork?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (isChatPauseUiSuppressed(thread)) return false;
  return isPausedFailedSession(thread);
}

/**
 * The other chats stopped on the same provider (and optionally model) as a
 * paused chat: the ones the same fix brings back. A chat the person stopped
 * has no `lastError` and is left alone, while a paused chat whose idle process
 * was reaped keeps its `lastError` and is still included.
 */
export function otherThreadsPausedOn<
  T extends {
    readonly id: string;
    readonly archivedAt?: string | null | undefined;
    readonly isSideChat?: boolean | undefined;
    readonly sideChatParentThreadId?: string | null | undefined;
    readonly projectId?: string | undefined;
    readonly modelSelection: { readonly instanceId: string; readonly model: string };
    readonly session?:
      | {
          readonly status: string;
          readonly activeTurnId?: string | null | undefined;
          readonly lastError?: string | null | undefined;
          readonly providerInstanceId?: string | null | undefined;
        }
      | null
      | undefined;
    readonly pendingWork?: unknown;
  },
>(
  threads: ReadonlyArray<T>,
  paused: {
    readonly threadId: string;
    readonly instanceId: string;
    readonly model?: string | null | undefined;
  },
): ReadonlyArray<T> {
  const byId = new Map(threads.map((thread) => [String(thread.id), thread]));
  return threads.filter((thread) => {
    if (thread.id === paused.threadId) return false;
    if (!canResumeFailedThreadSession(thread)) return false;
    if ((thread.archivedAt ?? null) !== null) return false;
    if (!isBulkSwitchableThread(thread, { getThread: (id) => byId.get(id) })) return false;
    const threadInstanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
    if (threadInstanceId !== paused.instanceId) return false;
    if (paused.model != null && thread.modelSelection.model !== paused.model) return false;
    return true;
  });
}

/**
 * True when a non-archived chat is currently paused on a usage or credit limit,
 * including after the idle session reaper stops the underlying provider process.
 */
export function isThreadUsageLocked(
  thread:
    | {
        readonly id?: string | null | undefined;
        readonly archivedAt?: string | null | undefined;
        readonly settledOverride?: string | null | undefined;
        readonly session?:
          | {
              readonly threadId?: string | null | undefined;
              readonly status: string;
              readonly activeTurnId?: string | null | undefined;
              readonly lastError?: string | null | undefined;
            }
          | null
          | undefined;
        readonly pendingWork?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!thread || (thread.archivedAt ?? null) !== null) return false;
  if (!canResumeFailedThreadSession(thread)) return false;
  return isUsageLockedError(thread.session?.lastError);
}

/**
 * Other non-archived chats paused on a usage or credit limit that are not
 * already stopped on the target model. Chats on `preferredInstanceId` lead
 * the returned list while preserving relative order within each group.
 */
export function otherUsageLockedThreads<
  T extends {
    readonly id: string;
    readonly archivedAt?: string | null | undefined;
    readonly modelSelection: { readonly instanceId: string; readonly model: string };
    readonly session?:
      | {
          readonly status: string;
          readonly activeTurnId?: string | null | undefined;
          readonly lastError?: string | null | undefined;
          readonly providerInstanceId?: string | null | undefined;
        }
      | null
      | undefined;
    readonly pendingWork?: unknown;
  },
>(
  threads: ReadonlyArray<T>,
  options: {
    readonly excludeThreadId: string;
    readonly targetInstanceId: string;
    readonly targetModel: string;
    readonly preferredInstanceId?: string | null | undefined;
    readonly restrictToInstanceId?: string | null | undefined;
  },
): ReadonlyArray<T> {
  const instanceOf = (thread: T) =>
    thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
  const matched = threads.filter((thread) => {
    if (thread.id === options.excludeThreadId) return false;
    if (!isThreadUsageLocked(thread)) return false;
    const threadInstanceId = instanceOf(thread);
    if (
      threadInstanceId === options.targetInstanceId &&
      thread.modelSelection.model === options.targetModel
    ) {
      return false;
    }
    if (options.restrictToInstanceId != null && threadInstanceId !== options.restrictToInstanceId) {
      return false;
    }
    return true;
  });
  if (options.preferredInstanceId == null) return matched;
  const preferred: T[] = [];
  const rest: T[] = [];
  for (const thread of matched) {
    if (instanceOf(thread) === options.preferredInstanceId) preferred.push(thread);
    else rest.push(thread);
  }
  return [...preferred, ...rest];
}

/** Where a chat stands when a bulk switch is offered for it. */
export type SwitchCandidateStatus = "paused" | "working" | "idle";

export function switchCandidateStatus(thread: {
  readonly session?:
    | {
        readonly status: string;
        readonly activeTurnId?: string | null | undefined;
        readonly lastError?: string | null | undefined;
      }
    | null
    | undefined;
  readonly pendingWork?: unknown;
}): SwitchCandidateStatus {
  if (canResumeFailedThreadSession(thread)) return "paused";
  const session = thread.session;
  return session?.status === "running" && (session.activeTurnId ?? null) !== null
    ? "working"
    : "idle";
}

export interface UsageLockedSwitchTarget {
  readonly environmentId: EnvironmentId;
  readonly thread: EnvironmentThreadShell;
  readonly targetSelection: ModelSelection;
  /** Non-null when this chat lives on another connected computer. */
  readonly environmentLabel: string | null;
  readonly status: SwitchCandidateStatus;
}

/**
 * Which chats a switch is offered for. By default only chats paused on a usage or
 * credit limit; `similar-config` offers every chat on the same provider kind and
 * model class (see `modelClassOf`), whatever its state.
 */
export type SwitchCandidateMatch = {
  readonly kind: "similar-config";
  readonly driver: string;
  readonly modelClass: string;
};

function resolveRemoteTargetForEnvironment(input: {
  readonly config: ServerConfig;
  readonly targetSelection: ModelSelection;
  readonly targetDriver: string | null;
  /** The chat being switched; a pool only takes chats it would run. */
  readonly thread: SharedBackendThreadKindLike;
}): { readonly provider: ServerProvider; readonly selection: ModelSelection } | null {
  const ready = input.config.providers.filter(assignableProvider);
  const sharedBackendMode = isSharedBackendChatMode(input.config.settings);
  const pools = (provider: ServerProvider) =>
    isProviderSharedBackendSupported(provider) && isSharedBackendPoolThread(input.thread, provider);

  if (sharedBackendMode) {
    const exactShared = ready.find(
      (provider) => provider.instanceId === input.targetSelection.instanceId && pools(provider),
    );
    const byDriverShared =
      exactShared !== undefined || !input.targetDriver
        ? []
        : ready.filter((provider) => provider.driver === input.targetDriver && pools(provider));
    const sharedProvider =
      exactShared ?? (byDriverShared.length === 1 ? byDriverShared[0] : undefined);
    if (sharedProvider) {
      const sharedSelection = resolveSharedBackendModelSelection(
        input.config.settings,
        input.config.providers,
        sharedProvider.instanceId,
      );
      if (
        sharedSelection &&
        sharedProvider.models.some((model) => model.slug === sharedSelection.model)
      ) {
        return {
          provider: sharedProvider,
          selection: sharedSelection,
        };
      }
      return null;
    }
  }

  const exact = ready.find(
    (provider) =>
      provider.instanceId === input.targetSelection.instanceId &&
      provider.models.some((model) => model.slug === input.targetSelection.model),
  );
  const byDriver =
    exact !== undefined || !input.targetDriver
      ? []
      : ready.filter(
          (provider) =>
            provider.driver === input.targetDriver &&
            provider.models.some((model) => model.slug === input.targetSelection.model),
        );
  const provider = exact ?? (byDriver.length === 1 ? byDriver[0] : undefined);
  if (!provider) return null;
  const model = provider.models.find((entry) => entry.slug === input.targetSelection.model);
  if (!model) return null;
  if (model.capabilities && input.targetSelection.options) {
    const options = buildProviderOptionSelectionsFromDescriptors(
      getProviderOptionDescriptors({
        caps: model.capabilities,
        selections: input.targetSelection.options,
      }),
    );
    return {
      provider,
      selection: {
        instanceId: provider.instanceId,
        model: model.slug,
        ...(options ? { options } : {}),
      },
    };
  }
  return {
    provider,
    selection: selectModelWithHighEffort(
      input.targetSelection,
      { instanceId: provider.instanceId, model: model.slug },
      model.capabilities,
    ),
  };
}

/**
 * The account a bulk switch reads a chat as being on. A chat paused on a usage
 * limit is on the account it stopped on: a saved assignment does not resume
 * it, so it must stay listed until it is. Every other chat is on the account
 * its next turn runs on, which is its saved assignment once it is idle.
 */
function switchSourceInstanceId(thread: EnvironmentThreadShell): string {
  return isThreadUsageLocked(thread)
    ? (thread.session?.providerInstanceId ?? thread.modelSelection.instanceId)
    : threadNextTurnInstanceId(thread);
}

/**
 * Finds every other non-archived chat currently paused on a usage or credit
 * limit across all connected environments that support bulk resume and can run
 * the chosen target model (respecting per-thread model access policies).
 *
 * Ordering puts same-environment + same-provider chats first, then other
 * same-environment usage-locked chats, then remote-environment chats.
 */
export function findUsageLockedSwitchTargets(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly excludeThreadId: ThreadId;
  readonly preferredInstanceId?: string | null | undefined;
  readonly targetSelection: ModelSelection;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly configsByEnvironment: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly excludeKeys?: ReadonlySet<string> | undefined;
  readonly match?: SwitchCandidateMatch | undefined;
}): ReadonlyArray<UsageLockedSwitchTarget> {
  const sourceConfig = input.configsByEnvironment.get(input.sourceEnvironmentId);
  const targetDriver =
    sourceConfig?.providers.find((entry) => entry.instanceId === input.targetSelection.instanceId)
      ?.driver ?? null;
  const threadsByEnvAndId = new Map<string, EnvironmentThreadShell>(
    input.threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]),
  );
  // Keyed by environment and the chat's pooling inputs (kind and access mode):
  // side chats, agents and chats outside a provider's pooled access modes keep
  // the chosen model instead of the pool's.
  const resolvedByEnv = new Map<
    string,
    {
      readonly config: ServerConfig;
      readonly provider: ServerProvider | undefined;
      readonly selection: ModelSelection;
    } | null
  >();

  const resolveForEnv = (envId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const kindPools = isSharedBackendPoolThread(thread);
    const cacheKey = `${envId}:${kindPools}:${thread.runtimeMode}`;
    const cached = resolvedByEnv.get(cacheKey);
    if (cached !== undefined) return cached;
    const environmentConfig = input.configsByEnvironment.get(envId);
    if (
      !environmentConfig ||
      environmentConfig.environment.capabilities.pausedThreadBulkResume !== true
    ) {
      resolvedByEnv.set(cacheKey, null);
      return null;
    }
    const config: ServerConfig = kindPools
      ? environmentConfig
      : {
          ...environmentConfig,
          settings: { ...environmentConfig.settings, chatMode: "standard" },
        };
    if (envId === input.sourceEnvironmentId) {
      const provider = config.providers.find(
        (entry) => entry.instanceId === input.targetSelection.instanceId,
      );
      const selection =
        isSharedBackendChatMode(config.settings) &&
        isProviderSharedBackendSupported(provider) &&
        isSharedBackendPoolThread(thread, provider) &&
        provider
          ? (resolveSharedBackendModelSelection(
              config.settings,
              config.providers,
              provider.instanceId,
            ) ?? input.targetSelection)
          : input.targetSelection;
      const resolved = {
        config,
        provider,
        selection,
      };
      resolvedByEnv.set(cacheKey, resolved);
      return resolved;
    }
    const remote = resolveRemoteTargetForEnvironment({
      config,
      targetSelection: input.targetSelection,
      targetDriver,
      thread,
    });
    const resolved = remote === null ? null : { config, ...remote };
    resolvedByEnv.set(cacheKey, resolved);
    return resolved;
  };

  const preferredSameEnv: UsageLockedSwitchTarget[] = [];
  const otherSameEnv: UsageLockedSwitchTarget[] = [];
  const remoteEnv: UsageLockedSwitchTarget[] = [];

  for (const thread of input.threads) {
    if (thread.environmentId === input.sourceEnvironmentId && thread.id === input.excludeThreadId) {
      continue;
    }
    const threadKey = `${thread.environmentId}:${thread.id}`;
    if (input.excludeKeys?.has(threadKey)) continue;
    if (
      !isBulkSwitchableThread(thread, {
        getThread: (id) => threadsByEnvAndId.get(`${thread.environmentId}:${id}`),
      })
    ) {
      continue;
    }
    if (input.match === undefined) {
      if (!isThreadUsageLocked(thread)) continue;
    } else if ((thread.archivedAt ?? null) !== null) {
      continue;
    }

    const resolved = resolveForEnv(thread.environmentId, thread);
    if (!resolved) continue;

    const threadInstanceId = switchSourceInstanceId(thread);
    if (input.match !== undefined) {
      const threadDriver = resolved.config.providers.find(
        (entry) => entry.instanceId === threadInstanceId,
      )?.driver;
      if (
        threadDriver !== input.match.driver ||
        modelClassOf(thread.modelSelection.model) !== input.match.modelClass
      ) {
        continue;
      }
    }
    if (
      threadInstanceId === resolved.selection.instanceId &&
      thread.modelSelection.model === resolved.selection.model
    ) {
      continue;
    }

    const policies = resolved.config.settings.threadModelPolicies;
    if (resolved.provider && policies && Object.keys(policies).length > 0) {
      const allowed = providerAllowedForThread(thread, resolved.provider, policies, (id) =>
        threadsByEnvAndId.get(`${thread.environmentId}:${id}`),
      );
      if (!allowed.models.some((model) => model.slug === resolved.selection.model)) {
        continue;
      }
    }

    const target: UsageLockedSwitchTarget = {
      environmentId: thread.environmentId,
      thread,
      targetSelection: resolved.selection,
      environmentLabel:
        thread.environmentId === input.sourceEnvironmentId
          ? null
          : resolved.config.environment.label,
      status: switchCandidateStatus(thread),
    };

    if (thread.environmentId === input.sourceEnvironmentId) {
      if (input.preferredInstanceId != null && threadInstanceId === input.preferredInstanceId) {
        preferredSameEnv.push(target);
      } else {
        otherSameEnv.push(target);
      }
    } else {
      remoteEnv.push(target);
    }
  }

  return [...preferredSameEnv, ...otherSameEnv, ...remoteEnv];
}

export interface UsageLockedSwitchChoice {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetSelection: ModelSelection;
  readonly title: string;
  readonly currentModelLabel: string;
  readonly status: SwitchCandidateStatus;
  readonly projectId: EnvironmentThreadShell["projectId"];
  /** Non-null when this chat lives on another connected computer. */
  readonly environmentLabel: string | null;
  readonly updatedAt: string;
}

export interface UsageLockedEnvironmentBatch {
  readonly environmentId: EnvironmentId;
  readonly targetSelection: ModelSelection;
  readonly threadIds: ReadonlyArray<ThreadId>;
}

/**
 * Formats discovered usage-locked switch targets into user-facing choices
 * shared by web and mobile dialogs.
 */
export function formatUsageLockedSwitchChoices(input: {
  readonly targets: ReadonlyArray<UsageLockedSwitchTarget>;
  readonly configsByEnvironment: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly fallbackProviders?: ReadonlyArray<ServerProvider> | undefined;
  readonly formatProviderLabel?: ((provider: ServerProvider) => string) | undefined;
}): ReadonlyArray<UsageLockedSwitchChoice> {
  return input.targets.map((target) => {
    const envProviders =
      input.configsByEnvironment.get(target.environmentId)?.providers ??
      input.fallbackProviders ??
      [];
    const instanceId = switchSourceInstanceId(target.thread);
    const provider = envProviders.find((entry) => entry.instanceId === instanceId);
    const providerLabel = provider
      ? (input.formatProviderLabel?.(provider) ?? provider.displayName ?? provider.driver)
      : String(instanceId);
    const modelLabel =
      provider?.models.find((entry) => entry.slug === target.thread.modelSelection.model)?.name ??
      target.thread.modelSelection.model;
    const baseLabel = `${providerLabel} · ${modelLabel}`;
    return {
      id: `${target.environmentId}:${target.thread.id}`,
      environmentId: target.environmentId,
      threadId: target.thread.id,
      targetSelection: target.targetSelection,
      title: target.thread.title,
      currentModelLabel: target.environmentLabel
        ? `${target.environmentLabel} · ${baseLabel}`
        : baseLabel,
      status: target.status,
      projectId: target.thread.projectId,
      environmentLabel: target.environmentLabel,
      updatedAt: target.thread.updatedAt,
    };
  });
}

/**
 * Groups selected usage-locked switch choices by target environment so each
 * host receives one ordered bulk-resume request.
 */
export function groupUsageLockedChoicesByEnvironment(
  choices: ReadonlyArray<
    Pick<UsageLockedSwitchChoice, "environmentId" | "threadId" | "targetSelection">
  >,
): ReadonlyArray<UsageLockedEnvironmentBatch> {
  const byEnvironment = new Map<
    EnvironmentId,
    { readonly targetSelection: ModelSelection; readonly threadIds: ThreadId[] }
  >();
  for (const choice of choices) {
    const existing = byEnvironment.get(choice.environmentId);
    if (existing) {
      existing.threadIds.push(choice.threadId);
    } else {
      byEnvironment.set(choice.environmentId, {
        targetSelection: choice.targetSelection,
        threadIds: [choice.threadId],
      });
    }
  }
  return [...byEnvironment.entries()].map(([environmentId, group]) => ({
    environmentId,
    targetSelection: group.targetSelection,
    threadIds: group.threadIds,
  }));
}

export async function runResumeIncompleteTurn(input: {
  readonly inFlightRef: { current: boolean };
  readonly send: (message: typeof RESUME_PROMPT) => Promise<void>;
}): Promise<boolean> {
  if (input.inFlightRef.current) return false;
  input.inFlightRef.current = true;
  try {
    await input.send(RESUME_PROMPT);
    return true;
  } finally {
    input.inFlightRef.current = false;
  }
}

/** Older saved sessions retain this informational fallback notice in their history. */
export function isRoutineMusePollingNotice(activity: {
  readonly kind: string;
  readonly summary: string;
  readonly payload?: unknown;
}): boolean {
  if (activity.kind !== "runtime.warning") return false;
  const notice =
    "Muse live streaming is unavailable for this saved session. Activity will refresh every five seconds.";
  if (activity.summary.trim() === notice) return true;
  const payload = activity.payload;
  if (typeof payload !== "object" || payload === null) return false;
  const message =
    "message" in payload && typeof payload.message === "string"
      ? payload.message.trim()
      : activity.summary.trim();
  if (message === notice) return true;
  return (
    message === "Muse live streaming could not be reattached." &&
    "detail" in payload &&
    typeof payload.detail === "string" &&
    payload.detail.includes("unknown cursor anchor")
  );
}

/** Longest preview a folded thought shows; the row truncates it further to fit. */
const THOUGHT_EXCERPT_MAX_CHARS = 160;
/**
 * Single-line plain thoughts up to this length stay inline without an expand
 * control on mobile, where measuring single-line truncation reliably before
 * paint is not available across platforms.
 */
export const SHORT_INLINE_THOUGHT_MAX_CHARS = 90;

const MARKDOWN_LINK_PATTERN = /\[[^\]\r\n]+\]\([^)\r\n]+\)/u;

export interface FoldedThoughtPreview {
  readonly excerpt: string;
  /**
   * True when expanding reveals content not already shown in `excerpt`:
   * additional lines, text past the excerpt cap, code fences, or links.
   */
  readonly hasHiddenContent: boolean;
}

function cleanThoughtLine(rawLine: string): string {
  return rawLine
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/u, "")
    .replace(/[*_`~]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Preview a folded thought by its first line of prose, with markdown markers
 * dropped, and report whether expanding it would show anything more.
 */
export function describeFoldedThought(text: string): FoldedThoughtPreview {
  let firstRawLine: string | null = null;
  let firstCleanLine: string | null = null;
  let hasMoreLines = false;
  for (const rawLine of text.split("\n")) {
    if (rawLine.trim().length === 0) continue;
    const cleaned = cleanThoughtLine(rawLine);
    if (cleaned.length === 0) {
      // A markdown-only line (such as a code fence) still carries structure.
      if (firstCleanLine !== null) {
        hasMoreLines = true;
        break;
      }
      continue;
    }
    if (firstCleanLine === null) {
      firstRawLine = rawLine;
      firstCleanLine = cleaned;
    } else {
      hasMoreLines = true;
      break;
    }
  }
  if (firstCleanLine === null) {
    return { excerpt: "", hasHiddenContent: false };
  }
  const clippedByCap = firstCleanLine.length > THOUGHT_EXCERPT_MAX_CHARS;
  const excerpt = clippedByCap
    ? `${firstCleanLine.slice(0, THOUGHT_EXCERPT_MAX_CHARS).trimEnd()}…`
    : firstCleanLine;
  const hasHiddenContent =
    hasMoreLines ||
    clippedByCap ||
    (firstRawLine !== null && MARKDOWN_LINK_PATTERN.test(firstRawLine));
  return { excerpt, hasHiddenContent };
}

/**
 * The line a folded thought shows: its first line of prose, with markdown
 * markers dropped, so a thought that opens with a bold heading previews as
 * that heading.
 */
export function thoughtExcerpt(text: string): string {
  return describeFoldedThought(text).excerpt;
}

/**
 * Strips inline markdown punctuation from a single-line activity preview so
 * subagent summaries read as clean prose rather than raw `**bold**` syntax.
 */
export function stripInlineMarkdownPreview(value: string): string {
  return value
    .replace(/^\s*#{1,6}\s+/u, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/__([^_]+)__/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

function normalizeOutputPreviewComparison(value: string): string {
  return stripInlineMarkdownPreview(value)
    .replace(/(?:\.\.\.|…)+$/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/**
 * Decides whether a tool/task output modal should render a subtitle `preview`
 * above its `output` body. Suppresses the subtitle when it merely repeats or
 * prefixes the body (such as a truncated task summary), while keeping distinct
 * metadata like a shell command above its stdout.
 */
export function shouldShowToolOutputPreview(
  preview: string | null | undefined,
  output: string | null | undefined,
): boolean {
  if (!preview?.trim()) return false;
  const normPreview = normalizeOutputPreviewComparison(preview);
  if (normPreview.length === 0) return false;
  if (!output?.trim()) return true;
  const normOutput = normalizeOutputPreviewComparison(output);
  if (normOutput.length === 0) return true;
  if (normPreview === normOutput) return false;
  if (normOutput.startsWith(normPreview)) return false;
  if (normPreview.length >= 12 && normOutput.includes(normPreview)) return false;
  return true;
}

const MARKDOWN_PROSE_PATTERN =
  /(?:\*\*[^*\n]+\*\*|__[^_\n]+__|^#{1,6}\s+\S|\[[^\]\n]+\]\([^)\n]+\)|^\s*(?:[-*+]|\d+\.)\s+\*\*)/mu;

/**
 * Chooses markdown rendering over raw monospace `<pre>` for prose/subagent
 * outputs while leaving command stdout, JSON, and plain tool logs monospace.
 */
export function shouldRenderActivityOutputAsMarkdown(input: {
  readonly outputFormat?: "markdown" | "plain" | undefined;
  readonly sourceActivityKind?: string | undefined;
  readonly content: string;
}): boolean {
  if (input.outputFormat === "markdown") return true;
  if (input.outputFormat === "plain") return false;
  if (
    input.sourceActivityKind === "task.completed" ||
    input.sourceActivityKind === "reasoning.updated"
  ) {
    return MARKDOWN_PROSE_PATTERN.test(input.content);
  }
  return false;
}

export interface PendingApproval {
  readonly requestId: ApprovalRequestId;
  readonly requestKind: "command" | "file-read" | "file-change";
  readonly createdAt: string;
  readonly detail?: string;
}

export interface PendingUserInput {
  readonly requestId: ApprovalRequestId;
  readonly createdAt: string;
  readonly questions: ReadonlyArray<UserInputQuestion>;
  /** The turn that raised it; null when the activity carried none. */
  readonly turnId: TurnId | null;
  /** Set when an agent asked the person to sign in: the card collects it instead. */
  readonly credentialRequest?: CredentialRequest;
  /** Set when an agent recommended adding or updating a contact in Contacts. */
  readonly contactChangeRequest?: ContactChangeRequest;
  /** Set when a settled response asked the person a question needing approval/reply. */
  readonly responseApproval?: ResponseApprovalPrompt;
}

export interface PendingUserInputDraftAnswer {
  readonly selectedOptionLabel?: string;
  readonly customAnswer?: string;
}

function compareActivityLifecycleRank(kind: string): number {
  if (kind.endsWith(".started") || kind === "tool.started") return 0;
  if (kind.endsWith(".progress") || kind.endsWith(".updated")) return 1;
  if (kind.endsWith(".completed") || kind.endsWith(".resolved")) return 2;
  return 1;
}

export function compareActivitiesByOrder(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
  if (createdAtComparison !== 0) return createdAtComparison;

  const lifecycleRankComparison =
    compareActivityLifecycleRank(left.kind) - compareActivityLifecycleRank(right.kind);
  if (lifecycleRankComparison !== 0) return lifecycleRankComparison;

  return left.id.localeCompare(right.id);
}

export function requestKindFromRequestType(
  requestType: unknown,
): PendingApproval["requestKind"] | null {
  switch (requestType) {
    case "command_execution_approval":
    case "exec_command_approval":
    case "dynamic_tool_call":
      return "command";
    case "file_read_approval":
      return "file-read";
    case "file_change_approval":
    case "apply_patch_approval":
      return "file-change";
    default:
      return null;
  }
}

function parseUserInputQuestions(
  payload: Record<string, unknown> | null,
): ReadonlyArray<UserInputQuestion> | null {
  const questions = payload?.questions;
  if (!Array.isArray(questions)) return null;
  const parsed = questions
    .map<UserInputQuestion | null>((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const question = entry as Record<string, unknown>;
      if (
        typeof question.id !== "string" ||
        typeof question.header !== "string" ||
        typeof question.question !== "string" ||
        !Array.isArray(question.options)
      ) {
        return null;
      }
      const options = question.options
        .map<UserInputQuestion["options"][number] | null>((option) => {
          if (!option || typeof option !== "object") return null;
          const record = option as Record<string, unknown>;
          if (typeof record.label !== "string" || typeof record.description !== "string") {
            return null;
          }
          return { label: record.label, description: record.description };
        })
        .filter((option): option is UserInputQuestion["options"][number] => option !== null);
      return {
        id: question.id,
        header: question.header,
        question: question.question,
        options,
        multiSelect: question.multiSelect === true,
      };
    })
    .filter((question): question is UserInputQuestion => question !== null);
  return parsed.length > 0 ? parsed : null;
}

export function derivePendingApprovals(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): PendingApproval[] {
  const openByRequestId = new Map<ApprovalRequestId, PendingApproval>();
  const ordered = activities
    .filter(
      (activity) =>
        activity.kind === "approval.requested" ||
        activity.kind === "approval.resolved" ||
        activity.kind === "provider.approval.respond.failed",
    )
    .toSorted(compareActivitiesByOrder);

  for (const activity of ordered) {
    const payload =
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId =
      payload && typeof payload.requestId === "string" && payload.requestId.length > 0
        ? ApprovalRequestId.make(payload.requestId)
        : null;
    const requestKind =
      payload &&
      (payload.requestKind === "command" ||
        payload.requestKind === "file-read" ||
        payload.requestKind === "file-change")
        ? payload.requestKind
        : payload
          ? requestKindFromRequestType(payload.requestType)
          : null;
    const detail = payload && typeof payload.detail === "string" ? payload.detail : undefined;

    if (activity.kind === "approval.requested" && requestId && requestKind) {
      openByRequestId.set(requestId, {
        requestId,
        requestKind,
        createdAt: activity.createdAt,
        ...(detail ? { detail } : {}),
      });
      continue;
    }

    if (activity.kind === "approval.resolved" && requestId) {
      openByRequestId.delete(requestId);
      continue;
    }

    if (
      activity.kind === "provider.approval.respond.failed" &&
      requestId &&
      isStalePendingRequestFailureDetail(detail, { includeUnboundSession: false })
    ) {
      openByRequestId.delete(requestId);
    }
  }

  return [...openByRequestId.values()].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
}

/**
 * Questions still waiting on the person, prioritizing live current-turn
 * questions ahead of stale prior-turn questions, then oldest first.
 */
export function derivePendingUserInputs(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  currentTurnId?: TurnId | null,
): PendingUserInput[] {
  const openByRequestId = new Map<ApprovalRequestId, PendingUserInput>();
  const ordered = activities
    .filter(
      (activity) =>
        activity.kind === "user-input.requested" ||
        activity.kind === "user-input.resolved" ||
        activity.kind === "provider.user-input.respond.failed",
    )
    .toSorted(compareActivitiesByOrder);

  for (const activity of ordered) {
    const payload =
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId =
      payload && typeof payload.requestId === "string" && payload.requestId.length > 0
        ? ApprovalRequestId.make(payload.requestId)
        : null;
    const detail = payload && typeof payload.detail === "string" ? payload.detail : undefined;

    if (activity.kind === "user-input.requested" && requestId) {
      const questions = parseUserInputQuestions(payload);
      if (!questions) continue;
      const credentialRequest = parseCredentialRequest(payload);
      const contactChangeRequest = parseContactChangeRequest(payload);
      const responseApproval = parseResponseApprovalPrompt(payload);
      openByRequestId.set(requestId, {
        requestId,
        createdAt: activity.createdAt,
        questions,
        turnId: activity.turnId ?? null,
        ...(credentialRequest ? { credentialRequest } : {}),
        ...(contactChangeRequest ? { contactChangeRequest } : {}),
        ...(responseApproval ? { responseApproval } : {}),
      });
      continue;
    }

    if (activity.kind === "user-input.resolved" && requestId) {
      openByRequestId.delete(requestId);
      continue;
    }

    if (
      activity.kind === "provider.user-input.respond.failed" &&
      requestId &&
      isStaleUserInputFailureDetail(detail)
    ) {
      openByRequestId.delete(requestId);
    }
  }

  const isCurrent = (pending: PendingUserInput) =>
    currentTurnId != null && pending.turnId === currentTurnId;
  return [...openByRequestId.values()].toSorted(
    (left, right) =>
      Number(isCurrent(right)) - Number(isCurrent(left)) ||
      left.createdAt.localeCompare(right.createdAt),
  );
}

function normalizePendingDraftAnswer(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function setPendingUserInputCustomAnswer(
  draft: PendingUserInputDraftAnswer | undefined,
  customAnswer: string,
): PendingUserInputDraftAnswer {
  const selectedOptionLabel =
    customAnswer.trim().length > 0 ? undefined : draft?.selectedOptionLabel;
  return {
    customAnswer,
    ...(selectedOptionLabel ? { selectedOptionLabel } : {}),
  };
}

export function buildPendingUserInputAnswers(
  questions: ReadonlyArray<UserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): Record<string, string> | null {
  const answers: Record<string, string> = {};
  for (const question of questions) {
    const draft = draftAnswers[question.id];
    const answer =
      normalizePendingDraftAnswer(draft?.customAnswer) ??
      normalizePendingDraftAnswer(draft?.selectedOptionLabel);
    if (!answer) return null;
    answers[question.id] = answer;
  }
  return answers;
}
