/**
 * Pure helpers for the provider command reactor: error classification, turn
 * start recovery verdicts, history-recovery bookkeeping, continuation
 * counting, and the feed copy the reactor writes. Kept apart from the reactor
 * layer so they can be unit tested without building the Effect runtime.
 */
import {
  splitQuestionPreference,
  CHANGED_ANSWER_PREFIX,
  formatUserInputResponseQuestion,
  USER_INPUT_RESPONSE_ID_PREFIX,
  USER_INPUT_RESPONSE_PREFIX,
} from "@t3tools/shared/userMessagePresentation";
import { getProviderOrchestrationCapabilities } from "../../provider/providerCapabilities.ts";
import {
  MessageId,
  ModelSelection,
  type OrchestrationEvent,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  ProviderDriverKind,
  type OrchestrationSession,
  ThreadId,
  type ProviderSession,
  type RuntimeMode,
  type TurnId,
  type ProviderInteractionMode,
  UserInputQuestion,
} from "@t3tools/contracts";
import {
  ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
  actionApprovalAnswerFromUnknown,
  isActionApprovalQuestion,
} from "@t3tools/shared/actionApproval";
import {
  contactChangeAnswerFromUnknown,
  parseContactChangeRequest,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import {
  credentialRequestAnswerFromUnknown,
  parseCredentialRequest,
} from "@t3tools/shared/credentialRequest";
import {
  isStaleUserInputFailureDetail,
  isUnknownPendingApprovalDetail,
  isUnknownPendingUserInputDetail,
} from "@t3tools/shared/pendingRequests";
import {
  isResponseApprovalRequestId,
  isResponseApprovalResponseMessageId,
  parseResponseApprovalPrompt,
  RESPONSE_APPROVAL_QUESTION_ID,
  responseApprovalAnswerFromUnknown,
  type ResponseApprovalAnswer,
  type ResponseApprovalPrompt,
} from "@t3tools/shared/responseApprovalPrompt";
import {
  formatAnswerValue,
  isUserQuestionRequestId,
  USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/userQuestionPrompt";
import { WORKTREE_BRANCH_PREFIX } from "@t3tools/shared/git";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import { isChatReplySupersedeableUserInputRequestId } from "../../agentMode/openUserInputRequests.ts";
import { isAsyncQuestionRequestId } from "../../provider/asyncQuestions.ts";

import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderValidationError,
} from "../../provider/Errors.ts";
import type { ProviderServiceError } from "../../provider/Errors.ts";
import {
  agentLoopSignedOffSinceUserIntent,
  isAgentAutoResumeMessageId,
  isSyntheticAgentLoopUserMessage,
  isUserScheduledPromptMessageId,
  startupResumeSourceTurnId,
} from "../agentModeContinuation.ts";
import { isBrowserTabCleanupMessageId } from "@t3tools/shared/browserTabCleanup";
import { isHeldMessageId } from "@t3tools/shared/heldMessages";
import {
  isProjectStorageCleanupMessageId,
  isTextingNudgeMessageId,
} from "@t3tools/shared/automaticMessages";
import { isProjectCheckMessageId } from "@t3tools/shared/projectCheck";
import { isResponseRequestNudgeMessageId } from "@t3tools/shared/responseApprovalPrompt";

/**
 * Feed row appended when a provider rejected the session history outright
 * (context overflow, oversized transcript) and the thread continued in a fresh
 * session with a digest. Ingestion hides the raw provider error for the same
 * failure; this notice is the user-facing record of what happened.
 */
export const PROVIDER_HISTORY_RESET_ACTIVITY_KIND = "provider.history.reset";
export const PROVIDER_HISTORY_RESET_SUMMARY =
  "The conversation grew past what the provider accepts, so it continued in a fresh session with a summary of this thread.";
/** How much of a message travels beside the provider input for judging it. */
export const PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS = 4_000;

export const PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND = "provider.history.compacted";
export const PROVIDER_HISTORY_COMPACTED_SUMMARY =
  "The conversation grew past what the provider accepts, so it was compacted in place and continues in the same session.";

/**
 * Feed row appended when the silence watchdog restarted a session whose
 * provider stopped emitting mid-turn. The restart already happened silently
 * and correctly; what was missing was any account of it. A Muse Spark turn
 * went quiet at 16:31 and was restarted at 16:46 (2026-09-18) with nothing in
 * the thread to say why the work stopped and began again, which reads as the
 * provider simply giving up mid-turn.
 */
export const PROVIDER_SILENCE_RESTART_ACTIVITY_KIND = "provider.silence.restart";
export function providerSilenceRestartSummary(silentForMs: number): string {
  const minutes = Math.max(1, Math.round(silentForMs / 60_000));
  return `The provider sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so Solla is attempting to restart the session.`;
}

/**
 * How many history recoveries (compaction or reset) a thread may burn in one
 * window before the supervising obligation gives up visibly. A fresh session
 * that repeats the step which overflowed the last one — an image read larger
 * than the context window, five times in a row on 2026-09-17 — is a loop, not
 * a recovery, and each lap costs minutes of provider time.
 */
export const MAX_HISTORY_RECOVERIES_PER_WINDOW = 3;
export const HISTORY_RECOVERY_WINDOW_MS = 30 * 60 * 1000;
/** A single tool result this large is what overflows a context window on its own. */
export const OVERSIZED_TOOL_RESULT_BYTES = 200_000;

/**
 * Names the largest tool result in the thread's recent activity when it is
 * big enough to overflow a context window by itself, so the recovery prompt
 * can tell the next session exactly what not to repeat.
 */
export function describeOversizedToolResult(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload?: unknown }>,
): string | undefined {
  let largest: { readonly bytes: number; readonly payload: Record<string, unknown> } | undefined;
  for (const activity of activities) {
    if (activity.kind !== "tool.completed") continue;
    const payload =
      activity.payload && typeof activity.payload === "object" && !Array.isArray(activity.payload)
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    if (payload === undefined) continue;
    let bytes = 0;
    try {
      bytes = JSON.stringify(payload).length;
    } catch {
      continue;
    }
    if (bytes >= OVERSIZED_TOOL_RESULT_BYTES && (largest === undefined || bytes > largest.bytes)) {
      largest = { bytes, payload };
    }
  }
  if (largest === undefined) return undefined;
  const data =
    largest.payload.data && typeof largest.payload.data === "object"
      ? (largest.payload.data as Record<string, unknown>)
      : undefined;
  const state =
    data?.state && typeof data.state === "object"
      ? (data.state as Record<string, unknown>)
      : undefined;
  const stateInput =
    state?.input && typeof state.input === "object"
      ? (state.input as Record<string, unknown>)
      : undefined;
  const tool =
    typeof data?.tool === "string"
      ? data.tool
      : typeof largest.payload.title === "string"
        ? largest.payload.title
        : "a tool";
  const target =
    typeof stateInput?.filePath === "string"
      ? stateInput.filePath
      : typeof stateInput?.command === "string"
        ? stateInput.command
        : typeof largest.payload.detail === "string" && largest.payload.detail.length <= 200
          ? largest.payload.detail
          : undefined;
  const size = `${(largest.bytes / 1_000_000).toFixed(1)} MB`;
  return `the \`${tool}\` tool result${target ? ` for ${target}` : ""} (${size})`;
}

