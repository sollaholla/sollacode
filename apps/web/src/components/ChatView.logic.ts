import {
  type EnvironmentId,
  ProjectId,
  type ModelSelection,
  type OrchestrationThreadPendingWork,
  PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import type { ProviderMessageCapacityWait } from "@t3tools/client-runtime/state/queued-turn-promotion";
import * as Schema from "effect/Schema";
import {
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  type DraftThreadState,
} from "../composerDraftStore";
import {
  filterTerminalContextsWithText,
  stripInlineTerminalContextPlaceholders,
  type TerminalContextDraft,
} from "../lib/terminalContext";
import { type ChatMessage, type SessionPhase, type Thread, type ThreadShell } from "../types";
import { interactionModeConfig } from "./chat/interactionModes";

export { runResumeIncompleteTurn } from "@t3tools/client-runtime/state/thread-activity";
export {
  canQueueLocalMessageDuringReconnect,
  deriveQueuedGrokMessageIds,
  describeQueuedMessageActionError,
  expireStaleQueuedMessagePromotion,
  isHeldMessageStillQueued,
  nextQueuedMessageToPromote,
  QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS,
  QUEUED_MESSAGE_PROMOTION_STALE_MS,
  queuedMessageAutoPromoteDelayMs,
  runQueuedMessagePromotion,
  settleQueuedMessagePromotion,
  wasHeldMessageDelivered,
  type QueuedMessagePromotionPhase,
  type QueuedMessagePromotionPhases,
  type QueuedMessagePromotionState,
} from "./ChatView.queueLogic";
export {
  createLocalDispatchSnapshot,
  deriveActiveSessionProviderDriver,
  deriveLockedProvider,
  hasServerAcknowledgedLocalDispatch,
  isThreadAlreadyExistsError,
  resolveBlockedSend,
  resolveDraftThreadCreateModelSelection,
  resolveSendDisabledReason,
  shouldAutoFocusComposerOnThreadOpen,
  shouldCreateServerThreadForTerminalStart,
  shouldRestoreComposerFocus,
  threadHasStarted,
  waitForStartedServerThread,
  type BlockedSendOutcome,
  type LocalDispatchSnapshot,
} from "./ChatView.dispatchLogic";

export const LAST_INVOKED_SCRIPT_BY_PROJECT_KEY = "t3code:last-invoked-script-by-project";
export const MAX_HIDDEN_MOUNTED_PREVIEW_THREADS = 3;

export const LastInvokedScriptByProjectSchema = Schema.Record(ProjectId, Schema.String);

export function startNewThreadForProject(
  projectRef: ScopedProjectRef | null,
  handleNewThread: (projectRef: ScopedProjectRef) => Promise<void>,
): boolean {
  if (projectRef === null) return false;
  void handleNewThread(projectRef);

  return true;
}

export function resolveThreadMetadataUpdateForNextTurn(input: {
  currentModelSelection: ModelSelection;
  nextModelSelection?: ModelSelection;
  currentBranch: string | null;
  nextBranch?: string;
}): {
  modelSelection?: ModelSelection;
  branch?: string;
  worktreePath?: null;
} | null {
  const nextModelSelection = input.nextModelSelection;
  const modelSelectionChanged =
    nextModelSelection !== undefined &&
    (nextModelSelection.model !== input.currentModelSelection.model ||
      nextModelSelection.instanceId !== input.currentModelSelection.instanceId ||
      JSON.stringify(nextModelSelection.options ?? null) !==
        JSON.stringify(input.currentModelSelection.options ?? null));
  const branchChanged = input.nextBranch !== undefined && input.nextBranch !== input.currentBranch;
  if (!modelSelectionChanged && !branchChanged) {
    return null;
  }
  return {
    ...(modelSelectionChanged ? { modelSelection: nextModelSelection } : {}),
    ...(branchChanged ? { branch: input.nextBranch, worktreePath: null } : {}),
  };
}

export function authoritativeThreadSettingsFingerprint(
  thread: Pick<Thread, "modelSelection" | "runtimeMode" | "interactionMode">,
): string {
  return JSON.stringify({
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
  });
}

/**
 * The Apply confirmation copy for composer settings that differ from the
 * thread, or null when everything already matches.
 *
 * Compare the saved composer selection rather than its resolved defaults,
 * so opening an older thread does not manufacture an unapplied effort change.
 */
export function describeComposerSettingsUpdate(input: {
  readonly thread: Pick<Thread, "modelSelection" | "runtimeMode" | "interactionMode">;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode: Thread["runtimeMode"];
  readonly interactionMode: Thread["interactionMode"];
}): string | null {
  const changes: string[] = [];
  const selection = input.modelSelection;
  const optionsKey = (options: ModelSelection["options"]) =>
    JSON.stringify([...(options ?? [])].sort((left, right) => left.id.localeCompare(right.id)));
  if (
    selection &&
    (selection.instanceId !== input.thread.modelSelection.instanceId ||
      selection.model !== input.thread.modelSelection.model ||
      optionsKey(selection.options) !== optionsKey(input.thread.modelSelection.options))
  ) {
    const effort = selection.options?.find(
      (option) => option.id === "reasoningEffort" || option.id === "effort",
    )?.value;
    changes.push(`${selection.model}${effort ? ` with ${String(effort)} effort` : ""}`);
  }
  if (input.thread.runtimeMode !== input.runtimeMode) {
    changes.push(input.runtimeMode === "full-access" ? "Full access" : "Approval required");
  }
  if (input.thread.interactionMode !== input.interactionMode) {
    // Read from the shared config so a new mode cannot silently render as
    // "Build mode", which is how Agent was mislabelled here.
    changes.push(`${interactionModeConfig[input.interactionMode].label} mode`);
  }
  return changes.length > 0 ? changes.join(" · ") : null;
}

export function buildLocalDraftThread(
  threadId: ThreadId,
  draftThread: DraftThreadState,
  fallbackModelSelection: ModelSelection,
): Thread {
  return {
    id: threadId,
    environmentId: draftThread.environmentId,
    projectId: draftThread.projectId,
    title: "New thread",
    modelSelection: fallbackModelSelection,
    runtimeMode: draftThread.runtimeMode,
    interactionMode: draftThread.interactionMode,
    session: null,
    messages: [],
    createdAt: draftThread.createdAt,
    updatedAt: draftThread.createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    latestTurn: null,
    branch: draftThread.branch,
    worktreePath: draftThread.worktreePath,
    checkpoints: [],
    activities: [],
    proposedPlans: [],
  };
}

export function buildLoadingThreadFromShell(shell: ThreadShell): Thread {
  return {
    ...shell,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    deletedAt: null,
  };
}

export function shouldWriteThreadErrorToCurrentServerThread(input: {
  activeServerThread:
    | {
        environmentId: EnvironmentId;
        id: ThreadId;
      }
    | null
    | undefined;
  routeThreadRef: ScopedThreadRef;
  targetThreadId: ThreadId;
}): boolean {
  return Boolean(
    input.activeServerThread &&
    input.targetThreadId === input.routeThreadRef.threadId &&
    input.activeServerThread.environmentId === input.routeThreadRef.environmentId &&
    input.activeServerThread.id === input.targetThreadId,
  );
}

/**
 * Provider model-fallback notices (e.g. Claude saying Opus 4.6 is unavailable
 * and it is continuing on 4.1). Those are not turn failures — treating them as
 * sticky lastError left the banner up while the harness kept working, and Stop
 * looked like the only way to unstick the UI.
 */
export function isModelFallbackNotice(error: string | null | undefined): boolean {
  if (!error) return false;
  const normalized = error.toLowerCase();
  return (
    normalized.includes("falling back to") ||
    (normalized.includes("temporarily unavailable") && normalized.includes("falling back"))
  );
}

export function resolveVisibleServerThreadError(
  localEntry: { readonly message: string | null } | undefined,
  serverLastError: string | null | undefined,
  dismissedServerError?: string | null,
): string | null {
  if (localEntry?.message) {
    return localEntry.message;
  }
  const serverError = serverLastError ?? null;
  if (serverError !== null && serverError === dismissedServerError) return null;
  if (isModelFallbackNotice(serverError)) return null;
  return serverError;
}

/**
 * How long ago a thread's recorded error happened, in words.
 *
 * The banner shows a provider's last error with no sense of when it happened,
 * and that error is carried indefinitely — a thread that failed once and then
 * sat idle keeps presenting it. A two-hour-old spawn failure read as a live
 * one and sent a user debugging a CLI that was working perfectly.
 *
 * Returns null when there is no usable timestamp, or when the error is recent
 * enough that saying "just now" adds nothing.
 */
export const RECENT_THREAD_ERROR_MS = 60_000;

export function describeThreadErrorAge(
  occurredAt: string | null | undefined,
  nowMs: number,
): string | null {
  if (!occurredAt) return null;
  const at = Date.parse(occurredAt);
  if (!Number.isFinite(at)) return null;
  const elapsed = nowMs - at;
  // A clock that disagrees is not evidence of age; say nothing rather than
  // claiming an error arrived from the future.
  if (elapsed < RECENT_THREAD_ERROR_MS) return null;

  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

export function buildThreadTurnInterruptInput(thread: Pick<Thread, "id" | "session">): {
  threadId: ThreadId;
  turnId?: TurnId;
} {
  const runningTurnId = thread.session?.status === "running" ? thread.session.activeTurnId : null;
  return {
    threadId: thread.id,
    ...(runningTurnId !== null ? { turnId: runningTurnId } : {}),
  };
}

const INTERRUPTIBLE_PENDING_WORK_STATES: ReadonlySet<string> = new Set([
  "pending",
  "claimed",
  "executing",
  "sleeping",
]);

export function isThreadWorkInterruptible(input: {
  readonly phase: SessionPhase;
  readonly pendingWork: OrchestrationThreadPendingWork | null | undefined;
}): boolean {
  return (
    input.phase === "running" ||
    input.phase === "connecting" ||
    (input.pendingWork?.kind === "active-turn-recovery" &&
      INTERRUPTIBLE_PENDING_WORK_STATES.has(input.pendingWork.state))
  );
}

/**
 * What the status line should call a queued user send that has no provider
 * turn yet.
 *
 * Between the send and the provider accepting it the thread has no running
 * session, so nothing else says anything is happening. That window is where
 * a provider switch starts the new provider, and it can run for seconds
 * (spawning a CLI, building the handoff digest). Left silent, it reads as a
 * dead thread: on 2026-09-01 a user pressed Stop twelve seconds into it, which
 * cancelled the very message they were waiting on. Returns null when nothing
 * is queued, so callers fall back to their own wording.
 */
export function formatCapacityQueueStatusLabel(input: {
  readonly providerName: string;
  readonly capacityWait?: Pick<
    ProviderMessageCapacityWait,
    "queuePosition" | "queueTotal" | "activeCount" | "limit"
  > | null;
}): string {
  const wait = input.capacityWait;
  const hasPosition =
    wait?.queuePosition != null &&
    wait.queueTotal != null &&
    wait.queuePosition > 0 &&
    wait.queueTotal > 0;
  const positionSuffix = hasPosition ? ` (#${wait.queuePosition} of ${wait.queueTotal})` : "";
  if (wait?.activeCount != null && wait.limit > 0) {
    if (wait.activeCount < wait.limit) {
      const chatLabel = wait.activeCount === 1 ? "active chat" : "active chats";
      return `Queued${positionSuffix} · ${input.providerName} is refreshing its session after ${wait.activeCount} ${chatLabel}`;
    }
    return `Queued${positionSuffix} · ${input.providerName} is busy (${wait.activeCount}/${wait.limit} slots)`;
  }
  return `Queued${positionSuffix} · ${input.providerName} is busy in another chat`;
}

export function describePendingTurnStart(input: {
  readonly pendingWork: OrchestrationThreadPendingWork | null | undefined;
  readonly latestTurnState: string | null | undefined;
  readonly sessionProviderInstanceId: string | null | undefined;
  readonly requestedProviderInstanceId: string | null | undefined;
  readonly providerName: string;
  readonly capacityWait?: Pick<
    ProviderMessageCapacityWait,
    "queuePosition" | "queueTotal" | "activeCount" | "limit"
  > | null;
}): string | null {
  if (
    input.pendingWork?.kind !== "active-turn-recovery" ||
    !INTERRUPTIBLE_PENDING_WORK_STATES.has(input.pendingWork.state)
  ) {
    return null;
  }
  if (input.pendingWork.state === "pending") {
    if (input.pendingWork.waitingFor === PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY) {
      if (
        input.capacityWait?.queuePosition != null &&
        input.capacityWait.queueTotal != null &&
        input.capacityWait.queuePosition > 0 &&
        input.capacityWait.queueTotal > 0
      ) {
        return `Waiting for a free ${input.providerName} slot (#${input.capacityWait.queuePosition} of ${input.capacityWait.queueTotal})`;
      }
      return `Waiting for a free ${input.providerName} slot`;
    }
    return `Queued for ${input.providerName}`;
  }
  if (input.pendingWork.state === "sleeping") {
    return `Waiting to retry ${input.providerName}`;
  }
  if (
    input.latestTurnState === "incomplete" ||
    input.latestTurnState === "interrupted" ||
    input.latestTurnState === "error"
  ) {
    return "Recovering the interrupted response";
  }
  if (
    input.sessionProviderInstanceId != null &&
    input.requestedProviderInstanceId != null &&
    input.sessionProviderInstanceId !== input.requestedProviderInstanceId
  ) {
    return `Switching to ${input.providerName}`;
  }
  return `Starting ${input.providerName}`;
}

export function reconcileRetainedMountedThreadIds(input: {
  currentThreadIds: ReadonlyArray<string>;
  openThreadIds: ReadonlyArray<string>;
  activeThreadId: string | null;
  activeThreadOpen: boolean;
  maxHiddenThreadCount: number;
  retainInactiveActiveThread?: boolean;
}): string[] {
  const openThreadIdSet = new Set(input.openThreadIds);
  const hiddenThreadIds = input.currentThreadIds.filter(
    (threadId) =>
      (threadId !== input.activeThreadId || input.retainInactiveActiveThread === true) &&
      openThreadIdSet.has(threadId),
  );
  const maxHiddenThreadCount = Math.max(0, input.maxHiddenThreadCount);
  const nextThreadIds =
    hiddenThreadIds.length > maxHiddenThreadCount
      ? hiddenThreadIds.slice(-maxHiddenThreadCount)
      : hiddenThreadIds;

  if (
    input.activeThreadId &&
    input.activeThreadOpen &&
    !nextThreadIds.includes(input.activeThreadId)
  ) {
    nextThreadIds.push(input.activeThreadId);
  }

  return nextThreadIds;
}

/**
 * Keep close suppression active until the server shell has actually removed
 * each archived side-chat child. Clearing it when the archive RPC returns creates a
 * race where a lagging shell re-adds the just-closed surface as a zombie.
 */
export function retainClosingSideChatThreadIds(
  closingThreadIds: ReadonlySet<string>,
  presentSideChatThreadIds: ReadonlySet<string>,
): ReadonlySet<string> {
  if (closingThreadIds.size === 0) return closingThreadIds;
  const retained = new Set(
    [...closingThreadIds].filter((threadId) => presentSideChatThreadIds.has(threadId)),
  );
  return retained.size === closingThreadIds.size ? closingThreadIds : retained;
}

export function shouldPersistComposerModelDefaults(input: {
  readonly embeddedSideChat: boolean;
  readonly threadIsSideChat: boolean;
}): boolean {
  return !input.embeddedSideChat && !input.threadIsSideChat;
}

export function revokeBlobPreviewUrl(previewUrl: string | undefined): void {
  if (!previewUrl || typeof URL === "undefined" || !previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

export function revokeUserMessagePreviewUrls(message: ChatMessage): void {
  if (message.role !== "user" || !message.attachments) {
    return;
  }
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") {
      continue;
    }
    revokeBlobPreviewUrl(attachment.previewUrl);
  }
}

export function collectUserMessageBlobPreviewUrls(message: ChatMessage): string[] {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const previewUrls: string[] = [];
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") continue;
    if (!attachment.previewUrl || !attachment.previewUrl.startsWith("blob:")) continue;
    previewUrls.push(attachment.previewUrl);
  }
  return previewUrls;
}

export interface PullRequestDialogState {
  initialReference: string | null;
  key: number;
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Could not read image data."));
    });
    reader.addEventListener("error", () => {
      reject(reader.error ?? new Error("Failed to read image."));
    });
    reader.readAsDataURL(file);
  });
}

