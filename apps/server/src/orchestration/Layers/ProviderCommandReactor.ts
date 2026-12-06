import { USER_INPUT_RESPONSE_ID_PREFIX } from "@t3tools/shared/userMessagePresentation";
import { resolveThreadModelPolicies, modelPolicyError } from "../modelAccessPolicy.ts";
import {
  getProviderOrchestrationCapabilities,
  isSessionProcessOwnedBackgroundTask,
} from "../../provider/providerCapabilities.ts";
import { providerTextOf, providerTextOfMessages } from "../messageSender.ts";
import {
  clearMessagesPermissionNotice,
  peekMessagesPermissionNotice,
} from "../../messages/messagesPermissionNotices.ts";
import {
  hasBackgroundHeldSelection,
  isHeldMessageId,
  removedHeldMessageIds,
} from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import {
  type ChatAttachment,
  CommandId,
  EventId,
  MessageId,
  ModelSelection,
  type OrchestrationEvent,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProjectId,
  type OrchestrationSession,
  ThreadId,
  type ProviderPendingContextRecovery,
  type ProviderLiveSteerTarget,
  type ProviderSession,
  type ServerProvider,
  type TurnId,
  RuntimeTaskId,
} from "@t3tools/contracts";
import {
  AGENT_CONTINUE_PROMPT,
  emittedAgentStop,
  isProviderAuthenticationFailure,
  isTerminalProviderRefusal,
  sessionNeedsProviderReset,
  shouldAgentContinueAfterReply,
} from "@t3tools/shared/agentMode";
import {
  ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
  isActionApprovalRequestId,
} from "@t3tools/shared/actionApproval";
import {
  contactChangeAnswerFromUnknown,
  isContactChangeRequestId,
} from "@t3tools/shared/contactChangeRequest";
import { isCredentialRequestId } from "@t3tools/shared/credentialRequest";
import {
  isResponseApprovalRequestId,
  isResponseApprovalResponseMessageId,
  RESPONSE_APPROVAL_QUESTION_ID,
  RESPONSE_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/responseApprovalPrompt";
import {
  formatUserQuestionContinuationMessage,
  isUserQuestionRequestId,
  USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/userQuestionPrompt";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { providerDriverHasSollaMcpTools } from "@t3tools/shared/providerDrivers";
import {
  compactsBeforeNextMessage,
  latestIdleCompactionReading,
} from "@t3tools/shared/idleCompaction";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "@t3tools/shared/settingsPrompt";
import {
  formatSollaToolUpdateChipLabel,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
} from "@t3tools/shared/sollaToolUpdate";
import {
  buildPlanRefreshTranscript,
  derivePlanRefreshCurrentSteps,
  derivePlanRefreshProposedPlan,
} from "../planRefresh.ts";
import { buildVoiceTranscriptTurnInput } from "../voiceTranscriptContext.ts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TxRef from "effect/TxRef";
import { makeDrainableWorker, type DrainableWorker } from "@t3tools/shared/DrainableWorker";

import { resolveThreadWorkspaceCwd } from "../../checkpointing/Utils.ts";
import { AgentContacts } from "../../messages/ContactsHost.ts";
import { ServerConfig } from "../../config.ts";
import { boundProviderTurnInput } from "../providerInputBounding.ts";
import { increment, orchestrationEventsProcessedTotal } from "../../observability/Metrics.ts";
import { isAsyncQuestionRequestId } from "../../provider/asyncQuestions.ts";
import { ProviderAdapterRequestError } from "../../provider/Errors.ts";
import { isHistoryUnusableFailure } from "../../provider/historyUnusableFailure.ts";
import { ProjectCheckStore } from "../../provider/projectCheckHook.ts";
import * as SessionAgentContext from "../../provider/sessionAgentContext.ts";
import { SollaSkillsStore } from "../../provider/sollaSkills.ts";
import { historyResetReminderBlock } from "../../provider/contextRecovery.ts";
import {
  shouldRetryTransientUpstream,
  transientUpstreamRetryDelayMs,
} from "../transientUpstreamRetry.ts";
import {
  formatAutomaticResumptionPausedMessage,
  formatProviderFailureDetail,
} from "../../provider/providerFailureMessage.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import {
  ProviderService,
  type DeliveredSollaToolUpdate,
  type ProviderServiceNativeDispatchRoute,
  type ProviderServiceSendTurnOptions,
} from "../../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { ProviderSessionDirectory } from "../../provider/Services/ProviderSessionDirectory.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
  ThreadWorkObligationRepository,
  type ThreadWorkObligation,
} from "../../persistence/Services/ThreadWorkObligations.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionPersistedTurnStartContext,
} from "../Services/ProjectionSnapshotQuery.ts";
import { THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT } from "./ProjectionSnapshotQuery.ts";
import {
  ThreadWorkScheduler,
  type ThreadWorkExecutionOutcome,
  type ThreadWorkHandler,
} from "../Services/ThreadWorkScheduler.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import {
  resolveSourceControlWriterModelSelection,
  resolveUtilityAiModelSelection,
  ServerSettingsService,
} from "../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import { ActionApprovalBroker } from "../../mcp/toolkits/actionApproval/ActionApprovalBroker.ts";
import { classifyDeferredRecoveryFailure } from "../deferredRecovery.ts";
import {
  buildOutgoingProviderHandoffContext,
  buildProviderHandoffSummary,
  buildProviderHandoffTurnInput,
  canOutgoingProviderGenerateHandoff,
  deriveProviderHandoffContinuity,
  isValidGeneratedProviderHandoffPrompt,
  type GeneratedProviderHandoff,
} from "../ProviderHandoff.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  activeTurnWorkSourceId,
  agentAutoResumeIds,
  agentContinuationShouldAwaitBackgroundTask,
  outstandingBackgroundTasks,
  isAgentAutoResumeMessageId,
  isAwaitingPersonDecision,
  isControlOnlyAgentTurn,
  agentLoopSignedOffSinceUserIntent,
  recoveryDeliverySourceMessageId,
  shouldAutoContinueCompletedAgentTurn,
  shouldDispatchStartupResume,
  shouldWaitForStartupResume,
  startupAutoResumeIds,
  startupResumeSourceTurnId,
  threadWorkObligationId,
  STARTUP_RESUME_SIGNED_OFF_REASON,
} from "../agentModeContinuation.ts";
import {
  browserTabCleanupSourceTurnId,
  isBrowserTabCleanupMessageId,
} from "@t3tools/shared/browserTabCleanup";
import { isProjectCheckMessageId } from "@t3tools/shared/projectCheck";
import { isResponseRequestNudgeMessageId } from "@t3tools/shared/responseApprovalPrompt";
import {
  PROVIDER_HISTORY_RESET_ACTIVITY_KIND,
  PROVIDER_HISTORY_RESET_SUMMARY,
  PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS,
  PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND,
  PROVIDER_HISTORY_COMPACTED_SUMMARY,
  PROVIDER_SILENCE_RESTART_ACTIVITY_KIND,
  providerSilenceRestartSummary,
  MAX_HISTORY_RECOVERIES_PER_WINDOW,
  HISTORY_RECOVERY_WINDOW_MS,
  describeOversizedToolResult,
  activitiesSinceHistoryRecovery,
  freshSessionOverflowed,
  FRESH_SESSION_OVERFLOW_REASON,
  isProviderDriverKind,
  SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
  type ProviderIntentEvent,
  type AssistantMessageSentEvent,
  type TurnStartRequestedEvent,
  type QueuedTurnPromoteRequestedEvent,
  type TurnStartRequestedPayload,
  toNonEmptyProviderInput,
  modelSelectionStatusDetail,
  mapProviderSessionStatusToOrchestrationStatus,
  turnStartKeyForEvent,
  HANDLED_TURN_START_KEY_MAX,
  HANDLED_TURN_START_KEY_TTL,
  PENDING_FORK_DELIVERY_REASON,
  BLOCKING_TURN_ENDED_REASON_PREFIX,
  BLOCKING_TURN_STILL_LISTED_RETRY_SECONDS,
  PENDING_FORK_SETTLE_TIMEOUT,
  DEFAULT_RUNTIME_MODE,
  AGENT_LOOP_MAX_CONSECUTIVE_CONTINUATIONS,
  RESOLVE_THREAD_MESSAGE_LIMIT,
  threadMessageWindowMayBeTruncated,
  isPersonIntentMessage,
  providerErrorLabel,
  providerErrorLabelFromInstanceHint,
  canReplaceThreadTitle,
  findProviderAdapterRequestError,
  isProviderRequestValidationFailure,
  isRetryableUpstreamFailure,
  isLocalProviderControlPlaneTimeout,
  isLocalProviderResumeTimeout,
  isProviderContextRecoveryRequired,
  isSyntheticDispatchSuperseded,
  isUnknownPendingApprovalRequestError,
  isUnknownPendingUserInputRequestError,
  stalePendingRequestDetail,
  requestBelongsToEarlierTurn,
  hasResolvedProviderRequest,
  queuedPromotionCoveredMessageIds,
  findDurableActionApprovalProposal,
  findDurableContactChangeRequest,
  findDurableResponseApprovalPrompt,
  findDurableUserInputQuestions,
  findOpenResponseApprovalRequestIds,
  credentialRequestContinuationMessage,
  actionApprovalContinuationMessage,
  contactChangeContinuationMessage,
  responseApprovalAnswerFromUnknown,
  responseApprovalContinuationMessage,
  unroutableUserInputMessage,
  buildGeneratedWorktreeBranchName,
  classifyTurnStartRecovery,
  classifyAuthenticationResumeDispatch,
  isDirectUserSteerCandidate,
  countContinuationsSinceUserIntent,
  providerTurnProducedOutput,
  needsMuseTranscriptReplay,
  providerInteractionMode,
} from "./ProviderCommandReactor.logic.ts";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * ProviderCommandReactorLiveOptions - test seams for the reactor's timers.
 */
export interface ProviderCommandReactorLiveOptions {
  /**
   * How long a turn's thread shell may sit unchanged before the reactor treats
   * the provider feed as dead and restarts the session. Production uses four
   * minutes; tests shorten it so the watchdog is reachable without burning
   * real wall-clock time.
   */
  readonly providerSilenceRestartMs?: number;
  /**
   * The longer leash used while the awaited turn is actively running: a
   * reasoning model can think for minutes while streaming nothing, and the
   * fast window above must not execute it. Production uses fifteen minutes.
   */
  readonly providerMidTurnSilenceRestartMs?: number;
  /**
   * Grace between a failed mid-turn steer and the stale-turn re-check that
   * may force-settle a phantom running turn. Long enough for a naturally
   * settling turn's session events to reach the projection first. Production
   * uses five seconds; tests shorten it.
   */
  readonly staleSteerReconcileGraceMs?: number;
}