export const isHistoryRecoveryActivity = (kind: string) =>
  kind === PROVIDER_HISTORY_RESET_ACTIVITY_KIND ||
  kind === PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND;

/**
 * Activity newer than the thread's latest history recovery. A reset discards
 * everything older, so a large tool result from before it can no longer be
 * what overflowed the fresh session and must not be blamed.
 */
export function activitiesSinceHistoryRecovery<
  A extends { readonly kind: string; readonly createdAt: string },
>(activities: ReadonlyArray<A>): ReadonlyArray<A> {
  let since = Number.NEGATIVE_INFINITY;
  for (const activity of activities) {
    if (!isHistoryRecoveryActivity(activity.kind)) continue;
    const at = Date.parse(activity.createdAt);
    if (Number.isFinite(at) && at > since) since = at;
  }
  return activities.filter((activity) => Date.parse(activity.createdAt) > since);
}

/**
 * True when the provider rejected the conversation again after the newest
 * reset without the fresh session doing any work: no tool ran and no answer
 * arrived. Then the session's starting prompt — its instruction files (such as
 * a CLAUDE.md and everything it imports), the summary, or the resent message —
 * is over the limit by itself, and another reset only repeats the failure.
 * 2026-09-22: an agent's 565 KB AGENTS.md burned three resets in 40 seconds.
 */
export function freshSessionOverflowed(thread: {
  readonly activities: ReadonlyArray<{ readonly kind: string; readonly createdAt: string }>;
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly createdAt: string;
  }>;
}): boolean {
  let resetAt: number | undefined;
  for (const activity of thread.activities) {
    if (activity.kind !== PROVIDER_HISTORY_RESET_ACTIVITY_KIND) continue;
    const at = Date.parse(activity.createdAt);
    if (Number.isFinite(at) && (resetAt === undefined || at > resetAt)) resetAt = at;
  }
  if (resetAt === undefined) return false;
  const after = (createdAt: string) => Date.parse(createdAt) > resetAt!;
  const worked =
    thread.activities.some(
      (activity) => activity.kind.startsWith("tool.") && after(activity.createdAt),
    ) ||
    thread.messages.some(
      (message) =>
        message.role === "assistant" && message.text.trim().length > 0 && after(message.createdAt),
    );
  return !worked;
}

export const FRESH_SESSION_OVERFLOW_REASON =
  "The provider rejected even a fresh session before it could do anything, so the text it loads at the start is too large on its own — usually an instruction file such as CLAUDE.md or AGENTS.md (and anything it imports), or a very long message. Shorten that, or switch to a model with a larger context window, then resume.";

export const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
export const isProviderAdapterSessionClosedError = Schema.is(ProviderAdapterSessionClosedError);
export const isProviderAdapterSessionNotFoundError = Schema.is(ProviderAdapterSessionNotFoundError);
export const isProviderDriverKind = Schema.is(ProviderDriverKind);
export const SYNTHETIC_DISPATCH_SUPERSEDED_METHOD = "thread-work/synthetic-dispatch-superseded";

export type ProviderIntentEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.runtime-mode-set"
      | "thread.meta-updated"
      | "thread.forked"
      | "thread.message-sent"
      | "thread.session-set"
      | "thread.turn-start-requested"
      | "thread.turn-interrupt-requested"
      | "thread.queued-turn-promote-requested"
      | "thread.capacity-queue-promote-requested"
      | "thread.queued-message-send-now-requested"
      | "thread.task-stop-requested"
      | "thread.approval-response-requested"
      | "thread.user-input-response-requested"
      | "thread.session-stop-requested"
      | "thread.plan-refresh-requested";
  }
>;

export type AssistantMessageSentEvent = Extract<
  ProviderIntentEvent,
  { type: "thread.message-sent" }
>;
export type TurnStartRequestedEvent = Extract<
  ProviderIntentEvent,
  { type: "thread.turn-start-requested" }
>;
export type QueuedTurnPromoteRequestedEvent = Extract<
  ProviderIntentEvent,
  {
    type:
      | "thread.queued-turn-promote-requested"
      | "thread.capacity-queue-promote-requested"
      | "thread.queued-message-send-now-requested";
  }