export function resolveSendEnvMode(input: {
  requestedEnvMode: DraftThreadEnvMode;
  isGitRepo: boolean;
}): DraftThreadEnvMode {
  return input.isGitRepo ? input.requestedEnvMode : "local";
}

export function cloneComposerImageForRetry(
  image: ComposerImageAttachment,
): ComposerImageAttachment {
  if (typeof URL === "undefined" || !image.previewUrl.startsWith("blob:")) {
    return image;
  }
  try {
    return {
      ...image,
      previewUrl: URL.createObjectURL(image.file),
    };
  } catch {
    return image;
  }
}

export function deriveComposerSendState(options: {
  prompt: string;
  imageCount: number;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  /**
   * Optional element-pick attachment count. Element contexts contribute to
   * "sendable content" exactly like images and (text-bearing) terminal
   * contexts do: a prompt of just element chips is still a valid send.
   */
  elementContextCount?: number;
}): {
  trimmedPrompt: string;
  sendableTerminalContexts: TerminalContextDraft[];
  expiredTerminalContextCount: number;
  hasSendableContent: boolean;
} {
  const trimmedPrompt = stripInlineTerminalContextPlaceholders(options.prompt).trim();
  const sendableTerminalContexts = filterTerminalContextsWithText(options.terminalContexts);
  const expiredTerminalContextCount =
    options.terminalContexts.length - sendableTerminalContexts.length;
  const elementContextCount = options.elementContextCount ?? 0;
  return {
    trimmedPrompt,
    sendableTerminalContexts,
    expiredTerminalContextCount,
    hasSendableContent:
      trimmedPrompt.length > 0 ||
      options.imageCount > 0 ||
      sendableTerminalContexts.length > 0 ||
      elementContextCount > 0,
  };
}