const make = (options?: ProviderCommandReactorLiveOptions) =>
  Effect.gen(function* () {
    // Stamped once at construction so the background-task gate can tell a task
    // this process is actually supervising from one stranded by a restart.
    const processStartedAtEpochMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
    const crypto = yield* Crypto.Crypto;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const providerService = yield* ProviderService;
    const providerSessionDirectory = yield* ProviderSessionDirectory;
    const actionApprovalBroker = yield* ActionApprovalBroker;
    const providerRegistry = yield* ProviderRegistry;
    const threadWorkObligations = yield* ThreadWorkObligationRepository;
    const threadWorkScheduler = yield* ThreadWorkScheduler;
    const gitWorkflow = yield* GitWorkflowService;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
    const textGeneration = yield* TextGeneration;
    const serverSettingsService = yield* ServerSettingsService;
    const fileSystem = yield* FileSystem.FileSystem;
    const filePath = yield* Path.Path;
    const serverConfig = yield* ServerConfig;
    const agentContacts = yield* Effect.serviceOption(AgentContacts);
    const projectCheckStore = Option.getOrUndefined(yield* Effect.serviceOption(ProjectCheckStore));
    const sollaSkillsStore = Option.getOrUndefined(yield* Effect.serviceOption(SollaSkillsStore));
    const serverCommandId = (tag: string) =>
      crypto.randomUUIDv4.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));
    const serverEventId = () => crypto.randomUUIDv4.pipe(Effect.map(EventId.make));
    const handledTurnStartKeys = yield* Cache.make<string, true>({
      capacity: HANDLED_TURN_START_KEY_MAX,
      timeToLive: HANDLED_TURN_START_KEY_TTL,
      lookup: () => Effect.succeed(true),
    });
    const deliveryStateWaiters = new Map<string, Set<Deferred.Deferred<void>>>();
    const wakeDeliveryStateWaiters = Effect.fn("wakeDeliveryStateWaiters")(function* (
      threadId: ThreadId,
    ) {
      const key = String(threadId);
      const waiters = deliveryStateWaiters.get(key);
      if (waiters === undefined) return;
      deliveryStateWaiters.delete(key);
      yield* Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), {
        discard: true,
      });
    });

    const hasHandledTurnStartRecently = (key: string) =>
      Cache.getOption(handledTurnStartKeys, key).pipe(
        Effect.flatMap((cached) =>
          Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
        ),
      );

    const threadModelSelections = new Map<string, ModelSelection>();
    /**
     * Mid-turn sends whose steer failed because the turn was ending (its
     * session closing or restarting under the send). Each gets one more steer
     * into the next turn that starts on its thread, so it does not sit behind
     * a whole turn begun by an older queued message. Keyed by thread id; run
     * and cleared by the thread's next running session.
     */
    const deferredSteerRetries = new Map<
      string,
      Array<{
        readonly fromTurnId: string;
        readonly retry: (turnId: TurnId) => Effect.Effect<void, never, Scope.Scope>;
      }>
    >();
    /**
     * Forks whose provider conversation is still being copied, by target thread.
     *
     * A side chat's first message is delivered by the durable scheduler, which
     * polls every second, while the fork runs on this reactor's event worker and
     * can take seconds to copy a long conversation. Starting the session first
     * ran the turn without the parent's context; the fork then landed on the
     * live turn, and its session write (no active turn) settled the turn, so
     * the chat read "done" while the provider kept working (2026-09-25).
     * Registered when the fork event arrives, settled when its handler ends;
     * every session start for that thread waits on it.
     */
    const pendingForks = new Map<string, Deferred.Deferred<void>>();
    /** First deliveries handed back while a fork copied, to re-arm when it settles. */
    const forkHeldDeliveries = new Map<string, Set<string>>();
    /**
     * Queued messages this process has handed to a provider, so a send still
     * waiting for its `provider.queue.promoted` receipt is never mistaken for
     * one that was never sent. Bounded: after a restart the receipts are
     * durable, so only in-flight sends need this.
     */
    const dispatchedHeldMessageIds = new Set<string>();
    const noteHeldMessageDispatched = (messageId: MessageId | undefined) => {
      if (messageId === undefined || !isHeldMessageId(messageId)) return;
      dispatchedHeldMessageIds.delete(String(messageId));
      dispatchedHeldMessageIds.add(String(messageId));
      if (dispatchedHeldMessageIds.size > 2_000) {
        const oldest = dispatchedHeldMessageIds.values().next().value;
        if (oldest !== undefined) dispatchedHeldMessageIds.delete(oldest);
      }
    };
    const awaitPendingFork = (threadId: ThreadId) =>
      Effect.suspend(() => {
        const pending = pendingForks.get(String(threadId));
        if (pending === undefined) return Effect.void;
        return Deferred.await(pending).pipe(
          Effect.timeoutOption(PENDING_FORK_SETTLE_TIMEOUT),
          Effect.flatMap((settled) => {
            if (Option.isSome(settled)) return Effect.void;
            // Never strand the thread behind a fork handler that did not run.
            if (pendingForks.get(String(threadId)) === pending) {
              pendingForks.delete(String(threadId));
            }
            return Effect.logWarning("provider.fork.settle-timeout", { threadId });
          }),
        );
      });
    const settlePendingFork = Effect.fnUntraced(function* (threadId: ThreadId) {
      const pending = pendingForks.get(String(threadId));
      if (pending === undefined) return;
      pendingForks.delete(String(threadId));
      yield* Deferred.succeed(pending, undefined);
      const held = forkHeldDeliveries.get(String(threadId)) ?? new Set<string>();
      forkHeldDeliveries.delete(String(threadId));
      // Due now rather than at their retry time. A row whose hand-back has not
      // been recorded yet is left to that retry.
      const now = yield* nowIso;
      yield* Effect.forEach(
        held,
        (obligationId) =>
          threadWorkObligations.getById(obligationId).pipe(
            Effect.flatMap((row) =>
              Option.isSome(row) &&
              row.value.state === "sleeping" &&
              row.value.blockedReason === PENDING_FORK_DELIVERY_REASON
                ? threadWorkObligations.transition({
                    obligationId,
                    expectedState: "sleeping",
                    expectedAttempt: row.value.attempt,
                    state: "sleeping",
                    nextAttemptAt: now,
                    claimedAt: null,
                    leaseExpiresAt: null,
                    blockedReason: null,
                    updatedAt: now,
                  })
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("provider.fork.rearm-delivery-failed", {
                threadId,
                obligationId,
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        { discard: true },
      );
      yield* threadWorkScheduler.wake();
    });
    const modelSelectionsEqual = (left: ModelSelection, right: ModelSelection): boolean =>
      left.instanceId === right.instanceId &&
      left.model === right.model &&
      JSON.stringify(left.options ?? null) === JSON.stringify(right.options ?? null);
    /**
     * Whether a send's model selection is still the newest one on its thread.
     *
     * A provider can hold a send for the whole turn — ACP adapters resolve
     * `sendTurn` only when the turn ends — and the selection-accepted
     * bookkeeping runs when it resolves. Writing the request's selection back
     * at that point clobbered whatever the user had chosen in the meantime.
     * Observed 2026-09-01: a message queued into a Grok turn at 19:44 resolved
     * at 19:49:16, one second after the user switched the thread to Claude,
     * and wrote Grok back over the switch — the picker flipped back and the
     * switch had to be applied twice. The cache holds the last selection any
     * command put on the thread, so a mismatch means something newer landed
     * and the stale write must be skipped.
     */
    const modelSelectionStillRequested = (
      threadId: ThreadId,
      requested: ModelSelection,
    ): boolean => {
      const latest = threadModelSelections.get(threadId);
      return latest === undefined || modelSelectionsEqual(latest, requested);
    };
    // Desired thread metadata can advance before the provider has applied it.
    // Keep the selection used to configure the live session separately so a
    // metadata update cannot make a stale Claude session look current.
    const providerSessionModelSelections = new Map<string, ModelSelection>();
    const appendProviderFailureActivity = (input: {
      readonly threadId: ThreadId;
      readonly kind:
        | "provider.turn.start.failed"
        | "provider.turn.interrupt.failed"
        | "provider.approval.respond.failed"
        | "provider.user-input.respond.failed"
        | "provider.session.stop.failed"
        | "provider.task.stop.failed"
        | "provider.queue.promote.failed";
      readonly summary: string;
      readonly detail: string;
      readonly turnId: TurnId | null;
      readonly createdAt: string;
      readonly requestId?: string;
      /**
       * The user message a failed turn start was delivering. `cancelled` means
       * nothing will retry it, so clients stop presenting it as queued.
       */
      readonly delivery?: { readonly messageId: MessageId; readonly cancelled: boolean };
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-failure-activity"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "error",
              kind: input.kind,
              summary: input.summary,
              payload: {
                detail: input.detail,
                ...(input.requestId ? { requestId: input.requestId } : {}),
                ...(input.delivery
                  ? {
                      messageId: input.delivery.messageId,
                      deliveryCancelled: input.delivery.cancelled,
                    }
                  : {}),
              },
              turnId: input.turnId,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    const appendQueuedTurnPromotionActivity = (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId | null;
      readonly messageIds: ReadonlyArray<MessageId>;
      readonly requestId: string;
      readonly createdAt: string;
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-queue-promoted-activity"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "info",
              kind: "provider.queue.promoted",
              summary: "Queued messages sent now",
              payload: { messageIds: input.messageIds, requestId: input.requestId },
              turnId: input.turnId,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    /**
     * A queued message handed to the running turn can no longer be cancelled,
     * but the provider only confirms it at its next step, minutes later during
     * a long command. Tell clients at the hand-off so the queue panel stops
     * offering Cancel and Edit, and again if the hand-off fails and the message
     * goes back to waiting.
     */
    const appendQueuedTurnHandoffActivity = (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly messageId: MessageId;
      readonly kind: "provider.queue.steered" | "provider.queue.steer-returned";
      readonly createdAt: string;
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-queue-handoff-activity"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "info",
              kind: input.kind,
              summary:
                input.kind === "provider.queue.steered"
                  ? "Queued message handed to the running turn"
                  : "Queued message waiting again",
              payload: { messageIds: [input.messageId] },
              turnId: input.turnId,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
        // Presentation only: never fail a delivery over its announcement.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("provider.queue.handoff-activity-failed", {
                threadId: input.threadId,
                messageId: input.messageId,
                cause: Cause.pretty(cause),
              }),
        ),
      );

    const formatFailureDetail = (cause: Cause.Cause<unknown>): string =>
      formatProviderFailureDetail(cause);

    const setThreadSession = (input: {
      readonly threadId: ThreadId;
      readonly session: OrchestrationSession;
      readonly createdAt: string;
      readonly expectedSession?: {
        readonly updatedAt: string;
        readonly activeTurnId: TurnId | null;
      };
    }) =>
      serverCommandId("provider-session-set").pipe(
        Effect.flatMap((commandId) =>
          orchestrationEngine.dispatch({
            type: "thread.session.set",
            commandId,
            threadId: input.threadId,
            session: input.session,
            ...(input.expectedSession === undefined
              ? {}
              : { expectedSession: input.expectedSession }),
            createdAt: input.createdAt,
          }),
        ),
      );

    const setThreadSessionErrorOnTurnStartFailure = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      readonly detail: string;
      readonly failureKind: Exclude<OrchestrationSession["failureKind"], undefined>;
      readonly createdAt: string;
    }) {
      const thread = yield* resolveThread(input.threadId);
      if (!thread) {
        return;
      }
      const session = thread.session;
      yield* setThreadSession({
        threadId: input.threadId,
        session: {
          ...(session ?? {
            threadId: input.threadId,
            providerName: null,
            providerInstanceId: thread.modelSelection.instanceId,
            runtimeMode: thread.runtimeMode,
          }),
          status: session?.status === "stopped" ? "stopped" : "error",
          activeTurnId: null,
          lastError: input.detail,
          failureKind: input.failureKind,
          updatedAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
    });

    const resolveProject = Effect.fnUntraced(function* (projectId: ProjectId) {
      return yield* projectionSnapshotQuery
        .getProjectShellById(projectId)
        .pipe(Effect.map(Option.getOrUndefined));
    });

    /**
     * The thread as the reactor needs it: the newest RESOLVE_THREAD_MESSAGE_LIMIT
     * messages plus every held message still queued. Reading all of them cost
     * ~570 ms per call on a 15k-message thread, several times per send, all on
     * the main thread. The reactor's history reads are "since the person last
     * spoke" walks, so a full window with no message of theirs in it (a long
     * autonomous run) falls back to the whole thread rather than miscount.
     */
    const resolveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
      const recent = yield* projectionSnapshotQuery
        .getThreadDetailById(threadId, {
          activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
          messageLimit: RESOLVE_THREAD_MESSAGE_LIMIT,
          includeQueuedHeldMessages: true,
        })
        .pipe(Effect.map(Option.getOrUndefined));
      if (
        recent === undefined ||
        !threadMessageWindowMayBeTruncated(recent) ||
        // A queued held message is added however old it is, so it says
        // nothing about whether the window reaches back far enough.
        recent.messages.some(
          (message) =>
            isPersonIntentMessage(message) &&
            !(isHeldMessageId(message.id) && message.queueState === "queued"),
        )
      ) {
        return recent;
      }
      return yield* projectionSnapshotQuery
        .getThreadDetailById(threadId, {
          activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
        })
        .pipe(Effect.map(Option.getOrUndefined));
    });

    const checkModelPolicy = Effect.fn("checkModelPolicy")(function* (
      threadId: ThreadId,
      selection: ModelSelection,
    ) {
      const policies = yield* resolveThreadModelPolicies({
        threadId,
        settings: yield* serverSettingsService.getSettings,
        getThread: projectionSnapshotQuery.getThreadShellById,
      });
      const detail = modelPolicyError(policies, selection);
      if (detail)
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabelFromInstanceHint({
            instanceId: String(selection.instanceId),
          }),
          method: "model.policy",
          detail,
        });
    });

    const sendTurnWithModelPolicy = Effect.fn("sendTurnWithModelPolicy")(function* (
      request: Parameters<typeof providerService.sendTurn>[0],
      options?: Parameters<typeof providerService.sendTurn>[1],
    ) {
      const thread = yield* resolveThread(request.threadId);
      if (!thread)
        return yield* Effect.die(new Error(`Thread '${request.threadId}' was not found.`));
      yield* checkModelPolicy(request.threadId, request.modelSelection ?? thread.modelSelection);
      noteHeldMessageDispatched(request.messageId);
      let deliveredSollaToolUpdate: DeliveredSollaToolUpdate | undefined;
      return yield* providerService
        .sendTurn(request, {
          ...options,
          onSollaToolUpdateDelivered: (update) => {
            deliveredSollaToolUpdate = update;
            options?.onSollaToolUpdateDelivered?.(update);
          },
        })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const pendingNotice = peekMessagesPermissionNotice(request.threadId);
              if (pendingNotice !== null && (request.input ?? "").includes(pendingNotice)) {
                clearMessagesPermissionNotice(request.threadId);
              }
            }),
          ),
          Effect.tap((turn) => {
            if (deliveredSollaToolUpdate === undefined) {
              return Effect.void;
            }
            const update = deliveredSollaToolUpdate;
            return Effect.gen(function* () {
              const recoverySourceMessageId =
                request.messageId !== undefined
                  ? recoveryDeliverySourceMessageId(request.threadId, String(request.messageId))
                  : null;
              const originMessageId = recoverySourceMessageId ?? request.messageId;
              // Recovery retries (both active-turn and agent-continuation) run
              // after pre-crash work, so stamp at delivery time rather than
              // backdating before the crashed turn.
              const originMessage =
                recoverySourceMessageId === null && originMessageId !== undefined
                  ? thread.messages.find((entry) => entry.id === originMessageId)
                  : undefined;
              const createdAt = originMessage?.createdAt ?? (yield* nowIso);
              const { commandId, eventId } = yield* Effect.all({
                commandId: serverCommandId("solla-tools-updated"),
                eventId: serverEventId(),
              });
              yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: request.threadId,
                activity: {
                  id: eventId,
                  tone: "info",
                  kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
                  summary: formatSollaToolUpdateChipLabel(update.toolNames),
                  payload: {
                    toolNames: update.toolNames,
                    prompt: update.prompt,
                    ...(originMessageId !== undefined ? { messageId: originMessageId } : {}),
                  },
                  turnId: turn.turnId,
                  createdAt,
                },
                createdAt,
              });
            }).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("provider.solla-tools-updated.activity-append-failed", {
                      threadId: request.threadId,
                      turnId: turn.turnId,
                      toolCount: update.toolNames.length,
                      cause: Cause.pretty(cause),
                    }),
              ),
            );
          }),
        );
    });

    /**
     * Whether a queued message has provably never been handed to a provider:
     * no send from this process and no delivery receipt on the thread. Every
     * path that sends a queued message records `provider.queue.promoted`
     * (receipt-capable adapters also record `message.delivered`), so a missing
     * receipt means its turn slot was bound to some other turn. Unreadable
     * receipts answer false, keeping the old trust in the bound turn rather
     * than risking a second send.
     */
    const heldMessageNeverSent = (input: {
      readonly thread: OrchestrationThread;
      readonly messageId: MessageId;
    }) =>
      Effect.gen(function* () {
        if (!isHeldMessageId(input.messageId)) return false;
        if (dispatchedHeldMessageIds.has(String(input.messageId))) return false;
        if (queuedPromotionCoveredMessageIds(input.thread.activities).has(String(input.messageId)))
          return false;
        if (!projectionSnapshotQuery.getThreadDeliveredMessageIds) return false;
        const delivered = yield* projectionSnapshotQuery
          .getThreadDeliveredMessageIds(input.thread.id, "1970-01-01T00:00:00.000Z")
          .pipe(Effect.orElseSucceed(() => undefined));
        return delivered !== undefined && !delivered.has(String(input.messageId));
      });

    /**
     * The thread's durable resume cursor when `targetInstanceId` reads the same
     * native sessions as the instance that wrote it, so moving between them
     * (a second Claude login) continues the conversation instead of handing
     * off a digest.
     */
    const resumeCursorAcrossInstances = Effect.fn("resumeCursorAcrossInstances")(
      function* (threadId: ThreadId, targetInstanceId: ProviderInstanceId) {
        const binding = Option.getOrUndefined(yield* providerSessionDirectory.getBinding(threadId));
        const sourceInstanceId = binding?.providerInstanceId;
        if (
          binding === undefined ||
          sourceInstanceId === undefined ||
          sourceInstanceId === targetInstanceId ||
          binding.resumeCursor === null ||
          binding.resumeCursor === undefined
        ) {
          return undefined;
        }
        const [source, target] = yield* Effect.all([
          providerService.getInstanceInfo(sourceInstanceId),
          providerService.getInstanceInfo(targetInstanceId),
        ]);
        return source.continuationIdentity.resumesAcrossInstances === true &&
          source.continuationIdentity.continuationKey ===
            target.continuationIdentity.continuationKey
          ? binding.resumeCursor
          : undefined;
      },
      Effect.orElseSucceed(() => undefined),
    );

    /**
     * What a handoff says about the instance a thread last ran on. A removed
     * instance (a deleted Claude login) no longer resolves, yet the thread must
     * still move to the one the person picked, so the session's own record of
     * its driver stands in.
     */
    const previousInstanceInfo = (
      instanceId: ProviderInstanceId,
      sessionProviderName: string | null | undefined,
      fallbackDriver: ProviderDriverKind,
    ) =>
      providerService.getInstanceInfo(instanceId).pipe(
        Effect.map((info) => ({ driverKind: info.driverKind, displayName: info.displayName })),
        Effect.orElseSucceed(() => ({
          driverKind: isProviderDriverKind(sessionProviderName)
            ? sessionProviderName
            : fallbackDriver,
          displayName: undefined,
        })),
      );

    const ensureSessionForThread = Effect.fn("ensureSessionForThread")(function* (
      threadId: ThreadId,
      createdAt: string,
      options?: {
        readonly modelSelection?: ModelSelection;
        readonly pendingTurnStart?: boolean;
        readonly recoverResumeTimeout?: boolean;
      },
    ) {
      yield* awaitPendingFork(threadId);
      const thread = yield* resolveThread(threadId);
      if (!thread) {
        return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
      }

      const desiredRuntimeMode = thread.runtimeMode;
      const requestedModelSelection = options?.modelSelection;
      const resolveActiveSession = (threadId: ThreadId) =>
        providerService
          .listSessions()
          .pipe(
            Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)),
          );

      const activeSession = yield* resolveActiveSession(threadId);
      const resetTrippedProvider = sessionNeedsProviderReset(thread.session);
      const activeThreadSession =
        thread.session !== null &&
        thread.session.status !== "stopped" &&
        !resetTrippedProvider &&
        activeSession
          ? thread.session
          : null;
      if (
        activeThreadSession !== null &&
        activeSession !== undefined &&
        (activeThreadSession.providerInstanceId === undefined ||
          activeSession.providerInstanceId === undefined)
      ) {
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabel(activeThreadSession.providerName ?? undefined),
          method: "thread.turn.start",
          detail: `Thread '${threadId}' has an active provider session without a provider instance id.`,
        });
      }
      const currentInstanceId =
        activeThreadSession !== null &&
        activeSession !== undefined &&
        activeSession.providerInstanceId !== undefined
          ? activeSession.providerInstanceId
          : (thread.session?.providerInstanceId ??
            threadModelSelections.get(threadId)?.instanceId ??
            thread.modelSelection.instanceId);
      const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
      yield* checkModelPolicy(threadId, desiredModelSelection);
      const desiredInstanceId = desiredModelSelection.instanceId;
      const currentInstanceKnown = yield* providerService.getInstanceInfo(currentInstanceId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!currentInstanceKnown) {
        // The instance this thread last ran on was removed (a deleted Claude
        // login) and nothing runs on it any more: the person's new pick
        // decides. One still holding a live session is a real fault.
        if (activeSession !== undefined || currentInstanceId === desiredInstanceId) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabelFromInstanceHint({
              instanceId: String(currentInstanceId),
              modelSelectionInstanceId: String(thread.modelSelection.instanceId),
              sessionProvider: thread.session?.providerName ?? undefined,
            }),
            method: "thread.turn.start",
            detail: `Thread '${threadId}' references unknown provider instance '${currentInstanceId}'. The instance is not configured in this build.`,
          });
        }
        yield* Effect.logInfo("provider command reactor previous instance removed", {
          threadId,
          previousInstanceId: currentInstanceId,
          desiredInstanceId,
        });
      }
      const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
        Effect.mapError(
          () =>
            new ProviderAdapterRequestError({
              provider: providerErrorLabelFromInstanceHint({
                instanceId: String(desiredModelSelection.instanceId),
              }),
              method: "thread.turn.start",
              detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
            }),
        ),
      );
      const desiredDriverKind = desiredInfo.driverKind;
      if (!isProviderDriverKind(desiredDriverKind)) {
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabel(String(desiredDriverKind)),
          method: "thread.turn.start",
          detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
        });
      }
      const preferredProvider: ProviderDriverKind = desiredDriverKind;
      // Every restart reason has to be known HERE, not only where the restart
      // happens further down: this is the last point at which the outgoing
      // turn can still be stopped. When the two disagree the session is
      // replaced underneath a turn that is still running, and the new
      // startSession waits on a lifecycle lane the old one never releases --
      // the switch simply hangs. Reported 2026-09-02: "model switching ...
      // sometimes hangs ... especially when you're trying to get work done or
      // running against usage limits", which is exactly when a model is
      // changed on the SAME provider instance, the case the instance-only
      // guard here used to miss.
      const sessionModelSwitchMode = (yield* providerService.getCapabilities(desiredInstanceId))
        .sessionModelSwitch;
      const activeModel = activeSession?.model ?? thread.modelSelection.model;
      const restartsSessionForModel =
        requestedModelSelection !== undefined &&
        (requestedModelSelection.instanceId !== currentInstanceId ||
          (requestedModelSelection.model !== activeModel &&
            sessionModelSwitchMode === "unsupported") ||
          (getProviderOrchestrationCapabilities(preferredProvider)
            .restartsSessionOnModelSelectionChange &&
            !Equal.equals(providerSessionModelSelections.get(threadId), requestedModelSelection)));
      const switchingProviderDuringActiveTurn =
        activeThreadSession !== null &&
        restartsSessionForModel &&
        activeThreadSession.activeTurnId !== null;
      if (switchingProviderDuringActiveTurn) {
        // A provider change is an explicit handoff, not a validation error. Stop
        // the source turn before rebinding the shared thread id so stale output
        // cannot continue racing the replacement provider. Claude's cooperative
        // interrupt can leave the session running; close it like user Stop.
        yield* providerService
          .interruptTurn({
            threadId,
            ...(activeThreadSession.activeTurnId !== null
              ? { turnId: activeThreadSession.activeTurnId }
              : {}),
          })
          .pipe(
            Effect.timeout("2 seconds"),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              return Effect.logWarning("provider.session-handoff.interrupt-failed", {
                threadId,
                cause: Cause.pretty(cause),
              });
            }),
          );
        yield* stopProviderSession({ threadId }).pipe(
          Effect.timeout("10 seconds"),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("provider.session-handoff.stop-failed", {
              threadId,
              cause: Cause.pretty(cause),
            });
          }),
        );
      }
      const project = yield* resolveProject(thread.projectId);
      const effectiveCwd = resolveThreadWorkspaceCwd({
        thread,
        projects: project ? [project] : [],
      });
      const { autoCompactionThresholdPercentage, claudeTokenOptimizerEnabled } =
        yield* serverSettingsService.getSettings;

      const startProviderSession = Effect.fn("startProviderSession")(function* (input?: {
        readonly resumeCursor?: unknown;
        readonly provider?: ProviderDriverKind;
      }) {
        if (options?.pendingTurnStart === true && thread.session?.status !== "running") {
          yield* setThreadSession({
            threadId,
            session: {
              threadId,
              status: "starting",
              providerName: activeSession?.provider ?? preferredProvider,
              providerInstanceId: activeSession?.providerInstanceId ?? desiredInstanceId,
              runtimeMode: desiredRuntimeMode,
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
        }
        return yield* providerService.startSession(
          threadId,
          {
            threadId,
            ...(preferredProvider ? { provider: preferredProvider } : {}),
            providerInstanceId: desiredInstanceId,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            modelSelection: desiredModelSelection,
            ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
            autoCompactionThresholdPercentage,
            tokenOptimizerEnabled: claudeTokenOptimizerEnabled,
            runtimeMode: desiredRuntimeMode,
          },
          {
            // ensureSessionForThread already inspected the current session. If a
            // matching replacement appears while ProviderService waits for the
            // lifecycle lane, another restart won the race and must be adopted.
            reuseMatchingSession: input?.resumeCursor !== null,
          },
        );
      });

      const startProviderSessionWithResumeFallback = Effect.fnUntraced(function* (input?: {
        readonly resumeCursor?: unknown;
      }) {
        const resumed = yield* Effect.exit(startProviderSession(input));
        if (resumed._tag === "Success") {
          return resumed.value;
        }
        if (
          options?.recoverResumeTimeout !== true ||
          !getProviderOrchestrationCapabilities(preferredProvider).recoversLocalResumeTimeout ||
          !isLocalProviderResumeTimeout(resumed.cause)
        ) {
          return yield* Effect.failCause(resumed.cause);
        }

        yield* Effect.logWarning(
          "provider native resume timed out; starting a bounded-context replacement session",
          {
            threadId,
            providerInstanceId: desiredInstanceId,
            cause: Cause.pretty(resumed.cause),
          },
        );
        return yield* startProviderSession({ resumeCursor: null });
      });

      const bindSessionToThread = (session: ProviderSession) =>
        Effect.gen(function* () {
          if (session.providerInstanceId === undefined) {
            return yield* new ProviderAdapterRequestError({
              provider: providerErrorLabel(session.provider),
              method: "thread.turn.start",
              detail: `Provider session '${session.threadId}' started without a provider instance id.`,
            });
          }
          providerSessionModelSelections.set(threadId, desiredModelSelection);
          yield* setThreadSession({
            threadId,
            session: {
              threadId,
              status: mapProviderSessionStatusToOrchestrationStatus(session.status),
              providerName: session.provider,
              providerInstanceId: session.providerInstanceId,
              runtimeMode: desiredRuntimeMode,
              // Provider turn ids are not orchestration turn ids.
              activeTurnId: null,
              lastError: session.lastError ?? null,
              updatedAt: session.updatedAt,
            },
            createdAt,
          });
        });

      const existingSessionThreadId =
        thread.session &&
        thread.session.status !== "stopped" &&
        !resetTrippedProvider &&
        activeSession
          ? thread.id
          : null;
      if (resetTrippedProvider && activeSession) {
        // The process is still alive and has already said it will not accept
        // another turn. Reusing it is why dismissing the banner is futile —
        // the next send hits the same breaker. Kill it so startSession below
        // is a real restart.
        yield* stopProviderSession({ threadId }).pipe(Effect.ignore);
      }
      if (existingSessionThreadId) {
        const runtimeModeChanged = thread.runtimeMode !== thread.session?.runtimeMode;
        const cwdChanged = effectiveCwd !== activeSession?.cwd;
        const sessionModelSwitch = sessionModelSwitchMode;
        const modelChanged =
          requestedModelSelection !== undefined &&
          requestedModelSelection.model !== activeSession?.model;
        const instanceChanged =
          requestedModelSelection !== undefined &&
          activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
        const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
        const previousModelSelection = providerSessionModelSelections.get(threadId);
        const shouldRestartForModelSelectionChange =
          getProviderOrchestrationCapabilities(preferredProvider)
            .restartsSessionOnModelSelectionChange &&
          requestedModelSelection !== undefined &&
          !Equal.equals(previousModelSelection, requestedModelSelection);

        if (
          !runtimeModeChanged &&
          !cwdChanged &&
          !instanceChanged &&
          !shouldRestartForModelChange &&
          !shouldRestartForModelSelectionChange
        ) {
          return {
            threadId: existingSessionThreadId,
            pendingContextRecovery: activeSession?.pendingContextRecovery,
          };
        }

        const resumeCursor = instanceChanged
          ? yield* resumeCursorAcrossInstances(threadId, desiredInstanceId)
          : shouldRestartForModelChange
            ? undefined
            : (activeSession?.resumeCursor ?? undefined);
        yield* Effect.logInfo("provider command reactor restarting provider session", {
          threadId,
          existingSessionThreadId,
          currentProvider: activeSession?.provider,
          currentInstanceId,
          desiredInstanceId,
          desiredProvider: desiredModelSelection.instanceId,
          currentRuntimeMode: thread.session?.runtimeMode,
          desiredRuntimeMode: thread.runtimeMode,
          runtimeModeChanged,
          previousCwd: activeSession?.cwd,
          desiredCwd: effectiveCwd,
          cwdChanged,
          modelChanged,
          instanceChanged,
          shouldRestartForModelChange,
          shouldRestartForModelSelectionChange,
          hasResumeCursor: resumeCursor !== undefined,
        });
        const restartedSession = yield* startProviderSessionWithResumeFallback(
          resumeCursor !== undefined ? { resumeCursor } : undefined,
        );
        if (
          getProviderOrchestrationCapabilities(activeSession?.provider)
            .tracksRestartedSessionIdentity &&
          (restartedSession.createdAt !== activeSession?.createdAt ||
            restartedSession.providerInstanceId !== activeSession?.providerInstanceId)
        ) {
          // startSession preserves the old owner when preparing its replacement
          // fails. Only the successful, different generation ends its children.
          yield* settleOwnedBackgroundTasks(
            threadId,
            outstandingBackgroundTasks(thread.activities).filter((task) =>
              task.taskId.startsWith("codex-subagent:"),
            ),
          );
        }
        yield* Effect.logInfo("provider command reactor restarted provider session", {
          threadId,
          previousSessionId: existingSessionThreadId,
          restartedSessionThreadId: restartedSession.threadId,
          provider: restartedSession.provider,
          runtimeMode: restartedSession.runtimeMode,
          cwd: restartedSession.cwd,
        });
        yield* bindSessionToThread(restartedSession);
        return {
          threadId: restartedSession.threadId,
          pendingContextRecovery: restartedSession.pendingContextRecovery,
        };
      }

      const stoppedSessionCursor = yield* resumeCursorAcrossInstances(threadId, desiredInstanceId);
      const startedSession = yield* startProviderSessionWithResumeFallback(
        stoppedSessionCursor !== undefined ? { resumeCursor: stoppedSessionCursor } : undefined,
      );
      yield* bindSessionToThread(startedSession);
      return {
        threadId: startedSession.threadId,
        pendingContextRecovery: startedSession.pendingContextRecovery,
      };
    });

    /**
     * Fit a turn's prompt inside the provider's per-turn ceiling.
     *
     * `ProviderSendTurnInput.input` caps at
     * `PROVIDER_SEND_TURN_MAX_INPUT_CHARS`, and an over-cap prompt used to
     * fail schema decoding inside `sendTurn` — which fails the turn. The
     * message stays in the thread, every retry re-fails it, and the thread
     * cannot move again: one pasted crash report was enough. The overflow is
     * spilled to a file the provider can open instead, and the prompt keeps
     * its head and tail plus a pointer to that file.
     */
    const boundProviderInputForTransport = Effect.fn("boundProviderInputForTransport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly messageId?: MessageId;
        readonly text: string | undefined;
      }) {
        if (input.text === undefined || input.text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          return input.text;
        }
        const fileStem =
          input.messageId === undefined
            ? `turn-${yield* crypto.randomUUIDv4}`
            : String(input.messageId).replace(/[^a-zA-Z0-9._-]+/g, "-");
        const target = filePath.join(
          serverConfig.stateDir,
          "oversized-turn-inputs",
          String(input.threadId),
          `${fileStem}.txt`,
        );
        // Best effort: losing the spill costs the omitted middle, not the turn.
        const spillPath = yield* fileSystem
          .makeDirectory(filePath.dirname(target), { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFileString(target, input.text)),
            Effect.as<string | null>(target),
            Effect.catchCause((cause) =>
              Effect.logWarning("provider.turn-input.spill-failed", {
                threadId: input.threadId,
                target,
                cause,
              }).pipe(Effect.as<string | null>(null)),
            ),
          );
        const bounded = boundProviderTurnInput({ text: input.text, spillPath });
        yield* Effect.logWarning("provider.turn-input.bounded", {
          threadId: input.threadId,
          messageId: input.messageId ?? null,
          originalChars: bounded.originalChars,
          omittedChars: bounded.omittedChars,
          spillPath,
        });
        return bounded.text;
      },
    );

    const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      /** Forwarded so the adapter can report when the provider consumes this prompt. */
      readonly messageId?: MessageId;
      readonly messageText: string;
      /**
       * What the provider reads for `messageText` when it differs: the same
       * text with a line naming the chat that sent it (`providerTextOf`).
       * `messageText` stays the stored text, for comparisons and prefixes.
       */
      readonly providerText?: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly modelSelection?: ModelSelection;
      readonly interactionMode?: "default" | "plan";
      /** Exact provider-native turn this input must join, or fail closed. */
      readonly liveSteerTarget?: ProviderLiveSteerTarget;
      /** Projected synthetic prompt to omit from a bounded recovery digest. */
      readonly historyMessageId?: MessageId;
      readonly createdAt: string;
    }) {
      const thread = yield* resolveThread(input.threadId);
      if (!thread) {
        return yield* Effect.die(
          new Error(`Thread '${input.threadId}' was not found in read model.`),
        );
      }
      yield* checkModelPolicy(input.threadId, input.modelSelection ?? thread.modelSelection);
      const activeSessionBeforeStart = yield* providerService
        .listSessions()
        .pipe(
          Effect.map((sessions) => sessions.find((session) => session.threadId === input.threadId)),
        );
      const currentInstanceId =
        activeSessionBeforeStart?.providerInstanceId ??
        thread.session?.providerInstanceId ??
        thread.modelSelection.instanceId;
      const requestedInstanceId = input.modelSelection?.instanceId;
      const instanceChanged =
        requestedInstanceId !== undefined && requestedInstanceId !== currentInstanceId;
      const modelChangedOnSameInstance =
        input.modelSelection !== undefined &&
        !instanceChanged &&
        input.modelSelection.model !==
          (activeSessionBeforeStart?.model ?? thread.modelSelection.model);
      const sessionModelSwitchBeforeStart =
        activeSessionBeforeStart === undefined
          ? "in-session"
          : (yield* providerService.getCapabilities(currentInstanceId)).sessionModelSwitch;
      const shouldHandoffForModelRestart =
        modelChangedOnSameInstance && sessionModelSwitchBeforeStart === "unsupported";
      const boundedHistoryMessages = () => {
        const lastMessage = thread.messages.at(-1);
        return thread.messages.filter((message, index) => {
          if (input.historyMessageId !== undefined && message.id === input.historyMessageId) {
            return false;
          }
          if (isAgentAutoResumeMessageId(String(message.id))) return false;
          if (
            message.role === "user" &&
            startupResumeSourceTurnId({ threadId: thread.id, messageId: message.id }) !== null
          ) {
            return false;
          }
          return !(
            index === thread.messages.length - 1 &&
            lastMessage?.role === "user" &&
            lastMessage.text === input.messageText &&
            lastMessage.createdAt === input.createdAt
          );
        });
      };
      const settingsUpdateRequested = input.messageText.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX);
      if (
        settingsUpdateRequested &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId !== null &&
        (requestedInstanceId === undefined || requestedInstanceId === currentInstanceId)
      ) {
        // Applying effort/mode/access changes is an immediate control action.
        // Stop the in-flight turn first so the update is not merely queued
        // behind work that is still using the previous settings.
        yield* providerService.interruptTurn({
          threadId: input.threadId,
          turnId: thread.session.activeTurnId,
        });
      }
      const messagesPermissionNotice = peekMessagesPermissionNotice(input.threadId);
      const baseRequestText = input.providerText ?? input.messageText;
      const requestText =
        messagesPermissionNotice === null
          ? baseRequestText
          : `${messagesPermissionNotice}\n\n${baseRequestText}`;
      let providerInput = requestText;
      const continuesNativeSession =
        requestedInstanceId !== undefined &&
        instanceChanged &&
        (yield* resumeCursorAcrossInstances(input.threadId, requestedInstanceId)) !== undefined;
      if ((instanceChanged && !continuesNativeSession) || shouldHandoffForModelRestart) {
        const requestedModelSelection = input.modelSelection;
        if (requestedModelSelection === undefined) {
          return yield* Effect.die(
            new Error("Provider switch was requested without a model selection."),
          );
        }
        const desiredInfo = yield* providerService.getInstanceInfo(
          requestedInstanceId ?? currentInstanceId,
        );
        const currentInfo = yield* previousInstanceInfo(
          currentInstanceId,
          thread.session?.providerName,
          desiredInfo.driverKind,
        );
        const historyMessages = boundedHistoryMessages();
        const handoffReason = instanceChanged ? "manual_provider_switch" : "manual_model_switch";
        const rememberedOutgoingSelection = providerSessionModelSelections.get(thread.id);
        const outgoingModel =
          activeSessionBeforeStart?.providerInstanceId === currentInstanceId &&
          activeSessionBeforeStart.model !== undefined
            ? activeSessionBeforeStart.model
            : rememberedOutgoingSelection?.instanceId === currentInstanceId
              ? rememberedOutgoingSelection.model
              : thread.modelSelection.instanceId === currentInstanceId
                ? thread.modelSelection.model
                : "";
        // Omit chat-turn options (e.g. xhigh reasoning) so the one-shot handoff
        // stays fast within its 45s budget and never carries stale prior-model options.
        const outgoingModelSelection: ModelSelection | null =
          outgoingModel.trim().length > 0
            ? { instanceId: currentInstanceId, model: outgoingModel }
            : null;
        const [providers, outgoingCapabilities, project, now] = yield* Effect.all([
          providerRegistry.getProviders,
          providerService
            .getCapabilities(currentInstanceId)
            .pipe(Effect.orElseSucceed(() => undefined)),
          resolveProject(thread.projectId),
          DateTime.now,
        ]);
        const outgoingProvider = providers.find((entry) => entry.instanceId === currentInstanceId);
        const outgoingSessionLastError =
          (activeSessionBeforeStart?.providerInstanceId === currentInstanceId
            ? activeSessionBeforeStart.lastError
            : undefined) ??
          (thread.session?.providerInstanceId === undefined ||
          thread.session.providerInstanceId === currentInstanceId
            ? thread.session?.lastError
            : undefined);
        const handoffEligibility = canOutgoingProviderGenerateHandoff({
          provider: outgoingProvider,
          capabilities: outgoingCapabilities,
          outgoingModel,
          messages: historyMessages,
          sessionLastError: outgoingSessionLastError,
          nowEpochMs: DateTime.toEpochMillis(now),
        });
        let generatedHandoff: GeneratedProviderHandoff | null = null;
        if (!handoffEligibility.eligible || outgoingModelSelection === null) {
          yield* Effect.logDebug("provider.handoff.generation-skipped", {
            threadId: thread.id,
            fromInstanceId: currentInstanceId,
            reason: handoffEligibility.eligible ? "missing_model" : handoffEligibility.reason,
          });
        } else {
          const handoffContext = buildOutgoingProviderHandoffContext({
            messages: historyMessages,
            activities: thread.activities,
            checkpoints: thread.checkpoints,
            proposedPlans: thread.proposedPlans,
          });
          const effectiveCwd =
            resolveThreadWorkspaceCwd({
              thread,
              projects: project ? [project] : [],
            }) ?? serverConfig.cwd;
          const generated = yield* textGeneration
            .generateProviderHandoff({
              cwd: effectiveCwd,
              threadTitle: thread.title,
              branch: thread.branch,
              interactionMode: thread.interactionMode,
              runtimeMode: thread.runtimeMode,
              fromProvider: String(currentInfo.driverKind),
              fromModel: outgoingModel,
              toProvider: String(desiredInfo.driverKind),
              toModel: requestedModelSelection.model,
              reason: handoffReason,
              threadHistoryToolAvailable: providerDriverHasSollaMcpTools(desiredInfo.driverKind),
              earlierRequests: handoffContext.earlierRequests,
              recentTranscript: handoffContext.recentTranscript,
              currentPlanSteps: handoffContext.currentPlanSteps,
              ...(handoffContext.proposedPlanMarkdown !== undefined
                ? { proposedPlanMarkdown: handoffContext.proposedPlanMarkdown }
                : {}),
              workEvidence: handoffContext.workEvidence,
              incomingRequest: settingsUpdateRequested ? "" : baseRequestText,
              modelSelection: outgoingModelSelection,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("provider.handoff.generation-failed", {
                      threadId: thread.id,
                      fromInstanceId: currentInstanceId,
                      fromModel: outgoingModel,
                      toInstanceId: requestedInstanceId ?? currentInstanceId,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.as(null)),
              ),
            );
          if (
            generated !== null &&
            isValidGeneratedProviderHandoffPrompt(generated.handoffPrompt)
          ) {
            generatedHandoff = {
              prompt: generated.handoffPrompt,
              authoredByModel: outgoingModel,
            };
            yield* Effect.logInfo("provider.handoff.generated", {
              threadId: thread.id,
              fromInstanceId: currentInstanceId,
              fromModel: outgoingModel,
              toInstanceId: requestedInstanceId ?? currentInstanceId,
              promptChars: generatedHandoff.prompt.length,
            });
          } else if (generated !== null) {
            yield* Effect.logWarning("provider.handoff.generation-invalid", {
              threadId: thread.id,
              fromInstanceId: currentInstanceId,
              fromModel: outgoingModel,
              toInstanceId: requestedInstanceId ?? currentInstanceId,
            });
          }
        }
        const summary = buildProviderHandoffSummary({
          threadId: thread.id,
          threadTitle: thread.title,
          messages: historyMessages,
          from: {
            instanceId: currentInstanceId,
            driver: currentInfo.driverKind,
          },
          to: {
            instanceId: requestedInstanceId ?? currentInstanceId,
            driver: desiredInfo.driverKind,
            modelSelection: requestedModelSelection,
          },
          reason: handoffReason,
          generatedAt: input.createdAt,
          immediateRequirement: settingsUpdateRequested
            ? deriveProviderHandoffContinuity(historyMessages).immediateRequirement
            : input.messageText,
          inProgressWork: deriveProviderHandoffContinuity(historyMessages).inProgressWork,
          ...(generatedHandoff !== null ? { generatedHandoff } : {}),
        });
        providerInput = buildProviderHandoffTurnInput({
          summary,
          currentRequest: requestText,
        });
      } else {
        // Orchestrator thread only: fold spoken conversation the provider has
        // never seen into this prompt. Skipped on provider and model-session
        // handoffs — the digest above already carries the full projected
        // history, voice rows included.
        const voiceInput = buildVoiceTranscriptTurnInput({
          threadId: input.threadId,
          messages: thread.messages,
          outgoingMessageId: input.messageId,
          outgoingText: input.messageText,
        });
        if (voiceInput !== null) {
          providerInput = voiceInput;
        }
      }
      // The running session is the steer target. Re-entering session setup here
      // can queue this input behind the very thread/resume it is meant to
      // preempt (or start a duplicate resume in parallel). ProviderService
      // performs the final live-session check at the adapter boundary.
      const ensuredSession = input.liveSteerTarget
        ? {
            threadId: input.threadId,
            pendingContextRecovery: activeSessionBeforeStart?.pendingContextRecovery,
          }
        : yield* ensureSessionForThread(input.threadId, input.createdAt, {
            ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
            pendingTurnStart: true,
            recoverResumeTimeout: true,
          });
      const pendingContextRecovery: ProviderPendingContextRecovery | undefined =
        ensuredSession.pendingContextRecovery;
      if (pendingContextRecovery !== undefined && input.liveSteerTarget === undefined) {
        const effectiveModelSelection = input.modelSelection ?? thread.modelSelection;
        const desiredInfo = yield* providerService.getInstanceInfo(
          effectiveModelSelection.instanceId,
        );
        const currentInfo = yield* previousInstanceInfo(
          currentInstanceId,
          thread.session?.providerName,
          desiredInfo.driverKind,
        );
        const historyMessages = boundedHistoryMessages();
        const continuity = deriveProviderHandoffContinuity(historyMessages);
        const summary = buildProviderHandoffSummary({
          threadId: thread.id,
          threadTitle: thread.title,
          messages: historyMessages,
          from: {
            instanceId: currentInstanceId,
            driver: currentInfo.driverKind,
          },
          to: {
            instanceId: effectiveModelSelection.instanceId,
            driver: desiredInfo.driverKind,
            modelSelection: effectiveModelSelection,
          },
          reason: "native_resume_timeout_recovery",
          generatedAt: input.createdAt,
          immediateRequirement: continuity.immediateRequirement,
          inProgressWork: continuity.inProgressWork,
        });
        providerInput = buildProviderHandoffTurnInput({
          summary,
          // A reset with a named cause tells the fresh session what ended the
          // last one, or it repeats the same step and resets again.
          currentRequest:
            pendingContextRecovery.reason !== undefined
              ? `${historyResetReminderBlock(pendingContextRecovery.reason)}\n\n${requestText}`
              : requestText,
        });
      }
      if (input.modelSelection !== undefined) {
        threadModelSelections.set(input.threadId, input.modelSelection);
      }
      const normalizedInput = yield* boundProviderInputForTransport({
        threadId: input.threadId,
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        text: toNonEmptyProviderInput(providerInput),
      });
      const normalizedAttachments = input.attachments ?? [];
      const activeSession = input.liveSteerTarget
        ? activeSessionBeforeStart
        : yield* providerService
            .listSessions()
            .pipe(
              Effect.map((sessions) =>
                sessions.find((session) => session.threadId === input.threadId),
              ),
            );
      const sessionModelSwitch =
        activeSession === undefined
          ? "in-session"
          : activeSession.providerInstanceId === undefined
            ? yield* new ProviderAdapterRequestError({
                provider: providerErrorLabel(activeSession.provider),
                method: "thread.turn.start",
                detail: `Active provider session '${activeSession.threadId}' is missing a provider instance id.`,
              })
            : (yield* providerService.getCapabilities(activeSession.providerInstanceId))
                .sessionModelSwitch;
      const requestedModelSelection =
        input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
      const modelForTurn =
        sessionModelSwitch === "unsupported" && input.modelSelection === undefined
          ? activeSession?.model !== undefined
            ? {
                ...requestedModelSelection,
                model: activeSession.model,
              }
            : requestedModelSelection
          : input.modelSelection;
      const {
        autoCompactionThresholdPercentage,
        claudeTokenOptimizerEnabled,
        claudeIdleCompaction,
        claudeIdleCompactionKeptThreadIds,
      } = yield* serverSettingsService.getSettings;
      // A large Claude history whose prompt cache has lapsed is compacted
      // before this message goes in, whoever sent it: a person coming back,
      // another chat, or a scheduled task. Never for a steer, and never when
      // the session is about to start fresh from a digest anyway.
      const idleReading = latestIdleCompactionReading(thread.activities);
      const compactBeforeSend =
        input.liveSteerTarget === undefined &&
        pendingContextRecovery === undefined &&
        !instanceChanged &&
        !shouldHandoffForModelRestart &&
        compactsBeforeNextMessage({
          driver: yield* providerService.getInstanceInfo(currentInstanceId).pipe(
            Effect.map((info) => String(info.driverKind)),
            Effect.orElseSucceed(() => undefined),
          ),
          mode: claudeIdleCompaction,
          exempt: claudeIdleCompactionKeptThreadIds.includes(String(input.threadId)),
          reading: idleReading,
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        });
      if (compactBeforeSend) {
        yield* Effect.logInfo("provider.idle-compaction.before-send", {
          threadId: input.threadId,
          usedTokens: idleReading?.usedTokens ?? null,
          readingAt:
            idleReading !== null ? DateTime.formatIso(DateTime.makeUnsafe(idleReading.atMs)) : null,
        });
      }

      return {
        threadId: input.threadId,
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        ...(normalizedInput ? { input: normalizedInput } : {}),
        ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
        ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
        ...(input.liveSteerTarget !== undefined ? { liveSteerTarget: input.liveSteerTarget } : {}),
        ...(pendingContextRecovery !== undefined && input.liveSteerTarget === undefined
          ? { contextRecovery: pendingContextRecovery }
          : {}),
        ...(thread.isSideChat === true ? { isSideChat: true } : {}),
        autoCompactionThresholdPercentage,
        tokenOptimizerEnabled: claudeTokenOptimizerEnabled,
        ...(compactBeforeSend ? { compactBeforeSend: true } : {}),
        // What was written, without the context Solla wraps around it further
        // down. Bounded: it is only read to judge the message.
        messageText: input.messageText.slice(0, PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS),
      };
    });

    const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fn(
      "maybeGenerateAndRenameWorktreeBranchForFirstTurn",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly branch: string | null;
      readonly worktreePath: string | null;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
    }) {
      if (!input.branch || !input.worktreePath) {
        return;
      }
      if (!isTemporaryWorktreeBranch(input.branch)) {
        return;
      }

      const oldBranch = input.branch;
      const cwd = input.worktreePath;
      const attachments = input.attachments ?? [];
      yield* Effect.gen(function* () {
        const settings = yield* serverSettingsService.getSettings;
        const modelSelection =
          settings.sourceControlWriterModelSelection === null
            ? resolveUtilityAiModelSelection(settings)
            : resolveSourceControlWriterModelSelection(
                settings,
                yield* providerRegistry.getProviders,
              );

        const generated = yield* textGeneration.generateBranchName({
          cwd,
          message: input.messageText,
          ...(attachments.length > 0 ? { attachments } : {}),
          modelSelection,
        });
        if (!generated) return;

        const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
        if (targetBranch === oldBranch) return;

        const renamed = yield* gitWorkflow.renameBranch({
          cwd,
          oldBranch,
          newBranch: targetBranch,
        });
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: yield* serverCommandId("worktree-branch-rename"),
          threadId: input.threadId,
          branch: renamed.branch,
          worktreePath: cwd,
        });
        yield* vcsStatusBroadcaster.refreshStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "provider command reactor failed to generate or rename worktree branch",
            {
              threadId: input.threadId,
              cwd,
              oldBranch,
              cause: Cause.pretty(cause),
            },
          ),
        ),
      );
    });

    const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly cwd: string;
        readonly messageText: string;
        readonly attachments?: ReadonlyArray<ChatAttachment>;
        readonly titleSeed?: string;
      }) {
        const attachments = input.attachments ?? [];
        yield* Effect.gen(function* () {
          const modelSelection = resolveUtilityAiModelSelection(
            yield* serverSettingsService.getSettings,
          );

          const generated = yield* textGeneration.generateThreadTitle({
            cwd: input.cwd,
            message: input.messageText,
            ...(attachments.length > 0 ? { attachments } : {}),
            modelSelection,
          });
          if (!generated) return;

          const thread = yield* resolveThread(input.threadId);
          if (!thread) return;
          if (!canReplaceThreadTitle(thread.title, input.titleSeed)) {
            return;
          }

          yield* orchestrationEngine.dispatch({
            type: "thread.meta.update",
            commandId: yield* serverCommandId("thread-title-rename"),
            threadId: input.threadId,
            title: generated.title,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "provider command reactor failed to generate or rename thread title",
              {
                threadId: input.threadId,
                cwd: input.cwd,
                cause: Cause.pretty(cause),
              },
            ),
          ),
        );
      },
    );

    // Supersede-collapse used to eat message bursts: when several user messages
    // arrived while no turn could start (dead CLI, restart churn), every message
    // except the newest was cancelled as "turn-start was superseded" — and
    // because an attached CLI session never re-reads thread history, the
    // superseded texts were never delivered anywhere. The winning turn therefore
    // carries every recent, still-undelivered predecessor along with it.
    const UNDELIVERED_CARRY_WINDOW_MS = 45 * 60 * 1000;
    const collectUndeliveredPredecessors = Effect.fnUntraced(function* (
      thread: OrchestrationThread,
      source: OrchestrationThread["messages"][number],
    ) {
      const sourceIndex = thread.messages.findIndex((message) => message.id === source.id);
      if (sourceIndex <= 0) return [] as ReadonlyArray<OrchestrationThread["messages"][number]>;
      const sourceCreatedAt = Date.parse(source.createdAt);
      // Receipts from the thread snapshot are bounded to the newest 200 rows,
      // which on a tool-heavy thread is minutes against this 45-minute window.
      // Ask the activity projection directly for the same window so a delivered
      // message cannot look undelivered again once its receipt scrolls out of
      // the snapshot - that is what re-folded the same text into turn after
      // turn. The durable set is unioned with the snapshot one, never swapped
      // for it: a receipt seen either way still stops the replay.
      const carryWindowStart = Number.isFinite(sourceCreatedAt)
        ? DateTime.formatIso(
            DateTime.subtract(DateTime.makeUnsafe(sourceCreatedAt), {
              milliseconds: UNDELIVERED_CARRY_WINDOW_MS,
            }),
          )
        : undefined;
      const durablyDeliveredMessageIds =
        carryWindowStart !== undefined && projectionSnapshotQuery.getThreadDeliveredMessageIds
          ? yield* projectionSnapshotQuery
              .getThreadDeliveredMessageIds(thread.id, carryWindowStart)
              .pipe(
                // A read failure must not resurrect delivered messages, but it
                // also must not strand the turn: fall back to the snapshot set.
                Effect.catchCause(() => Effect.succeed(new Set<string>() as ReadonlySet<string>)),
              )
          : (new Set<string>() as ReadonlySet<string>);
      const snapshotDeliveredMessageIds = queuedPromotionCoveredMessageIds(thread.activities ?? []);
      const deliveredMessageIds = {
        has: (messageId: string): boolean =>
          snapshotDeliveredMessageIds.has(messageId) || durablyDeliveredMessageIds.has(messageId),
      };
      const carried: Array<OrchestrationThread["messages"][number]> = [];
      for (let index = sourceIndex - 1; index >= 0; index -= 1) {
        const candidate = thread.messages[index];
        if (candidate === undefined) break;
        if (candidate.role !== "user") continue;
        if (removedHeldMessageIds(thread.activities).has(candidate.id)) continue;
        if (candidate.inputOrigin === "agent-loop") continue;
        if (candidate.text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX)) continue;
        // A message steered into an already-running turn never starts its own
        // provider turn, so the providerTurnId probe below reads it as
        // stranded forever — but the provider consumed it, and the durable
        // message.delivered receipt says so. Without this check every steered
        // message was re-sent (text AND attachments) by every later turn for
        // the whole carry window: observed 2026-08-30 as the same three
        // messages replaying in every post-restart batch, each replay
        // re-embedding their screenshots (~250KB per image per turn).
        if (deliveredMessageIds.has(String(candidate.id))) continue;
        // `removedHeldMessageIds` above still reads `thread.activities`, which
        // is bounded to the newest 200 rows, so a removal receipt can age out
        // on a busy thread. The delivery receipts no longer can — they are read
        // durably above. For a held message the work obligation answers the
        // same question and does not age either.
        if (candidate.queueState !== undefined && candidate.queueState !== "queued") continue;
        const candidateCreatedAt = Date.parse(candidate.createdAt);
        if (
          Number.isFinite(sourceCreatedAt) &&
          Number.isFinite(candidateCreatedAt) &&
          sourceCreatedAt - candidateCreatedAt > UNDELIVERED_CARRY_WINDOW_MS
        ) {
          break;
        }
        // Whether a message reached the provider is decided by its turn, not by
        // a delivery activity: only the claudeAgent driver emits those, and
        // absence would make every predecessor look stranded and get re-sent.
        // A turn-start that produced a real provider turn was delivered; one
        // that produced none was cancelled as superseded and reached nobody.
        const predecessorContext = yield* getPersistedTurnStartContext(
          thread.id,
          candidate.id,
        ).pipe(Effect.map(Option.getOrUndefined));
        if (predecessorContext === undefined) break;
        if (predecessorContext.providerTurnId !== null) break;
        carried.unshift(candidate);
      }
      return carried as ReadonlyArray<OrchestrationThread["messages"][number]>;
    });

    const sendProjectedUserTurn = Effect.fn("sendProjectedUserTurn")(function* (input: {
      readonly thread: OrchestrationThread;
      readonly message: OrchestrationThread["messages"][number];
      readonly context: TurnStartRequestedPayload;
      readonly sendOptions?: ProviderServiceSendTurnOptions;
      /** The transcript already says this message moved to another provider. */
      readonly switchAnnounced?: boolean;
    }) {
      // Delivery records only exist for the claudeAgent driver; other drivers
      // would treat the whole recent history as "undelivered" and re-send it.
      const carryInstanceId =
        input.context.modelSelection?.instanceId ??
        input.thread.session?.providerInstanceId ??
        input.thread.modelSelection.instanceId;
      const removedIds = removedHeldMessageIds(input.thread.activities);
      const coveredIds = queuedPromotionCoveredMessageIds(input.thread.activities);
      // A queued (held) message is released exactly as the person sent it: its
      // own text and attachments as one ordinary turn. Earlier code combined
      // every waiting held message into a single blob; the user's rule
      // (2026-09-06) is that release means "actually sending a message like
      // the user would" — the remaining held messages keep their own delivery
      // obligations and follow one turn at a time, in order.
      const held = isHeldMessageId(input.message.id);
      const heldReleasable =
        held && !removedIds.has(input.message.id) && !coveredIds.has(input.message.id);
      const undeliveredPredecessors = held
        ? []
        : getProviderOrchestrationCapabilities(carryInstanceId).emitsMessageDeliveryActivities
          ? yield* collectUndeliveredPredecessors(input.thread, input.message)
          : [];
      const outgoingText =
        undeliveredPredecessors.length === 0
          ? input.message.text
          : [...undeliveredPredecessors.map((message) => message.text), input.message.text].join(
              "\n\n",
            );
      const carriedAttachments = [
        ...undeliveredPredecessors.flatMap((message) => message.attachments ?? []),
        ...(input.message.attachments ?? []),
      ];
      if (undeliveredPredecessors.length > 0) {
        yield* Effect.logInfo("sendProjectedUserTurn carrying undelivered predecessors").pipe(
          Effect.annotateLogs({
            threadId: input.context.threadId,
            messageId: input.message.id,
            carriedMessageIds: undeliveredPredecessors.map((message) => message.id).join(","),
          }),
        );
      }
      const providerText = providerTextOfMessages(
        [...undeliveredPredecessors, input.message],
        input.context.threadId,
      );
      const sendTurnRequest = yield* buildSendTurnRequestForThread({
        threadId: input.context.threadId,
        messageId: input.message.id,
        messageText: outgoingText,
        ...(providerText !== undefined ? { providerText } : {}),
        ...(carriedAttachments.length > 0 ? { attachments: carriedAttachments } : {}),
        ...(input.context.modelSelection !== undefined
          ? { modelSelection: input.context.modelSelection }
          : {}),
        // Agent mode is a server-owned turn loop; providers still receive the
        // normal interactive mode until the next continuation is scheduled.
        interactionMode: providerInteractionMode(input.context.interactionMode),
        createdAt: input.context.createdAt,
      });

      const requestedModelSelection =
        sendTurnRequest.modelSelection ?? input.context.modelSelection;
      const sourceInstanceId =
        input.thread.session?.providerInstanceId ?? input.thread.modelSelection.instanceId;
      const providerSwitched =
        requestedModelSelection !== undefined &&
        requestedModelSelection.instanceId !== sourceInstanceId;
      const settingsUpdateRequested = input.message.text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX);
      return yield* sendTurnWithModelPolicy(sendTurnRequest, input.sendOptions).pipe(
        Effect.tap((turn) =>
          !heldReleasable
            ? Effect.void
            : appendQueuedTurnPromotionActivity({
                threadId: input.thread.id,
                turnId: turn.turnId,
                messageIds: [input.message.id],
                requestId: input.message.id,
                createdAt: input.context.createdAt,
              }),
        ),
        // Carried text reached the provider inside this turn, but only this
        // turn's own message gets a native receipt. Without one for each
        // carried message the walk above found them undelivered again and
        // folded the same text into every later turn of the carry window
        // (thread b084bc7f, 2026-10-14: one "resume" sent four times).
        Effect.tap((turn) =>
          undeliveredPredecessors.length === 0
            ? Effect.void
            : appendQueuedTurnPromotionActivity({
                threadId: input.thread.id,
                turnId: turn.turnId,
                messageIds: undeliveredPredecessors.map((message) => message.id),
                requestId: input.message.id,
                createdAt: input.context.createdAt,
              }).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning("sendProjectedUserTurn.carried-receipt-failed", {
                        threadId: input.thread.id,
                        messageId: input.message.id,
                        cause: Cause.pretty(cause),
                      }),
                ),
              ),
        ),
        Effect.flatMap((turn) => {
          if (requestedModelSelection === undefined) {
            return Effect.succeed(turn);
          }
          return Effect.gen(function* () {
            if (
              modelSelectionStillRequested(
                input.thread.id,
                input.context.modelSelection ?? input.thread.modelSelection,
              )
            ) {
              yield* orchestrationEngine.dispatch({
                type: "thread.meta.update",
                commandId: yield* serverCommandId("provider-selection-accepted"),
                threadId: input.thread.id,
                modelSelection: requestedModelSelection,
              });
            } else {
              yield* Effect.logInfo("provider.selection-accepted.superseded", {
                threadId: input.thread.id,
                messageId: input.message.id,
                requestedInstanceId: requestedModelSelection.instanceId,
              });
            }
            if (providerSwitched && input.switchAnnounced !== true) {
              const targetInfo = yield* providerService.getInstanceInfo(
                requestedModelSelection.instanceId,
              );
              const sourceInfo = yield* previousInstanceInfo(
                sourceInstanceId,
                input.thread.session?.providerName,
                targetInfo.driverKind,
              );
              const lastAssistantMessage = input.thread.messages
                .toReversed()
                .find((entry) => entry.role === "assistant" && entry.text.trim().length > 0);
              const sourceLabel = providerDisplayLabel(
                sourceInfo.displayName,
                sourceInfo.driverKind,
              );
              const targetLabel = providerDisplayLabel(
                targetInfo.displayName,
                targetInfo.driverKind,
              );
              const { commandId, eventId } = yield* Effect.all({
                commandId: serverCommandId("provider-manual-handoff-activity"),
                eventId: serverEventId(),
              });
              yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: input.thread.id,
                activity: {
                  id: eventId,
                  tone: "info",
                  kind: "provider.handoff.completed",
                  summary: `Switched from ${sourceLabel} to ${targetLabel}`,
                  payload: {
                    detail: modelSelectionStatusDetail(
                      requestedModelSelection,
                      input.context.interactionMode,
                      input.thread.runtimeMode,
                    ),
                    sourceInstanceId,
                    sourceProvider: sourceInfo.driverKind,
                    sourceLabel,
                    targetInstanceId: requestedModelSelection.instanceId,
                    targetProvider: targetInfo.driverKind,
                    targetLabel,
                    targetModel: requestedModelSelection.model,
                    targetOptions: requestedModelSelection.options ?? null,
                    runtimeMode: input.thread.runtimeMode,
                    interactionMode: input.context.interactionMode,
                    immediateRequirement: input.message.text,
                    inProgressWork: lastAssistantMessage?.text.trim() || null,
                  },
                  turnId: turn.turnId,
                  createdAt: input.context.createdAt,
                },
                createdAt: input.context.createdAt,
              });
            } else if (settingsUpdateRequested) {
              const { commandId, eventId } = yield* Effect.all({
                commandId: serverCommandId("thread-settings-applied-activity"),
                eventId: serverEventId(),
              });
              yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: input.thread.id,
                activity: {
                  id: eventId,
                  tone: "info",
                  kind: "thread.settings.applied",
                  summary: "Conversation settings updated",
                  payload: {
                    detail: modelSelectionStatusDetail(
                      requestedModelSelection,
                      input.context.interactionMode,
                      input.thread.runtimeMode,
                    ),
                    targetInstanceId: requestedModelSelection.instanceId,
                    targetModel: requestedModelSelection.model,
                    targetOptions: requestedModelSelection.options ?? null,
                    runtimeMode: input.thread.runtimeMode,
                    interactionMode: input.context.interactionMode,
                  },
                  turnId: turn.turnId,
                  createdAt: input.context.createdAt,
                },
                createdAt: input.context.createdAt,
              });
            }
            return turn;
          });
        }),
      );
    });

    const STALE_STEER_RECONCILE_GRACE_MS = options?.staleSteerReconcileGraceMs ?? 5_000;

    /**
     * Free a thread whose projected turn the provider has already abandoned.
     *
     * A failed steer usually means the live turn is healthy and the parked
     * delivery fires at the natural turn boundary. But when the projection
     * says "running" while the provider no longer runs that turn — a lost
     * settle event, a dead adapter thread — that boundary never comes, and
     * every new message parks behind the phantom turn until the user hits
     * Stop (observed live 2026-08-30: 4m48s of queued messages behind a turn
     * Codex reported as no longer active).
     *
     * Rather than classifying per-adapter error strings, wait out a grace and
     * re-verify both sides: only when the projection still claims the exact
     * steered turn AND the live session disagrees is the same
     * `thread.session.stop` the Stop button sends dispatched. That settles the
     * phantom turn and session, spares parked user-message deliveries (the
     * turn-interrupt cancel mode keeps pending active-turn-recovery rows), and
     * the woken scheduler promotes the parked message. A turn that settled
     * naturally inside the grace fails the projection re-check, so healthy
     * sessions and their queued continuations are never touched.
     */
    const reconcileStaleSteerTarget = Effect.fn("reconcileStaleSteerTarget")(function* (input: {
      readonly threadId: ThreadId;
      readonly staleTurnId: TurnId;
    }) {
      yield* Effect.sleep(STALE_STEER_RECONCILE_GRACE_MS);
      const thread = yield* resolveThread(input.threadId);
      if (!thread) return;
      if (
        thread.session?.status !== "running" ||
        thread.session.activeTurnId !== input.staleTurnId
      ) {
        return;
      }
      const liveSession = (yield* providerService.listSessions()).find(
        (session) => session.threadId === input.threadId,
      );
      if (liveSession?.status === "running" && liveSession.activeTurnId === input.staleTurnId) {
        return;
      }
      yield* Effect.logWarning("provider.steer.stale-turn-reconciled", {
        threadId: input.threadId,
        staleTurnId: input.staleTurnId,
        liveSessionStatus: liveSession?.status ?? null,
      });
      const commandId = yield* serverCommandId("stale-steer-reconcile");
      yield* orchestrationEngine.dispatch({
        type: "thread.session.stop",
        commandId,
        threadId: input.threadId,
        createdAt: yield* nowIso,
      });
      yield* threadWorkScheduler.wake(
        thread.session.providerInstanceId ?? thread.modelSelection.instanceId,
      );
    });

    /**
     * Durable half of interrupting a live turn on the server's own initiative
     * (provider handoff, mid-turn settings update). Mirrors what the Stop
     * button's `thread.turn-interrupt-requested` projection and
     * `processTurnInterruptRequested` do together: cancel the turn's active
     * scheduler owners while sparing queued user deliveries, and clear the
     * session row so the turn settles and the composer stops reading
     * "Working". Both steps are best-effort — a failure is logged and the
     * caller still wakes the scheduler.
     */
    const releaseInterruptedTurnOwnership = Effect.fn("releaseInterruptedTurnOwnership")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly interruptedTurnId: TurnId;
        readonly replacementMessageId: MessageId;
        readonly session: OrchestrationSession | null | undefined;
        readonly reason: string;
      }) {
        const releasedAt = yield* nowIso;
        const session = input.session;
        if (input.reason === "provider.live-steering-unsupported") {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: yield* serverCommandId("provider-follow-up"),
            threadId: input.threadId,
            activity: {
              id: yield* serverEventId(),
              tone: "info",
              kind: "turn.follow-up",
              summary: "Continuing with your follow-up",
              payload: { messageId: input.replacementMessageId },
              turnId: input.interruptedTurnId,
              createdAt: releasedAt,
            },
            createdAt: releasedAt,
          });
        }
        if (!session || (session.status === "stopped" && session.activeTurnId === null)) return;
        const expectedSession = {
          updatedAt: session.updatedAt,
          activeTurnId: session.activeTurnId,
        };
        yield* threadWorkObligations
          .cancelByThread({
            threadId: input.threadId,
            updatedAt: releasedAt,
            blockedReason: input.reason,
            mode: "turn-interrupt",
            exceptSourceTurnId: activeTurnWorkSourceId(input.replacementMessageId),
            expectedSession,
          })
          .pipe(
            Effect.tap((cancelled) =>
              Effect.logInfo("provider.turn-replacement.released-owners", {
                threadId: input.threadId,
                interruptedTurnId: input.interruptedTurnId,
                cancelled,
              }),
            ),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              return Effect.logWarning("provider.turn-replacement.release-failed", {
                threadId: input.threadId,
                cause: Cause.pretty(cause),
              });
            }),
          );
        yield* setThreadSession({
          threadId: input.threadId,
          session: {
            ...session,
            // This is an intentional replacement, not an unexpected provider exit.
            status: "interrupted",
            activeTurnId: null,
            lastError: null,
            updatedAt: releasedAt,
          },
          createdAt: releasedAt,
          expectedSession,
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("provider.turn-replacement.session-terminalize-failed", {
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            });
          }),
        );
      },
    );

    // A burst ends when the queue advances or goes stale without advancing.
    // FIFO may deliver an older message whose button was never pressed, so the
    // receipt need not name a burst member. Expiring a stalled burst lets a
    // retry after the client's send-now timeout escalate to stopping the
    // session instead of staying locked out forever behind a wedged turn.
    const FORCE_SEND_BURST_STALE_MS = 20_000;
    const forceSendBursts = new Map<
      string,
      {
        readonly afterSequence: number;
        readonly startedAtMs: number;
        readonly interruptedTurnId: TurnId | undefined;
        readonly messageIds: Set<string>;
        acceptedTurnId?: TurnId;
      }
    >();

    function isQueueAcceptance(activity: OrchestrationThread["activities"][number]): boolean {
      return activity.kind === "message.delivered" || activity.kind === "provider.queue.promoted";
    }

    function canJoinForceSendTurn(thread: OrchestrationThread, messageId: MessageId): boolean {
      const burst = forceSendBursts.get(String(thread.id));
      const session = thread.session;
      return (
        burst !== undefined &&
        burst.messageIds.has(String(messageId)) &&
        session?.status === "running" &&
        session.activeTurnId !== null &&
        session.activeTurnId !== burst.interruptedTurnId &&
        (burst.acceptedTurnId === session.activeTurnId ||
          thread.activities.some(
            (activity) => activity.turnId === session.activeTurnId && isQueueAcceptance(activity),
          ))
      );
    }

    const dispatchingMessages = new Set<MessageId>();
    const waitingForBackgroundWorkReason = "waiting for background work before sending";

    const backgroundTaskInFlight = Effect.fn("backgroundTaskInFlight")(function* (
      thread: OrchestrationThread,
    ) {
      return agentContinuationShouldAwaitBackgroundTask({
        activities: thread.activities,
        nowEpochMs: yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis)),
        processStartedAtEpochMs,
      });
    });

    const userSendInterruption = Effect.fn("userSendInterruption")(function* (
      thread: OrchestrationThread,
      liveSession: ProviderSession | undefined,
      activeTurnId: TurnId | undefined,
      selection: ModelSelection | undefined,
      text: string,
    ) {
      const currentProviderInstanceId =
        liveSession?.providerInstanceId ??
        thread.session?.providerInstanceId ??
        thread.modelSelection.instanceId;
      const switchesProvider =
        selection !== undefined && selection.instanceId !== currentProviderInstanceId;
      const switchesModel =
        selection !== undefined &&
        selection.model !== (liveSession?.model ?? thread.modelSelection.model);
      const capabilities =
        !switchesProvider && (activeTurnId !== undefined || switchesModel)
          ? yield* providerService
              .getCapabilities(currentProviderInstanceId)
              .pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const replacesSession =
        switchesProvider ||
        (switchesModel && capabilities?.sessionModelSwitch === "unsupported") ||
        text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX);
      return {
        currentProviderInstanceId,
        replacesSession,
        providerCannotLiveSteer:
          activeTurnId !== undefined &&
          !replacesSession &&
          capabilities?.liveSteering === "unsupported",
      };
    });

    const replaceProviderTurn = Effect.fn("replaceProviderTurn")(function* (
      thread: OrchestrationThread,
      liveProviderSession: ProviderSession | undefined,
      currentProviderInstanceId: ProviderInstanceId,
      interruptedTurnId: TurnId,
      messageId: MessageId,
    ) {
      // Cooperative interrupt is not enough on Claude: `query.interrupt()`
      // can acknowledge while the SDK loop keeps the turn alive, so the
      // parked replacement never starts until the user hits Stop (which also
      // closes the session). Close the session the same way Stop does.
      yield* providerService
        .interruptTurn({
          threadId: thread.id,
          turnId: interruptedTurnId,
        })
        .pipe(
          Effect.timeout("2 seconds"),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("provider.turn-replacement.interrupt-failed", {
              threadId: thread.id,
              turnId: interruptedTurnId,
              cause: Cause.pretty(cause),
            });
          }),
        );
      yield* (
        liveProviderSession === undefined
          ? Effect.void
          : stopProviderSession({
              threadId: thread.id,
              expectedSession: {
                providerInstanceId: currentProviderInstanceId,
                createdAt: liveProviderSession.createdAt,
              },
            })
      ).pipe(
        Effect.timeout("10 seconds"),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          return Effect.logWarning("provider.turn-replacement.stop-failed", {
            threadId: thread.id,
            cause: Cause.pretty(cause),
          });
        }),
      );
      // Stopping the provider is not enough to let the parked replacement
      // run. The scheduler admits one active obligation per thread, and the
      // dying turn's own supervisor (its startup-resume / continuation /
      // delivery row) keeps that slot until something durable ends it — and
      // `stopSession` leaves no projected session change behind for every
      // adapter (mcpBridge emits none). Observed 2026-09-02 on threads
      // 66e462cc and 92806586: a Claude switch sat "Queued" for four minutes
      // until the user pressed Stop, whose interrupt projection ran exactly
      // this bookkeeping and released the handoff within 70ms. Do the same
      // here: release the interrupted turn's owners (queued user deliveries
      // are spared, and a claimed one is handed back to pending), then
      // terminalize the session row so the interrupted turn settles instead
      // of showing "Working" against a provider that is gone.
      yield* releaseInterruptedTurnOwnership({
        threadId: thread.id,
        interruptedTurnId,
        replacementMessageId: messageId,
        session: thread.session,
        reason: "thread.turn-replacement-requested",
      });
    });

    const projectStorageCleanupEligibility = Effect.fn("projectStorageCleanupEligibility")(
      function* (threadId: ThreadId) {
        const shell = yield* projectionSnapshotQuery.getThreadShellById(threadId);
        if (Option.isNone(shell)) return "ineligible" as const;
        const now = yield* nowIso;
        const chat = shell.value;
        if (chat.archivedAt !== null || chat.settledOverride === "settled") {
          return "ineligible" as const;
        }
        let current = chat;
        const visited = new Set<ThreadId>([chat.id]);
        while (current.isSideChat === true) {
          const parentId = current.sideChatParentThreadId;
          if (parentId == null || visited.has(parentId)) return "ineligible" as const;
          const parentOption = yield* projectionSnapshotQuery.getThreadShellById(parentId);
          if (Option.isNone(parentOption)) return "ineligible" as const;
          const parent = parentOption.value;
          if (parent.archivedAt !== null || parent.settledOverride === "settled") {
            return "ineligible" as const;
          }
          if (parent.snoozedUntil && parent.snoozedUntil > now) {
            return "deferred" as const;
          }
          visited.add(parentId);
          current = parent;
        }
        if (
          chat.hasPendingUserInput ||
          chat.hasPendingApprovals ||
          chat.hasActionableProposedPlan ||
          (chat.snoozedUntil && chat.snoozedUntil > now)
        ) {
          return "deferred" as const;
        }
        return "ready" as const;
      },
    );

    const projectStorageCleanupCanRun = Effect.fn("projectStorageCleanupCanRun")(function* (
      threadId: ThreadId,
    ) {
      return (yield* projectStorageCleanupEligibility(threadId)) === "ready";
    });

    const processTurnStartRequested = Effect.fn("processTurnStartRequested")(function* (
      event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
      liveSteerDispatchStarted?: Effect.Effect<void>,
    ) {
      const key = turnStartKeyForEvent(event);
      if (yield* hasHandledTurnStartRecently(key)) {
        return;
      }

      const storageCleanup = isProjectStorageCleanupMessageId(event.payload.messageId);
      const thread = yield* resolveThread(event.payload.threadId);
      if (!thread) {
        return;
      }

      const message = thread.messages.find((entry) => entry.id === event.payload.messageId);
      if (!message || message.role !== "user") {
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          detail: `User message '${event.payload.messageId}' was not found for turn start request.`,
          turnId: null,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      // Durable continuation/startup recovery owns delivery of these prompts. The
      // command still projects the collapsed UI chip, but replaying the command
      // must never launch a second provider turn through the hot event reactor.
      if (
        (message.inputOrigin === "agent-loop" && isAgentAutoResumeMessageId(String(message.id))) ||
        startupResumeSourceTurnId({ threadId: thread.id, messageId: message.id }) !== null
      ) {
        yield* threadWorkScheduler.wake(
          thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
        );
        return;
      }

      // A real chat reply supersedes any open auto-captured waiting-for-approval
      // card on this thread so replying directly in the composer clears both
      // the card and its pending push notification.
      if (
        isPersonIntentMessage(message) &&
        !isResponseApprovalResponseMessageId(String(message.id))
      ) {
        const openResponseApprovalIds = findOpenResponseApprovalRequestIds(thread.activities);
        for (const requestId of openResponseApprovalIds) {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(`server:response-approval-resolved:${requestId}`),
              threadId: event.payload.threadId,
              activity: {
                id: EventId.make(`response-approval-resolved:${requestId}`),
                tone: "info",
                kind: "user-input.resolved",
                summary: "Answered in chat",
                payload: {
                  requestId,
                  answers: { [RESPONSE_APPROVAL_QUESTION_ID]: message.text },
                },
                turnId: null,
                createdAt: event.payload.createdAt,
              },
              createdAt: event.payload.createdAt,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }

      // A thread with more history than the bounded window is past its first
      // turn, whatever the window happens to hold.
      const isFirstUserMessageTurn =
        !threadMessageWindowMayBeTruncated(thread) &&
        thread.messages.filter((entry) => entry.role === "user").length === 1;
      if (isFirstUserMessageTurn) {
        const project = yield* resolveProject(thread.projectId);
        const generationCwd =
          resolveThreadWorkspaceCwd({
            thread,
            projects: project ? [project] : [],
          }) ?? process.cwd();
        const generationInput = {
          messageText: message.text,
          ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
          ...(event.payload.titleSeed !== undefined ? { titleSeed: event.payload.titleSeed } : {}),
        };

        yield* maybeGenerateAndRenameWorktreeBranchForFirstTurn({
          threadId: event.payload.threadId,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          ...generationInput,
        }).pipe(Effect.forkScoped);

        if (canReplaceThreadTitle(thread.title, event.payload.titleSeed)) {
          yield* maybeGenerateThreadTitleForFirstTurn({
            threadId: event.payload.threadId,
            cwd: generationCwd,
            ...generationInput,
          }).pipe(Effect.forkScoped);
        }
      }

      const liveProviderSession = (yield* providerService.listSessions()).find(
        (session) => session.threadId === event.payload.threadId,
      );
      const projectedActiveTurnId =
        thread.session?.status === "running" ? thread.session.activeTurnId : null;
      const liveActiveTurnId =
        liveProviderSession?.status === "running" ? liveProviderSession.activeTurnId : undefined;
      const activeTurnId = liveActiveTurnId ?? projectedActiveTurnId ?? undefined;
      // A provider can announce its own running turn before accepting its input.
      // Its pending receipt must never steer or interrupt that same dispatch.
      if (dispatchingMessages.has(message.id)) return;

      // A message sent while this thread's turn is running is a steer. Try to
      // inject it into the live turn immediately (Claude queues it in its prompt
      // stream; Codex accepts it via turn/steer). On success the durable
      // delivery obligation is resolved so the parked path cannot re-deliver it;
      // on any failure the obligation simply stays parked and delivers when the
      // turn ends — the pre-steer behavior. Forked so a slow provider can never
      // stall event processing.
      const { currentProviderInstanceId, replacesSession, providerCannotLiveSteer } =
        yield* userSendInterruption(
          thread,
          liveProviderSession,
          activeTurnId,
          event.payload.modelSelection,
          message.text,
        );
      const requestedProviderInstanceId = event.payload.modelSelection?.instanceId;
      const switchesProviderInstance =
        requestedProviderInstanceId !== undefined &&
        requestedProviderInstanceId !== currentProviderInstanceId;
      const steerTargetsLiveSession = !replacesSession;

      // Cleanup can use the provider's existing input channel, but must never
      // replace or stop an active turn to make room for housekeeping.
      if (
        storageCleanup &&
        activeTurnId !== undefined &&
        (replacesSession || providerCannotLiveSteer)
      ) {
        yield* threadWorkScheduler.wake(currentProviderInstanceId);
        return;
      }

      // A held message from an older client can still join a live turn safely.
      // Defer it only when dispatch would interrupt the turn the tasks run under.
      if (isHeldMessageId(message.id)) {
        if (canJoinForceSendTurn(thread, message.id)) {
          if (!(yield* heldMessageNeverSent({ thread, messageId: message.id }))) return;
        } else {
          if (forceSendBursts.get(String(thread.id))?.messageIds.has(String(message.id))) return;
          if (
            ((replacesSession &&
              (liveProviderSession !== undefined || activeTurnId !== undefined)) ||
              providerCannotLiveSteer) &&
            (yield* backgroundTaskInFlight(thread)) !== null
          ) {
            return;
          }
        }
      }

      // A user message arriving mid-turn has exactly one visible fate on
      // success (it steers) and THREE silent exits on failure: a session gate
      // that is not running, a provider-instance mismatch, and a parked row a
      // scheduler already claimed. Observed live: a queued message sat
      // undelivered for the whole turn with nothing in any log to say which
      // gate ate it. One line per mid-turn send is cheap; a silent steer path
      // has already cost a diagnosis.
      if (activeTurnId !== undefined) {
        yield* Effect.logInfo("provider.steer.decision", {
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
          sessionStatus: liveProviderSession?.status ?? thread.session?.status ?? null,
          activeTurnId,
          requestedProviderInstanceId: requestedProviderInstanceId ?? null,
          currentProviderInstanceId: currentProviderInstanceId ?? null,
          steerTargetsLiveSession,
          switchesProviderInstance,
        });
      }
      if (activeTurnId !== undefined && replacesSession) {
        yield* replaceProviderTurn(
          thread,
          liveProviderSession,
          currentProviderInstanceId,
          activeTurnId,
          message.id,
        );
        yield* threadWorkScheduler.wake(requestedProviderInstanceId ?? currentProviderInstanceId);
        return;
      }

      // No channel to join the running turn. Stop it now — the way a provider
      // switch does — so the running turn's supervisor stops holding the
      // thread's single active obligation and the parked delivery can be
      // claimed and sent as the next turn. Unlike a switch or a model restart,
      // keep the session: Deep Code's next `--exec` resumes it.
      if (activeTurnId !== undefined && steerTargetsLiveSession && providerCannotLiveSteer) {
        const interruptedTurnId = activeTurnId;
        yield* providerService
          .interruptTurn({
            threadId: event.payload.threadId,
            turnId: interruptedTurnId,
          })
          .pipe(
            Effect.timeout("2 seconds"),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              return Effect.logWarning("provider.live-steering.interrupt-failed", {
                threadId: event.payload.threadId,
                turnId: interruptedTurnId,
                cause: Cause.pretty(cause),
              });
            }),
          );
        yield* releaseInterruptedTurnOwnership({
          threadId: event.payload.threadId,
          interruptedTurnId,
          replacementMessageId: event.payload.messageId,
          session: thread.session,
          reason: "provider.live-steering-unsupported",
        });
        yield* threadWorkScheduler.wake(currentProviderInstanceId);
        return;
      }

      if (
        activeTurnId !== undefined &&
        // A send that requests a different provider is a handoff, not a steer —
        // it must go through the parked path so the switch machinery runs.
        steerTargetsLiveSession
      ) {
        const steerObligationKey = {
          threadId: event.payload.threadId,
          sourceTurnId: activeTurnWorkSourceId(event.payload.messageId),
          kind: "active-turn-recovery",
        } as const;
        const steerInto = (
          targetTurnId: TurnId,
          retry: boolean,
        ): Effect.Effect<void, never, Scope.Scope> =>
          Effect.gen(function* () {
            if (storageCleanup && !(yield* projectStorageCleanupCanRun(thread.id))) return;
            // Claim the parked delivery BEFORE dispatching the steer. Completing
            // it afterwards left a race: the running turn could end between our
            // send succeeding and the transition landing, letting the scheduler
            // claim the still-pending row and deliver the message a second time —
            // observed as duplicate receipts and a desynced provider turn. If the
            // steer then fails, the row is put back and the parked path delivers
            // it at the turn boundary as before.
            const parked = yield* threadWorkObligations.getByKey(steerObligationKey);
            if (
              Option.isNone(parked) ||
              // A retry joins someone else's turn, so the row must still be
              // waiting; claimed or executing means it is starting its own.
              (retry
                ? parked.value.state !== "pending"
                : parked.value.state !== "pending" &&
                  parked.value.state !== "claimed" &&
                  parked.value.state !== "executing" &&
                  !(
                    parked.value.state === "sleeping" &&
                    (parked.value.blockedReason === waitingForBackgroundWorkReason ||
                      (storageCleanup &&
                        parked.value.blockedReason ===
                          ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON))
                  ))
            ) {
              yield* Effect.logInfo("provider.steer.parked-row-unavailable", {
                threadId: event.payload.threadId,
                messageId: event.payload.messageId,
                rowState: Option.isNone(parked) ? "missing" : parked.value.state,
                rowAttempt: Option.isNone(parked) ? null : parked.value.attempt,
              });
              return;
            }
            const claimedForSteer = yield* threadWorkObligations.transition({
              obligationId: parked.value.obligationId,
              expectedState: parked.value.state,
              expectedAttempt: parked.value.attempt,
              state: "completed",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              // `completed` temporarily claims this parked row without creating
              // a second active scheduler owner for the already-running thread.
              // A supervisor-less provider turn lets the scheduler claim this
              // row before the event reactor reaches it. Taking over its claimed
              // or executing row is safe: that handler is only supervising the
              // *other* running turn, and its durable heartbeat notices this
              // state change and releases its runtime lease.
              // The provider's acceptance boundary clears the marker; if the
              // process dies first, startup re-arms the message only when no
              // exact durable delivery receipt exists.
              blockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
              updatedAt: yield* nowIso,
            });
            if (!claimedForSteer) return;
            if (isHeldMessageId(event.payload.messageId)) {
              yield* appendQueuedTurnHandoffActivity({
                threadId: event.payload.threadId,
                turnId: targetTurnId,
                messageId: event.payload.messageId,
                kind: "provider.queue.steered",
                createdAt: yield* nowIso,
              });
            }
            let admittedRoute: ProviderServiceNativeDispatchRoute | undefined;
            const steerAccepted = yield* buildSendTurnRequestForThread({
              threadId: event.payload.threadId,
              messageId: event.payload.messageId,
              messageText: message.text,
              providerText: providerTextOf(message, event.payload.threadId),
              ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
              interactionMode: providerInteractionMode(event.payload.interactionMode),
              liveSteerTarget: {
                providerInstanceId: currentProviderInstanceId,
                activeTurnId: targetTurnId,
              },
              createdAt: event.payload.createdAt,
            }).pipe(
              Effect.flatMap((request) =>
                sendTurnWithModelPolicy(request, {
                  onNativeDispatchRoute: (route) => {
                    admittedRoute = route;
                  },
                  ...(liveSteerDispatchStarted === undefined
                    ? {}
                    : { onNativeDispatch: liveSteerDispatchStarted }),
                }),
              ),
              // Receipt-capable adapters emit an immutable message id only after
              // native consumption. Wait for that exact receipt to reach the
              // durable projection before clearing the replay guard.
              Effect.tap(() =>
                waitForMessageDelivery({
                  threadId: event.payload.threadId,
                  messageId: event.payload.messageId,
                  required: admittedRoute?.messageDeliveryReceipts ?? true,
                }),
              ),
              Effect.as(true),
              // Only provider delivery belongs in this fallback. A later metadata
              // write must never re-arm a steer the provider already accepted.
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);
                  yield* Effect.logInfo("provider.steer.deferred-to-parked-delivery", {
                    threadId: event.payload.threadId,
                    messageId: event.payload.messageId,
                    cause: Cause.pretty(cause),
                  });
                  yield* threadWorkObligations
                    .transition({
                      obligationId: parked.value.obligationId,
                      expectedState: "completed",
                      expectedAttempt: parked.value.attempt,
                      expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
                      state: "pending",
                      nextAttemptAt: null,
                      claimedAt: null,
                      leaseExpiresAt: null,
                      blockedReason: null,
                      updatedAt: yield* nowIso,
                    })
                    .pipe(Effect.ignore);
                  if (isHeldMessageId(event.payload.messageId)) {
                    yield* appendQueuedTurnHandoffActivity({
                      threadId: event.payload.threadId,
                      turnId: targetTurnId,
                      messageId: event.payload.messageId,
                      kind: "provider.queue.steer-returned",
                      createdAt: yield* nowIso,
                    });
                  }
                  yield* threadWorkScheduler.wake(
                    event.payload.modelSelection?.instanceId ??
                      thread.session?.providerInstanceId ??
                      thread.modelSelection.instanceId,
                  );
                  if (!retry) {
                    const retries = deferredSteerRetries.get(event.payload.threadId) ?? [];
                    retries.push({
                      fromTurnId: String(targetTurnId),
                      retry: (nextTurnId) => steerInto(nextTurnId, true),
                    });
                    deferredSteerRetries.set(event.payload.threadId, retries);
                  }
                  yield* reconcileStaleSteerTarget({
                    threadId: event.payload.threadId,
                    staleTurnId: targetTurnId,
                  }).pipe(
                    Effect.catchCause((probeCause) =>
                      Cause.hasInterruptsOnly(probeCause)
                        ? Effect.failCause(probeCause)
                        : Effect.logWarning("provider.steer.stale-turn-reconcile-failed", {
                            threadId: event.payload.threadId,
                            cause: Cause.pretty(probeCause),
                          }),
                    ),
                    Effect.forkScoped,
                  );
                  return false;
                }),
              ),
            );
            if (!steerAccepted) return;
            if (isHeldMessageId(message.id)) {
              yield* appendQueuedTurnPromotionActivity({
                threadId: thread.id,
                turnId: targetTurnId,
                messageIds: [message.id],
                requestId: message.id,
                createdAt: yield* nowIso,
              });
            }
            if (retry) {
              yield* Effect.logInfo("provider.steer.deferred-retry-accepted", {
                threadId: event.payload.threadId,
                messageId: event.payload.messageId,
                turnId: targetTurnId,
              });
            }

            const acceptedOwner = yield* threadWorkObligations.getByKey(steerObligationKey);
            if (
              Option.isSome(acceptedOwner) &&
              acceptedOwner.value.state === "completed" &&
              acceptedOwner.value.blockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
            ) {
              yield* threadWorkObligations.transition({
                obligationId: acceptedOwner.value.obligationId,
                expectedState: "completed",
                expectedAttempt: acceptedOwner.value.attempt,
                expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
                state: "completed",
                nextAttemptAt: null,
                claimedAt: null,
                leaseExpiresAt: null,
                blockedReason: null,
                updatedAt: yield* nowIso,
              });
            }

            // A steer cannot change the model of the turn it joins, but the
            // switch must still land on the thread for the next turn. This is a
            // post-accept bookkeeping action: failure is logged and can never
            // turn an accepted prompt back into queued work.
            const requestedModelSelection = event.payload.modelSelection;
            if (
              requestedModelSelection !== undefined &&
              !modelSelectionStillRequested(event.payload.threadId, requestedModelSelection)
            ) {
              yield* Effect.logInfo("provider.steer.model-selection-superseded", {
                threadId: event.payload.threadId,
                messageId: event.payload.messageId,
                requestedInstanceId: requestedModelSelection.instanceId,
              });
            } else if (requestedModelSelection !== undefined) {
              threadModelSelections.set(event.payload.threadId, requestedModelSelection);
              yield* serverCommandId("provider-selection-accepted").pipe(
                Effect.flatMap((commandId) =>
                  orchestrationEngine.dispatch({
                    type: "thread.meta.update",
                    commandId,
                    threadId: event.payload.threadId,
                    modelSelection: requestedModelSelection,
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.steer.model-selection-update-failed", {
                    threadId: event.payload.threadId,
                    messageId: event.payload.messageId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
            }
          }).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
              return Effect.logWarning("provider.steer.dispatch-failed", {
                threadId: event.payload.threadId,
                cause: Cause.pretty(cause),
              });
            }),
          );
        const dispatchSteer = steerInto(activeTurnId, false);
        // The priority worker owns ordering only until native admission. Its
        // tracked child keeps supervising the full provider response so drain
        // cannot report idle while an admitted steer is still unresolved.
        yield* liveSteerDispatchStarted === undefined
          ? dispatchSteer.pipe(Effect.forkScoped)
          : dispatchSteer;
        return;
      }

      yield* threadWorkScheduler.wake(
        event.payload.modelSelection?.instanceId ??
          thread.session?.providerInstanceId ??
          thread.modelSelection.instanceId,
      );
    });

    const appendTaskStoppedActivity = (input: {
      readonly threadId: ThreadId;
      readonly taskId: RuntimeTaskId;
      readonly createdAt: string;
      /** Why the row settled, when no runtime carried the kill out. */
      readonly detail?: string | undefined;
    }) =>
      Effect.all({
        commandId: serverCommandId("provider-task-stopped"),
        eventId: serverEventId(),
      }).pipe(
        Effect.flatMap(({ commandId, eventId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "info",
              kind: "task.completed",
              summary: "Task stopped",
              payload: {
                taskId: input.taskId,
                status: "stopped",
                summary: input.detail ?? "Stopped by the user",
              },
              turnId: null,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    /** Ends session-process-owned child task projections only after their owning process has stopped. */
    const stopProviderSession = Effect.fn("stopProviderSession")(function* (
      input: Parameters<typeof providerService.stopSession>[0],
    ) {
      const before = yield* resolveThread(input.threadId);
      const openTasks = outstandingBackgroundTasks(before?.activities ?? []);
      // Other providers can own remote or detached work. Their adapters must
      // report task completion themselves; closing a local handle is no proof.
      const owner =
        openTasks.length === 0
          ? undefined
          : (yield* providerService.listSessions().pipe(Effect.orElseSucceed(() => []))).find(
              (session) =>
                session.threadId === input.threadId &&
                getProviderOrchestrationCapabilities(session.provider)
                  .tracksRestartedSessionIdentity &&
                session.status !== "closed" &&
                (input.expectedSession === undefined ||
                  (session.providerInstanceId === input.expectedSession.providerInstanceId &&
                    session.createdAt === input.expectedSession.createdAt)),
            );
      const tasks =
        owner === undefined
          ? []
          : openTasks.filter((task) =>
              isSessionProcessOwnedBackgroundTask(owner.provider, task.taskId),
            );
      yield* providerService.stopSession(input);
      if (owner === undefined || tasks.length === 0) return;
      // A conditional stop can succeed without stopping anything when a newer
      // session took ownership. Never close that replacement's task rows.
      const remaining = yield* providerService.listSessions();
      if (
        remaining.some(
          (session) => session.threadId === input.threadId && session.status !== "closed",
        )
      ) {
        return;
      }
      yield* settleOwnedBackgroundTasks(input.threadId, tasks);
    });

    const settleOwnedBackgroundTasks = Effect.fn("settleOwnedBackgroundTasks")(function* (
      threadId: ThreadId,
      tasks: ReturnType<typeof outstandingBackgroundTasks>,
    ) {
      if (tasks.length === 0) return;
      const after = yield* resolveThread(threadId);
      const stillOpen = new Map(
        outstandingBackgroundTasks(after?.activities ?? []).map((task) => [task.taskId, task]),
      );
      const createdAt = yield* nowIso;
      for (const task of tasks) {
        // A task id can be reused by a resumed child. Only settle the lifecycle
        // observed before shutdown, and leave already completed rows alone.
        if (stillOpen.get(task.taskId)?.startedAt !== task.startedAt) continue;
        yield* appendTaskStoppedActivity({
          threadId,
          taskId: RuntimeTaskId.make(task.taskId),
          createdAt,
          detail: "The provider runtime that owned this task stopped.",
        });
      }
    });

    /**
     * Kill one background task or sub-agent, leaving the turn running.
     *
     * Deliberately never touches the session: the whole point of a per-task
     * stop is that the rest of the turn survives. The panel folds its rows
     * from `task.*` activities and only leaves `running` on a `task.completed`,
     * so a successful stop synthesises one — providers that emit their own
     * terminal notification simply re-fold the same row, and providers that do
     * not would otherwise leave the killed task claiming to run forever.
     */
    const processTaskStopRequested = Effect.fn("processTaskStopRequested")(function* (
      event: Extract<ProviderIntentEvent, { type: "thread.task-stop-requested" }>,
    ) {
      const { threadId, taskId, createdAt } = event.payload;
      const thread = yield* resolveThread(threadId);
      if (!thread) return;

      const session = thread.session;
      if (!session || session.status === "stopped") {
        // Nothing is left to kill, but the row still claims to run — settle it
        // rather than reporting a failure the user cannot act on.
        yield* appendTaskStoppedActivity({ threadId, taskId, createdAt });
        return;
      }

      // Only a provider that can kill a task by id ever announces one: the
      // rows come from Claude and Grok, and both declare `taskStop`. So a stop
      // aimed at a session that cannot stop tasks is a stop aimed at a row this
      // session never started — the thread was switched to another provider
      // after the task began, and that switch tore the owning runtime down with
      // the task inside it. Reporting "could not stop the task" here left the
      // row advertising live background work with no control able to clear it,
      // which is what a Muse thread looked like on 2026-09-12. Settle it, and
      // say which of the two stops this was.
      // Same resolution the steer path uses: a session row that never recorded
      // its instance still belongs to whichever instance the thread is bound
      // to, and giving up on the undefined would send the stop to a provider
      // nobody asked about.
      const sessionInstanceId = session.providerInstanceId ?? thread.modelSelection.instanceId;
      const providerCannotStopTasks =
        sessionInstanceId === undefined
          ? false
          : yield* providerService.getCapabilities(sessionInstanceId).pipe(
              Effect.map((capabilities) => capabilities.taskStop === false),
              // An unreadable capability -- like an unnamed instance -- is not
              // grounds for declaring the task dead; ask the provider and let
              // the RPC answer.
              Effect.orElseSucceed(() => false),
            );
      if (providerCannotStopTasks) {
        yield* appendTaskStoppedActivity({
          threadId,
          taskId,
          createdAt,
          detail: "The runtime that started it is no longer running",
        });
        return;
      }

      yield* providerService.stopTask({ threadId, taskId }).pipe(
        // A provider task RPC is advisory and must not monopolize the ordinary
        // event worker forever. The task remains visible with a failure if the
        // provider does not acknowledge it in time.
        Effect.timeout("5 seconds"),
        Effect.flatMap(() => appendTaskStoppedActivity({ threadId, taskId, createdAt })),
        Effect.catchCause((cause) =>
          appendProviderFailureActivity({
            threadId,
            kind: "provider.task.stop.failed",
            summary: "Could not stop the task",
            detail: formatFailureDetail(cause),
            turnId: thread.session?.activeTurnId ?? null,
            createdAt,
          }),
        ),
      );
    });

    const processTurnInterruptRequested = Effect.fn("processTurnInterruptRequested")(function* (
      event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
    ) {
      forceSendBursts.delete(String(event.payload.threadId));
      const thread = yield* resolveThread(event.payload.threadId);
      if (!thread) {
        return;
      }
      // Explicit Stop parks undelivered queued messages rather than hiding or
      // resending them. Send now can release that parked work deliberately;
      // provider handoff uses turn-interrupt mode and returns it to pending.
      const session = thread.session;
      const liveSession = (yield* providerService
        .listSessions()
        .pipe(Effect.orElseSucceed(() => []))).find(
        (candidate) =>
          candidate.threadId === event.payload.threadId && candidate.status !== "closed",
      );
      if (!session && !liveSession) {
        // No session row at all, so nothing claims to be running and there is
        // nothing to release. `derivePhase(null)` is already "disconnected".
        return;
      }
      const interruptedAt = event.payload.createdAt;
      const alreadyIdle =
        !liveSession && session?.status === "stopped" && session.activeTurnId === null;

      /**
       * Stop is authoritative over T3's own state, and only best-effort over the
       * provider's. Those two must never be conflated.
       *
       * The session row is what the composer reads to decide it is "working", so
       * leaving it on `running` because a dead CLI could not be reached is the
       * one outcome the user cannot recover from: the spinner keeps turning, the
       * Stop button re-arms against a turn nobody can kill, and the silence
       * watchdog keeps re-dispatching the turn behind it. Observed 2026-08-06,
       * when a usage-limited Codex session pinned a thread in `running` for
       * three hours across five watchdog restarts.
       *
       * So the row is cleared unconditionally at the end of this handler. A
       * provider that refuses to die still gets its failure surfaced as an
       * activity, but it no longer holds the thread hostage.
       */
      if (session?.status === "stopped" && !liveSession) {
        // Nothing to kill upstream, but the row may still claim an active turn.
        // Fall through to the terminalization below rather than reporting a
        // failure the user cannot act on.
        yield* Effect.logDebug("provider turn interrupt on an already-stopped session", {
          threadId: event.payload.threadId,
          activeTurnId: session.activeTurnId,
        });
      } else {
        // Orchestration turn ids are not provider turn ids, so interrupt by session.
        // A provider interrupt is cooperative and can acknowledge before its CLI or
        // an in-flight tool actually exits. Explicit Stop is stronger: try the
        // cooperative path briefly, then close the provider session so no orphaned
        // process can continue emitting work. The next message restores the
        // provider from its persisted resume cursor.
        let cooperativeInterruptFailure: string | null = null;
        yield* providerService.interruptTurn({ threadId: event.payload.threadId }).pipe(
          Effect.timeout("2 seconds"),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              cooperativeInterruptFailure = formatFailureDetail(cause);
            }),
          ),
        );
        // A wedged adapter can hang here as easily as it hung mid-turn — an
        // unbounded stop would strand the whole interrupt and never reach the
        // terminalization below, which is precisely the state Stop exists to
        // escape. Bound it, and treat the timeout as a provider failure.
        const stopFailure = yield* stopProviderSession({ threadId: event.payload.threadId }).pipe(
          Effect.timeout("10 seconds"),
          Effect.as(null),
          Effect.catchCause((cause) => Effect.succeed(formatFailureDetail(cause))),
        );
        if (stopFailure !== null) {
          yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.interrupt.failed",
            summary: "Stopped locally; the provider session may still be running",
            detail: [
              cooperativeInterruptFailure
                ? `The provider did not acknowledge the cooperative interrupt: ${cooperativeInterruptFailure}`
                : null,
              `The provider session could not be stopped: ${stopFailure}`,
              "This thread was released anyway, so it is safe to send again. A stale provider process, if any, is reaped separately.",
            ]
              .filter((entry): entry is string => entry !== null)
              .join("\n"),
            turnId:
              event.payload.turnId ?? liveSession?.activeTurnId ?? session?.activeTurnId ?? null,
            createdAt: interruptedAt,
          });
        } else if (cooperativeInterruptFailure) {
          yield* Effect.logWarning(
            "provider cooperative interrupt required a forced session stop",
            {
              threadId: event.payload.threadId,
              detail: cooperativeInterruptFailure,
            },
          );
        }
      }

      if (alreadyIdle || !session) return;
      yield* setThreadSession({
        threadId: event.payload.threadId,
        session: {
          ...session,
          status: "stopped",
          activeTurnId: null,
          lastError: null,
          updatedAt: interruptedAt,
        },
        createdAt: interruptedAt,
      });
    });

    const enqueueHeldMessageRelease = Effect.fn("enqueueHeldMessageRelease")(function* (
      thread: OrchestrationThread,
      message: OrchestrationThread["messages"][number],
      trigger: Extract<
        OrchestrationEvent,
        {
          type:
            | "thread.session-set"
            | "thread.activity-appended"
            | "thread.queued-message-send-now-requested";
        }
      >,
    ) {
      if (!isHeldMessageId(message.id) || message.queueState !== "queued") return;
      // Parked and delivered rows must stay put. A claimed or executing send
      // is owned by the scheduler, even if the provider announces it before its receipt.
      const owner = yield* threadWorkObligations.getByKey({
        threadId: thread.id,
        sourceTurnId: activeTurnWorkSourceId(message.id),
        kind: "active-turn-recovery",
      });
      if (
        Option.isSome(owner) &&
        (owner.value.state === "completed" ||
          owner.value.state === "cancelled" ||
          owner.value.state === "claimed" ||
          owner.value.state === "executing")
      ) {
        return;
      }
      const context = yield* getPersistedTurnStartContext(thread.id, message.id);
      if (Option.isNone(context)) return;
      const persisted = context.value.payload;
      // The parked context still names the provider the message was
      // composed under. If the thread has since moved to another
      // provider, that is not a switch the person is asking for now
      // -- they asked for the words, and the thread they are looking
      // at runs on whatever it runs on. Handed through unchanged, the
      // steer path reads the mismatch as a provider switch and takes
      // the turn-replacement branch: interrupt + stopSession against
      // the turn they just started. Explicit provider changes and settings
      // updates keep the selection they requested.
      const liveInstanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
      const composedInstanceId = persisted.modelSelection?.instanceId;
      const followsThread =
        !hasBackgroundHeldSelection(message.id) &&
        !message.text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX) &&
        composedInstanceId !== undefined &&
        composedInstanceId !== liveInstanceId;
      // The thread's own selection normally names the live provider;
      // when it too lags the session, carry no selection at all --
      // the steer then joins whatever is running, which is the one
      // outcome that cannot tear anything down.
      const { modelSelection: _composed, ...withoutSelection } = persisted;
      const payload = !followsThread
        ? persisted
        : thread.modelSelection.instanceId === liveInstanceId
          ? { ...persisted, modelSelection: thread.modelSelection }
          : withoutSelection;
      yield* steerDispatcher.enqueue({
        ...trigger,
        type: "thread.turn-start-requested",
        commandId: CommandId.make(`release-held:${trigger.eventId}:${message.id}`),
        payload,
      });
    });

    const processQueuedMessageSendNowRequested = Effect.fn("processQueuedMessageSendNowRequested")(
      function* (
        event: Extract<ProviderIntentEvent, { type: "thread.queued-message-send-now-requested" }>,
      ) {
        const threadId = event.payload.threadId;
        const messageId = event.payload.messageId;
        const threadKey = String(threadId);
        const thread = yield* resolveThread(threadId);
        if (!thread) return;
        // A message the person already cancelled is not one to resurrect.
        if (removedHeldMessageIds(thread.activities).has(String(messageId))) return;
        const sourceTurnIdForMessage = activeTurnWorkSourceId(messageId);
        const existingRow = yield* threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: sourceTurnIdForMessage,
          kind: "active-turn-recovery",
        });
        if (
          Option.exists(
            existingRow,
            (row) => row.blockedReason === QUEUED_MESSAGE_REMOVED_REASON,
          ) ||
          thread.messages.some((entry) => entry.id === messageId && entry.queueState === "removed")
        )
          return;
        // The thread snapshot is bounded, so an old queued message can be absent
        // from `messages` while still being real -- and an old queued message is
        // exactly what this button is for. A durable obligation row is proof it
        // existed, so either witness is enough. Refusing on the snapshot alone
        // would reintroduce the hole the decider deliberately leaves open.
        if (
          !thread.messages.some((entry) => entry.id === messageId) &&
          Option.isNone(existingRow)
        ) {
          yield* Effect.logInfo("provider.queued-message.send-now.message-unknown", {
            threadId,
            messageId,
          });
          return;
        }
        // An ordinary message is only sent again when its delivery was
        // cancelled. A missing row there means an old, long-delivered message
        // whose row was pruned, and reviving it would send it twice.
        if (
          !isHeldMessageId(messageId) &&
          (Option.isNone(existingRow) || existingRow.value.state !== "cancelled")
        ) {
          yield* Effect.logInfo("provider.queued-message.send-now.not-cancelled", {
            threadId,
            messageId,
          });
          return;
        }

        // A delayed click can arrive after its row disappears on another client.
        // An accepted held message needs neither another interrupt nor a new burst.
        if (isHeldMessageId(messageId)) {
          if (queuedPromotionCoveredMessageIds(thread.activities).has(String(messageId))) return;
          if (projectionSnapshotQuery.getThreadDeliveredMessageIds) {
            const delivered = yield* projectionSnapshotQuery.getThreadDeliveredMessageIds(
              threadId,
              "1970-01-01T00:00:00.000Z",
            );
            if (delivered.has(String(messageId))) return;
          }
        }

        // Use durable event order, not handler execution time: a second press
        // may already be queued when the first delivery commits. It belongs
        // to that same burst even if this control lane handles it afterward.
        const parsedEventTimeMs = Date.parse(event.payload.createdAt);
        const eventTimeMs = Number.isFinite(parsedEventTimeMs)
          ? parsedEventTimeMs
          : DateTime.toEpochMillis(yield* DateTime.now);
        let staleInterruptedTurnId: TurnId | undefined;
        let burst = forceSendBursts.get(threadKey);
        if (burst !== undefined) {
          const delivered = projectionSnapshotQuery.getThreadDeliveredMessageIds
            ? yield* projectionSnapshotQuery.getThreadDeliveredMessageIds(
                threadId,
                "1970-01-01T00:00:00.000Z",
                { after: burst.afterSequence, before: event.sequence },
              )
            : new Set<string>();
          if (delivered.size > 0) {
            burst = undefined;
          } else if (eventTimeMs - burst.startedAtMs >= FORCE_SEND_BURST_STALE_MS) {
            staleInterruptedTurnId = burst.interruptedTurnId;
            burst = undefined;
          } else {
            for (const pending of burst.messageIds) {
              const row = yield* threadWorkObligations.getByKey({
                threadId,
                sourceTurnId: activeTurnWorkSourceId(MessageId.make(pending)),
                kind: "active-turn-recovery",
              });
              // A cancelled delivery can be retried. Completed rows alone
              // cannot end the burst: completion may precede a receipt that
              // was committed after this particular Send now request.
              if (Option.isNone(row) || row.value.state === "cancelled") {
                burst.messageIds.delete(pending);
              }
            }
            if (burst.messageIds.size === 0) burst = undefined;
          }
        }
        // A queued message whose row ended `completed` without any receipt was
        // retired by a turn that was never its own (see the delivery
        // handler's bound-turn check). Without reviving that row, Send now
        // stopped the running turn and then had nothing to send: the person
        // pressed it on 2026-11-13 and the chat just sat stopped.
        const reviveUndeliveredCompleted =
          isHeldMessageId(messageId) &&
          Option.isSome(existingRow) &&
          existingRow.value.state === "completed" &&
          (yield* heldMessageNeverSent({ thread, messageId }));
        if (reviveUndeliveredCompleted) {
          yield* Effect.logWarning("provider.queued-message.send-now.revive-undelivered", {
            threadId,
            messageId,
          });
        }
        const session = thread.session;
        const liveSession = (yield* providerService.listSessions()).find(
          (candidate) => candidate.threadId === threadId,
        );
        const activeTurnId =
          (liveSession?.status === "running" ? liveSession.activeTurnId : undefined) ??
          (session?.status === "running" ? (session.activeTurnId ?? undefined) : undefined);

        const burstInProgress = burst !== undefined;
        burst ??= {
          afterSequence: event.sequence,
          startedAtMs: eventTimeMs,
          interruptedTurnId: activeTurnId,
          messageIds: new Set<string>(),
        };
        burst.messageIds.add(String(messageId));
        forceSendBursts.set(threadKey, burst);

        const shouldFollowSelection =
          Option.isNone(existingRow) ||
          existingRow.value.state === "cancelled" ||
          existingRow.value.state === "sleeping" ||
          reviveUndeliveredCompleted;
        const providerInstanceId = shouldFollowSelection
          ? thread.modelSelection.instanceId
          : (thread.session?.providerInstanceId ?? thread.modelSelection.instanceId);
        const sourceTurnId = sourceTurnIdForMessage;
        const createdAt = yield* nowIso;

        // Sending again a delivery that ended or is sleeping goes where the
        // thread is now, the provider the composer shows, not the one its
        // turn-start recorded: that is usually the provider that failed or
        // rate-limited it. Registered before the revive below, which the
        // scheduler may claim at once.
        if (shouldFollowSelection) {
          const sentAt = thread.messages.find((entry) => entry.id === messageId)?.createdAt;
          const switchAnnounced =
            sentAt !== undefined &&
            thread.activities.some(
              (activity) =>
                activity.kind === "provider.handoff.completed" &&
                activity.createdAt >= sentAt &&
                (activity.payload as Record<string, unknown> | null)?.targetInstanceId ===
                  thread.modelSelection.instanceId,
            );
          followThreadSelection(threadId, messageId, switchAnnounced);
        }

        // Put the message back into the durable queue before clearing the way
        // for it. Three states need this and none can send promptly on its own:
        //
        //  - Stop parks every undelivered queued delivery `cancelled` with
        //    STOPPED_BEFORE_SEND_REASON, while the snapshot keeps presenting it
        //    as "queued" so the person's words stay visible. The release path
        //    skips terminal rows by design and the projector only revives
        //    cancelled rows for VM agent prompts, so the panel offered Edit and
        //    Cancel and no way to simply send it.
        //  - After TERMINAL_RETENTION_DAYS the parked row is pruned outright, so
        //    an older queued message has no row at all — and those are exactly
        //    the ones someone scrolls back to rescue.
        //  - A retry backoff or blocking-turn poll leaves the row `sleeping`
        //    with `next_attempt_at` in the future, so waking the scheduler
        //    alone skips it until the timer lapses.
        //
        // `reviveCancelled` + `reviveSleeping` cover all three in one
        // statement while leaving live `claimed`/`executing` rows alone rather
        // than resetting an attempt count under a scheduler that is mid-claim.
        const revived = yield* threadWorkObligations
          .insert(
            {
              obligationId: threadWorkObligationId({
                threadId,
                sourceTurnId,
                kind: "active-turn-recovery",
              }),
              threadId,
              sourceTurnId,
              kind: "active-turn-recovery",
              state: "pending",
              providerInstanceId,
              attempt: 0,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              createdAt,
              updatedAt: createdAt,
            },
            { reviveCancelled: true, reviveUndeliveredCompleted, reviveSleeping: true },
          )
          .pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              return Effect.logWarning("provider.queued-message.send-now.revive-failed", {
                threadId,
                messageId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false));
            }),
          );
        if (!revived) {
          const current = yield* threadWorkObligations.getByKey({
            threadId,
            sourceTurnId,
            kind: "active-turn-recovery",
          });
          if (
            Option.isNone(current) ||
            current.value.blockedReason === QUEUED_MESSAGE_REMOVED_REASON
          ) {
            burst.messageIds.delete(String(messageId));
            if (burst.messageIds.size === 0) forceSendBursts.delete(threadKey);
            return;
          }
        }

        if (activeTurnId !== undefined && !burstInProgress) {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              commandId: yield* serverCommandId("queued-message-send-now"),
              threadId,
              activity: {
                id: yield* serverEventId(),
                tone: "info",
                kind: "queue.message-send-now",
                summary: "Stopping to send your queued message",
                payload: { messageId },
                turnId: activeTurnId,
                createdAt: event.payload.createdAt,
              },
              createdAt: event.payload.createdAt,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("provider.queued-message.send-now.activity-failed", {
                      threadId,
                      cause: Cause.pretty(cause),
                    }),
              ),
            );
          let interruptFailed = false;
          yield* providerService.interruptTurn({ threadId, turnId: activeTurnId }).pipe(
            Effect.timeout("2 seconds"),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              interruptFailed = true;
              return Effect.logWarning("provider.queued-message.send-now.interrupt-failed", {
                threadId,
                turnId: activeTurnId,
                cause: Cause.pretty(cause),
              });
            }),
          );
          const escalateToStopSession =
            interruptFailed ||
            (staleInterruptedTurnId !== undefined && staleInterruptedTurnId === activeTurnId);
          if (escalateToStopSession && liveSession !== undefined) {
            yield* stopProviderSession({
              threadId,
              ...(liveSession.providerInstanceId !== undefined
                ? {
                    expectedSession: {
                      providerInstanceId: liveSession.providerInstanceId,
                      createdAt: liveSession.createdAt,
                    },
                  }
                : {}),
            }).pipe(
              Effect.timeout("10 seconds"),
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                return Effect.logWarning("provider.queued-message.send-now.stop-failed", {
                  threadId,
                  turnId: activeTurnId,
                  cause: Cause.pretty(cause),
                });
              }),
            );
          }
          // `turn-interrupt`, never `user-stop`. The two modes differ in exactly
          // the way that matters here: `user-stop` parks every undelivered
          // queued delivery terminal, which is what makes a client-side "press
          // Stop, then send" destroy the message it was pushing. This mode hands
          // those rows back to `pending` instead, so this message and every
          // other queued one survive the stop that clears the way for them.
          yield* releaseInterruptedTurnOwnership({
            threadId,
            interruptedTurnId: activeTurnId,
            replacementMessageId: messageId,
            session,
            reason: "thread.queued-message-send-now-requested",
          });
        }

        // Waking the scheduler is the whole delivery mechanism, exactly as it is
        // for `thread.turn-replacement-requested`: the release above ends the
        // interrupted turn's supervisor rows, which frees the thread's single
        // active-obligation slot, and the pending row for this message is then
        // claimed and sent as the next turn. Deliberately not a synthetic steer
        // -- the thread was just stopped, so there is no live turn to steer into,
        // and a second delivery driver racing the scheduler is how queued
        // messages get sent twice.
        yield* threadWorkScheduler.wake(providerInstanceId);
        const sessionProviderInstanceId =
          liveSession?.providerInstanceId ?? session?.providerInstanceId;
        if (
          sessionProviderInstanceId !== undefined &&
          sessionProviderInstanceId !== providerInstanceId
        ) {
          yield* threadWorkScheduler.wake(sessionProviderInstanceId);
        }
        if (burstInProgress) {
          // The replacement can start before this click has made it through
          // the control lane. Its running event and first receipt can already be projected.
          const current = yield* resolveThread(threadId);
          if (current && canJoinForceSendTurn(current, messageId)) {
            const message = current.messages.find((entry) => entry.id === messageId);
            if (message) yield* enqueueHeldMessageRelease(current, message, event);
          }
        }
      },
    );

    const processQueuedTurnPromoteRequested = Effect.fn("processQueuedTurnPromoteRequested")(
      function* (
        event: Extract<ProviderIntentEvent, { type: "thread.queued-turn-promote-requested" }>,
      ) {
        const thread = yield* resolveThread(event.payload.threadId);
        const session = thread?.session;
        const messageIds = event.payload.messageIds ?? [];
        const requestId = String(event.commandId ?? event.correlationId ?? event.eventId);
        const durablyCoveredMessageIds = queuedPromotionCoveredMessageIds(thread?.activities ?? []);
        const remainingMessageIds = messageIds.filter(
          (messageId) => !durablyCoveredMessageIds.has(messageId),
        );
        if (messageIds.length > 0 && remainingMessageIds.length === 0) {
          yield* appendQueuedTurnPromotionActivity({
            threadId: event.payload.threadId,
            turnId: session?.activeTurnId ?? null,
            messageIds,
            requestId,
            createdAt: event.payload.createdAt,
          });
          return;
        }
        if (!session || session.status !== "running") {
          yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.queue.promote.failed",
            summary: "Could not send the queued messages now",
            detail:
              session == null
                ? "The thread no longer has a provider session. Try sending the queued messages again after the session starts."
                : `The provider session is ${session.status}, not running. Try sending the queued messages again after it resumes.`,
            turnId: session?.activeTurnId ?? null,
            createdAt: event.payload.createdAt,
            requestId,
          });
          return;
        }
        yield* providerService
          .promoteQueuedTurn({
            threadId: event.payload.threadId,
            ...(remainingMessageIds.length > 0 ? { messageIds: remainingMessageIds } : {}),
          })
          .pipe(
            Effect.flatMap((promotedMessageIds) => {
              const newlyPromotedMessageIds = new Set(promotedMessageIds);
              const terminalMessageIds =
                messageIds.length === 0
                  ? promotedMessageIds
                  : messageIds.filter(
                      (messageId) =>
                        durablyCoveredMessageIds.has(messageId) ||
                        newlyPromotedMessageIds.has(messageId),
                    );
              return terminalMessageIds.length > 0 &&
                (messageIds.length === 0 || terminalMessageIds.length === messageIds.length)
                ? appendQueuedTurnPromotionActivity({
                    threadId: event.payload.threadId,
                    turnId: session.activeTurnId ?? null,
                    messageIds: terminalMessageIds,
                    requestId,
                    createdAt: event.payload.createdAt,
                  })
                : appendProviderFailureActivity({
                    threadId: event.payload.threadId,
                    kind: "provider.queue.promote.failed",
                    summary: "Could not send the queued messages now",
                    detail: "The provider did not confirm every requested queued message.",
                    turnId: session.activeTurnId ?? null,
                    createdAt: event.payload.createdAt,
                    requestId,
                  });
            }),
            Effect.catchCause((cause) =>
              appendProviderFailureActivity({
                threadId: event.payload.threadId,
                kind: "provider.queue.promote.failed",
                summary: "Could not send the queued messages now",
                detail: formatFailureDetail(cause),
                turnId: session.activeTurnId ?? null,
                createdAt: event.payload.createdAt,
                requestId,
              }),
            ),
          );
      },
    );

    /**
     * Settle a thread whose provider callback is gone.
     *
     * A stale approval/user-input request means the provider's in-memory
     * callback map has no entry for it — the process behind the session died,
     * restarted, or was recovered. The session row still says "running", and
     * because turns only settle when the session leaves that status, the turn
     * the request belonged to stayed `running` forever: the composer stayed
     * disabled, the thread read as busy, and the answer could never be
     * delivered or retried. The only way out was restarting the app, which
     * settles running turns on the way up.
     *
     * `stopped` rather than `error`: nothing failed, the callback is simply
     * gone. That settles the turn as `incomplete` — the same state the restart
     * path uses for exactly this situation — which leaves the thread resumable
     * instead of latched terminal by the continuation gate.
     */
    /**
     * Hand an unroutable answer to the thread as the user's own message.
     *
     * Resolves the request first so the card stops asking — an answered
     * question whose callback is gone must not stay open, or the person is
     * left with a submit button that can never succeed.
     */
    const deliverUnroutableUserInputAnswers = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      readonly requestId: string;
      readonly answers: Readonly<Record<string, unknown>>;
      readonly createdAt: string;
    }) {
      const thread = yield* resolveThread(input.threadId);
      if (!thread) return;
      const resolved = {
        requestId: input.requestId,
        resolvedKind: "user-input.resolved" as const,
      };
      if (!hasResolvedProviderRequest(thread.activities, resolved)) {
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:user-input-unroutable:${input.requestId}`),
          threadId: input.threadId,
          activity: {
            id: EventId.make(`user-input-unroutable:${input.requestId}`),
            tone: "info",
            kind: "user-input.resolved",
            summary: "Answer delivered as a message",
            payload: { requestId: input.requestId, answers: input.answers },
            turnId: null,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        });
      }
      yield* orchestrationEngine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`server:user-input-unroutable-turn:${input.requestId}`),
        threadId: input.threadId,
        message: {
          messageId: MessageId.make(`${USER_INPUT_RESPONSE_ID_PREFIX}${input.requestId}`),
          role: "user",
          text: unroutableUserInputMessage({ answers: input.answers }),
          attachments: [],
        },
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        createdAt: input.createdAt,
      });
    });

    const settleThreadAfterStaleRequest = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      readonly requestId: string;
      readonly resolvedKind: "user-input.resolved" | "approval.resolved";
      readonly createdAt: string;
    }) {
      const thread = yield* resolveThread(input.threadId);
      if (!thread) return;
      const session = thread.session;
      if (!session || session.status === "stopped") return;

      // "Unknown pending request" has a second, entirely healthy cause: the
      // request was already answered and the adapter dropped it from its map,
      // so a double submit — two clicks, or the same prompt answered from two
      // windows — lands here with a live session mid-turn. Stopping that would
      // kill working work. Only a request that was never resolved is evidence
      // the callbacks themselves are gone.
      const alreadyResolved = hasResolvedProviderRequest(thread.activities, input);
      if (alreadyResolved) return;

      // A card left by an earlier turn says nothing about the turn running now,
      // which a fresh session may well be: answering it must not stop that work.
      if (requestBelongsToEarlierTurn(thread.activities, input.requestId, session.activeTurnId))
        return;

      // Best-effort: the point is to release the thread, so a provider that
      // cannot be stopped (already gone — the usual case here) must not stop
      // the projection update that actually unblocks the user.
      yield* stopProviderSession({ threadId: input.threadId }).pipe(
        Effect.catchCause(() => Effect.void),
      );

      yield* setThreadSession({
        threadId: input.threadId,
        session: {
          ...session,
          status: "stopped",
          activeTurnId: null,
          lastError: null,
          updatedAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
    });

    const processApprovalResponseRequested = Effect.fn("processApprovalResponseRequested")(
      function* (
        event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
      ) {
        const thread = yield* resolveThread(event.payload.threadId);
        if (!thread) {
          return;
        }
        const resolvedRequest = {
          requestId: event.payload.requestId,
          resolvedKind: "approval.resolved" as const,
        };
        if (hasResolvedProviderRequest(thread.activities, resolvedRequest)) {
          return;
        }
        const hasSession = thread.session && thread.session.status !== "stopped";
        if (!hasSession) {
          return yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.approval.respond.failed",
            summary: "Provider approval response failed",
            detail: stalePendingRequestDetail("approval", event.payload.requestId),
            turnId: null,
            createdAt: event.payload.createdAt,
            requestId: event.payload.requestId,
          });
        }

        yield* providerService
          .respondToRequest({
            threadId: event.payload.threadId,
            requestId: event.payload.requestId,
            decision: event.payload.decision,
          })
          .pipe(
            Effect.catchCause((cause) => {
              const stale = isUnknownPendingApprovalRequestError(cause);
              if (!stale) {
                return appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.approval.respond.failed",
                  summary: "Provider approval response failed",
                  detail: Cause.pretty(cause),
                  turnId: null,
                  createdAt: event.payload.createdAt,
                  requestId: event.payload.requestId,
                });
              }
              return Effect.gen(function* () {
                const refreshed = yield* resolveThread(event.payload.threadId);
                if (
                  refreshed &&
                  hasResolvedProviderRequest(refreshed.activities, resolvedRequest)
                ) {
                  return;
                }
                yield* appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.approval.respond.failed",
                  summary: "Provider approval response failed",
                  detail: stalePendingRequestDetail("approval", event.payload.requestId),
                  turnId: null,
                  createdAt: event.payload.createdAt,
                  requestId: event.payload.requestId,
                });
                yield* settleThreadAfterStaleRequest({
                  threadId: event.payload.threadId,
                  ...resolvedRequest,
                  createdAt: event.payload.createdAt,
                });
              });
            }),
          );
      },
    );

    const processUserInputResponseRequested = Effect.fn("processUserInputResponseRequested")(
      function* (
        event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
      ) {
        const { threadId, requestId, answers, createdAt } = event.payload;
        const recordAutoAnswer = Effect.fn("ProviderCommandReactor.recordAutoAnswer")(function* () {
          if (event.commandId !== `server:agent-mode-answer:${requestId}`) return;
          const detail = Object.values(answers)
            .flatMap((answer) => (Array.isArray(answer) ? answer : [answer]))
            .filter(
              (answer): answer is string => typeof answer === "string" && answer.trim().length > 0,
            )
            .join("\n")
            .slice(0, 4_000);
          if (!detail) return;
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:agent-mode-answer-recorded:${requestId}`),
            threadId,
            activity: {
              id: EventId.make(`agent-mode-answer-recorded:${requestId}`),
              tone: "info",
              kind: "user-input.auto-answered",
              summary: "Answered by Agent mode",
              payload: { requestId, detail },
              turnId: null,
              createdAt,
            },
            createdAt,
          });
        });
        const brokerResolution = yield* actionApprovalBroker.resolve({
          threadId: event.payload.threadId,
          requestId: event.payload.requestId,
          answers: event.payload.answers,
        });
        if (brokerResolution !== "not_owned") {
          if (brokerResolution === "accepted") yield* recordAutoAnswer();
          return;
        }

        const thread = yield* resolveThread(event.payload.threadId);
        if (!thread) {
          return;
        }
        const resolvedRequest = {
          requestId: event.payload.requestId,
          resolvedKind: "user-input.resolved" as const,
        };

        if (isResponseApprovalRequestId(event.payload.requestId)) {
          const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
          const answer = responseApprovalAnswerFromUnknown(event.payload.answers);
          if (!alreadyResolved) {
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(
                `server:response-approval-resolved:${event.payload.requestId}`,
              ),
              threadId: event.payload.threadId,
              activity: {
                id: EventId.make(`response-approval-resolved:${event.payload.requestId}`),
                tone: "info",
                kind: "user-input.resolved",
                summary:
                  answer.status === "dismissed" ? "Approval card dismissed" : "Approval answered",
                payload: {
                  requestId: event.payload.requestId,
                  answers: event.payload.answers,
                },
                turnId: null,
                createdAt: event.payload.createdAt,
              },
              createdAt: event.payload.createdAt,
            });
          }
          if (answer.status === "dismissed") {
            return;
          }
          const prompt = findDurableResponseApprovalPrompt(
            thread.activities,
            event.payload.requestId,
          );
          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(
              `server:response-approval-followup:${event.payload.requestId}`,
            ),
            threadId: event.payload.threadId,
            message: {
              messageId: MessageId.make(
                `${RESPONSE_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
              ),
              role: "user",
              text: responseApprovalContinuationMessage({ prompt, answer }),
              attachments: [],
            },
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: event.payload.createdAt,
          });
          return;
        }

        if (isActionApprovalRequestId(event.payload.requestId)) {
          const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
          if (!alreadyResolved) {
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(
                `server:action-approval-resolved:${event.payload.requestId}`,
              ),
              threadId: event.payload.threadId,
              activity: {
                id: EventId.make(`action-approval-resolved:${event.payload.requestId}`),
                tone: "info",
                kind: "user-input.resolved",
                summary: "Action approval answered",
                payload: {
                  requestId: event.payload.requestId,
                  answers: event.payload.answers,
                },
                turnId: null,
                createdAt: event.payload.createdAt,
              },
              createdAt: event.payload.createdAt,
            });
            yield* recordAutoAnswer();
          }

          const proposal = findDurableActionApprovalProposal(
            thread.activities,
            event.payload.requestId,
          );
          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`server:action-approval-followup:${event.payload.requestId}`),
            threadId: event.payload.threadId,
            message: {
              messageId: MessageId.make(
                `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
              ),
              role: "user",
              text: actionApprovalContinuationMessage({
                requestId: event.payload.requestId,
                proposal,
                answers: event.payload.answers,
              }),
              attachments: [],
            },
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: event.payload.createdAt,
          });
          return;
        }

        if (isUserQuestionRequestId(event.payload.requestId)) {
          const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
          if (!alreadyResolved) {
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(`server:user-question-resolved:${event.payload.requestId}`),
              threadId: event.payload.threadId,
              activity: {
                id: EventId.make(`user-question-resolved:${event.payload.requestId}`),
                tone: "info",
                kind: "user-input.resolved",
                summary: "Question answered",
                payload: {
                  requestId: event.payload.requestId,
                  answers: event.payload.answers,
                },
                turnId: null,
                createdAt: event.payload.createdAt,
              },
              createdAt: event.payload.createdAt,
            });
            yield* recordAutoAnswer();
          }

          const questions = findDurableUserInputQuestions(
            thread.activities,
            event.payload.requestId,
          );
          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`server:user-question-followup:${event.payload.requestId}`),
            threadId: event.payload.threadId,
            message: {
              messageId: MessageId.make(
                `${USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
              ),
              role: "user",
              text: formatUserQuestionContinuationMessage({
                questions,
                answers: event.payload.answers,
              }),
              attachments: [],
            },
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: event.payload.createdAt,
          });
          return;
        }

        if (isContactChangeRequestId(event.payload.requestId)) {
          const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
          const request = findDurableContactChangeRequest(
            thread.activities,
            event.payload.requestId,
          );
          const answer = contactChangeAnswerFromUnknown(event.payload.answers);
          let outcome:
            | {
                readonly kind: "applied";
                readonly displayName: string;
                readonly fieldsUpdated: ReadonlyArray<string>;
              }
            | { readonly kind: "failed"; readonly detail: string }
            | { readonly kind: "not-applied" } = { kind: "not-applied" };

          if (!alreadyResolved && answer.status === "approved" && request !== null) {
            if (Option.isSome(agentContacts)) {
              outcome = yield* agentContacts.value.applyContactChange(request).pipe(
                Effect.map((applied) => ({
                  kind: "applied" as const,
                  displayName: applied.displayName,
                  fieldsUpdated: applied.fieldsUpdated,
                })),
                Effect.catch((error) =>
                  Effect.succeed({
                    kind: "failed" as const,
                    detail: error.message,
                  }),
                ),
              );
            } else {
              outcome = {
                kind: "failed",
                detail: "macOS Contacts service is unavailable on this host.",
              };
            }
          }

          if (!alreadyResolved) {
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(
                `server:contact-change-resolved:${event.payload.requestId}`,
              ),
              threadId: event.payload.threadId,
              activity: {
                id: EventId.make(`contact-change-resolved:${event.payload.requestId}`),
                tone: outcome.kind === "failed" ? "error" : "info",
                kind: "user-input.resolved",
                summary:
                  outcome.kind === "applied"
                    ? `Saved contact ${outcome.displayName}`
                    : outcome.kind === "failed"
                      ? `Failed to save contact: ${outcome.detail}`
                      : "Contact suggestion answered",
                payload: {
                  requestId: event.payload.requestId,
                  answers: event.payload.answers,
                },
                turnId: null,
                createdAt: event.payload.createdAt,
              },
              createdAt: event.payload.createdAt,
            });
          }

          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`server:contact-change-followup:${event.payload.requestId}`),
            threadId: event.payload.threadId,
            message: {
              messageId: MessageId.make(
                `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
              ),
              role: "user",
              text: contactChangeContinuationMessage({
                request,
                answers: event.payload.answers,
                outcome,
              }),
              attachments: [],
            },
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: event.payload.createdAt,
          });
          return;
        }

        if (isCredentialRequestId(event.payload.requestId)) {
          if (!hasResolvedProviderRequest(thread.activities, resolvedRequest)) {
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(
                `server:credential-request-resolved:${event.payload.requestId}`,
              ),
              threadId: event.payload.threadId,
              activity: {
                id: EventId.make(`credential-request-resolved:${event.payload.requestId}`),
                tone: "info",
                kind: "user-input.resolved",
                summary: "Sign-in request answered",
                payload: {
                  requestId: event.payload.requestId,
                  answers: event.payload.answers,
                },
                turnId: null,
                createdAt: event.payload.createdAt,
              },
              createdAt: event.payload.createdAt,
            });
          }
          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(
              `server:credential-request-followup:${event.payload.requestId}`,
            ),
            threadId: event.payload.threadId,
            message: {
              // Continues the work that asked, as an action approval's answer does.
              messageId: MessageId.make(
                `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
              ),
              role: "user",
              text: credentialRequestContinuationMessage({
                requestId: event.payload.requestId,
                activities: thread.activities,
                answers: event.payload.answers,
              }),
              attachments: [],
            },
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: event.payload.createdAt,
          });
          return;
        }

        if (hasResolvedProviderRequest(thread.activities, resolvedRequest)) {
          return;
        }
        if (isAsyncQuestionRequestId(event.payload.requestId)) {
          yield* deliverUnroutableUserInputAnswers({
            threadId: event.payload.threadId,
            requestId: event.payload.requestId,
            answers: event.payload.answers,
            createdAt: event.payload.createdAt,
          });
          return yield* recordAutoAnswer();
        }
        const hasSession = thread.session && thread.session.status !== "stopped";
        if (!hasSession) {
          // There is no session to route this into, but the answer is still
          // the user's and the turn.start below brings a session back with it.
          yield* deliverUnroutableUserInputAnswers({
            threadId: event.payload.threadId,
            requestId: event.payload.requestId,
            answers: event.payload.answers,
            createdAt: event.payload.createdAt,
          });
          return yield* recordAutoAnswer();
        }

        const delivered = yield* providerService
          .respondToUserInput({
            threadId: event.payload.threadId,
            requestId: event.payload.requestId,
            answers: event.payload.answers,
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) => {
              const stale = isUnknownPendingUserInputRequestError(cause);
              if (!stale) {
                return appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.user-input.respond.failed",
                  summary: "Provider user input response failed",
                  detail: Cause.pretty(cause),
                  turnId: null,
                  createdAt: event.payload.createdAt,
                  requestId: event.payload.requestId,
                }).pipe(Effect.as(false));
              }
              return Effect.gen(function* () {
                const refreshed = yield* resolveThread(event.payload.threadId);
                if (
                  refreshed &&
                  hasResolvedProviderRequest(refreshed.activities, resolvedRequest)
                ) {
                  return false;
                }
                // Settle first: the callbacks are gone, so the session that
                // owned them has to be retired before a new turn can carry the
                // answer. Then deliver it rather than dropping it — a stale
                // request is the one case where the person has already done
                // their part and only the plumbing expired.
                yield* settleThreadAfterStaleRequest({
                  threadId: event.payload.threadId,
                  ...resolvedRequest,
                  createdAt: event.payload.createdAt,
                });
                yield* deliverUnroutableUserInputAnswers({
                  threadId: event.payload.threadId,
                  requestId: event.payload.requestId,
                  answers: event.payload.answers,
                  createdAt: event.payload.createdAt,
                });
                return true;
              });
            }),
          );
        if (delivered) yield* recordAutoAnswer();
      },
    );

    /**
     * Re-derive the plan's task list from the conversation.
     *
     * Runs entirely outside the turn stream: nothing is sent to the provider
     * session and no message is added to the thread, so this is safe to trigger
     * while a turn is in flight. Progress is reported through the same
     * `task.started` / `task.completed` activities the background-tasks panel
     * already renders, so a refresh is visible while it runs and a failure is
     * visible rather than silent.
     */
    const processPlanRefreshRequested = Effect.fn("processPlanRefreshRequested")(function* (
      event: Extract<ProviderIntentEvent, { type: "thread.plan-refresh-requested" }>,
    ) {
      const threadId = event.payload.threadId;
      // The client snapshot, not resolveThread: it pins the task list the panel
      // shows, which a tool-heavy thread's recent-activity window can miss.
      const thread = yield* projectionSnapshotQuery
        .getThreadDetailSnapshot(threadId)
        .pipe(Effect.map((snapshot) => Option.getOrUndefined(snapshot)?.thread));
      if (!thread) return;

      const taskId = RuntimeTaskId.make(`plan-refresh:${event.eventId}`);
      const startedAt = event.payload.createdAt;

      const appendActivity = (input: {
        readonly kind: string;
        readonly tone: "info" | "error";
        readonly summary: string;
        readonly payload: Readonly<Record<string, unknown>>;
        readonly createdAt: string;
      }) =>
        Effect.gen(function* () {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: yield* serverCommandId(`plan-refresh-${input.kind}`),
            threadId,
            activity: {
              id: EventId.make(`${event.eventId}:${input.kind}`),
              tone: input.tone,
              kind: input.kind,
              summary: input.summary,
              payload: input.payload,
              turnId: null,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          });
        });

      yield* appendActivity({
        kind: "task.started",
        tone: "info",
        summary: "Refreshing tasks",
        payload: {
          taskId,
          taskType: "plan-refresh",
          detail: "Re-reading the conversation to update the task list",
        },
        createdAt: startedAt,
      });

      yield* Effect.gen(function* () {
        const modelSelection = resolveUtilityAiModelSelection(
          yield* serverSettingsService.getSettings,
        );

        const currentSteps = derivePlanRefreshCurrentSteps(thread.activities, thread.proposedPlans);
        const proposedPlanMarkdown = derivePlanRefreshProposedPlan(thread.proposedPlans);
        const transcript = buildPlanRefreshTranscript(thread.messages);
        if (transcript.trim().length === 0) {
          // Nothing to read yet — refreshing would only invent work.
          yield* appendActivity({
            kind: "task.completed",
            tone: "info",
            summary: "Task refresh skipped",
            payload: { taskId, status: "completed", summary: "No conversation to read yet" },
            createdAt: yield* nowIso,
          });
          return;
        }

        const project = yield* resolveProject(thread.projectId);
        const generated = yield* textGeneration.generatePlanRefresh({
          cwd:
            resolveThreadWorkspaceCwd({ thread, projects: project ? [project] : [] }) ??
            process.cwd(),
          transcript,
          currentSteps,
          ...(proposedPlanMarkdown === undefined ? {} : { proposedPlanMarkdown }),
          modelSelection,
        });

        const completedAt = yield* nowIso;
        if (generated.steps.length > 0) {
          // Written as the same activity a provider emits, so the plan panel picks
          // it up through the existing derivation with no special-casing.
          yield* appendActivity({
            kind: "turn.plan.updated",
            tone: "info",
            summary: "Tasks updated",
            payload: {
              plan: generated.steps.map((entry) => ({ step: entry.step, status: entry.status })),
              explanation: "Refreshed from the conversation.",
            },
            createdAt: completedAt,
          });
        }

        yield* appendActivity({
          kind: "task.completed",
          tone: "info",
          summary: "Tasks refreshed",
          payload: {
            taskId,
            status: "completed",
            summary:
              generated.steps.length > 0
                ? `Updated ${generated.steps.length} step${generated.steps.length === 1 ? "" : "s"}`
                : "No changes",
          },
          createdAt: completedAt,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("provider command reactor failed to refresh plan", {
              threadId,
              cause: Cause.pretty(cause),
            });
            yield* appendActivity({
              kind: "task.completed",
              tone: "error",
              summary: "Task refresh failed",
              payload: { taskId, status: "failed", summary: "Could not refresh the task list" },
              createdAt: yield* nowIso,
            }).pipe(Effect.ignoreCause({ log: true }));
          }),
        ),
      );
    });

    const processSessionStopRequested = Effect.fn("processSessionStopRequested")(function* (
      event: Extract<ProviderIntentEvent, { type: "thread.session-stop-requested" }>,
    ) {
      forceSendBursts.delete(String(event.payload.threadId));
      const thread = yield* resolveThread(event.payload.threadId);
      if (!thread) {
        return;
      }

      const now = event.payload.createdAt;
      // The session projector applies this request before the async reactor
      // handles it, so the read model already says `stopped` here. Presence of
      // a session—not its projected status—is the signal that the provider
      // process still needs the requested stop side effect.
      if (thread.session) {
        yield* stopProviderSession({ threadId: thread.id }).pipe(
          // A provider stop is best-effort from this reactor: the projection
          // has already made the session locally stopped. Never let a provider
          // that ignores cancellation pin this thread's control lane forever.
          Effect.timeout("5 seconds"),
          Effect.catchCause((cause) =>
            Effect.logWarning("provider session stop did not settle before the deadline", {
              threadId: thread.id,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }

      yield* setThreadSession({
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "stopped",
          providerName: thread.session?.providerName ?? null,
          ...(thread.session?.providerInstanceId !== undefined
            ? { providerInstanceId: thread.session.providerInstanceId }
            : {}),
          runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
    });

    const processThreadForked = (event: Extract<ProviderIntentEvent, { type: "thread.forked" }>) =>
      materializeThreadFork(event).pipe(Effect.ensuring(settlePendingFork(event.payload.threadId)));

    const materializeThreadFork = Effect.fn("materializeThreadFork")(function* (
      event: Extract<ProviderIntentEvent, { type: "thread.forked" }>,
    ) {
      if (!providerService.forkSessionBinding) {
        yield* Effect.logWarning("provider service does not support conversation forking", {
          threadId: event.payload.threadId,
          sourceThreadId: event.payload.sourceThreadId,
        });
        return;
      }
      const sourceThread = yield* resolveThread(event.payload.sourceThreadId);
      if (!sourceThread) {
        yield* Effect.logWarning("thread fork source is unavailable for provider session cloning", {
          threadId: event.payload.threadId,
          sourceThreadId: event.payload.sourceThreadId,
        });
        return;
      }
      if (sourceThread.modelSelection.instanceId !== event.payload.modelSelection.instanceId) {
        // Provider-native conversation ids are scoped to a configured provider
        // instance. A side chat that selects another provider must start fresh;
        // copying the source binding would make (for example) Claude try to
        // resume a Codex conversation id and can race the target turn startup.
        yield* Effect.logInfo("skipping provider session clone across provider instances", {
          threadId: event.payload.threadId,
          sourceThreadId: event.payload.sourceThreadId,
          sourceProviderInstanceId: sourceThread.modelSelection.instanceId,
          targetProviderInstanceId: event.payload.modelSelection.instanceId,
        });
        return;
      }
      const forkedSession = yield* providerService
        .forkSessionBinding({
          sourceThreadId: event.payload.sourceThreadId,
          targetThreadId: event.payload.threadId,
          runtimeMode: event.payload.runtimeMode,
        })
        .pipe(
          Effect.catchCause(
            Effect.fn("recordForkSessionFailure")(function* (cause) {
              const target = yield* resolveThread(event.payload.threadId);
              const session = target?.session;
              if (target && !session?.activeTurnId && (!session || session.status === "starting")) {
                const now = yield* nowIso;
                yield* setThreadSession({
                  threadId: target.id,
                  session: {
                    threadId: target.id,
                    status: "error",
                    providerName:
                      session?.providerName ?? sourceThread.session?.providerName ?? null,
                    providerInstanceId: event.payload.modelSelection.instanceId,
                    runtimeMode: event.payload.runtimeMode,
                    activeTurnId: null,
                    lastError: `Could not prepare the conversation fork. ${formatFailureDetail(cause)}`,
                    updatedAt: now,
                  },
                  ...(session
                    ? {
                        expectedSession: {
                          updatedAt: session.updatedAt,
                          activeTurnId: session.activeTurnId,
                        },
                      }
                    : {}),
                  createdAt: now,
                });
              }
              return yield* Effect.failCause(cause);
            }),
          ),
        );
      if (!forkedSession) {
        yield* Effect.logWarning("thread fork has no forkable persisted provider session", {
          threadId: event.payload.threadId,
          sourceThreadId: event.payload.sourceThreadId,
        });
        return;
      }
      if (forkedSession.providerInstanceId === undefined) {
        return yield* new ProviderAdapterRequestError({
          provider: providerErrorLabel(forkedSession.provider),
          method: "thread.fork",
          detail: `Forked provider session '${forkedSession.threadId}' is missing a provider instance id.`,
        });
      }
      // The fork only describes a thread that has not started yet. A turn that
      // got going first owns the session; writing the fork's idle state over it
      // settled that live turn as finished.
      const target = yield* resolveThread(event.payload.threadId);
      const current = target?.session;
      if (current && (current.activeTurnId !== null || current.status === "running")) {
        yield* Effect.logWarning("provider.fork.session-already-running", {
          threadId: event.payload.threadId,
          activeTurnId: current.activeTurnId,
        });
        return;
      }
      yield* setThreadSession({
        threadId: event.payload.threadId,
        session: {
          threadId: event.payload.threadId,
          status: mapProviderSessionStatusToOrchestrationStatus(forkedSession.status),
          providerName: forkedSession.provider,
          providerInstanceId: forkedSession.providerInstanceId,
          runtimeMode: forkedSession.runtimeMode,
          activeTurnId: null,
          lastError: forkedSession.lastError ?? null,
          updatedAt: forkedSession.updatedAt,
        },
        ...(current
          ? {
              expectedSession: { updatedAt: current.updatedAt, activeTurnId: current.activeTurnId },
            }
          : {}),
        createdAt: event.occurredAt,
      });
    });

    const pauseThreadForProviderAuthenticationFailure = Effect.fn(
      "pauseThreadForProviderAuthenticationFailure",
    )(function* (input: {
      readonly thread: OrchestrationThreadShell;
      readonly detail: string;
      readonly createdAt: string;
    }) {
      const providerInstanceId =
        input.thread.session?.providerInstanceId ?? input.thread.modelSelection.instanceId;
      // Stopped settles a running source turn as incomplete. The subsequent
      // error describes the pause without rewriting that turn to terminal error.
      yield* setThreadSession({
        threadId: input.thread.id,
        session: {
          ...(input.thread.session ?? {
            threadId: input.thread.id,
            providerName: null,
            providerInstanceId,
            runtimeMode: input.thread.runtimeMode,
          }),
          status: "stopped",
          activeTurnId: null,
          lastError: input.detail,
          updatedAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
      yield* stopProviderSession({ threadId: input.thread.id }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("provider auth pause found no live session to stop", {
            threadId: input.thread.id,
            cause: Cause.pretty(cause),
          }),
        ),
      );
      yield* setThreadSession({
        threadId: input.thread.id,
        session: {
          ...(input.thread.session ?? {
            threadId: input.thread.id,
            providerName: null,
            providerInstanceId,
            runtimeMode: input.thread.runtimeMode,
          }),
          status: "error",
          activeTurnId: null,
          lastError: input.detail,
          updatedAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
      // Replace any cached authenticated snapshot with a fresh health probe so
      // usage disappears immediately and the post-login transition is real.
      yield* providerRegistry.refreshInstance(providerInstanceId).pipe(Effect.asVoid);
    });

    const messageDeliveryRecorded = (
      thread: OrchestrationThread | undefined,
      messageId: MessageId,
    ): boolean =>
      thread?.activities.some((activity) => {
        if (activity.kind !== "message.delivered") return false;
        const payload = activity.payload;
        return (
          typeof payload === "object" &&
          payload !== null &&
          "messageId" in payload &&
          payload.messageId === messageId
        );
      }) ?? false;

    const waitForMessageDelivery = Effect.fn("waitForMessageDelivery")(function* (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly required: boolean;
    }) {
      if (!input.required) return;
      const deliveryIsDurable = Effect.gen(function* () {
        const thread = yield* resolveThread(input.threadId);
        if (!thread) return true;
        if (messageDeliveryRecorded(thread, input.messageId)) return true;
        // The snapshot holds only the newest 200 activities, so on a busy
        // thread the receipt can scroll out before a wake re-reads it, and this
        // wait never ended. Ask the activity projection itself.
        const sentAt = thread.messages.find((message) => message.id === input.messageId)?.createdAt;
        if (sentAt === undefined || !projectionSnapshotQuery.getThreadDeliveredMessageIds) {
          return false;
        }
        return yield* projectionSnapshotQuery
          .getThreadDeliveredMessageIds(input.threadId, sentAt)
          .pipe(
            Effect.map((delivered) => delivered.has(String(input.messageId))),
            Effect.orElseSucceed(() => false),
          );
      });
      while (true) {
        if (yield* deliveryIsDurable) return;
        const waiter = yield* Deferred.make<void>();
        const key = String(input.threadId);
        yield* Effect.sync(() => {
          const waiters = deliveryStateWaiters.get(key) ?? new Set<Deferred.Deferred<void>>();
          waiters.add(waiter);
          deliveryStateWaiters.set(key, waiters);
        });
        yield* Effect.gen(function* () {
          // Register before re-reading so an event can neither land between
          // the snapshot check and subscription nor strand this waiter.
          if (yield* deliveryIsDurable) return;
          yield* Deferred.await(waiter);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const waiters = deliveryStateWaiters.get(key);
              waiters?.delete(waiter);
              if (waiters?.size === 0) deliveryStateWaiters.delete(key);
            }),
          ),
        );
      }
    });

    /**
     * Dead-feed ceiling. Every projected message and activity bumps the thread
     * row's updatedAt, so a supervised turn whose shell fingerprint has not
     * moved at all in four minutes has a dead notification stream — providers
     * emit tool activity, deltas, and token counts far more often than that
     * while genuinely working.
     */
    const PROVIDER_SILENCE_RESTART_MS = options?.providerSilenceRestartMs ?? 240_000;
    // A turn that is actively running gets a much longer leash: a reasoning
    // model at high effort can think for many minutes while streaming nothing
    // at all — no deltas, no heartbeats — and killing that is executing a
    // healthy turn (observed live: a 12m33s turn died 4m01s after its last
    // tool event, mid-think, with zero assistant text to show for it). The
    // fast window continues to cover the state it was built for: a session
    // wedged in ready/idle with no active turn, which never thinks.
    const PROVIDER_MID_TURN_SILENCE_RESTART_MS =
      options?.providerMidTurnSilenceRestartMs ?? 900_000;

    const retryWorkAfter15Seconds = (reason: string) =>
      DateTime.now.pipe(
        Effect.map((now) => ({
          state: "sleeping" as const,
          nextAttemptAt: DateTime.formatIso(DateTime.add(now, { seconds: 15 })),
          reason,
        })),
      );

    /**
     * Failure-driven retry, as opposed to the uncapped progress-waits above.
     *
     * Deterministic failures — a broken build, a config that can never load —
     * fail identically on every attempt, and without a ceiling this loop
     * re-dispatched one dead turn every 15 seconds indefinitely, flapping the
     * session and stacking error activities the whole time. The obligation's
     * durable attempt counter survives restarts, so the cap holds across them.
     * Structured transient upstream failures take the separate unbounded path
     * below. Anything on this path still failing after that many round trips is
     * deterministic or unclassified and needs a human, not another retry.
     */
    const MAX_FAILURE_RETRY_ATTEMPTS = 8;
    /**
     * A failed turn whose history the provider will not take again gets a
     * fresh session on its retry instead of the same rejection. Deep Code's
     * `HTTP 413 … length limit exceeded` and Muse's `provider-private history
     * is incompatible with the active route` (both 2026-09-12) each burned
     * every retry the same way until this.
     */
    const historyRecoveriesByThread = new Map<string, Array<number>>();

    /**
     * Queued messages whose delivery goes to the thread's current selection
     * rather than the provider their persisted turn-start names, by thread,
     * each with whether the move was already announced in the transcript.
     *
     * "Send again" on a cancelled delivery puts a message here. Without this
     * the retry went back to the broken provider, and its second failure was
     * read as a failed manual switch and dropped the message.
     */
    const messagesFollowingThreadSelection = new Map<string, Map<string, boolean>>();
    const followThreadSelection = (
      threadId: ThreadId,
      messageId: MessageId,
      switchAnnounced: boolean,
    ) => {
      const threadKey = String(threadId);
      const following = messagesFollowingThreadSelection.get(threadKey) ?? new Map();
      following.set(String(messageId), switchAnnounced);
      messagesFollowingThreadSelection.set(threadKey, following);
    };
    /** Undefined when the message keeps its turn-start selection. */
    const deliveryFollowsThreadSelection = (threadId: ThreadId, messageId: MessageId) =>
      messagesFollowingThreadSelection.get(String(threadId))?.get(String(messageId));

    /**
     * Returns an outcome only when the history has been rejected too often in
     * the current window; otherwise it compacts or resets the history (see
     * `ProviderService.discardSessionHistory`), appends the matching notice,
     * and returns undefined so the caller schedules the ordinary retry.
     */
    const discardHistoryIfUnusable = Effect.fn("discardHistoryIfUnusable")(function* (
      input: { readonly threadId: ThreadId; readonly obligation: ThreadWorkObligation },
      detail: string,
    ) {
      if (!isHistoryUnusableFailure(detail)) return undefined;
      const sourceMessageId = activeTurnMessageIdFromSourceTurnId(input.obligation.sourceTurnId);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const key = String(input.threadId);
      for (const [entryKey, timestamps] of historyRecoveriesByThread) {
        const active = timestamps.filter((at) => nowMs - at < HISTORY_RECOVERY_WINDOW_MS);
        if (active.length === 0) {
          historyRecoveriesByThread.delete(entryKey);
        } else if (active.length !== timestamps.length) {
          historyRecoveriesByThread.set(entryKey, active);
        }
      }
      const recent = historyRecoveriesByThread.get(key) ?? [];
      const thread = yield* resolveThread(input.threadId);
      const oversized = thread
        ? describeOversizedToolResult(activitiesSinceHistoryRecovery(thread.activities))
        : undefined;
      const reason = oversized
        ? `${detail} The last tool result before the failure was ${oversized}, which is larger than the model's context window on its own.`
        : detail;
      // The feed rows are the durable count (they survive a restart of this
      // process); the in-memory list covers rows the bounded snapshot dropped.
      const recoveriesInFeed = (thread?.activities ?? []).filter((activity) => {
        if (
          activity.kind !== PROVIDER_HISTORY_RESET_ACTIVITY_KIND &&
          activity.kind !== PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND
        ) {
          return false;
        }
        const at = Date.parse(activity.createdAt);
        return Number.isFinite(at) && Math.abs(nowMs - at) < HISTORY_RECOVERY_WINDOW_MS;
      }).length;
      const recoveriesInWindow = Math.max(recent.length, recoveriesInFeed);
      if (recoveriesInWindow >= MAX_HISTORY_RECOVERIES_PER_WINDOW) {
        const minutes = Math.round(HISTORY_RECOVERY_WINDOW_MS / 60_000);
        const gaveUp: ThreadWorkExecutionOutcome = {
          state: "cancelled" as const,
          reason: `Gave up after ${recoveriesInWindow} context recoveries in ${minutes} minutes: the provider rejected the conversation again each time. ${reason}${oversized ? " Shrink that input (read it in slices, or downscale the image) before resuming." : ""}`,
        };
        return gaveUp;
      }
      if (thread && freshSessionOverflowed(thread)) {
        yield* Effect.logWarning("provider.history-unusable.fresh-session-overflow", {
          threadId: input.threadId,
          detail,
        });
        const futile: ThreadWorkExecutionOutcome = {
          state: "cancelled" as const,
          reason: FRESH_SESSION_OVERFLOW_REASON,
        };
        return futile;
      }
      const outcome = yield* providerService
        .discardSessionHistory({ threadId: input.threadId, sourceMessageId, reason })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider.history-unusable.discard-failed", {
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false as const)),
          ),
        );
      yield* Effect.logWarning("provider.history-unusable", {
        threadId: input.threadId,
        detail,
        outcome,
        sourceMessageId,
      });
      if (outcome === false) return undefined;
      recent.push(nowMs);
      historyRecoveriesByThread.set(key, recent);
      // Ingestion hides the provider's raw "Prompt too long" card because this
      // recovery owns the failure; this row is what the user sees instead.
      const createdAt = yield* nowIso;
      const { commandId, eventId } = yield* Effect.all({
        commandId: serverCommandId("provider-history-recovery-activity"),
        eventId: serverEventId(),
      });
      yield* orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: eventId,
            tone: "info",
            kind:
              outcome === "compacted"
                ? PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND
                : PROVIDER_HISTORY_RESET_ACTIVITY_KIND,
            summary:
              outcome === "compacted"
                ? PROVIDER_HISTORY_COMPACTED_SUMMARY
                : PROVIDER_HISTORY_RESET_SUMMARY,
            payload: {
              detail: reason,
              sourceMessageId,
              recoveriesInWindow: recoveriesInWindow + 1,
            },
            turnId: null,
            createdAt,
          },
          createdAt,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider.history-unusable.notice-failed", {
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      return undefined;
    });

    const retryFailureWork = (
      reason: string,
      attempt: number,
    ): Effect.Effect<ThreadWorkExecutionOutcome> =>
      isTerminalProviderRefusal(reason)
        ? Effect.succeed({ state: "cancelled" as const, reason })
        : attempt >= MAX_FAILURE_RETRY_ATTEMPTS
          ? Effect.succeed({
              state: "cancelled" as const,
              reason: `Gave up after ${attempt} failed attempts: ${reason}`,
            })
          : retryWorkAfter15Seconds(reason);

    /**
     * A structured transient upstream failure (5xx, socket error, or the
     * provider's own `isRetryable`) is retried silently with exponential
     * backoff for a couple of minutes. After that the thread pauses and the
     * person chooses: resume, another model, or another account.
     */
    const retryTransientUpstreamWork = (
      input: { readonly threadId: ThreadId },
      reason: string,
      attempt: number,
    ): Effect.Effect<ThreadWorkExecutionOutcome> =>
      Effect.gen(function* () {
        if (!shouldRetryTransientUpstream(attempt)) {
          return {
            state: "cancelled" as const,
            reason: `Gave up after ${attempt} failed attempts: ${reason}`,
          };
        }
        const now = yield* DateTime.now;
        return {
          state: "sleeping" as const,
          nextAttemptAt: DateTime.formatIso(
            DateTime.add(now, { milliseconds: transientUpstreamRetryDelayMs(attempt) }),
          ),
          reason,
          retainedRuntimePhase: "provider-retrying" as const,
        };
      });

    const syntheticDispatchAdmission = (
      obligation: ThreadWorkObligation,
      sourceMessageId?: MessageId,
    ) =>
      Effect.gen(function* () {
        const admitted = yield* threadWorkObligations.tryAdmitSyntheticDispatch({
          obligationId: obligation.obligationId,
          expectedAttempt: obligation.attempt,
          ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
          updatedAt: yield* nowIso,
        });
        return admitted;
      }).pipe(
        Effect.mapError(
          (error) =>
            new ProviderAdapterRequestError({
              provider: "t3",
              method: "thread-work/synthetic-dispatch-admission",
              detail: "Could not persist the synthetic provider-dispatch admission marker.",
              failureKind: "retryable-upstream",
              cause: error,
            }),
        ),
        Effect.flatMap((admitted) =>
          admitted
            ? Effect.void
            : Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "t3",
                  method: SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
                  detail: "A later real user turn superseded this synthetic dispatch.",
                }),
              ),
        ),
      );

    const recoverThreadWorkFailure = (
      threadId: ThreadId,
      cause: Cause.Cause<unknown>,
      attempt: number,
    ): Effect.Effect<ThreadWorkExecutionOutcome, never> => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const detail = formatFailureDetail(cause);
      if (isSyntheticDispatchSuperseded(cause)) {
        return Effect.succeed({
          state: "cancelled" as const,
          reason: "a later user turn won before native synthetic dispatch",
        });
      }
      if (isProviderAuthenticationFailure(detail)) {
        return Effect.succeed({ state: "blocked-authentication" as const, reason: detail });
      }
      // The provider has tripped its own breaker and says retrying cannot work
      // until a human intervenes. Re-attempting it every 15s just republished
      // "Provider turn start failed" under a permanent "Auto-resuming thread…",
      // with nothing for the user to cancel. Retire the obligation instead: the
      // error stays visible and the next real message starts a turn normally.
      if (isTerminalProviderRefusal(detail)) {
        return Effect.succeed({ state: "cancelled" as const, reason: detail });
      }
      if (isLocalProviderResumeTimeout(cause) || isProviderContextRecoveryRequired(cause)) {
        return retryFailureWork(
          `Provider context recovery is ready for a bounded retry: ${detail}`,
          attempt,
        );
      }
      // The adapter has already closed and reaped this local provider process.
      // Retrying here would only start another worker and wait out the same
      // control-plane timeout again. The failed message remains visible and a
      // deliberate user retry starts a clean session after they have had a
      // chance to resolve host pressure or inspect diagnostics.
      if (isLocalProviderControlPlaneTimeout(cause)) {
        return Effect.succeed({
          state: "cancelled" as const,
          reason: `Provider startup timed out and its worker was stopped: ${detail}`,
        });
      }
      return isRetryableUpstreamFailure(cause)
        ? retryTransientUpstreamWork({ threadId }, detail, attempt)
        : retryFailureWork(detail, attempt);
    };

    const getPersistedTurnStartContext = (
      threadId: ThreadId,
      messageId: MessageId,
      targetTurnId?: TurnId,
    ) =>
      projectionSnapshotQuery.getThreadTurnStartContext === undefined
        ? Effect.succeed(Option.none<ProjectionPersistedTurnStartContext>())
        : projectionSnapshotQuery.getThreadTurnStartContext(threadId, messageId, targetTurnId);

    const getPersistedProviderTurnForMessage = (threadId: ThreadId, messageId: MessageId) =>
      projectionSnapshotQuery.getThreadProviderTurnForMessage === undefined
        ? Effect.succeed(Option.none())
        : projectionSnapshotQuery.getThreadProviderTurnForMessage(threadId, messageId);

    const getPersistedProviderTurnById = (threadId: ThreadId, turnId: TurnId) =>
      projectionSnapshotQuery.getThreadProviderTurnById === undefined
        ? Effect.succeed(Option.none())
        : projectionSnapshotQuery.getThreadProviderTurnById(threadId, turnId);

    /** Whether the live provider session is running exactly this turn now. */
    const liveProviderRunsTurn = (threadId: ThreadId, turnId: TurnId) =>
      providerService.listSessions().pipe(
        Effect.map((sessions) => {
          const live = sessions.find((session) => session.threadId === threadId);
          return live?.status === "running" && live.activeTurnId === turnId;
        }),
        Effect.orElseSucceed(() => false),
      );

    const waitForProviderTurnTerminal = Effect.fn("waitForProviderTurnTerminal")(function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly attempt: number;
      /**
       * Require the turn to have produced output before accepting it as done.
       * Set for resumes: an upstream request that times out ends the turn
       * "successfully" with nothing in it, and accepting that retires the
       * obligation for a resume that never happened.
       */
      readonly requireTurnOutput?: boolean;
      /**
       * The turn this attempt itself sent, if any. A stopped/interrupted
       * session row with no active turn may predate it (see the session check
       * below). Leave unset when waiting behind a turn that was already
       * running: a provider can keep listing a turn it has ended.
       */
      readonly sentTurnId?: TurnId | undefined;
      readonly obligation: ThreadWorkObligation;
    }) {
      let lastShellFingerprint = "";
      let lastShellChangeAtMs = Number.NaN;
      // Whether this wait has handed its provider slot back while a person
      // answers. Released on every exit below, so a turn that ends while the
      // prompt is still up cannot leak the parked state.
      let admissionParked = false;
      while (true) {
        const shell = yield* projectionSnapshotQuery
          .getThreadShellById(input.threadId)
          .pipe(Effect.map(Option.getOrUndefined));
        if (!shell) {
          return { state: "cancelled" as const, reason: "thread disappeared" };
        }

        const latestTurn = shell.latestTurn;
        // A successor turn can start before the obligation supervising the
        // original observes its completion. Once that happens
        // `shell.latestTurn` points at the successor forever. Read the exact
        // awaited row only on that uncommon mismatch path; the normal 100ms
        // poll remains a single lightweight shell query.
        const awaitedTurn =
          latestTurn?.turnId === input.turnId
            ? latestTurn
            : yield* getPersistedProviderTurnById(input.threadId, input.turnId).pipe(
                Effect.map(Option.getOrUndefined),
              );
        if (awaitedTurn !== undefined) {
          if (awaitedTurn.state === "completed") {
            if (input.requireTurnOutput === true) {
              // Runs once, when the turn settles — not on every 100ms poll.
              const settledThread = yield* resolveThread(input.threadId);
              if (settledThread && !providerTurnProducedOutput(settledThread, input.turnId)) {
                return yield* retryFailureWork(
                  "resume turn completed without producing any output",
                  input.attempt,
                );
              }
            }
            return { state: "completed" as const };
          }
          if (awaitedTurn.state === "interrupted") {
            return { state: "cancelled" as const, reason: "turn was interrupted" };
          }
          if (awaitedTurn.state === "incomplete" || awaitedTurn.state === "error") {
            // A mismatched latest turn belongs to a successor session. Do not
            // attribute that successor's error text to the turn being awaited.
            const detail =
              latestTurn?.turnId === input.turnId
                ? (shell.session?.lastError ?? `provider turn became ${awaitedTurn.state}`)
                : `provider turn became ${awaitedTurn.state}`;
            if (isProviderAuthenticationFailure(detail)) {
              return { state: "blocked-authentication" as const, reason: detail };
            }
            if (
              latestTurn?.turnId === input.turnId &&
              shell.session?.failureKind === "retryable-upstream"
            ) {
              return yield* retryTransientUpstreamWork(input, detail, input.attempt);
            }
            const historyOutcome = yield* discardHistoryIfUnusable(input, detail);
            const supervisedOutcome =
              historyOutcome ?? (yield* retryFailureWork(detail, input.attempt));
            if (
              supervisedOutcome.state === "cancelled" &&
              latestTurn?.turnId === input.turnId &&
              shell.session?.lastError == null
            ) {
              // Ingestion withholds the session error while deferred recovery
              // is live. When these retries give up, land the thread in a
              // failed session instead of idling on a stale running row.
              // Sessions that already carry an error keep it: this only
              // backstops the suppressed write, and never overwrites the
              // richer adapter text with the generic supervision detail.
              const failedAt = yield* nowIso;
              yield* setThreadSessionErrorOnTurnStartFailure({
                threadId: input.threadId,
                detail: `Provider turn failed repeatedly and automatic recovery gave up: ${detail}`,
                failureKind: null,
                createdAt: failedAt,
              }).pipe(
                Effect.catchCause((recoveryCause) =>
                  Effect.logWarning(
                    "provider command reactor failed to record supervised turn give-up",
                    {
                      threadId: input.threadId,
                      cause: Cause.pretty(recoveryCause),
                    },
                  ),
                ),
              );
            }
            return supervisedOutcome;
          }
        }

        if (shell.session?.failureKind === "retryable-upstream") {
          return yield* retryTransientUpstreamWork(
            input,
            shell.session.lastError ?? "retryable upstream provider failure",
            input.attempt,
          );
        }

        if (shell.session?.status === "error") {
          const detail = shell.session.lastError ?? "provider turn failed";
          if (isProviderAuthenticationFailure(detail)) {
            return { state: "blocked-authentication" as const, reason: detail };
          }
          const historyOutcome = yield* discardHistoryIfUnusable(input, detail);
          if (historyOutcome !== undefined) return historyOutcome;
          return yield* retryFailureWork(detail, input.attempt);
        }
        if (
          shell.session?.activeTurnId === null &&
          (shell.session.status === "stopped" || shell.session.status === "interrupted") &&
          // The row can still describe the turn stopped just before this one
          // was sent: "Stop and send now" interrupts, then starts the queued
          // message, and the new turn's start is projected a moment later.
          // Settling here cancelled a turn the provider was running, and the
          // cancellation dropped the pending row ingestion needed to accept
          // that turn's start, so the chat sat "interrupted" while the agent
          // kept working. Ask the provider: a real Stop closes or idles it.
          !(
            input.sentTurnId !== undefined &&
            (yield* liveProviderRunsTurn(input.threadId, input.sentTurnId))
          )
        ) {
          return {
            state: "cancelled" as const,
            reason: `provider session ${shell.session.status}`,
          };
        }

        // Watchdog: a provider that stops emitting entirely mid-turn (dropped
        // notification stream, wedged emitter) leaves this loop waiting forever
        // while the claim heartbeat keeps the thread locked. Every projected
        // message and activity bumps the shell's timestamps, so a frozen shell
        // fingerprint on a "running" session is a dead feed, not a thinking
        // model — restart the session and let resume reconcile from the
        // provider's own record. (An earlier version watched the directory's
        // lastSeenAt, which does NOT move during streaming, and executed
        // healthy four-minute turns.)
        const shellFingerprint = [
          shell.updatedAt,
          shell.session?.updatedAt ?? "",
          shell.session?.status ?? "",
          shell.session?.activeTurnId ?? "",
          latestTurn?.state ?? "",
        ].join("|");
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        // A question on the screen is not a dead feed. While a turn waits on
        // a person, the provider emits nothing by design: Claude's
        // `canUseTool` promise is parked inside the SDK, so no messages, no
        // heartbeats, and a frozen shell. The watchdog read that as death and
        // stopped the session out from under the prompt — which threw away
        // the in-memory callback, so the answer came back "Stale pending
        // user-input request", the card vanished mid-read, and the resumed
        // turn eventually died as "Request timed out".
        //
        // Parking also hands the concurrency slot back: the obligation stays
        // `executing` for however long the person takes (the durable
        // waiting-user-input state needs a callback the Claude adapter cannot
        // rebuild), and holding the per-provider budget that whole time
        // starved every other thread on that provider.
        const awaitingHuman = shell.hasPendingUserInput || shell.hasPendingApprovals;
        if (awaitingHuman !== admissionParked) {
          admissionParked = awaitingHuman;
          yield* threadWorkScheduler.setAdmissionParked({
            threadId: input.threadId,
            parked: awaitingHuman,
          });
        }
        if (awaitingHuman) {
          // Keep the silence clock from accruing across the wait, so an
          // answer at minute 30 does not land on an already-doomed turn.
          lastShellChangeAtMs = nowMs;
          yield* Effect.sleep(Duration.millis(100));
          continue;
        }
        const midTurn =
          shell.session?.status === "running" && shell.session.activeTurnId === input.turnId;
        const silenceRestartMs = midTurn
          ? PROVIDER_MID_TURN_SILENCE_RESTART_MS
          : PROVIDER_SILENCE_RESTART_MS;
        if (shellFingerprint !== lastShellFingerprint || !Number.isFinite(lastShellChangeAtMs)) {
          lastShellFingerprint = shellFingerprint;
          lastShellChangeAtMs = nowMs;
        } else if (nowMs - lastShellChangeAtMs > silenceRestartMs) {
          // Deliberately NOT gated on a "running" session. A session that settles
          // to "ready"/"idle" with no active turn, while this turn never reached
          // a terminal latestTurn, matches none of the exits above: not an error,
          // not stopped/interrupted. Gating the watchdog on "running" left that
          // state spinning here at 10Hz forever while the claim heartbeat renewed
          // the lease, and — because the scheduler admits one active obligation
          // per thread — every later send on the thread starved in "pending" with
          // no error anywhere. Every terminal status already returns earlier, so
          // anything still here is non-terminal and a frozen fingerprint means a
          // dead feed regardless of which non-terminal status it froze in.
          //
          // A frozen SHELL is not a dead FEED, though: a long-running tool call
          // emits only 30-second provider heartbeats, none of which touch the
          // projected shell. Killing the session on shell silence alone
          // executed an 11-minute APK build mid-flight ("Session stopped",
          // command failed, turn interrupted). Consult the in-memory runtime
          // liveness the scheduler keeps from ingestion's observations, and
          // only declare death when the provider itself has also gone quiet.
          const livenessAt = yield* threadWorkScheduler
            .runtimeLivenessAt(input.threadId)
            .pipe(Effect.map(Option.getOrUndefined));
          if (livenessAt !== undefined && nowMs - livenessAt <= silenceRestartMs) {
            lastShellChangeAtMs = livenessAt;
          } else {
            const silentForMs = nowMs - lastShellChangeAtMs;
            yield* Effect.logWarning("thread-work.turn-wait.provider-silent", {
              threadId: input.threadId,
              turnId: input.turnId,
              silentForMs,
              lastRuntimeEventAgoMs: livenessAt === undefined ? null : nowMs - livenessAt,
            });
            yield* appendProviderSilenceRestartNotice({
              threadId: input.threadId,
              turnId: input.turnId,
              silentForMs,
            });
            yield* stopProviderSession({ threadId: input.threadId }).pipe(Effect.ignore);
            return yield* retryWorkAfter15Seconds(
              "provider went silent mid-turn; restarting the session",
            );
          }
        }

        yield* Effect.sleep(Duration.millis(100));
      }
    });

    /**
     * Silent-retry budget for failures that recover on a fresh attempt without
     * moving providers. A DeepCode turn that still overflows after shrinking
     * twice, or a Muse host that stalls twice in a row, is deterministic —
     * record it and stop instead of looping all day.
     */
    const DEFERRED_RETRY_MAX_ATTEMPTS = 2;

    /** Puts the silence restart in the thread instead of only the server log. */
    const appendProviderSilenceRestartNotice = Effect.fn("appendProviderSilenceRestartNotice")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly turnId: TurnId | undefined;
        readonly silentForMs: number;
      }) {
        const createdAt = yield* nowIso;
        const { commandId, eventId } = yield* Effect.all({
          commandId: serverCommandId("provider-silence-restart-activity"),
          eventId: serverEventId(),
        });
        yield* orchestrationEngine
          .dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: eventId,
              tone: "info",
              kind: PROVIDER_SILENCE_RESTART_ACTIVITY_KIND,
              summary: providerSilenceRestartSummary(input.silentForMs),
              payload: { silentForMs: input.silentForMs },
              turnId: input.turnId ?? null,
              createdAt,
            },
            createdAt,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("provider.silence-restart.notice-failed", {
                threadId: input.threadId,
                cause,
              }),
            ),
          );
      },
    );

    const recordActiveTurnFailure = Effect.fn("recordActiveTurnFailure")(function* (input: {
      readonly threadId: ThreadId;
      /** The user message whose delivery failed, for clients to relabel it. */
      readonly messageId?: MessageId;
      /** True when this failure ended the delivery rather than scheduling a retry. */
      readonly deliveryCancelled?: boolean;
      readonly detail: string;
      readonly failureKind: "local-control-timeout" | "retryable-upstream" | null;
      readonly createdAt: string;
      readonly originalDetail?: string;
    }) {
      yield* setThreadSessionErrorOnTurnStartFailure({
        threadId: input.threadId,
        detail: input.detail,
        failureKind: input.failureKind,
        createdAt: input.createdAt,
      }).pipe(
        Effect.flatMap(() =>
          appendProviderFailureActivity({
            threadId: input.threadId,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start failed",
            detail: input.detail,
            turnId: null,
            createdAt: input.createdAt,
            ...(input.messageId === undefined
              ? {}
              : {
                  delivery: {
                    messageId: input.messageId,
                    cancelled: input.deliveryCancelled === true,
                  },
                }),
          }),
        ),
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to record durable turn failure", {
            threadId: input.threadId,
            cause: Cause.pretty(recoveryCause),
            originalDetail: input.originalDetail ?? input.detail,
          }),
        ),
      );
    });

    const recoverActiveTurnFailure = (input: {
      readonly context: TurnStartRequestedPayload;
      readonly cause: Cause.Cause<unknown>;
      readonly attempt: number;
    }): Effect.Effect<ThreadWorkExecutionOutcome, never> =>
      Effect.gen(function* () {
        if (Cause.hasInterruptsOnly(input.cause)) return yield* Effect.interrupt;
        if (isSyntheticDispatchSuperseded(input.cause)) {
          return {
            state: "cancelled" as const,
            reason: "a later user turn won before native synthetic dispatch",
          };
        }
        const detail = formatFailureDetail(input.cause);
        if (
          isLocalProviderResumeTimeout(input.cause) ||
          isProviderContextRecoveryRequired(input.cause)
        ) {
          return yield* retryFailureWork(
            `Provider context recovery is ready for a bounded retry: ${detail}`,
            input.attempt,
          );
        }
        const thread = yield* resolveThread(input.context.threadId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        // A message sent again goes on the thread's selection, not the one its
        // turn-start recorded.
        const followsThread =
          deliveryFollowsThreadSelection(input.context.threadId, input.context.messageId) !==
          undefined;
        const requestedInstanceId = followsThread
          ? thread?.modelSelection.instanceId
          : input.context.modelSelection?.instanceId;
        // The accepted provider selection is persisted only after sendTurn
        // succeeds. Until then, a different instance in the turn-start context
        // is an attempted handoff. Retrying a rejected handoff cannot repair
        // validation, credentials, or a failed target process; it only leaves
        // the original user's message permanently queued and stacks identical
        // failure activities. A switch failure is therefore terminal after its
        // first durable error, while ordinary same-provider recovery keeps its
        // existing retry policy.
        const manualProviderSwitchFailed =
          requestedInstanceId !== undefined &&
          thread !== undefined &&
          requestedInstanceId !== thread.modelSelection.instanceId;
        if (isRetryableUpstreamFailure(input.cause) && !manualProviderSwitchFailed) {
          return yield* retryTransientUpstreamWork(
            { threadId: input.context.threadId },
            detail,
            input.attempt,
          );
        }
        // A failure a fresh attempt repairs stays silent while the attempts
        // last, and pauses the thread exactly once when they run out.
        const attemptedInstanceId = requestedInstanceId ?? thread?.modelSelection.instanceId;
        if (!manualProviderSwitchFailed && attemptedInstanceId !== undefined) {
          const attempted = (yield* providerRegistry.getProviders).find(
            (provider) => provider.instanceId === attemptedInstanceId,
          );
          const deferred =
            attempted === undefined
              ? null
              : classifyDeferredRecoveryFailure({ driver: attempted.driver, message: detail });
          if (deferred !== null) {
            if (input.attempt < DEFERRED_RETRY_MAX_ATTEMPTS) {
              return yield* retryFailureWork(detail, input.attempt);
            }
            yield* recordActiveTurnFailure({
              threadId: input.context.threadId,
              messageId: input.context.messageId,
              deliveryCancelled: true,
              detail,
              failureKind: null,
              createdAt: yield* nowIso,
              originalDetail: Cause.pretty(input.cause),
            });
            return { state: "cancelled" as const, reason: detail };
          }
        }
        const outcome: ThreadWorkExecutionOutcome = manualProviderSwitchFailed
          ? { state: "cancelled", reason: `Provider switch failed: ${detail}` }
          : isProviderRequestValidationFailure(input.cause) ||
              findProviderAdapterRequestError(input.cause)?.method === "model.policy"
            ? { state: "cancelled", reason: `Provider rejected the request as invalid: ${detail}` }
            : yield* recoverThreadWorkFailure(input.context.threadId, input.cause, input.attempt);
        const failedAt = yield* nowIso;
        yield* recordActiveTurnFailure({
          threadId: input.context.threadId,
          messageId: input.context.messageId,
          deliveryCancelled: outcome.state === "cancelled",
          detail,
          failureKind: isLocalProviderControlPlaneTimeout(input.cause)
            ? "local-control-timeout"
            : isRetryableUpstreamFailure(input.cause)
              ? "retryable-upstream"
              : null,
          createdAt: failedAt,
          originalDetail: Cause.pretty(input.cause),
        });
        return outcome;
      });

    const executeActiveTurnRecovery = (
      obligation: ThreadWorkObligation,
      admissionSourceMessageId?: MessageId,
    ): Effect.Effect<ThreadWorkExecutionOutcome, never> =>
      Effect.gen(function* () {
        yield* Effect.logDebug("thread-work.active-turn.begin", {
          obligationId: obligation.obligationId,
          threadId: obligation.threadId,
          attempt: obligation.attempt,
        });
        const messageId = activeTurnMessageIdFromSourceTurnId(obligation.sourceTurnId);
        if (messageId === null) {
          return { state: "cancelled" as const, reason: "invalid turn-start work identity" };
        }
        if (pendingForks.has(String(obligation.threadId))) {
          // Hand the claim back rather than hold it: settling the fork re-arms
          // it, and the next claim starts from the copied context.
          const held = forkHeldDeliveries.get(String(obligation.threadId)) ?? new Set<string>();
          held.add(obligation.obligationId);
          forkHeldDeliveries.set(String(obligation.threadId), held);
          return {
            state: "sleeping" as const,
            nextAttemptAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 1 })),
            reason: PENDING_FORK_DELIVERY_REASON,
          };
        }
        const recoveryMessageId = MessageId.make(
          `active-turn-recovery-delivery:${obligation.threadId}:${messageId}`,
        );

        const [thread, context, recoveryTurn] = yield* Effect.all([
          resolveThread(obligation.threadId),
          getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
          getPersistedProviderTurnForMessage(obligation.threadId, recoveryMessageId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
        ]);
        if (!thread) {
          return { state: "cancelled" as const, reason: "turn-start context disappeared" };
        }
        if (!context || context.payload.messageId !== messageId) {
          // The boot backfill creates a startup-resume obligation from the
          // settled turn alone; its synthetic message and turn-start land a
          // moment later, when the resume coordinator dispatches them. Claiming
          // inside that window used to cancel the obligation outright — and the
          // projector then swallowed the incoming turn-start as a duplicate of
          // the row we had just killed (it only checks that a row exists, not
          // that it is still live). Both sides deferred to each other, the
          // resume never ran, and the thread sat dead until someone typed.
          // Retry instead; the attempt cap still terminates a context that
          // genuinely vanished.
          return yield* retryFailureWork(
            "turn-start context has not been projected yet",
            obligation.attempt,
          );
        }
        if (thread.settledOverride === "settled") {
          return { state: "cancelled" as const, reason: "thread was settled" };
        }
        const storageCleanup = isProjectStorageCleanupMessageId(messageId);
        if (storageCleanup) {
          if (thread.archivedAt !== null) {
            return { state: "cancelled" as const, reason: "thread was archived" };
          }
          const eligibility = yield* projectStorageCleanupEligibility(thread.id);
          if (eligibility === "ineligible") {
            return {
              state: "cancelled" as const,
              reason: "thread is no longer eligible for project storage cleanup",
            };
          }
          if (eligibility === "deferred") {
            return yield* retryWorkAfter15Seconds(
              "waiting until the chat is available for cleanup",
            );
          }
        }
        // No AGENT_STOP gate here, deliberately. Signing off ends the agent's
        // own loop; it does not un-send a message that is already queued. This
        // handler only ever DELIVERS a message that exists in the thread, so
        // cancelling here loses it outright — it stays "queued" in the UI and
        // never runs. Two ways that bit, both seen in production 2026-08-29:
        // a message typed while the agent was wrapping up (thread 66e462cc,
        // typed 00:08:34, that same turn signed off 00:08:36), and every
        // blocker-resolution notice, since a blocker leaves the thread signed
        // off by construction (thread ce4c14c6, queued 20:58:57, cancelled
        // 273ms later, never resumed). The sign-off gate belongs where a
        // resume is MINTED — executeStartupResume and executeAgentContinuation
        // both still refuse to invent one — not where queued work is handed
        // over.
        const sourceMessage = thread.messages.find((message) => message.id === messageId);
        const recoveryVerdict = classifyTurnStartRecovery({
          sourceMessage,
          messageId,
          hasLaterRealUserTurn: context.hasLaterRealUserTurn,
        });
        if (recoveryVerdict === "superseded") {
          return { state: "cancelled" as const, reason: "turn-start was superseded" };
        }
        // `sourceMessage === undefined` is exactly the `awaiting-projection`
        // case; it is repeated here only so the compiler can narrow below.
        if (recoveryVerdict === "awaiting-projection" || sourceMessage === undefined) {
          return yield* retryFailureWork(
            "source message has not been projected yet",
            obligation.attempt,
          );
        }

        const cleanupSourceTurnId = browserTabCleanupSourceTurnId({
          threadId: String(obligation.threadId),
          messageId: String(messageId),
        });
        if (
          cleanupSourceTurnId !== null &&
          thread.messages.some(
            (message) =>
              message.role === "assistant" &&
              !message.streaming &&
              String(message.turnId) === String(cleanupSourceTurnId) &&
              emittedAgentStop(message.text),
          )
        ) {
          // Ingestion normally prevents this synthetic turn from being
          // planned. This is the durable recovery backstop for a cleanup row
          // that was already persisted before the streamed stop won its race:
          // cancel housekeeping only, never a real queued user delivery.
          return {
            state: "cancelled" as const,
            reason: "browser cleanup source turn signed off with Agent stop",
          };
        }

        const provider = (yield* providerRegistry.getProviders).find(
          (candidate) => candidate.instanceId === obligation.providerInstanceId,
        );
        if (provider?.auth.status === "unauthenticated") {
          return {
            state: "blocked-authentication" as const,
            reason: "provider authentication required",
          };
        }

        const sessionsBeforeSend = yield* providerService.listSessions();
        const sessionBeforeSend = sessionsBeforeSend.find(
          (session) => session.threadId === obligation.threadId,
        );
        const runningBeforeSend =
          sessionBeforeSend?.status === "running" ? sessionBeforeSend : undefined;
        if (storageCleanup && runningBeforeSend) {
          return yield* retryWorkAfter15Seconds(ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON);
        }
        // A queued message's turn slot is bound to whichever turn the session
        // runs next, and a provider can start a turn on its own: Claude does
        // when background work it launched finishes. On 2026-11-13 (Windows,
        // thread 3a0a1937) such a turn began in the same millisecond the
        // previous one ended and took the slot of a message queued six minutes
        // earlier. This handler then read "my own turn is already live",
        // supervised that turn for nineteen minutes and retired the delivery
        // as completed; the message never reached Claude, and Send now later
        // found no live row to send. Trust the bound turn only once the
        // message is known to have been sent.
        const boundTurnIsAnotherTurn =
          context.providerTurnId !== null && (yield* heldMessageNeverSent({ thread, messageId }));
        if (boundTurnIsAnotherTurn) {
          yield* Effect.logWarning("thread-work.active-turn.held-slot-bound-to-other-turn", {
            obligationId: obligation.obligationId,
            threadId: obligation.threadId,
            messageId,
            boundTurnId: context.providerTurnId,
          });
        }
        const boundProviderTurnId = boundTurnIsAnotherTurn ? null : context.providerTurnId;
        const sourceTurnAlreadyStarted = boundProviderTurnId !== null;
        const heldDelivery = !sourceTurnAlreadyStarted && isHeldMessageId(messageId);
        const interruption =
          heldDelivery && !storageCleanup && sessionBeforeSend !== undefined
            ? yield* userSendInterruption(
                thread,
                sessionBeforeSend,
                runningBeforeSend?.activeTurnId,
                hasBackgroundHeldSelection(messageId) ? context.payload.modelSelection : undefined,
                sourceMessage.text,
              )
            : undefined;
        if (
          (interruption?.replacesSession || interruption?.providerCannotLiveSteer) &&
          !forceSendBursts.get(String(thread.id))?.messageIds.has(String(messageId)) &&
          (yield* backgroundTaskInFlight(thread)) !== null
        ) {
          return yield* retryWorkAfter15Seconds(waitingForBackgroundWorkReason);
        }
        if (interruption?.replacesSession && runningBeforeSend?.activeTurnId !== undefined) {
          yield* replaceProviderTurn(
            thread,
            runningBeforeSend,
            interruption.currentProviderInstanceId,
            runningBeforeSend.activeTurnId,
            messageId,
          );
          return yield* retryWorkAfter15Seconds("waiting for the previous provider turn to stop");
        }
        // Resumes are the case where an empty provider turn is indistinguishable
        // from success: nobody is watching the screen to notice that "resumed"
        // produced no words. A real user send does not need this — the person
        // who typed it can see that nothing came back and press enter again.
        const isResumeWork = obligation.kind === "startup-resume" || sourceTurnAlreadyStarted;
        if (runningBeforeSend?.activeTurnId !== undefined) {
          // Waiting to terminal is only a valid *outcome* for this obligation
          // when the running turn is our own message's turn (recovery found it
          // already live). For a queued delivery blocked behind someone else's
          // turn, adopting that turn's completion used to mark the delivery
          // "completed" without ever sending the message — a silent drop. Park
          // it as an uncapped progress-wait instead; normally the claim guard
          // keeps queued deliveries unclaimed while a supervisor row is active,
          // so this branch is a backstop for supervisor-less running turns.
          if (!sourceTurnAlreadyStarted) {
            if (interruption !== undefined) {
              const steerProviderInstanceId = interruption.currentProviderInstanceId;
              if (interruption.providerCannotLiveSteer) {
                // No channel to join the running turn. Stop it now so the
                // supervised wait below returns promptly and this message is
                // redelivered as the next turn, instead of sitting behind the
                // whole turn. Deep Code's `--exec` is the motivating case: a
                // correction typed mid-turn once waited sixteen minutes.
                yield* providerService
                  .interruptTurn({
                    threadId: obligation.threadId,
                    turnId: runningBeforeSend.activeTurnId,
                  })
                  .pipe(
                    Effect.timeout("2 seconds"),
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.failCause(cause)
                        : Effect.logWarning("thread-work.active-turn.steer-stop-failed", {
                            threadId: obligation.threadId,
                            messageId,
                            turnId: runningBeforeSend.activeTurnId,
                            cause: Cause.pretty(cause),
                          }),
                    ),
                  );
              } else {
                // Deliver into the live turn the way a mid-turn send would: the
                // person typed this while work was running and expects the model
                // to see it now, not when the agent loop eventually goes idle —
                // in an agent chat that is effectively never ("I literally
                // cannot send anything"). Fail closed back to waiting when the
                // provider cannot join the turn.
                const heldMessage = thread.messages.find((entry) => entry.id === messageId);
                const announceHandoff = heldMessage !== undefined && isHeldMessageId(messageId);
                if (announceHandoff) {
                  yield* appendQueuedTurnHandoffActivity({
                    threadId: obligation.threadId,
                    turnId: runningBeforeSend.activeTurnId,
                    messageId,
                    kind: "provider.queue.steered",
                    createdAt: yield* nowIso,
                  });
                }
                const steered =
                  heldMessage === undefined
                    ? null
                    : yield* buildSendTurnRequestForThread({
                        threadId: obligation.threadId,
                        messageId,
                        messageText: heldMessage.text,
                        providerText: providerTextOf(heldMessage, obligation.threadId),
                        ...(heldMessage.attachments !== undefined &&
                        heldMessage.attachments.length > 0
                          ? { attachments: heldMessage.attachments }
                          : {}),
                        interactionMode: providerInteractionMode(context.payload.interactionMode),
                        liveSteerTarget: {
                          providerInstanceId: steerProviderInstanceId,
                          activeTurnId: runningBeforeSend.activeTurnId,
                        },
                        createdAt: context.payload.createdAt,
                      }).pipe(
                        Effect.flatMap((request) => sendTurnWithModelPolicy(request)),
                        // Say why it failed. This swallowed the cause silently and
                        // then retried every 15s forever, so a thread whose steer
                        // could never be accepted looked identical to one merely
                        // waiting its turn — 14 attempts over 3m36s on 2026-09-07
                        // with not one line explaining any of them, and the person
                        // gave up and pressed Stop.
                        Effect.tapCause((cause) =>
                          Cause.hasInterruptsOnly(cause)
                            ? Effect.void
                            : Effect.logWarning("thread-work.active-turn.steer-failed", {
                                threadId: obligation.threadId,
                                messageId,
                                attempt: obligation.attempt,
                                activeTurnId: runningBeforeSend.activeTurnId,
                                providerInstanceId: steerProviderInstanceId,
                                cause: Cause.pretty(cause),
                              }),
                        ),
                        Effect.orElseSucceed(() => null),
                      );
                if (heldMessage === undefined) {
                  yield* Effect.logWarning("thread-work.active-turn.steer-message-missing", {
                    threadId: obligation.threadId,
                    messageId,
                    attempt: obligation.attempt,
                  });
                }
                if (steered !== null) {
                  yield* appendQueuedTurnPromotionActivity({
                    threadId: obligation.threadId,
                    turnId: steered.turnId,
                    messageIds: [messageId],
                    requestId: messageId,
                    createdAt: yield* nowIso,
                  });
                  return { state: "completed" as const };
                }
                if (announceHandoff) {
                  yield* appendQueuedTurnHandoffActivity({
                    threadId: obligation.threadId,
                    turnId: runningBeforeSend.activeTurnId,
                    messageId,
                    kind: "provider.queue.steer-returned",
                    createdAt: yield* nowIso,
                  });
                }
                // Steering failed. Fall through to supervising the blocking turn
                // rather than returning into a bare 15-second re-poll: that poll
                // only ever retried the same steer, so a thread whose steer can
                // never be accepted retried forever and the message was never
                // delivered at all — 14 attempts over 3m36s on 2026-09-07, ended
                // only by the person pressing Stop. Supervising waits for the
                // turn that is actually in the way and then re-attempts the
                // delivery, which is what the composer already promises: "sends
                // together when background work finishes".
              }
            }
            // Supervise the blocking turn instead of blind-polling behind it.
            // A bare 15-second re-poll has no silence detection, so a provider
            // that wedges mid-turn parks this delivery forever: the loop below
            // is the only place the silence watchdog runs, and never entering it
            // means a hung upstream request is never noticed, never restarted,
            // and — because the scheduler admits one active obligation per
            // thread — every later send on the thread starves behind it.
            // Leave a durable marker first: a Stop (or a provider handoff)
            // sweeping this thread must hand this claim back to pending
            // rather than cancel it with the blocking turn, because our
            // message has not been sent. Best-effort — a failed mark only
            // costs the message its protection from that sweep.
            yield* threadWorkObligations
              .markExecutingReason({
                obligationId: obligation.obligationId,
                expectedAttempt: obligation.attempt,
                blockedReason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
                updatedAt: yield* nowIso,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning("thread-work.active-turn.queued-marker-failed", {
                        obligationId: obligation.obligationId,
                        threadId: obligation.threadId,
                        cause: Cause.pretty(cause),
                      }),
                ),
              );
            const blocking = yield* waitForProviderTurnTerminal({
              obligation,
              threadId: obligation.threadId,
              turnId: runningBeforeSend.activeTurnId,
              attempt: obligation.attempt,
            });
            // Never adopt the blocking turn's completion as our own — our
            // message still has not been sent. Re-attempt the delivery, but
            // propagate anything non-completed (auth block, watchdog restart)
            // unchanged so those signals are not swallowed.
            if (blocking.state === "cancelled") {
              // The blocking turn was interrupted or its session stopped.
              // That ends *that* turn; it does not un-send this message,
              // which the user still sees as queued. Cancelling here lost it
              // for good (thread 3112ffe4, 2026-09-02). Only a vanished
              // thread retires the delivery.
              const stillExists = yield* resolveThread(obligation.threadId);
              if (!stillExists || stillExists.settledOverride === "settled") return blocking;
              // Ending again means the provider still lists the turn it already
              // ended, so the next attempt meets the same turn. Retrying every
              // second then only spins: 317 attempts in 12 minutes on
              // 2026-10-11, each a failed steer, while the person watched
              // "Waiting to retry".
              const endedBefore =
                obligation.blockedReason?.startsWith(BLOCKING_TURN_ENDED_REASON_PREFIX) === true;
              if (endedBefore) {
                yield* Effect.logWarning("thread-work.active-turn.ended-turn-still-listed", {
                  threadId: obligation.threadId,
                  messageId,
                  turnId: runningBeforeSend.activeTurnId,
                  attempt: obligation.attempt,
                });
                yield* stopProviderSession({
                  threadId: obligation.threadId,
                  ...(runningBeforeSend.providerInstanceId !== undefined
                    ? {
                        expectedSession: {
                          providerInstanceId: runningBeforeSend.providerInstanceId,
                          createdAt: runningBeforeSend.createdAt,
                        },
                      }
                    : {}),
                }).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.failCause(cause)
                      : Effect.logWarning("thread-work.active-turn.ended-turn-stop-failed", {
                          threadId: obligation.threadId,
                          messageId,
                          turnId: runningBeforeSend.activeTurnId,
                          cause: Cause.pretty(cause),
                        }),
                  ),
                );
              }
              const retryAt = yield* DateTime.now;
              return {
                state: "sleeping" as const,
                nextAttemptAt: DateTime.formatIso(
                  DateTime.add(retryAt, {
                    seconds: endedBefore ? BLOCKING_TURN_STILL_LISTED_RETRY_SECONDS : 1,
                  }),
                ),
                reason: `${BLOCKING_TURN_ENDED_REASON_PREFIX}${blocking.reason ?? "cancelled"}) before the queued message was delivered; redelivering`,
              };
            }
            if (blocking.state !== "completed") return blocking;
            return yield* retryWorkAfter15Seconds(
              "waiting for the active turn to finish before delivering the queued message",
            );
          }
          return yield* waitForProviderTurnTerminal({
            obligation,
            threadId: obligation.threadId,
            turnId: runningBeforeSend.activeTurnId,
            attempt: obligation.attempt,
            requireTurnOutput: isResumeWork,
          });
        }

        // A resume whose provider turn "completed" while emitting nothing at
        // all did not resume anything — an upstream request that times out
        // ends the turn successfully with an empty body. Accepting that here
        // retires the obligation, and the one-resume-per-source-turn key then
        // blocks any further attempt, so the thread sits dead wearing a resume
        // badge it never earned. Fall through and re-nudge the provider
        // instead; `retryFailureWork`'s cap still stops this eventually.
        const persistedWorkTurn =
          recoveryTurn ??
          (boundProviderTurnId === null || context.providerTurnState === null
            ? undefined
            : {
                turnId: boundProviderTurnId,
                state: context.providerTurnState,
              });
        const completedTurnWasEmpty =
          isResumeWork &&
          persistedWorkTurn?.state === "completed" &&
          !providerTurnProducedOutput(thread, persistedWorkTurn.turnId);
        if (persistedWorkTurn?.state === "completed" && !completedTurnWasEmpty) {
          return { state: "completed" as const };
        }
        if (persistedWorkTurn?.state === "interrupted") {
          return { state: "cancelled" as const, reason: "recovery turn was interrupted" };
        }
        const resumeSendOptions = isResumeWork
          ? {
              beforeNativeDispatch: syntheticDispatchAdmission(
                obligation,
                // This owner's sourceTurnId is turn-start:<messageId>, not a
                // provider turn id. Pass the message explicitly so admission
                // can find its persisted intent when retrying a started turn.
                admissionSourceMessageId ?? messageId,
              ),
            }
          : undefined;

        const followingSelection = deliveryFollowsThreadSelection(obligation.threadId, messageId);
        const dispatchContext = storageCleanup
          ? {
              ...context.payload,
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
            }
          : followingSelection !== undefined
            ? { ...context.payload, modelSelection: thread.modelSelection }
            : context.payload;

        yield* Effect.logDebug("thread-work.active-turn.dispatch", {
          obligationId: obligation.obligationId,
          threadId: obligation.threadId,
          recovery: sourceTurnAlreadyStarted,
        });

        const providerTurn = sourceTurnAlreadyStarted
          ? yield* buildSendTurnRequestForThread({
              threadId: obligation.threadId,
              messageId: recoveryMessageId,
              historyMessageId: messageId,
              // Browser providers type this nudge as a visible user message.
              // The autonomous-continue wall (AGENT_STOP contract) belongs to
              // Agent mode only; a Default-mode thread recovering a crashed
              // turn gets the plain resume sentence (observed live 2026-08-14:
              // a Default chat received the Agent prompt and kept looping).
              messageText:
                thread.interactionMode === "agent" ? AGENT_CONTINUE_PROMPT : RESUME_PROMPT,
              modelSelection: thread.modelSelection,
              interactionMode: providerInteractionMode(thread.interactionMode),
              createdAt: yield* nowIso,
            }).pipe(
              Effect.flatMap((request) => sendTurnWithModelPolicy(request, resumeSendOptions)),
            )
          : yield* Effect.acquireUseRelease(
              Effect.sync(() => dispatchingMessages.add(messageId)),
              () =>
                sendProjectedUserTurn({
                  thread,
                  message: sourceMessage,
                  context: dispatchContext,
                  switchAnnounced: followingSelection === true,
                  ...(resumeSendOptions === undefined ? {} : { sendOptions: resumeSendOptions }),
                }),
              () =>
                Effect.sync(() => {
                  dispatchingMessages.delete(messageId);
                }),
            );

        const sessionsAfterSend = yield* providerService.listSessions();
        const liveAfterSend = sessionsAfterSend.find(
          (session) => session.threadId === obligation.threadId,
        );
        // Production adapters hold the session in running while the provider,
        // tools, subagents, or compaction are live. Lightweight test adapters
        // may only acknowledge dispatch; in that case the durable send is done.
        //
        // "connecting" is neither of those: the provider session is still coming
        // up (a real CLI spawn takes ~10s) and has not accepted the turn yet.
        // Retiring the obligation here as "completed" abandons the turn that is
        // about to start — it runs for the rest of its life with no supervisor
        // and no silence watchdog, so a hung upstream request just spins the UI
        // forever. Fall through to the supervised wait, which handles the
        // startup window and every terminal session status on its own.
        if (
          liveAfterSend === undefined ||
          (liveAfterSend.status !== "running" &&
            liveAfterSend.status !== "connecting" &&
            liveAfterSend.status !== "error" &&
            // Claude returns its reusable session to ready even after an API
            // failure. That fast terminal result still needs supervision.
            !(liveAfterSend.status === "ready" && liveAfterSend.lastError !== undefined))
        ) {
          return isResumeWork
            ? yield* retryWorkAfter15Seconds(
                "provider startup resume left no running session to supervise",
              )
            : { state: "completed" as const };
        }
        return yield* waitForProviderTurnTerminal({
          obligation,
          threadId: obligation.threadId,
          turnId: liveAfterSend.activeTurnId ?? providerTurn.turnId,
          attempt: obligation.attempt,
          sentTurnId: providerTurn.turnId,
          requireTurnOutput: isResumeWork,
        });
      }).pipe(
        Effect.catchCause((cause) => {
          const messageId = activeTurnMessageIdFromSourceTurnId(obligation.sourceTurnId);
          if (messageId === null)
            return recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt);
          return getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.flatMap((context) =>
              context === undefined
                ? recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt)
                : recoverActiveTurnFailure({
                    context: context.payload,
                    cause,
                    attempt: obligation.attempt,
                  }),
            ),
            Effect.catchCause(() =>
              recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
            ),
          );
        }),
      );

    const executeStartupResume: ThreadWorkHandler = (obligation) =>
      Effect.gen(function* () {
        const { commandId, messageId } = startupAutoResumeIds({
          threadId: obligation.threadId,
          incompleteTurnId: obligation.sourceTurnId,
        });
        // The boot obligation used to be a pure supervisor: it waited for a
        // client to arrive and dispatch the resume turn with these ids, and
        // hard-cancelled after the retry cap (~2 minutes) when none did —
        // headless servers and closed laptops never resumed at all. Dispatch
        // the resume turn ourselves, exactly like executeAgentContinuation;
        // the stable command id keeps a racing client dispatch idempotent.
        const [thread, threadShell, sourceTurn] = yield* Effect.all([
          resolveThread(obligation.threadId),
          projectionSnapshotQuery
            .getThreadShellById(obligation.threadId)
            .pipe(Effect.map(Option.getOrUndefined)),
          getPersistedProviderTurnById(obligation.threadId, obligation.sourceTurnId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
        ]);
        if (!thread || !threadShell) {
          return { state: "cancelled" as const, reason: "thread disappeared" };
        }
        if (thread.settledOverride === "settled") {
          return { state: "cancelled" as const, reason: "thread was settled" };
        }
        const syntheticMessage = thread.messages.find((message) => message.id === messageId);
        const context = yield* getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
          Effect.map(Option.getOrUndefined),
        );
        const startupSourceMessageId =
          sourceTurn?.sourceMessageId ?? sourceTurn?.inheritedSourceMessageId ?? null;
        if (syntheticMessage === undefined && context === undefined) {
          if (
            projectionSnapshotQuery.getThreadProviderTurnById !== undefined &&
            sourceTurn === undefined
          ) {
            return yield* retryWorkAfter15Seconds("source turn is not visible yet");
          }
          const sourceContext =
            startupSourceMessageId === null
              ? undefined
              : yield* getPersistedTurnStartContext(
                  obligation.threadId,
                  startupSourceMessageId,
                  obligation.sourceTurnId,
                ).pipe(Effect.map(Option.getOrUndefined));
          if (startupSourceMessageId !== null && sourceContext === undefined) {
            return yield* retryWorkAfter15Seconds("source turn context is not visible yet");
          }
          if (agentLoopSignedOffSinceUserIntent(thread.messages)) {
            return { state: "cancelled" as const, reason: STARTUP_RESUME_SIGNED_OFF_REASON };
          }
          const startupEligibility = {
            sourceTurnId: obligation.sourceTurnId,
            ...(sourceTurn === undefined ? {} : { sourceTurnState: sourceTurn.state }),
            hasLaterRealUserTurn: sourceContext?.hasLaterRealUserTurn === true,
          };
          if (shouldWaitForStartupResume(threadShell, startupEligibility)) {
            return yield* retryWorkAfter15Seconds(
              "provider session is still starting before startup resume",
            );
          }
          if (
            !shouldDispatchStartupResume(threadShell, {
              sourceTurnId: obligation.sourceTurnId,
              ...(sourceTurn === undefined ? {} : { sourceTurnState: sourceTurn.state }),
              hasLaterRealUserTurn: sourceContext?.hasLaterRealUserTurn === true,
            })
          ) {
            return { state: "cancelled" as const, reason: "startup resume was superseded" };
          }
          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId,
            threadId: obligation.threadId,
            message: {
              messageId,
              role: "user",
              text: RESUME_PROMPT,
              attachments: [],
            },
            modelSelection: threadModelSelections.get(obligation.threadId) ?? thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: yield* nowIso,
          });
        } else if (
          syntheticMessage !== undefined &&
          (syntheticMessage.role !== "user" || syntheticMessage.text !== RESUME_PROMPT)
        ) {
          return { state: "cancelled" as const, reason: "startup resume identity was reused" };
        }
        const provider = (yield* providerRegistry.getProviders).find(
          (candidate) => candidate.instanceId === obligation.providerInstanceId,
        );
        if (provider?.auth?.status === "unauthenticated") {
          return {
            state: "blocked-authentication" as const,
            reason: "provider authentication required",
          };
        }
        return yield* executeActiveTurnRecovery(
          {
            ...obligation,
            sourceTurnId: activeTurnWorkSourceId(messageId),
          },
          // Fall back to the synthetic resume message we just dispatched. A
          // turn born from a continuation carries no pending_message_id, so
          // `sourceTurn.sourceMessageId` is null for exactly the turns a
          // restart strands. The admission UPDATE then resolves its source id
          // to `COALESCE(NULL, NULL)`, the `EXISTS` over turn-start events can
          // never match, and the obligation is retired as "a later user turn
          // won before native synthetic dispatch" without that guard ever
          // being evaluated. Observed 2026-08-31 on thread 92806586: an
          // in-place app update settled a 16m36s turn, the boot resume
          // dispatched its RESUME_PROMPT at 14:58:05, and 2.6s later killed
          // its own dispatch — the message sat "Queued for Claude" forever.
          // Keying on `messageId` matches the obligation, which is re-keyed to
          // that same synthetic message one line above; a genuinely newer user
          // turn still cancels, because the guard skips only auto-resume ids.
          startupSourceMessageId ?? messageId,
        );
      }).pipe(
        Effect.catchCause((cause) =>
          recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
        ),
      );

    const executeAgentContinuation: ThreadWorkHandler = (obligation) =>
      Effect.gen(function* () {
        if (projectionSnapshotQuery.getThreadTurnStartContext === undefined) {
          return { state: "cancelled" as const, reason: "source turn context unavailable" };
        }
        const { commandId, messageId } = agentAutoResumeIds({
          threadId: obligation.threadId,
          completedTurnId: obligation.sourceTurnId,
        });
        const recoveryMessageId = MessageId.make(
          `agent-continuation-recovery-delivery:${obligation.threadId}:${obligation.sourceTurnId}`,
        );
        const [thread, threadShell, sourceTurn] = yield* Effect.all([
          resolveThread(obligation.threadId),
          projectionSnapshotQuery
            .getThreadShellById(obligation.threadId)
            .pipe(Effect.map(Option.getOrUndefined)),
          getPersistedProviderTurnById(obligation.threadId, obligation.sourceTurnId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
        ]);
        if (!thread || !threadShell || thread.settledOverride === "settled") {
          return {
            state: "cancelled" as const,
            reason: "continuation thread disappeared or settled",
          };
        }
        if (thread.interactionMode !== "agent" || threadShell.interactionMode !== "agent") {
          return {
            state: "cancelled" as const,
            reason: "continuation thread is no longer in Agent mode",
          };
        }
        if (agentLoopSignedOffSinceUserIntent(thread.messages)) {
          return { state: "cancelled" as const, reason: STARTUP_RESUME_SIGNED_OFF_REASON };
        }

        const assistant = thread.messages
          .toReversed()
          .find(
            (message) =>
              message.role === "assistant" &&
              message.turnId === obligation.sourceTurnId &&
              !message.streaming,
          );
        const assistantIndex = assistant
          ? thread.messages.findIndex((message) => message.id === assistant.id)
          : -1;
        const fallbackSourceMessage =
          assistantIndex < 0
            ? undefined
            : thread.messages
                .slice(0, assistantIndex)
                .toReversed()
                .find((message) => message.role === "user");
        const sourceMessageId =
          sourceTurn?.sourceMessageId ??
          sourceTurn?.inheritedSourceMessageId ??
          fallbackSourceMessage?.id;
        const sourceUserMessage = thread.messages.find((message) => message.id === sourceMessageId);
        const turnStartContext = sourceUserMessage
          ? yield* getPersistedTurnStartContext(
              obligation.threadId,
              sourceUserMessage.id,
              obligation.sourceTurnId,
            ).pipe(Effect.map(Option.getOrUndefined))
          : undefined;
        const syntheticMessage = thread.messages.find((message) => message.id === messageId);
        if (!assistant || !sourceUserMessage || !turnStartContext) {
          return yield* retryWorkAfter15Seconds(
            "continuation source message context is not projected yet",
          );
        }
        if (
          turnStartContext?.payload.interactionMode !== "agent" ||
          sourceUserMessage.role !== "user" ||
          isProviderAuthenticationFailure(assistant.text) ||
          !shouldAgentContinueAfterReply(assistant.text) ||
          turnStartContext.hasLaterRealUserTurn
        ) {
          return { state: "cancelled" as const, reason: "continuation was superseded" };
        }

        const isReactiveSourceTurn = sourceTurn?.sourceMessageId === null;
        if (
          isControlOnlyAgentTurn({
            activities: thread.activities,
            sourceTurnId: obligation.sourceTurnId,
            sourceUserMessageText: isReactiveSourceTurn ? undefined : sourceUserMessage?.text,
            sourceUserMessageId: sourceUserMessage.id,
            messages: thread.messages,
          })
        ) {
          return { state: "cancelled" as const, reason: "control-only turn" };
        }

        // Once a newer provider turn has superseded this source turn (for
        // example, a reactive wakeup turn after a background task exited), an
        // un-dispatched continuation can never legally fire. Retire it before
        // checking background tasks so it neither spins on the newer turn's
        // tasks nor blocks the newer turn's own continuation from being claimed.
        if (
          syntheticMessage === undefined &&
          threadShell.latestTurn?.turnId !== obligation.sourceTurnId
        ) {
          return { state: "cancelled" as const, reason: "source turn is no longer continuable" };
        }

        // The turn signed off while work it launched is still running. The
        // agent is waiting on that result on purpose, and the harness re-invokes
        // it when the task exits, so resuming now just wakes it early into the
        // same wait. Defer instead of dispatching; the grace window inside
        // `agentContinuationShouldAwaitBackgroundTask` keeps a provider that
        // never reports the task terminal from parking the thread forever.
        const awaitedTask = agentContinuationShouldAwaitBackgroundTask({
          activities: thread.activities,
          nowEpochMs: yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis)),
          processStartedAtEpochMs,
        });
        if (awaitedTask !== null) {
          yield* Effect.logDebug("agent-continuation.awaiting-background-task", {
            threadId: obligation.threadId,
            taskId: awaitedTask.taskId,
          });
          return yield* retryWorkAfter15Seconds(
            `waiting for background task ${awaitedTask.taskId} to finish before resuming`,
          );
        }

        // Two baseline agent-mode brakes (62099dc3b) that were lost when the
        // loop moved server-side: a consecutive-continuation budget and an
        // identical-reply stop. Without them the server loop has strictly
        // fewer runaway defenses than the client loop it replaced.
        const continuationsSinceUser = countContinuationsSinceUserIntent(thread.messages);
        if (continuationsSinceUser >= AGENT_LOOP_MAX_CONSECUTIVE_CONTINUATIONS) {
          return {
            state: "cancelled" as const,
            reason: "agent continuation budget exhausted without user input",
          };
        }
        const previousAssistant = thread.messages
          .slice(0, assistantIndex)
          .toReversed()
          .find((message) => message.role === "assistant" && !message.streaming);
        if (previousAssistant !== undefined && previousAssistant.text === assistant.text) {
          return {
            state: "cancelled" as const,
            reason: "assistant reply identical to the previous turn",
          };
        }

        if (syntheticMessage === undefined) {
          const latestTurn = threadShell.latestTurn;
          if (
            latestTurn?.turnId !== obligation.sourceTurnId ||
            latestTurn.state !== "completed" ||
            latestTurn.assistantMessageId !== assistant.id ||
            threadShell.interactionMode !== "agent" ||
            isAwaitingPersonDecision(threadShell) ||
            !shouldAutoContinueCompletedAgentTurn(threadShell, {
              turnId: obligation.sourceTurnId,
              assistantText: assistant.text,
              turnInteractionMode: turnStartContext.payload.interactionMode,
            })
          ) {
            return { state: "cancelled" as const, reason: "source turn is no longer continuable" };
          }
        } else if (
          syntheticMessage.role !== "user" ||
          syntheticMessage.inputOrigin !== "agent-loop"
        ) {
          return { state: "cancelled" as const, reason: "continuation identity was reused" };
        }

        const provider = (yield* providerRegistry.getProviders).find(
          (candidate) => candidate.instanceId === obligation.providerInstanceId,
        );
        if (provider?.auth?.status === "unauthenticated") {
          return {
            state: "blocked-authentication" as const,
            reason: "provider authentication required",
          };
        }
        if (syntheticMessage === undefined) {
          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId,
            threadId: obligation.threadId,
            message: {
              messageId,
              role: "user",
              text: AGENT_CONTINUE_PROMPT,
              inputOrigin: "agent-loop",
              attachments: [],
            },
            modelSelection: threadModelSelections.get(obligation.threadId) ?? thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: yield* nowIso,
          });
        }

        const [refreshed, refreshedShell] = yield* Effect.all([
          resolveThread(obligation.threadId),
          projectionSnapshotQuery
            .getThreadShellById(obligation.threadId)
            .pipe(Effect.map(Option.getOrUndefined)),
        ]);
        if (!refreshed || !refreshedShell) {
          return { state: "cancelled" as const, reason: "thread disappeared" };
        }
        if (refreshed.interactionMode !== "agent" || refreshedShell.interactionMode !== "agent") {
          return {
            state: "cancelled" as const,
            reason: "continuation thread is no longer in Agent mode",
          };
        }
        const deliveryAlreadyRecorded = messageDeliveryRecorded(refreshed, messageId);
        const [syntheticTurnContext, recoveryTurn] = yield* Effect.all([
          getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
          getPersistedProviderTurnForMessage(obligation.threadId, recoveryMessageId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
        ]);
        if (!syntheticTurnContext) {
          return yield* retryWorkAfter15Seconds(
            "projected continuation context is not visible yet",
          );
        }
        if (syntheticTurnContext.hasLaterRealUserTurn) {
          return { state: "cancelled" as const, reason: "user message won the continuation race" };
        }

        const persistedWorkTurn =
          recoveryTurn ??
          (syntheticTurnContext.providerTurnId === null ||
          syntheticTurnContext.providerTurnState === null
            ? undefined
            : {
                turnId: syntheticTurnContext.providerTurnId,
                state: syntheticTurnContext.providerTurnState,
              });
        if (
          persistedWorkTurn?.state === "completed" &&
          providerTurnProducedOutput(refreshed, persistedWorkTurn.turnId)
        ) {
          return { state: "completed" as const };
        }
        if (persistedWorkTurn?.state === "interrupted") {
          return { state: "cancelled" as const, reason: "continuation turn was interrupted" };
        }

        const sessions = yield* providerService.listSessions();
        const active = sessions.find((session) => session.threadId === obligation.threadId);
        if (active?.status === "running" && active.activeTurnId !== undefined) {
          return yield* waitForProviderTurnTerminal({
            obligation,
            threadId: obligation.threadId,
            turnId: active.activeTurnId,
            attempt: obligation.attempt,
            requireTurnOutput: true,
          });
        }

        const deliveryMessageId =
          persistedWorkTurn === undefined && !deliveryAlreadyRecorded
            ? messageId
            : recoveryMessageId;
        const selectedDeliveryAlreadyRecorded = messageDeliveryRecorded(
          refreshed,
          deliveryMessageId,
        );
        let dispatchedTurnId: TurnId | undefined;
        let admittedRoute: ProviderServiceNativeDispatchRoute | undefined;
        if (!selectedDeliveryAlreadyRecorded || deliveryMessageId === recoveryMessageId) {
          const [deliveryThread, deliveryShell] = yield* Effect.all([
            resolveThread(obligation.threadId),
            projectionSnapshotQuery
              .getThreadShellById(obligation.threadId)
              .pipe(Effect.map(Option.getOrUndefined)),
          ]);
          if (
            !deliveryThread ||
            !deliveryShell ||
            deliveryThread.interactionMode !== "agent" ||
            deliveryShell.interactionMode !== "agent"
          ) {
            return {
              state: "cancelled" as const,
              reason: "continuation thread is no longer in Agent mode",
            };
          }
          const request = yield* buildSendTurnRequestForThread({
            threadId: obligation.threadId,
            messageId: deliveryMessageId,
            messageText: AGENT_CONTINUE_PROMPT,
            modelSelection:
              threadModelSelections.get(obligation.threadId) ?? deliveryThread.modelSelection,
            interactionMode: providerInteractionMode(deliveryThread.interactionMode),
            createdAt: yield* nowIso,
          });
          const [dispatchThread, dispatchShell] = yield* Effect.all([
            resolveThread(obligation.threadId),
            projectionSnapshotQuery
              .getThreadShellById(obligation.threadId)
              .pipe(Effect.map(Option.getOrUndefined)),
          ]);
          if (
            !dispatchThread ||
            !dispatchShell ||
            dispatchThread.interactionMode !== "agent" ||
            dispatchShell.interactionMode !== "agent"
          ) {
            return {
              state: "cancelled" as const,
              reason: "continuation thread is no longer in Agent mode",
            };
          }
          dispatchedTurnId = (yield* sendTurnWithModelPolicy(request, {
            beforeNativeDispatch: syntheticDispatchAdmission(obligation, sourceUserMessage.id),
            onNativeDispatchRoute: (route) => {
              admittedRoute = route;
            },
          })).turnId;
        }
        if (!selectedDeliveryAlreadyRecorded) {
          yield* waitForMessageDelivery({
            threadId: obligation.threadId,
            messageId: deliveryMessageId,
            // ProviderService invokes the route callback synchronously after
            // its final binding check. Missing metadata is an invariant breach;
            // fail closed on acceptance proof rather than risk supervising or
            // retrying a receipt-capable delivery before it is durable.
            required: admittedRoute?.messageDeliveryReceipts ?? true,
          });
        }
        const sessionsAfterDelivery = yield* providerService.listSessions();
        const liveAfterDelivery = sessionsAfterDelivery.find(
          (session) => session.threadId === obligation.threadId,
        );
        // A delivery receipt means the provider pulled the message; it does not
        // mean the provider turn, tool, subagent, or compaction work finished.
        if (liveAfterDelivery?.status !== "running") {
          return yield* retryWorkAfter15Seconds("provider continuation is not running");
        }
        const activeTurnId = liveAfterDelivery.activeTurnId ?? dispatchedTurnId;
        if (activeTurnId === undefined) {
          return yield* retryWorkAfter15Seconds("running provider session has no active turn id");
        }
        return yield* waitForProviderTurnTerminal({
          obligation,
          threadId: obligation.threadId,
          turnId: activeTurnId,
          attempt: obligation.attempt,
          requireTurnOutput: true,
          sentTurnId: dispatchedTurnId,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
        ),
      );

    const executeAuthenticationResume: ThreadWorkHandler = (obligation) =>
      Effect.gen(function* () {
        const deliveryMessageId = MessageId.make(
          `provider-auth-resume-delivery:${obligation.threadId}:${obligation.sourceTurnId}`,
        );
        const [thread, threadShell, deliveryTurn, sourceTurn] = yield* Effect.all([
          resolveThread(obligation.threadId),
          projectionSnapshotQuery
            .getThreadShellById(obligation.threadId)
            .pipe(Effect.map(Option.getOrUndefined)),
          getPersistedProviderTurnForMessage(obligation.threadId, deliveryMessageId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
          getPersistedProviderTurnById(obligation.threadId, obligation.sourceTurnId).pipe(
            Effect.map(Option.getOrUndefined),
          ),
        ]);
        if (!thread || !threadShell || thread.settledOverride === "settled") {
          return { state: "cancelled" as const, reason: "authentication pause was superseded" };
        }
        const assistant = thread.messages
          .toReversed()
          .find(
            (message) =>
              message.role === "assistant" &&
              message.turnId === obligation.sourceTurnId &&
              !message.streaming,
          );
        const assistantIndex = assistant
          ? thread.messages.findIndex((message) => message.id === assistant.id)
          : -1;
        const fallbackSourceMessage =
          assistantIndex < 0
            ? undefined
            : thread.messages
                .slice(0, assistantIndex)
                .toReversed()
                .find((message) => message.role === "user");
        const sourceMessageId =
          sourceTurn?.sourceMessageId ??
          sourceTurn?.inheritedSourceMessageId ??
          fallbackSourceMessage?.id;
        const sourceMessage = thread.messages.find((message) => message.id === sourceMessageId);
        const sourceContext = sourceMessage
          ? yield* getPersistedTurnStartContext(
              obligation.threadId,
              sourceMessage.id,
              obligation.sourceTurnId,
            ).pipe(Effect.map(Option.getOrUndefined))
          : undefined;
        if (!assistant || !sourceMessage || !sourceContext) {
          return yield* retryWorkAfter15Seconds(
            "authentication source message context is not projected yet",
          );
        }
        if (
          sourceMessage.role !== "user" ||
          !isProviderAuthenticationFailure(assistant.text) ||
          (deliveryTurn === undefined && sourceContext.hasLaterRealUserTurn)
        ) {
          return { state: "cancelled" as const, reason: "authentication pause is stale" };
        }

        if (deliveryTurn === undefined) {
          const latestTurn = threadShell.latestTurn;
          if (
            threadShell.archivedAt !== null ||
            latestTurn?.turnId !== obligation.sourceTurnId ||
            (latestTurn.state !== "completed" &&
              latestTurn.state !== "incomplete" &&
              latestTurn.state !== "error") ||
            latestTurn.assistantMessageId !== assistant.id ||
            isAwaitingPersonDecision(threadShell)
          ) {
            return { state: "cancelled" as const, reason: "authentication pause was superseded" };
          }
        } else if (
          deliveryTurn.state === "completed" &&
          providerTurnProducedOutput(thread, deliveryTurn.turnId)
        ) {
          return { state: "completed" as const };
        } else if (deliveryTurn.state === "interrupted") {
          return { state: "cancelled" as const, reason: "authentication resume was interrupted" };
        }

        if (thread.interactionMode !== "agent" || threadShell.interactionMode !== "agent") {
          if (deliveryTurn?.state === "running") {
            return yield* waitForProviderTurnTerminal({
              obligation,
              threadId: obligation.threadId,
              turnId: deliveryTurn.turnId,
              attempt: obligation.attempt,
              requireTurnOutput: true,
            });
          }
          return {
            state: "cancelled" as const,
            reason: "authentication resume requires Agent mode",
          };
        }

        const provider = (yield* providerRegistry.getProviders).find(
          (candidate) => candidate.instanceId === obligation.providerInstanceId,
        );
        if (provider?.status !== "ready" || provider.auth?.status !== "authenticated") {
          return {
            state: "blocked-authentication" as const,
            reason: "provider authentication required",
          };
        }
        const [refreshed, refreshedShell] = yield* Effect.all([
          resolveThread(obligation.threadId),
          projectionSnapshotQuery
            .getThreadShellById(obligation.threadId)
            .pipe(Effect.map(Option.getOrUndefined)),
        ]);
        if (
          !refreshed ||
          !refreshedShell ||
          refreshed.settledOverride === "settled" ||
          refreshed.interactionMode !== "agent" ||
          refreshedShell.interactionMode !== "agent"
        ) {
          return { state: "cancelled" as const, reason: "authentication pause was superseded" };
        }
        const deliveryAlreadyRecorded = messageDeliveryRecorded(refreshed, deliveryMessageId);
        const sessions = yield* providerService.listSessions();
        const active = sessions.find((session) => session.threadId === obligation.threadId);
        const activeDeliveryTurnId = active?.status === "running" ? active.activeTurnId : undefined;
        // Before the recovery turn exists, newer user intent, an archive, or
        // a human gate wins. Once that exact turn is running, keep its durable
        // supervisor alive instead of abandoning it.
        const disposition = classifyAuthenticationResumeDispatch({
          ...(active === undefined ? {} : { sessionStatus: active.status }),
          ...(activeDeliveryTurnId === undefined ? {} : { activeTurnId: activeDeliveryTurnId }),
          ...(deliveryTurn === undefined ? {} : { deliveryTurnId: deliveryTurn.turnId }),
          preDispatchSuperseded:
            refreshedShell.archivedAt !== null ||
            sourceContext.hasLaterRealUserTurn ||
            isAwaitingPersonDecision(refreshedShell) ||
            (deliveryTurn === undefined &&
              refreshedShell.latestTurn?.turnId !== obligation.sourceTurnId),
        });
        if (disposition === "supervise" && activeDeliveryTurnId !== undefined) {
          return yield* waitForProviderTurnTerminal({
            obligation,
            threadId: obligation.threadId,
            turnId: activeDeliveryTurnId,
            attempt: obligation.attempt,
            requireTurnOutput: true,
          });
        }
        if (disposition === "retry" || disposition === "supervise") {
          return yield* retryWorkAfter15Seconds(
            "running authentication recovery has no active turn id",
          );
        }
        if (disposition === "cancel") {
          return { state: "cancelled" as const, reason: "authentication pause was superseded" };
        }
        let dispatchedTurnId: TurnId | undefined;
        let admittedRoute: ProviderServiceNativeDispatchRoute | undefined;
        if (!deliveryAlreadyRecorded || deliveryTurn !== undefined) {
          const createdAt = yield* nowIso;
          const request = yield* buildSendTurnRequestForThread({
            threadId: obligation.threadId,
            messageId: deliveryMessageId,
            messageText: AGENT_CONTINUE_PROMPT,
            modelSelection: refreshed.modelSelection,
            interactionMode: providerInteractionMode(refreshed.interactionMode),
            createdAt,
          });
          dispatchedTurnId = (yield* sendTurnWithModelPolicy(request, {
            beforeNativeDispatch: Effect.gen(function* () {
              const [dispatchThread, dispatchShell] = yield* Effect.all([
                resolveThread(obligation.threadId),
                projectionSnapshotQuery
                  .getThreadShellById(obligation.threadId)
                  .pipe(Effect.map(Option.getOrUndefined)),
              ]).pipe(
                Effect.mapError(
                  (error) =>
                    new ProviderAdapterRequestError({
                      provider: "t3",
                      method: SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
                      detail:
                        "Could not revalidate Agent mode before authentication resume dispatch.",
                      failureKind: "retryable-upstream",
                      cause: error,
                    }),
                ),
              );
              if (
                !dispatchThread ||
                !dispatchShell ||
                dispatchThread.interactionMode !== "agent" ||
                dispatchShell.interactionMode !== "agent"
              ) {
                return yield* new ProviderAdapterRequestError({
                  provider: "t3",
                  method: SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
                  detail: "Authentication resume left Agent mode before native dispatch.",
                });
              }
              yield* syntheticDispatchAdmission(obligation, sourceMessage.id);
            }),
            onNativeDispatchRoute: (route) => {
              admittedRoute = route;
            },
          })).turnId;
        }
        if (!deliveryAlreadyRecorded) {
          yield* waitForMessageDelivery({
            threadId: obligation.threadId,
            messageId: deliveryMessageId,
            required: admittedRoute?.messageDeliveryReceipts ?? true,
          });
        }
        const sessionsAfterDelivery = yield* providerService.listSessions();
        const liveAfterDelivery = sessionsAfterDelivery.find(
          (session) => session.threadId === obligation.threadId,
        );
        if (liveAfterDelivery?.status !== "running") {
          return yield* retryWorkAfter15Seconds("provider authentication resume is not running");
        }
        const activeTurnId = liveAfterDelivery.activeTurnId ?? dispatchedTurnId;
        if (activeTurnId === undefined) {
          return yield* retryWorkAfter15Seconds("running provider session has no active turn id");
        }
        return yield* waitForProviderTurnTerminal({
          obligation,
          threadId: obligation.threadId,
          turnId: activeTurnId,
          attempt: obligation.attempt,
          requireTurnOutput: true,
          sentTurnId: dispatchedTurnId,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
        ),
      );

    /**
     * Stops leftover Claude `Monitor` watches when a non-housekeeping turn
     * signs off with `AGENT_STOP`, so an open-ended log watch cannot hold a
     * finished chat in Working until timeout or manual cancellation.
     *
     * Scoped strictly to Claude `local_monitor` tasks: Antigravity schedules
     * support standing daemons that intentionally outlive `AGENT_STOP`, and
     * browser-tab-cleanup / project-check turns emit `AGENT_STOP` only to end
     * their own housekeeping check without cancelling an in-flight watch.
     */
    const stopOpenClaudeMonitorsOnAgentStop = Effect.fn("stopOpenClaudeMonitorsOnAgentStop")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly turnId: TurnId;
        readonly messageId: MessageId;
        readonly createdAt: string;
      }) {
        const fullThread = yield* resolveThread(input.threadId);
        if (!fullThread) return;
        const openMonitors = outstandingBackgroundTasks(fullThread.activities).filter(
          (task) => task.taskType === "local_monitor",
        );
        if (openMonitors.length === 0) return;

        const sourceTurn = yield* getPersistedProviderTurnById(input.threadId, input.turnId).pipe(
          Effect.map(Option.getOrUndefined),
        );
        const assistantIndex = fullThread.messages.findIndex(
          (message) => message.id === input.messageId,
        );
        const fallbackSourceMessage =
          assistantIndex < 0
            ? undefined
            : fullThread.messages
                .slice(0, assistantIndex)
                .toReversed()
                .find((message) => message.role === "user");
        const sourceMessageId =
          sourceTurn?.sourceMessageId ??
          sourceTurn?.inheritedSourceMessageId ??
          fallbackSourceMessage?.id;
        if (
          sourceMessageId !== undefined &&
          (isBrowserTabCleanupMessageId(sourceMessageId) ||
            isProjectCheckMessageId(sourceMessageId) ||
            isResponseRequestNudgeMessageId(sourceMessageId))
        ) {
          return;
        }

        const detail = "Stopped when the agent finished";
        const sessionStopped = !fullThread.session || fullThread.session.status === "stopped";
        for (const monitor of openMonitors) {
          const taskId = RuntimeTaskId.make(monitor.taskId);
          if (sessionStopped) {
            yield* appendTaskStoppedActivity({
              threadId: input.threadId,
              taskId,
              createdAt: input.createdAt,
              detail,
            });
            continue;
          }
          yield* providerService.stopTask({ threadId: input.threadId, taskId }).pipe(
            Effect.timeout("5 seconds"),
            Effect.flatMap(() =>
              appendTaskStoppedActivity({
                threadId: input.threadId,
                taskId,
                createdAt: input.createdAt,
                detail,
              }),
            ),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause);
              }
              const squashed = Cause.squash(cause);
              const tag =
                typeof squashed === "object" && squashed !== null && "_tag" in squashed
                  ? (squashed as { readonly _tag?: unknown })._tag
                  : undefined;
              if (
                tag === "ProviderAdapterSessionNotFoundError" ||
                tag === "ProviderAdapterSessionClosedError" ||
                tag === "ProviderSessionNotFoundError"
              ) {
                return appendTaskStoppedActivity({
                  threadId: input.threadId,
                  taskId,
                  createdAt: input.createdAt,
                  detail,
                });
              }
              return Effect.logWarning("provider.monitor.stop-on-agent-stop-failed", {
                threadId: input.threadId,
                taskId,
                cause: Cause.pretty(cause),
              });
            }),
          );
        }
      },
    );

    const processAssistantMessageSent = Effect.fn("processAssistantMessageSent")(function* (
      event: AssistantMessageSentEvent,
    ) {
      if (
        event.payload.historicalReplay ||
        event.payload.role !== "assistant" ||
        event.payload.turnId === null ||
        event.payload.streaming
      ) {
        return;
      }

      const thread = yield* projectionSnapshotQuery
        .getThreadShellById(event.payload.threadId)
        .pipe(Effect.map(Option.getOrUndefined));
      if (!thread) return;
      const projectedAssistant =
        projectionSnapshotQuery.getThreadAssetSource === undefined
          ? null
          : yield* projectionSnapshotQuery.getThreadAssetSource(event.payload.threadId, {
              messageId: event.payload.messageId,
            });
      const assistantText = projectedAssistant?.message?.text ?? event.payload.text;
      if (isProviderAuthenticationFailure(assistantText)) {
        yield* pauseThreadForProviderAuthenticationFailure({
          thread,
          detail: assistantText,
          createdAt: event.payload.updatedAt,
        });
        return;
      }
      if (
        getProviderOrchestrationCapabilities(thread.session?.providerName)
          .supportsStopMonitorsOnAgentStop &&
        emittedAgentStop(assistantText)
      ) {
        yield* stopOpenClaudeMonitorsOnAgentStop({
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
          messageId: event.payload.messageId,
          createdAt: event.payload.updatedAt,
        });
      }
      yield* threadWorkScheduler.wake(
        thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
      );
    });

    const processThreadSessionSet = Effect.fn("processThreadSessionSet")(function* (
      event: Extract<ProviderIntentEvent, { type: "thread.session-set" }>,
    ) {
      if (event.payload.session.status !== "ready") {
        if (
          event.payload.session.status === "error" ||
          event.payload.session.status === "stopped"
        ) {
          providerSessionModelSelections.delete(event.payload.threadId);
        }
        return;
      }
      const thread = yield* projectionSnapshotQuery
        .getThreadShellById(event.payload.threadId)
        .pipe(Effect.map(Option.getOrUndefined));
      const turnId = thread?.latestTurn?.turnId;
      if (!thread || !turnId) return;
      const latestAssistantMessageId = thread.latestTurn?.assistantMessageId;
      const latestMessageSource =
        latestAssistantMessageId !== null &&
        latestAssistantMessageId !== undefined &&
        projectionSnapshotQuery.getThreadAssetSource
          ? yield* projectionSnapshotQuery.getThreadAssetSource(thread.id, {
              messageId: latestAssistantMessageId,
            })
          : null;
      const latestAssistantMessage = latestMessageSource?.message;
      if (
        latestAssistantMessage !== undefined &&
        latestAssistantMessage !== null &&
        (latestAssistantMessage.role !== "assistant" ||
          latestAssistantMessage.streaming ||
          latestAssistantMessage.turnId !== turnId)
      ) {
        return;
      }
      if (
        latestAssistantMessage?.role === "assistant" &&
        isProviderAuthenticationFailure(latestAssistantMessage.text)
      ) {
        yield* pauseThreadForProviderAuthenticationFailure({
          thread,
          detail: latestAssistantMessage.text,
          createdAt: latestAssistantMessage.updatedAt,
        });
        return;
      }
      yield* threadWorkScheduler.wake(
        event.payload.session.providerInstanceId ?? thread.modelSelection.instanceId,
      );
    });

    const reconcileProviderAuthenticationPauses = Effect.fn(
      "reconcileProviderAuthenticationPauses",
    )(function* (providers: ReadonlyArray<ServerProvider>) {
      for (const provider of providers) {
        if (provider.status !== "ready" || provider.auth?.status !== "authenticated") continue;
        let afterUpdatedAt: string | null = null;
        let afterObligationId: string | null = null;
        let transitioned = 0;
        while (true) {
          const page: ReadonlyArray<ThreadWorkObligation> =
            yield* threadWorkObligations.listByState({
              providerInstanceId: provider.instanceId,
              state: "blocked-authentication",
              afterUpdatedAt,
              afterObligationId,
              limit: 128,
            });
          if (page.length === 0) break;
          for (const obligation of page) {
            if (
              yield* threadWorkObligations.transition({
                obligationId: obligation.obligationId,
                expectedState: "blocked-authentication",
                expectedAttempt: obligation.attempt,
                state: "pending",
                nextAttemptAt: null,
                claimedAt: null,
                leaseExpiresAt: null,
                blockedReason: null,
                updatedAt: provider.checkedAt,
              })
            ) {
              transitioned += 1;
            }
          }
          const last: ThreadWorkObligation = page.at(-1)!;
          afterUpdatedAt = last.updatedAt;
          afterObligationId = last.obligationId;
          if (page.length < 128) break;
        }
        if (transitioned > 0) yield* threadWorkScheduler.wake(provider.instanceId);
      }
    });

    const reconcileProviderAuthenticationPausesSafely = (
      providers: ReadonlyArray<ServerProvider>,
    ) =>
      reconcileProviderAuthenticationPauses(providers).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider authentication recovery sweep failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      );

    const processDomainEvent = Effect.fn("processDomainEvent")(function* (
      event: ProviderIntentEvent,
      liveSteerDispatchStarted?: Effect.Effect<void>,
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration.event_type": event.type,
        "orchestration.thread_id": event.payload.threadId,
        ...(event.commandId ? { "orchestration.command_id": event.commandId } : {}),
      });
      yield* increment(orchestrationEventsProcessedTotal, {
        eventType: event.type,
      });
      switch (event.type) {
        case "thread.message-sent":
          yield* processAssistantMessageSent(event);
          if (
            event.payload.role === "assistant" &&
            !event.payload.streaming &&
            isProviderAuthenticationFailure(event.payload.text)
          ) {
            // The projection pipeline records an authentication-resume
            // obligation before publishing this event. Wake the durable worker
            // immediately instead of making it wait for the fallback poll.
            yield* threadWorkScheduler.wake();
          }
          return;
        case "thread.session-set": {
          yield* processThreadSessionSet(event);
          const startedTurnId = event.payload.session.activeTurnId;
          const retries =
            event.payload.session.status === "running" && startedTurnId !== null
              ? deferredSteerRetries.get(event.payload.threadId)
              : undefined;
          if (retries !== undefined && startedTurnId !== null) {
            // A new turn: offer it the sends that missed the last one.
            const due = retries.filter((entry) => entry.fromTurnId !== String(startedTurnId));
            const later = retries.filter((entry) => entry.fromTurnId === String(startedTurnId));
            if (later.length > 0) deferredSteerRetries.set(event.payload.threadId, later);
            else deferredSteerRetries.delete(event.payload.threadId);
            for (const entry of due) {
              yield* entry.retry(startedTurnId).pipe(Effect.forkScoped);
            }
          }
          if (
            event.payload.session.status === "ready" &&
            event.payload.session.activeTurnId === null
          ) {
            // A ready session is the authoritative end of a provider turn. The
            // projection pipeline may have just created an Agent continuation
            // obligation, so notify the scheduler as part of the same event.
            yield* threadWorkScheduler.wake(event.payload.session.providerInstanceId);
          }
          return;
        }
        case "thread.forked":
          yield* processThreadForked(event);
          return;
        case "thread.runtime-mode-set": {
          const thread = yield* resolveThread(event.payload.threadId);
          if (!thread?.session || thread.session.status === "stopped") {
            return;
          }
          const cachedModelSelection = threadModelSelections.get(event.payload.threadId);
          yield* ensureSessionForThread(
            event.payload.threadId,
            event.occurredAt,
            cachedModelSelection !== undefined ? { modelSelection: cachedModelSelection } : {},
          );
          return;
        }
        case "thread.turn-start-requested":
          yield* processTurnStartRequested(event, liveSteerDispatchStarted);
          return;
        case "thread.turn-interrupt-requested":
          yield* processTurnInterruptRequested(event);
          return;
        case "thread.queued-message-send-now-requested":
          yield* processQueuedMessageSendNowRequested(event);
          return;
        case "thread.queued-turn-promote-requested":
          yield* processQueuedTurnPromoteRequested(event);
          return;
        case "thread.task-stop-requested":
          yield* processTaskStopRequested(event);
          return;
        case "thread.approval-response-requested":
          yield* processApprovalResponseRequested(event);
          return;
        case "thread.user-input-response-requested":
          yield* processUserInputResponseRequested(event);
          return;
        case "thread.session-stop-requested":
          yield* processSessionStopRequested(event);
          return;
        case "thread.plan-refresh-requested":
          yield* processPlanRefreshRequested(event);
          return;
      }
    });

    const processDomainEventSafely = (
      event: ProviderIntentEvent,
      liveSteerDispatchStarted?: Effect.Effect<void>,
    ) =>
      processDomainEvent(event, liveSteerDispatchStarted).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning("provider command reactor failed to process event", {
            eventType: event.type,
            cause: Cause.pretty(cause),
          });
        }),
      );

    const worker = yield* makeDrainableWorker(processDomainEventSafely);
    // A human steering a live turn is a priority path. In particular, do not
    // queue it behind runtime-mode/session work that may itself be blocked in a
    // native thread/resume request. Initial turns and synthetic Agent/startup
    // turns stay on the ordinary FIFO worker; only input that can target an
    // already-running provider turn uses this lane.
    const steerWorkers = new Map<string, DrainableWorker<TurnStartRequestedEvent>>();
    const steerTasksInFlight = yield* TxRef.make(0);
    const steerTasksDrain = TxRef.get(steerTasksInFlight).pipe(
      Effect.tap((count) => (count > 0 ? Effect.txRetry : Effect.void)),
      Effect.tx,
    );
    const steerWorkerForThread = Effect.fn("steerWorkerForThread")(function* (threadId: ThreadId) {
      const key = String(threadId);
      const existing = steerWorkers.get(key);
      if (existing) return existing;
      const created = yield* makeDrainableWorker((event: TurnStartRequestedEvent) =>
        Effect.gen(function* () {
          const dispatchStarted = yield* Deferred.make<void>();
          const task = yield* Effect.acquireUseRelease(
            TxRef.update(steerTasksInFlight, (count) => count + 1).pipe(Effect.tx),
            () => processDomainEventSafely(event, Deferred.succeed(dispatchStarted, undefined)),
            () => TxRef.update(steerTasksInFlight, (count) => count - 1).pipe(Effect.tx),
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          // Start same-thread steers in queue order, but do not await one
          // provider response before beginning the next correction.
          yield* Effect.raceFirst(
            Deferred.await(dispatchStarted),
            Fiber.await(task).pipe(Effect.asVoid),
          );
        }),
      );
      steerWorkers.set(key, created);
      return created;
    });
    const steerDispatcher: DrainableWorker<TurnStartRequestedEvent> = yield* makeDrainableWorker(
      Effect.fn("dispatchSteerEvent")(function* (event: TurnStartRequestedEvent) {
        const steerWorker = yield* steerWorkerForThread(event.payload.threadId);
        yield* steerWorker.enqueue(event);
      }),
    );
    const isLiveUserSteer = Effect.fn("isLiveUserSteer")(function* (
      event: TurnStartRequestedEvent,
    ) {
      const thread = yield* resolveThread(event.payload.threadId);
      const message = thread?.messages.find((entry) => entry.id === event.payload.messageId);
      // A held id is only ever minted by the composer for something a person
      // typed, so it stays a steer candidate even before its row projects.
      // Losing that race dropped the message onto the obligation path, where
      // the per-thread lease held by the live turn keeps it unclaimed until
      // that turn ends -- the slow, silent half of the same complaint.
      const heldBeforeProjection =
        message === undefined && isHeldMessageId(event.payload.messageId);
      if (
        !heldBeforeProjection &&
        !isProjectStorageCleanupMessageId(event.payload.messageId) &&
        !isDirectUserSteerCandidate({
          threadId: event.payload.threadId,
          message,
        })
      ) {
        return false;
      }

      const liveSession = (yield* providerService.listSessions()).find(
        (session) => session.threadId === event.payload.threadId,
      );
      const projectedSession = thread?.session;
      return (
        (liveSession?.status === "running" && liveSession.activeTurnId !== undefined) ||
        (projectedSession?.status === "running" && projectedSession.activeTurnId !== null)
      );
    });
    // Cancellation is a control plane. It must not sit behind ordinary work,
    // and one provider/thread that ignores Stop must not block every other
    // thread's interrupt. A small serial lane per thread preserves local event
    // order while allowing independent threads to cancel concurrently.
    const controlWorkers = new Map<string, DrainableWorker<ProviderIntentEvent>>();
    const controlWorkerForThread = Effect.fn("controlWorkerForThread")(function* (
      threadId: ThreadId,
    ) {
      const key = String(threadId);
      const existing = controlWorkers.get(key);
      if (existing) return existing;
      const created = yield* makeDrainableWorker(processDomainEventSafely);
      controlWorkers.set(key, created);
      return created;
    });
    const controlDispatcher = yield* makeDrainableWorker(
      Effect.fn("dispatchControlEvent")(function* (event: ProviderIntentEvent) {
        const controlWorker = yield* controlWorkerForThread(event.payload.threadId);
        yield* controlWorker.enqueue(event);
      }),
    );
    // Promotion may wait for a queued prompt to reach Grok, so it cannot share
    // the cancellation lane (Stop must wake that wait) or the steer lane (the
    // target steer may be what creates the native queue row). Keep duplicate
    // promotions FIFO per thread while leaving both causal producers free.
    const promotionWorkers = new Map<string, DrainableWorker<QueuedTurnPromoteRequestedEvent>>();
    const promotionWorkerForThread = Effect.fn("promotionWorkerForThread")(function* (
      threadId: ThreadId,
    ) {
      const key = String(threadId);
      const existing = promotionWorkers.get(key);
      if (existing) return existing;
      const created = yield* makeDrainableWorker(processDomainEventSafely);
      promotionWorkers.set(key, created);
      return created;
    });
    const promotionDispatcher = yield* makeDrainableWorker(
      Effect.fn("dispatchPromotionEvent")(function* (event: QueuedTurnPromoteRequestedEvent) {
        const promotionWorker = yield* promotionWorkerForThread(event.payload.threadId);
        yield* promotionWorker.enqueue(event);
      }),
    );
    const domainEventsSeen = yield* TxRef.make(0);

    /**
     * Retires work that no longer applies before it claims a provider: a queued
     * message the person removed or that already went out, and a resume the
     * agent signed off from. A turn already running always goes through.
     */
    const withStaleWorkCheck =
      (handler: ThreadWorkHandler): ThreadWorkHandler =>
      (obligation) =>
        Effect.gen(function* () {
          const thread = yield* resolveThread(obligation.threadId).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const heldSourceId = activeTurnMessageIdFromSourceTurnId(obligation.sourceTurnId);
          if (heldSourceId && isHeldMessageId(heldSourceId) && thread) {
            if (
              removedHeldMessageIds(thread.activities).has(heldSourceId) ||
              queuedPromotionCoveredMessageIds(thread.activities).has(heldSourceId)
            ) {
              return { state: "completed" as const };
            }
          }
          const live = (yield* providerService.listSessions()).find(
            (session) =>
              session.threadId === obligation.threadId &&
              session.status === "running" &&
              session.activeTurnId !== undefined,
          );
          if (live) return yield* handler(obligation);
          const autonomousResume =
            obligation.kind === "agent-continuation" || obligation.kind === "startup-resume";
          if (thread && autonomousResume && agentLoopSignedOffSinceUserIntent(thread.messages)) {
            return { state: "cancelled" as const, reason: "agent already signed off" };
          }
          return yield* handler(obligation);
        }).pipe(
          Effect.catchCause((cause) =>
            recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
          ),
        );

    // Retry exhaustion is a failure to resume, not a successful idle state.
    // Keep its explanation in the durable session so every client can offer
    // the existing error/Resume controls after the scheduler releases its slot.
    const withRecoveryFailureNotice =
      (handler: ThreadWorkHandler): ThreadWorkHandler =>
      (obligation) =>
        handler(obligation).pipe(
          Effect.tap((outcome) => {
            if (outcome.state === "completed") {
              messagesFollowingThreadSelection.delete(String(obligation.threadId));
              return Effect.void;
            }
            if (outcome.state !== "cancelled" || !outcome.reason?.startsWith("Gave up after"))
              return Effect.void;
            return Effect.gen(function* () {
              const thread = yield* resolveThread(obligation.threadId);
              if (!thread || thread.session?.activeTurnId || thread.settledOverride === "settled")
                return;
              const createdAt = yield* nowIso;
              yield* setThreadSession({
                threadId: obligation.threadId,
                session: {
                  ...(thread.session ?? {
                    threadId: obligation.threadId,
                    providerName: null,
                    providerInstanceId: thread.modelSelection.instanceId,
                    runtimeMode: thread.runtimeMode,
                  }),
                  status: "error",
                  activeTurnId: null,
                  lastError: formatAutomaticResumptionPausedMessage(outcome.reason ?? ""),
                  failureKind: null,
                  updatedAt: createdAt,
                },
                ...(thread.session
                  ? {
                      expectedSession: {
                        updatedAt: thread.session.updatedAt,
                        activeTurnId: thread.session.activeTurnId,
                      },
                    }
                  : {}),
                createdAt,
              });
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("provider.recovery-pause-notice-failed", {
                  threadId: obligation.threadId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          }),
        );

    /**
     * Closes the background tasks the previous server process left open.
     *
     * Nothing a provider runs survives a restart, and a runtime that dies
     * never reports its tasks finished. Left open they read as live work: the
     * task panel lists them as running and the thread summary keeps the thread
     * "working" until they go quiet past the staleness window, after every app
     * update. Settling them at boot says what happened, once.
     */
    const settleBackgroundTasksFromPreviousProcess = Effect.fn(
      "settleBackgroundTasksFromPreviousProcess",
    )(function* () {
      const listOpen = projectionSnapshotQuery.listOpenBackgroundTasksBefore;
      if (listOpen === undefined) return;
      const tasks = yield* listOpen({
        before: DateTime.formatIso(DateTime.makeUnsafe(processStartedAtEpochMs)),
      });
      if (tasks.length === 0) return;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      for (const task of tasks) {
        yield* appendTaskStoppedActivity({
          threadId: task.threadId,
          taskId: RuntimeTaskId.make(task.taskId),
          createdAt,
          detail: "Solla Code restarted before this task finished.",
        });
      }
      yield* Effect.logInfo("provider.background-tasks.restart-settled", { count: tasks.length });
    });

    const replayMissingMuseTranscripts = Effect.fn("replayMissingMuseTranscripts")(function* () {
      const snapshot = yield* projectionSnapshotQuery.getShellSnapshot();
      const candidates = snapshot.threads
        .filter((thread) => needsMuseTranscriptReplay(thread, processStartedAtEpochMs))
        .sort((left, right) =>
          (right.latestTurn?.completedAt ?? "").localeCompare(left.latestTurn?.completedAt ?? ""),
        )
        .slice(0, 8);
      for (const candidate of candidates) {
        yield* Effect.gen(function* () {
          const current = yield* projectionSnapshotQuery.getThreadShellById(candidate.id);
          if (
            Option.isNone(current) ||
            !needsMuseTranscriptReplay(current.value, processStartedAtEpochMs) ||
            current.value.latestTurn?.turnId !== candidate.latestTurn?.turnId ||
            current.value.hasPendingApprovals ||
            current.value.hasPendingUserInput ||
            (current.value.latestUserMessageAt !== null &&
              current.value.latestUserMessageAt > (current.value.latestTurn?.completedAt ?? ""))
          )
            return;
          const binding = yield* providerSessionDirectory.getBinding(candidate.id);
          if (
            Option.isNone(binding) ||
            !getProviderOrchestrationCapabilities(binding.value.provider)
              .supportsTranscriptReplayRecovery ||
            binding.value.providerInstanceId !== current.value.modelSelection.instanceId ||
            binding.value.resumeCursor == null
          )
            return;
          const saved = binding.value.resumeCursor;
          const sessionId =
            typeof saved === "string"
              ? saved
              : typeof saved === "object" &&
                  saved !== null &&
                  "sessionId" in saved &&
                  typeof saved.sessionId === "string"
                ? saved.sessionId
                : null;
          if (!sessionId?.trim()) return;
          // A stored catalog read emits historical assistant snapshots only:
          // no native resume, session binding update, or model turn is permitted.
          if (
            (yield* providerService.listSessions()).some(
              (session) => session.threadId === candidate.id,
            )
          )
            return;
          yield* (
            providerService.replayStoredTranscript?.({
              threadId: candidate.id,
              providerInstanceId: current.value.modelSelection.instanceId,
            }) ?? Effect.void
          );
        }).pipe(
          Effect.timeout("30 seconds"),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            return Effect.logWarning("provider.muse-transcript-replay-failed", {
              threadId: candidate.id,
              cause: Cause.pretty(cause),
            });
          }),
        );
      }
    });

    let startupTranscriptReplay: Fiber.Fiber<void> | undefined;
    let startupTaskSettle: Fiber.Fiber<void> | undefined;

    const start: ProviderCommandReactorShape["start"] = Effect.fn("start")(function* () {
      yield* threadWorkScheduler.registerHandler(
        "active-turn-recovery",
        withRecoveryFailureNotice(withStaleWorkCheck(executeActiveTurnRecovery)),
      );
      yield* threadWorkScheduler.registerHandler(
        "startup-resume",
        withRecoveryFailureNotice(withStaleWorkCheck(executeStartupResume)),
      );
      yield* threadWorkScheduler.registerHandler(
        "agent-continuation",
        withRecoveryFailureNotice(withStaleWorkCheck(executeAgentContinuation)),
      );
      yield* threadWorkScheduler.registerHandler(
        "authentication-resume",
        withRecoveryFailureNotice(withStaleWorkCheck(executeAuthenticationResume)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.all([
          threadWorkScheduler.unregisterHandler("active-turn-recovery"),
          threadWorkScheduler.unregisterHandler("startup-resume"),
          threadWorkScheduler.unregisterHandler("agent-continuation"),
          threadWorkScheduler.unregisterHandler("authentication-resume"),
        ]).pipe(Effect.asVoid),
      );

      const processEvent = Effect.fn("processEvent")(function* (event: OrchestrationEvent) {
        yield* TxRef.update(domainEventsSeen, (count) => count + 1).pipe(Effect.tx);
        if (event.type === "thread.forked" && !pendingForks.has(String(event.payload.threadId))) {
          // Before the fork is queued: the scheduler may claim the thread's
          // first delivery while the worker is still busy with earlier events.
          pendingForks.set(String(event.payload.threadId), yield* Deferred.make<void>());
        }
        if ("threadId" in event.payload) {
          // Projection has committed this event before it reaches the reactor.
          // Wake receipt waiters on durable state changes rather than polling;
          // they re-read the exact receipt.
          yield* wakeDeliveryStateWaiters(event.payload.threadId);
        }
        if (event.type === "thread.deleted") {
          const threadKey = String(event.payload.threadId);
          historyRecoveriesByThread.delete(threadKey);
          messagesFollowingThreadSelection.delete(threadKey);
          forceSendBursts.delete(threadKey);
          threadModelSelections.delete(event.payload.threadId);
          providerSessionModelSelections.delete(event.payload.threadId);
          deferredSteerRetries.delete(event.payload.threadId);
          SessionAgentContext.clearSessionAgentContext(event.payload.threadId);
          sollaSkillsStore?.setEnabled(event.payload.threadId, false);
          projectCheckStore?.set(event.payload.threadId, null);
          return;
        }
        if (
          event.type === "thread.activity-appended" &&
          isQueueAcceptance(event.payload.activity)
        ) {
          const { threadId, activity } = event.payload;
          const burst = forceSendBursts.get(String(threadId));
          if (
            burst !== undefined &&
            burst.acceptedTurnId === undefined &&
            event.sequence > burst.afterSequence &&
            activity.turnId !== null &&
            activity.turnId !== burst.interruptedTurnId
          ) {
            burst.acceptedTurnId = activity.turnId;
            const thread = yield* resolveThread(threadId);
            // Running and delivery can arrive in either order. Whichever
            // arrives second releases the explicitly selected messages.
            if (thread?.session?.activeTurnId === activity.turnId) {
              for (const message of thread.messages) {
                if (canJoinForceSendTurn(thread, message.id)) {
                  yield* enqueueHeldMessageRelease(thread, message, event);
                }
              }
            }
          }
        }
        if (
          (event.type === "thread.activity-appended" &&
            event.payload.activity.kind === "task.completed" &&
            (event.payload.activity.payload as Record<string, unknown> | null)?.metadataOnly !==
              true) ||
          (event.type === "thread.session-set" &&
            event.payload.session.status === "running" &&
            event.payload.session.activeTurnId !== null)
        ) {
          const thread = yield* resolveThread(event.payload.threadId);
          if (thread) {
            // Let the normal delivery path check whether the current turn can
            // accept the message and whether an interruption would affect live tasks.
            for (const message of thread.messages) {
              yield* enqueueHeldMessageRelease(thread, message, event);
            }
          }
        }
        if (event.type === "thread.queued-turn-promote-requested") {
          return yield* promotionDispatcher.enqueue(event);
        }
        if (
          event.type === "thread.turn-interrupt-requested" ||
          event.type === "thread.session-stop-requested" ||
          // Force-send is a control action: it stops a turn. Sharing the
          // per-thread control lane is also what serialises concurrent
          // force-sends against each other and against Stop, so two of them
          // can never interleave their interrupt and release steps.
          event.type === "thread.queued-message-send-now-requested"
        ) {
          return yield* controlDispatcher.enqueue(event);
        }
        // Recorded on arrival, not behind the worker's queue: a send accepted in
        // the meantime compares against this and must see the newest choice.
        if (event.type === "thread.meta-updated") {
          if (event.payload.modelSelection !== undefined) {
            threadModelSelections.set(event.payload.threadId, event.payload.modelSelection);
          }
          return;
        }
        if (event.type === "thread.turn-start-requested" && (yield* isLiveUserSteer(event))) {
          return yield* steerDispatcher.enqueue(event);
        }
        if (
          event.type === "thread.runtime-mode-set" ||
          event.type === "thread.forked" ||
          event.type === "thread.message-sent" ||
          event.type === "thread.session-set" ||
          event.type === "thread.turn-start-requested" ||
          event.type === "thread.task-stop-requested" ||
          event.type === "thread.approval-response-requested" ||
          event.type === "thread.user-input-response-requested" ||
          event.type === "thread.plan-refresh-requested"
        ) {
          return yield* worker.enqueue(event);
        }
      });

      // Subscribe to the hot stream before start returns. An immediate user
      // message can otherwise publish before this consumer exists.
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, processEvent),
        { startImmediately: true },
      );
      const providerChanges = yield* providerRegistry.subscribeChanges;
      yield* Effect.forkScoped(
        Stream.runForEach(providerChanges, reconcileProviderAuthenticationPausesSafely),
      );
      yield* providerRegistry.getProviders.pipe(
        Effect.flatMap(reconcileProviderAuthenticationPausesSafely),
      );
      startupTaskSettle = yield* settleBackgroundTasksFromPreviousProcess().pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          return Effect.logWarning("provider.background-tasks.restart-settle-failed", {
            cause: Cause.pretty(cause),
          });
        }),
        Effect.forkScoped,
      );
      startupTranscriptReplay = yield* replayMissingMuseTranscripts().pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          return Effect.logWarning("provider.muse-transcript-replay-sweep-failed", {
            cause: Cause.pretty(cause),
          });
        }),
        Effect.forkScoped,
      );
      yield* threadWorkScheduler.start();
      yield* threadWorkScheduler.wake();
    });

    const drainQueuedWork = Effect.gen(function* () {
      yield* Effect.all(
        [worker.drain, controlDispatcher.drain, steerDispatcher.drain, promotionDispatcher.drain],
        { concurrency: "unbounded" },
      );
      yield* Effect.forEach(
        [...controlWorkers.values(), ...steerWorkers.values(), ...promotionWorkers.values()],
        (threadWorker) => threadWorker.drain,
        { concurrency: "unbounded", discard: true },
      );
    });

    return {
      start,
      drain: Effect.gen(function* () {
        if (startupTaskSettle) yield* Fiber.join(startupTaskSettle);
        if (startupTranscriptReplay) yield* Fiber.join(startupTranscriptReplay);
        while (true) {
          const eventsBeforeDrain = yield* TxRef.get(domainEventsSeen).pipe(Effect.tx);
          yield* drainQueuedWork;
          // A steer task can publish follow-up orchestration events after its
          // per-thread worker already reported idle. Wait for the task, yield
          // to the domain-event subscriber, and repeat until that causal wave
          // produces no new reactor input.
          yield* steerTasksDrain;
          yield* Effect.yieldNow;
          const eventsAfterDrain = yield* TxRef.get(domainEventsSeen).pipe(Effect.tx);
          if (eventsAfterDrain === eventsBeforeDrain) return;
        }
      }),
    } satisfies ProviderCommandReactorShape;
  });

export const makeProviderCommandReactorLive = (options?: ProviderCommandReactorLiveOptions) =>
  Layer.effect(ProviderCommandReactor, make(options));

export const ProviderCommandReactorLive = makeProviderCommandReactorLive();