>;
export type TurnStartRequestedPayload = Extract<
  OrchestrationEvent,
  { type: "thread.turn-start-requested" }
>["payload"];

export function toNonEmptyProviderInput(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function modelSelectionStatusDetail(
  selection: ModelSelection,
  interactionMode: ProviderInteractionMode,
  runtimeMode: RuntimeMode,
): string {
  const effort = selection.options?.find(
    (option) => option.id === "effort" || option.id === "reasoningEffort",
  )?.value;
  return [
    selection.model,
    typeof effort === "string" ? `${effort} effort` : null,
    interactionMode === "plan" ? "Plan" : interactionMode === "agent" ? "Agent" : "Build",
    runtimeMode === "full-access" ? "Full access" : "Approval required",
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

export function mapProviderSessionStatusToOrchestrationStatus(
  status: "connecting" | "ready" | "running" | "error" | "closed",
): OrchestrationSession["status"] {
  switch (status) {
    case "connecting":
      return "starting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    default:
      return "ready";
  }
}

export const turnStartKeyForEvent = (event: ProviderIntentEvent): string =>
  event.commandId !== null ? `command:${event.commandId}` : `event:${event.eventId}`;

export const HANDLED_TURN_START_KEY_MAX = 10_000;
export const HANDLED_TURN_START_KEY_TTL = Duration.minutes(30);
/** Why a queued message is waiting: the turn ahead of it was interrupted and is shutting down. */
export const CLOSING_INTERRUPTED_TURN_REASON = "waiting for the interrupted turn to close";
/** Why a side chat's first delivery is waiting: its fork is still copying the conversation. */
export const PENDING_FORK_DELIVERY_REASON = "waiting for the conversation fork to finish copying";
/** Opens the reason a queued delivery gives when the turn it waited behind ended first. */
export const BLOCKING_TURN_ENDED_REASON_PREFIX = "the active turn ended (";
/** How long a delivery waits when the turn it waited behind is still listed after ending. */
export const BLOCKING_TURN_STILL_LISTED_RETRY_SECONDS = 15;
/** How long a session start waits for its thread's fork to finish copying a conversation. */
export const PENDING_FORK_SETTLE_TIMEOUT = Duration.minutes(2);
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
export const DEFAULT_THREAD_TITLE = "New thread";
/** Baseline (pre-server-loop) runaway budget: continuations without any real user input. */
export const AGENT_LOOP_MAX_CONSECUTIVE_CONTINUATIONS = 50;

/** Newest messages `resolveThread` reads before falling back to the whole thread. */
export const RESOLVE_THREAD_MESSAGE_LIMIT = 1_000;

/** A window that came back full may have older messages behind it. */
export const threadMessageWindowMayBeTruncated = (thread: OrchestrationThread): boolean =>
  thread.messages.length >= RESOLVE_THREAD_MESSAGE_LIMIT;

/** Something the person typed, as opposed to the agent loop's own prompts. */
export const isPersonIntentMessage = (message: OrchestrationThread["messages"][number]): boolean =>
  message.role === "user" &&
  !isSyntheticAgentLoopUserMessage({
    role: message.role,
    id: message.id,
    text: message.text,
    inputOrigin: message.inputOrigin,
  });

export function providerErrorLabel(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : "unknown";
}

export function providerErrorLabelFromInstanceHint(input: {
  readonly instanceId?: string | undefined;
  readonly modelSelectionInstanceId?: string | undefined;
  readonly sessionProvider?: string | undefined;
}): string {
  return providerErrorLabel(
    input.instanceId ?? input.modelSelectionInstanceId ?? input.sessionProvider,
  );
}

export function canReplaceThreadTitle(currentTitle: string, titleSeed?: string): boolean {
  const trimmedCurrentTitle = currentTitle.trim();
  if (trimmedCurrentTitle === DEFAULT_THREAD_TITLE) {
    return true;
  }

  const trimmedTitleSeed = titleSeed?.trim();
  return trimmedTitleSeed !== undefined && trimmedTitleSeed.length > 0
    ? trimmedCurrentTitle === trimmedTitleSeed
    : false;
}

export function findProviderAdapterRequestError(
  cause: Cause.Cause<unknown>,
): ProviderAdapterRequestError | undefined {
  const failReason = cause.reasons.find(
    (reason) => Cause.isFailReason(reason) && isProviderAdapterRequestError(reason.error),
  );
  return failReason &&
    Cause.isFailReason(failReason) &&
    isProviderAdapterRequestError(failReason.error)
    ? failReason.error
    : undefined;
}

export const isProviderValidationError = Schema.is(ProviderValidationError);

/**
 * A request the provider schema rejected.
 *
 * Deterministic by construction: the same request fails decoding every time,
 * so retrying only re-queues the user's message behind an identical failure.
 * Terminal, like a failed manual provider switch.
 */
export const isProviderRequestValidationFailure = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.some(
    (reason) => Cause.isFailReason(reason) && isProviderValidationError(reason.error),
  );

export const isRetryableUpstreamFailure = (cause: Cause.Cause<unknown>): boolean =>
  findProviderAdapterRequestError(cause)?.failureKind === "retryable-upstream";

export const isLocalProviderControlPlaneTimeout = (cause: Cause.Cause<unknown>): boolean =>
  findProviderAdapterRequestError(cause)?.failureKind === "local-control-timeout";

export const isLocalProviderResumeTimeout = (cause: Cause.Cause<unknown>): boolean => {
  const error = findProviderAdapterRequestError(cause);
  return error?.failureKind === "local-control-timeout" && error.method === "thread/resume";
};

export const isProviderContextRecoveryRequired = (cause: Cause.Cause<unknown>): boolean =>
  findProviderAdapterRequestError(cause)?.method === "thread/context-recovery";

export const isSyntheticDispatchSuperseded = (cause: Cause.Cause<unknown>): boolean =>
  findProviderAdapterRequestError(cause)?.method === SYNTHETIC_DISPATCH_SUPERSEDED_METHOD;

/** The provider session answering this thread has closed or was never there. */
export const isProviderSessionGone = (cause: Cause.Cause<ProviderServiceError>): boolean =>
  cause.reasons.some(
    (reason) =>
      Cause.isFailReason(reason) &&
      (isProviderAdapterSessionClosedError(reason.error) ||
        isProviderAdapterSessionNotFoundError(reason.error)),
  );

/**
 * Nothing is waiting on this approval any more. Without this the failure is
 * recorded but the request stays open, and the card it belongs to reads
 * "Resolving…" for good: the client's retry repeats the same command id.
 */
export function isUnknownPendingApprovalRequestError(
  cause: Cause.Cause<ProviderServiceError>,
): boolean {
  if (isProviderSessionGone(cause)) return true;
  const detail = findProviderAdapterRequestError(cause)?.detail ?? Cause.pretty(cause);
  return isUnknownPendingApprovalDetail(detail);
}

export function isUnknownPendingUserInputRequestError(
  cause: Cause.Cause<ProviderServiceError>,
): boolean {
  const detail = findProviderAdapterRequestError(cause)?.detail ?? Cause.pretty(cause);
  return isUnknownPendingUserInputDetail(detail);
}

export function stalePendingRequestDetail(
  requestKind: "approval" | "user-input",
  requestId: string,
): string {
  return `Stale pending ${requestKind} request: ${requestId}. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.`;
}

export function requestBelongsToEarlierTurn(
  activities: ReadonlyArray<{
    readonly kind: string;
    readonly payload: unknown;
    readonly turnId: TurnId | null;
  }>,
  requestId: string,
  activeTurnId: TurnId | null,
): boolean {
  if (activeTurnId === null) return false;
  const requestTurnId = activities.find(
    (activity) =>
      (activity.kind === "approval.requested" || activity.kind === "user-input.requested") &&
      typeof activity.payload === "object" &&
      activity.payload !== null &&
      (activity.payload as { readonly requestId?: unknown }).requestId === requestId,
  )?.turnId;
  return requestTurnId !== undefined && requestTurnId !== null && requestTurnId !== activeTurnId;
}

export function hasResolvedProviderRequest(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
  input: {
    readonly requestId: string;
    readonly resolvedKind: "user-input.resolved" | "approval.resolved";
  },
): boolean {
  return activities.some(
    (activity) =>
      activity.kind === input.resolvedKind &&
      typeof activity.payload === "object" &&
      activity.payload !== null &&
      (activity.payload as Record<string, unknown>).requestId === input.requestId,
  );
}

export function queuedPromotionCoveredMessageIds(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): ReadonlySet<string> {
  const covered = new Set<string>();
  for (const activity of activities) {
    if (typeof activity.payload !== "object" || activity.payload === null) continue;
    const payload = activity.payload as Record<string, unknown>;
    if (activity.kind === "message.delivered" && typeof payload.messageId === "string") {
      covered.add(payload.messageId);
      continue;
    }
    if (activity.kind !== "provider.queue.promoted" || !Array.isArray(payload.messageIds)) {
      continue;
    }
    for (const messageId of payload.messageIds) {
      if (typeof messageId === "string") covered.add(messageId);
    }
  }
  return covered;
}

export interface DurableActionApprovalProposal {
  readonly actionKind: string;
  readonly summary: string;
  readonly preview: string;
}

export function findDurableActionApprovalProposal(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
  requestId: string,
): DurableActionApprovalProposal | null {
  for (const activity of activities.toReversed()) {
    if (activity.kind !== "user-input.requested") continue;
    if (typeof activity.payload !== "object" || activity.payload === null) continue;
    const payload = activity.payload as Record<string, unknown>;
    if (payload.requestId !== requestId) continue;
    const proposal = payload.actionApproval;
    if (typeof proposal !== "object" || proposal === null) return null;
    const record = proposal as Record<string, unknown>;
    if (
      typeof record.actionKind !== "string" ||
      typeof record.summary !== "string" ||
      typeof record.preview !== "string"
    ) {
      return null;
    }
    return {
      actionKind: record.actionKind,
      summary: record.summary,
      preview: record.preview,
    };
  }
  return null;
}

/**
 * What the agent is told once the person has answered a credential request.
 * Carries the opaque vault id at most: the secret itself never left the card.
 */
export function credentialRequestContinuationMessage(input: {
  readonly requestId: string;
  readonly activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>;
  readonly answers: Readonly<Record<string, unknown>>;
}): string {
  const raised = input.activities
    .toReversed()
    .find(
      (activity) =>
        activity.kind === "user-input.requested" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === input.requestId,
    );
  const request = parseCredentialRequest(raised?.payload);
  const site = request?.origin ?? "the site";
  const answer = credentialRequestAnswerFromUnknown(input.answers);
  if (request?.mode === "manual") {
    if (answer.status === "signed_in") {
      return "The user says they finished signing in. Continue the work that needed their sign-in.";
    }
    if (answer.status === "feedback") {
      return `The user replied to your sign-in request:\n${answer.feedback}\n\nFollow that. Do not ask for a password or code in chat.`;
    }
    return "The user chose not to sign in right now. Continue with whatever does not depend on it.";
  }
  switch (answer.status) {
    case "provided":
      if (request?.mode === "username") {
        return `The user entered their username for ${site} and protected it${answer.saved ? ", saved for next time" : " for this sign-in only"}: you never see it. Fill the username box with preview_fill_credential using credentialId "${answer.credentialId}"; do not type it with preview_type. When the site then asks for a password, call preview_request_credentials again for it.`;
      }
      return `The user entered ${request?.mode === "code" ? "the code" : "the login"} for ${site}${answer.saved ? " and saved it" : " for this sign-in only"}. You never see the secret: call preview_credentials on that tab for the username, type it with preview_type, then fill the secret with preview_fill_credential using credentialId "${answer.credentialId}". If the site rejects it, call preview_request_credentials again with retryAfterFailure true.`;
    case "username":
      return `The user's username for ${site} is: ${answer.username}\nType it into the username box with preview_type. When the site then asks for a password, call preview_request_credentials for it; never ask for a password in chat.`;
    case "signed_in":
      return `The user says they finished signing in on the tab at ${site}. Check the page, then continue the work.`;
    case "passkeys_on":
      return `The user turned on passkeys Solla holds for ${site}. Reload the tab, then use the site's own passkey option: prompts complete by themselves. If it has no passkey here yet, sign in another way first and add one in the site's security settings. Passkeys in iCloud Keychain, Google Password Manager, or on a phone can't be used here.`;
    case "declined":
      return `The user chose not to sign in to ${site} right now. Do not ask again for it during this work; continue with whatever does not depend on it.`;
    case "feedback":
      return `The user replied to your sign-in request for ${site} instead of entering anything:\n${answer.feedback}\n\nFollow that. Do not ask for a password or code in chat.`;
  }
}

export function findDurableContactChangeRequest(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
  requestId: string,
): ContactChangeRequest | null {
  const raised = activities
    .toReversed()
    .find(
      (activity) =>
        activity.kind === "user-input.requested" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === requestId,
    );
  return parseContactChangeRequest(raised?.payload);
}

const decodeDurableUserInputQuestions = Schema.decodeUnknownOption(Schema.Array(UserInputQuestion));

export function findDurableUserInputQuestions(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
  requestId: string,
): ReadonlyArray<UserInputQuestion> | null {
  const raised = activities
    .toReversed()
    .find(
      (activity) =>
        activity.kind === "user-input.requested" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === requestId,
    );
  if (!raised || typeof raised.payload !== "object" || raised.payload === null) {
    return null;
  }
  const decoded = decodeDurableUserInputQuestions(
    (raised.payload as Record<string, unknown>).questions,
  );
  return decoded._tag === "Some" && decoded.value.length > 0 ? decoded.value : null;
}

/** The questions an automatic answer's record keeps, or null when it has none. */
export function findRecordedQuestions(payload: unknown): ReadonlyArray<UserInputQuestion> | null {
  if (typeof payload !== "object" || payload === null) return null;
  const decoded = decodeDurableUserInputQuestions((payload as Record<string, unknown>).questions);
  return decoded._tag === "Some" && decoded.value.length > 0 ? decoded.value : null;
}

export function contactChangeContinuationMessage(input: {
  readonly request: ContactChangeRequest | null;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly outcome:
    | {
        readonly kind: "applied";
        readonly displayName: string;
        readonly fieldsUpdated: ReadonlyArray<string>;
      }
    | { readonly kind: "failed"; readonly detail: string }
    | { readonly kind: "not-applied" };
}): string {
  const name = input.request?.displayName ?? "the contact";
  const answer = contactChangeAnswerFromUnknown(input.answers);
  switch (answer.status) {
    case "approved":
      if (input.outcome.kind === "applied") {
        const fields =
          input.outcome.fieldsUpdated.length > 0
            ? ` (${input.outcome.fieldsUpdated.join(", ")})`
            : "";
        return `The user approved your contact recommendation and Solla saved "${input.outcome.displayName}" to macOS Contacts${fields}. Continue your work without asking again.`;
      }
      if (input.outcome.kind === "failed") {
        return `The user approved your contact recommendation for "${name}", but macOS Contacts returned an error: ${input.outcome.detail}. Let the user know clearly.`;
      }
      return `The user approved your contact recommendation for "${name}", but Contacts could not be updated on this host.`;
    case "changes_requested":
      return `The user did not approve the contact change for "${name}" yet.\n\nRequested correction:\n${answer.feedback}\n\nAdjust the details and call recommend_contact_change again if appropriate.`;
    case "cancelled":
      return `The user declined the contact recommendation for "${name}". Do not modify Contacts for this request; continue with any remaining work.`;
  }
}

export function actionApprovalContinuationMessage(input: {
  readonly requestId: string;
  readonly proposal: DurableActionApprovalProposal | null;
  readonly answers: Readonly<Record<string, unknown>>;
}): string {
  const answer = actionApprovalAnswerFromUnknown(input.answers);
  const proposal = input.proposal
    ? `\n\nProposal:\n${input.proposal.summary}\n\n${input.proposal.preview}`
    : `\n\nApproval request: ${input.requestId}`;
  switch (answer.status) {
    case "approved":
      return `The user approved the exact external action below.${proposal}\n\nProceed with exactly that action now. Do not request approval again unless its destination, content, cost, or scope changes.`;
    case "changes_requested":
      return `The user did not approve the external action yet.${proposal}\n\nRequested correction:\n${answer.feedback}\n\nRevise the proposal and call request_action_approval again before acting.`;
    case "cancelled":
      return `The user declined the pending external action.${proposal}\n\nDo not perform it. Continue only with work that does not depend on that action.`;
  }
}

export function findDurableResponseApprovalPrompt(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
  requestId: string,
): ResponseApprovalPrompt | null {
  const raised = activities
    .toReversed()
    .find(
      (activity) =>
        activity.kind === "user-input.requested" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === requestId,
    );
  return parseResponseApprovalPrompt(raised?.payload);
}

/** Unresolved auto-captured response-approval cards still open on a thread. */
export function findOpenResponseApprovalRequestIds(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): ReadonlyArray<string> {
  const open = new Set<string>();
  for (const activity of activities) {
    if (typeof activity.payload !== "object" || activity.payload === null) continue;
    const requestId = (activity.payload as Record<string, unknown>).requestId;
    if (typeof requestId !== "string" || !isResponseApprovalRequestId(requestId)) continue;
    if (activity.kind === "user-input.requested") {
      open.add(requestId);
    } else if (activity.kind === "user-input.resolved") {
      open.delete(requestId);
    }
  }
  return [...open];
}

export interface OpenChatReplyUserInputRequest {
  readonly requestId: string;
  readonly kind: "response-approval" | "durable-question" | "provider-question";
  readonly questionIds: ReadonlyArray<string>;
}

/**
 * Whether `messageId` is a server-generated continuation message carrying an
 * answer that was already submitted through a structured user-input card.
 */
export function isUserInputContinuationMessageId(messageId: string): boolean {
  return (
    isResponseApprovalResponseMessageId(messageId) ||
    messageId.startsWith(USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX) ||
    messageId.startsWith(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX) ||
    messageId.startsWith(USER_INPUT_RESPONSE_ID_PREFIX)
  );
}

/**
 * Unresolved question cards on a thread that a direct human chat reply (or
 * inline Vibe steer) supersedes. Excludes sensitive non-question cards such as
 * external action approvals, credential prompts, and contact changes.
 */
export function findOpenChatReplyUserInputRequests(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): ReadonlyArray<OpenChatReplyUserInputRequest> {
  const open = new Map<string, OpenChatReplyUserInputRequest>();
  for (const activity of activities) {
    if (typeof activity.payload !== "object" || activity.payload === null) continue;
    const payload = activity.payload as Record<string, unknown>;
    const requestId = payload.requestId;
    if (typeof requestId !== "string" || !isChatReplySupersedeableUserInputRequestId(requestId)) {
      continue;
    }
    if (activity.kind === "user-input.requested") {
      const decoded = decodeDurableUserInputQuestions(payload.questions);
      const questionIds = decoded._tag === "Some" ? decoded.value.map((q) => q.id) : [];
      const kind: OpenChatReplyUserInputRequest["kind"] = isResponseApprovalRequestId(requestId)
        ? "response-approval"
        : isUserQuestionRequestId(requestId) || isAsyncQuestionRequestId(requestId)
          ? "durable-question"
          : "provider-question";
      open.set(requestId, { requestId, kind, questionIds });
    } else if (activity.kind === "user-input.resolved") {
      open.delete(requestId);
    } else if (
      activity.kind === "provider.user-input.respond.failed" &&
      isStaleUserInputFailureDetail(typeof payload.detail === "string" ? payload.detail : undefined)
    ) {
      open.delete(requestId);
    }
  }
  return [...open.values()];
}

/** Shapes a free-form chat reply into the answer map expected by question cards and adapters. */
export function buildChatReplyUserInputAnswers(
  request: OpenChatReplyUserInputRequest,
  text: string,
): Record<string, string> {
  if (request.kind === "response-approval") {
    return { [RESPONSE_APPROVAL_QUESTION_ID]: text };
  }
  if (request.questionIds.length > 0) {
    return Object.fromEntries(request.questionIds.map((id) => [id, text]));
  }
  return { answer: text };
}

export function responseApprovalContinuationMessage(input: {
  readonly prompt: ResponseApprovalPrompt | null;
  readonly answer: Exclude<ResponseApprovalAnswer, { readonly status: "dismissed" }>;
}): string {
  if (input.answer.status === "reply") {
    return input.answer.text;
  }
  return "Approved — go ahead.";
}

export { responseApprovalAnswerFromUnknown };

/**
 * An answer the provider can no longer be told about, written as the user's
 * own words.
 *
 * The question was asked, the person answered it, and the only thing that went
 * wrong is that the callback it was meant to resolve is gone — the session
 * ended, or the app restarted. Recording that as a failure and stopping threw
 * away the one part a human actually produced, and left the card sitting there
 * unanswerable. Delivered as an ordinary message it reaches the agent by the
 * route that always works.
 */
export function unroutableUserInputMessage(input: {
  readonly answers: Readonly<Record<string, unknown>>;
}): string {
  let footer = "";
  const rendered = Object.entries(input.answers)
    .map(([question, answer]) => {
      // A provider receives a multi-select note as the final array element.
      // The transcript instead needs a standalone footer after all questions.
      const { answer: selection, note } = splitQuestionPreference(answer);
      if (note !== null) footer = `\n\n${note}`;
      const value =
        typeof selection === "string"
          ? selection
          : selection === null || selection === undefined
            ? ""
            : JSON.stringify(selection);
      const trimmedQuestion = question.trim();
      const trimmedValue = value.trim();
      if (trimmedQuestion.length === 0) return trimmedValue;
      // A single unlabelled answer reads better as plain speech than as a
      // transcript of a form.
      const quote = formatUserInputResponseQuestion(trimmedQuestion);
      return trimmedValue.length === 0 ? quote : `${quote}\n\n${trimmedValue}`;
    })
    .filter((entry) => entry.length > 0);
  const body = rendered.length > 0 ? rendered.join("\n\n") : "(no answer was recorded)";
  return USER_INPUT_RESPONSE_PREFIX + body + footer;
}

/**
 * The person's own answer to a card Agent mode already answered, in their
 * words. Only answered questions appear, each quoted by its text.
 */
export function changedAnswerMessage(input: {
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly answers: Readonly<Record<string, unknown>>;
}): string {
  const questionText = new Map(input.questions.map(({ id, question }) => [id, question]));
  let footer = "";
  const sections = Object.entries(input.answers).flatMap(([questionId, answer]) => {
    const { answer: selection, note } = splitQuestionPreference(answer);
    if (note !== null) footer = `\n\n${note}`;
    const value = formatAnswerValue(selection);
    if (value.length === 0) return [];
    const question = (questionText.get(questionId) ?? questionId).trim();
    return [question ? `${formatUserInputResponseQuestion(question)}\n\n${value}` : value];
  });
  return CHANGED_ANSWER_PREFIX + (sections.join("\n\n") || "(no answer was recorded)") + footer;
}

/** Largest question and answer text kept with an automatic answer's record. */
const CHANGEABLE_ANSWER_MAX_CHARS = 32_000;

/**
 * What an automatic answer's record keeps so the person can change it: the
 * questions as asked and what was chosen. Nothing for approvals, sign-ins and
 * contact changes, whose answers are acted on by Solla and not only read by the
 * agent, or for a card too large to keep.
 */
export function changeableAutomaticAnswer(input: {
  readonly requestId: string;
  readonly questions: ReadonlyArray<UserInputQuestion> | null;
  readonly answers: Readonly<Record<string, unknown>>;
}) {
  const { questions, answers } = input;
  if (
    questions === null ||
    !isChangeableQuestionRequestId(input.requestId) ||
    questions.some(isActionApprovalQuestion) ||
    JSON.stringify([questions, answers]).length > CHANGEABLE_ANSWER_MAX_CHARS
  ) {
    return null;
  }
  return { questions, answers };
}

/** An ordinary question card, whose answer only the asking agent reads. */
export const isChangeableQuestionRequestId = (requestId: string) =>
  isChatReplySupersedeableUserInputRequestId(requestId) && !isResponseApprovalRequestId(requestId);

/** The activity id of the record that Agent mode answered `requestId`. */
export const automaticAnswerRecordId = (requestId: string) =>
  `agent-mode-answer-recorded:${requestId}`;

export function buildGeneratedWorktreeBranchName(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, "")
    .replace(/['"`]/g, "");

  const withoutPrefix = normalized.startsWith(`${WORKTREE_BRANCH_PREFIX}/`)
    ? normalized.slice(`${WORKTREE_BRANCH_PREFIX}/`.length)
    : normalized;

  const branchFragment = withoutPrefix
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  const safeFragment = branchFragment.length > 0 ? branchFragment : "update";
  return `${WORKTREE_BRANCH_PREFIX}/${safeFragment}`;
}

/**
 * What a queued turn-start delivery should do about its source message.
 *
 * `awaiting-projection` is the case worth naming: the handler reads the thread
 * and the turn-start context as separate queries, so a dispatch landing
 * between them is visible to one and not the other. An absent message means
 * the projections have not caught up — never that the user moved on. Treating
 * absence as supersession cancelled resumes that had just been requested, and
 * because the projector declines to enqueue when a row for that key already
 * exists, killing the row left nothing at all to drive the resume.
 */
export type TurnStartRecoveryVerdict = "proceed" | "superseded" | "awaiting-projection";

export const classifyTurnStartRecovery = (input: {
  readonly sourceMessage:
    | { readonly role: string; readonly inputOrigin?: string | null | undefined }
    | undefined;
  readonly messageId: string;
  readonly hasLaterRealUserTurn: boolean;
}): TurnStartRecoveryVerdict => {
  if (input.sourceMessage === undefined) return "awaiting-projection";
  // A delivery whose message turned out not to be a real user send has been
  // overtaken for good. Real user sends are a durable FIFO, however: a later
  // message cannot erase an older one that the provider never accepted.
  if (input.sourceMessage.role !== "user") return "superseded";
  // Startup resumes are synthetic and may be overtaken; ordinary user sends
  // remain FIFO.
  if (input.messageId.startsWith("startup-auto-resume-message:") && input.hasLaterRealUserTurn) {
    return "superseded";
  }
  // Only continuation auto-resume prompts own their launch elsewhere. Judging
  // by the raw `inputOrigin === "agent-loop"` tag instead swept up scheduled
  // VM-agent task prompts, whose obligation is their *only* launcher — every
  // scheduled turn was cancelled as superseded ~50ms after being requested,
  // and the prompt sat at "Queued" forever. Same narrowing as the projection
  // pipeline applies when it creates the obligation.
  if (isAgentAutoResumeMessageId(input.messageId)) return "superseded";
  return "proceed";
};

export function classifyAuthenticationResumeDispatch(input: {
  readonly sessionStatus?: ProviderSession["status"];
  readonly activeTurnId?: TurnId;
  readonly deliveryTurnId?: TurnId;
  readonly preDispatchSuperseded: boolean;
}): "dispatch" | "supervise" | "retry" | "cancel" {
  if (input.sessionStatus === "running") {
    if (input.activeTurnId === undefined || input.deliveryTurnId === undefined) return "retry";
    return input.activeTurnId === input.deliveryTurnId ? "supervise" : "cancel";
  }
  return input.preDispatchSuperseded ? "cancel" : "dispatch";
}

export const isDirectUserSteerCandidate = (input: {
  readonly threadId: ThreadId;
  readonly message:
    | {
        readonly id: MessageId;
        readonly role: string;
        readonly inputOrigin?: string | null | undefined;
      }
    | undefined;
}): boolean =>
  input.message?.role === "user" &&
  input.message.inputOrigin !== "agent-loop" &&
  startupResumeSourceTurnId({
    threadId: input.threadId,
    messageId: input.message.id,
  }) === null;

/**
 * What a message could still be waiting for when `trigger` arrives, or `null`
 * when there is nothing to release. `held` is a message parked in the queue.
 * `behind-turn` is an ordinary send, which only a session change can release;
 * a delivered one looks the same, so its delivery record decides.
 */
export const heldMessageReleaseKind = (
  message: Pick<
    OrchestrationThread["messages"][number],
    "id" | "role" | "queueState" | "inputOrigin"
  >,
  trigger: OrchestrationEvent["type"],
): "held" | "behind-turn" | null => {
  if (message.role !== "user") return null;
  if (isHeldMessageId(message.id) && message.queueState === "queued") return "held";
  return trigger === "thread.session-set" &&
    message.queueState !== "removed" &&
    message.inputOrigin !== "agent-loop" &&
    !isProjectStorageCleanupMessageId(message.id) &&
    !isResponseRequestNudgeMessageId(String(message.id)) &&
    !isBrowserTabCleanupMessageId(String(message.id))
    ? "behind-turn"
    : null;
};

/**
 * Consecutive synthetic continuations since the last message carrying real
 * user intent — the input to the runaway budget.
 *
 * Scheduled VM-agent task prompts arrive tagged `inputOrigin: "agent-loop"`
 * (no human typed them), but each one is the user's own schedule firing:
 * fresh intent that resets the budget exactly as a typed message would.
 * Counting them as continuations instead starved purely scheduled agent
 * threads — with no human message ever present, every run's prompt
 * accumulated toward the cap until continuation shut off for good.
 */
export const countContinuationsSinceUserIntent = (
  messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly inputOrigin?: string | null | undefined;
  }>,
): number => {
  const lastUserIntentIndex = messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      (message.inputOrigin !== "agent-loop" || isUserScheduledPromptMessageId(message.id)),
  );
  return messages
    .slice(lastUserIntentIndex + 1)
    .filter(
      (message) =>
        message.role === "user" &&
        message.inputOrigin === "agent-loop" &&
        !isBrowserTabCleanupMessageId(message.id) &&
        !isProjectStorageCleanupMessageId(message.id) &&
        !isProjectCheckMessageId(message.id) &&
        !isResponseRequestNudgeMessageId(message.id) &&
        !isTextingNudgeMessageId(message.id),
    ).length;
};

/**
 * providerTurnProducedOutput - did this provider turn actually do anything?
 *
 * A turn that emitted no message and no activity produced literally nothing.
 * Real work always leaves one or the other behind — even a turn that only ran
 * tools records activities. An upstream request that times out ends the turn
 * "successfully" with an empty body, and that is indistinguishable from a
 * finished resume unless someone checks.
 */
export const providerTurnProducedOutput = (thread: OrchestrationThread, turnId: TurnId): boolean =>
  thread.messages.some(
    (message) =>
      message.turnId === turnId &&
      message.role === "assistant" &&
      !message.streaming &&
      (message.text.trim().length > 0 || (message.attachments?.length ?? 0) > 0),
  ) ||
  thread.activities.some(
    (activity) =>
      activity.turnId === turnId &&
      (activity.kind.startsWith("tool.") ||
        activity.kind.startsWith("task.") ||
        activity.kind.startsWith("reasoning.") ||
        activity.kind.startsWith("turn.plan.") ||
        activity.kind.startsWith("approval.") ||
        activity.kind.startsWith("user-input.")),
  );

// A watchdog restart can project an interrupted turn or mark its last
// progress message complete. Match the receipt to the current turn in both cases.
const hasUnfinishedSilenceRestart = (thread: OrchestrationThread, turnId: TurnId): boolean =>
  thread.session?.status === "interrupted" &&
  thread.latestTurn?.turnId === turnId &&
  thread.activities.some(
    (activity) =>
      activity.turnId === turnId && activity.kind === PROVIDER_SILENCE_RESTART_ACTIVITY_KIND,
  ) &&
  !agentLoopSignedOffSinceUserIntent(thread.messages);

export const interruptedBySilenceWatchdog = (
  thread: OrchestrationThread,
  turnId: TurnId,
  manualStopAt: string | undefined,
): boolean =>
  thread.latestTurn?.state === "interrupted" &&
  thread.archivedAt === null &&
  (manualStopAt === undefined || manualStopAt < thread.latestTurn.requestedAt) &&
  hasUnfinishedSilenceRestart(thread, turnId);

export const providerTurnFinishedWork = (thread: OrchestrationThread, turnId: TurnId): boolean =>
  providerTurnProducedOutput(thread, turnId) && !hasUnfinishedSilenceRestart(thread, turnId);

/** Selects idle, recently completed Muse turns whose saved final reply was never ingested. */
export const needsMuseTranscriptReplay = (
  thread: Pick<
    OrchestrationThreadShell,
    "session" | "modelSelection" | "latestTurn" | "pendingWork" | "archivedAt"
  >,
  nowMs: number,
): boolean => {
  const session = thread.session;
  const turn = thread.latestTurn;
  const completedAt = turn?.completedAt ? Date.parse(turn.completedAt) : Number.NaN;
  return (
    getProviderOrchestrationCapabilities(session?.providerName).supportsTranscriptReplayRecovery &&
    session?.providerInstanceId === thread.modelSelection.instanceId &&
    (session.status === "ready" || session.status === "stopped") &&
    session.activeTurnId === null &&
    session.lastError === null &&
    thread.archivedAt === null &&
    thread.pendingWork == null &&
    (turn?.state === "completed" ||
      (session.status === "stopped" && turn?.state === "interrupted")) &&
    turn.assistantMessageId === null &&
    Number.isFinite(completedAt) &&
    completedAt <= nowMs &&
    completedAt >= nowMs - 7 * 24 * 60 * 60 * 1_000
  );
};

/**
 * Collapses the client-only "agent" mode onto the provider-visible set. Agent
 * mode changes how the app drives turns, not how the provider behaves.
 */
export function providerInteractionMode(mode: ProviderInteractionMode): "default" | "plan" {
  return mode === "plan" ? "plan" : "default";
}