export function buildExpiredTerminalContextToastCopy(
  expiredTerminalContextCount: number,
  variant: "omitted" | "empty",
): { title: string; description: string } {
  const count = Math.max(1, Math.floor(expiredTerminalContextCount));
  const noun = count === 1 ? "Expired terminal context" : "Expired terminal contexts";
  if (variant === "empty") {
    return {
      title: `${noun} won't be sent`,
      description: "Remove it or re-add it to include terminal output.",
    };
  }
  return {
    title: `${noun} omitted from message`,
    description: "Re-add it if you want that terminal output included.",
  };
}

export function branchMismatchKey(
  threadId: string | null,
  mismatch: { threadBranch: string; currentBranch: string } | null,
): string | null {
  if (!threadId || !mismatch) {
    return null;
  }
  return `${threadId}:${mismatch.threadBranch}:${mismatch.currentBranch}`;
}

// The mismatch banner only matters when the user is about to send: passive
// reading of an old thread carries no risk (the branch picker tint already
// covers ambient awareness). Draft content is the intent signal — composer
// focus is useless here because ChatView autofocuses the composer on every
// thread open. `wasShownForCurrentMismatch` keeps the banner mounted once
// revealed so it doesn't flicker away when the draft is cleared.
export function shouldShowBranchMismatchBanner(input: {
  hasMismatch: boolean;
  isDismissed: boolean;
  composerHasContent: boolean;
  wasShownForCurrentMismatch: boolean;
}): boolean {
  if (!input.hasMismatch || input.isDismissed) {
    return false;
  }
  return input.composerHasContent || input.wasShownForCurrentMismatch;
}

// Session-scoped (module-level so it survives ChatView remounts, e.g. route
// changes). Durable cross-device dismissal is planned as a server-side ack.
const sessionDismissedBranchMismatchKeys = new Set<string>();

export function dismissBranchMismatchForSession(key: string): void {
  sessionDismissedBranchMismatchKeys.add(key);
}

export function isBranchMismatchDismissedForSession(key: string | null): boolean {
  return key !== null && sessionDismissedBranchMismatchKeys.has(key);
}
