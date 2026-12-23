import { providerTextOf } from "../../messageSender.ts";
import { threadNextTurnInstanceId } from "@t3tools/shared/threadAssignment";
import { hasBackgroundHeldSelection, isHeldMessageId } from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import {
  isVibePromptMessageId,
  isVibeThreadId,
  isVibeWorkerThreadId,
  isVibeReviewThreadId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { AGENT_CONTINUE_PROMPT, emittedAgentStop } from "@t3tools/shared/agentMode";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  type ThreadWorkObligation,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import {
  type ThreadWorkExecutionOutcome,
  type ThreadWorkHandler,
} from "../../Services/ThreadWorkScheduler.ts";
import { VIBE_DEPLOY_ADMISSION_OPERATION } from "../../../provider/Errors.ts";
import { classifyDeferredRecoveryFailure } from "../../deferredRecovery.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  activeTurnWorkSourceId,
  agentLoopSignedOffSinceUserIntent,
  shouldDispatchStartupResume,
  shouldWaitForStartupResume,
  startupAutoResumeIds,
  STARTUP_RESUME_SIGNED_OFF_REASON,
} from "../../agentModeContinuation.ts";
import { browserTabCleanupSourceTurnId } from "@t3tools/shared/browserTabCleanup";
import {
  type TurnStartRequestedPayload,
  CLOSING_INTERRUPTED_TURN_REASON,
  PENDING_FORK_DELIVERY_REASON,
  BLOCKING_TURN_ENDED_REASON_PREFIX,
  BLOCKING_TURN_STILL_LISTED_RETRY_SECONDS,
  findProviderAdapterRequestError,
  isProviderRequestValidationFailure,
  isProviderValidationError,
  isRetryableUpstreamFailure,
  isLocalProviderControlPlaneTimeout,
  isLocalProviderResumeTimeout,
  isProviderContextRecoveryRequired,
  isSyntheticDispatchSuperseded,
  classifyTurnStartRecovery,
  interruptedBySilenceWatchdog,
  providerTurnFinishedWork,
  providerInteractionMode,
} from "../ProviderCommandReactor.logic.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";
import type { TurnControlHandlers } from "./turnControlHandlers.ts";
import type { RecoverySupervision } from "./recoverySupervision.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const isVibeWorkPrompt = (threadId: ThreadId, messageId: MessageId) =>
  (isVibeWorkerThreadId(threadId) || isVibeReviewThreadId(threadId)) &&
  isVibePromptMessageId(messageId);

export function makeActiveTurnRecovery(
  ctx: ProviderCommandReactorContext,
  turnControl: TurnControlHandlers,
  supervision: RecoverySupervision,
) {
  const {
    vibeStore,
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    providerRegistry,
    threadWorkObligations,
    threadModelSelections,
    pendingForks,
    forkHeldDeliveries,
    manualStopRequestedAt,
    queueKeepingInterrupts,
    appendProviderFailureActivity,
    appendQueuedTurnPromotionActivity,
    appendQueuedTurnHandoffActivity,
    formatFailureDetail,
    setThreadSessionErrorOnTurnStartFailure,
    resolveThread,
    sendTurnWithModelPolicy,
    heldMessageNeverSent,
    buildSendTurnRequestForThread,
    sendProjectedUserTurn,
    stopProviderSession,
    deliveryFollowsThreadSelection,
    getPersistedTurnStartContext,
  } = ctx;
  const {
    forceSendBursts,
    dispatchingMessages,
    waitingForBackgroundWorkReason,
    backgroundTaskInFlight,
    userSendInterruption,
    replaceProviderTurn,
    projectStorageCleanupEligibility,
  } = turnControl;
  const {
    retryWorkAfter15Seconds,
    retryFailureWork,
    retryTransientUpstreamWork,
    syntheticDispatchAdmission,
    recoverThreadWorkFailure,
    getPersistedProviderTurnForMessage,
    getPersistedProviderTurnById,
    waitForProviderTurnTerminal,
  } = supervision;

  /**
   * Silent-retry budget for failures that recover on a fresh attempt without
   * moving providers. A DeepCode turn that still overflows after shrinking
   * twice, or a Muse host that stalls twice in a row, is deterministic —
   * record it and stop instead of looping all day.
   */
  const DEFERRED_RETRY_MAX_ATTEMPTS = 2;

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
      // If the user explicitly clicked Stop (e.g., accidental double-tap while
      // the provider session was initializing), cancel cleanly instead of
      // writing a provider error that triggers the usage/failure pause card.
      const manualStopAt = manualStopRequestedAt.get(input.context.threadId);
      // An interrupt that kept the queue stopped only the turn it named, so what
      // it left behind on the thread says nothing about any other message.
      const endedTurn = queueKeepingInterrupts.get(input.context.threadId);
      const ownTurn =
        endedTurn?.turnId === undefined
          ? undefined
          : yield* getPersistedProviderTurnForMessage(
              input.context.threadId,
              input.context.messageId,
            ).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
      const stoppedByUser =
        (manualStopAt !== undefined && manualStopAt >= input.context.createdAt) ||
        (ownTurn !== undefined && ownTurn.turnId === endedTurn?.turnId) ||
        (thread?.session?.status === "stopped" &&
          thread.session.lastError === null &&
          thread.session.updatedAt !== endedTurn?.createdAt &&
          thread.session.updatedAt >= input.context.createdAt) ||
        (thread?.latestTurn?.state === "interrupted" &&
          thread.latestTurn.turnId !== endedTurn?.turnId &&
          thread.latestTurn.requestedAt >= input.context.createdAt);
      if (stoppedByUser) {
        return {
          state: "cancelled" as const,
          reason: "stopped by user during turn initialization",
        };
      }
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
      // A local startup timeout closes the worker before any prompt is sent.
      // Keep the same delivery owner through one backoff so Vibe never races
      // a second turn against the first or publishes an interim failure.
      if (
        !manualProviderSwitchFailed &&
        input.attempt < DEFERRED_RETRY_MAX_ATTEMPTS &&
        isVibeWorkPrompt(input.context.threadId, input.context.messageId) &&
        isLocalProviderControlPlaneTimeout(input.cause)
      ) {
        return yield* retryFailureWork(detail, input.attempt);
      }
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
      // Sleeping work still owns the prompt. Publishing a session error here
      // leaves a failure in replay even if the next attempt succeeds.
      if (outcome.state === "sleeping") return outcome;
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
      if (queueKeepingInterrupts.get(obligation.threadId)?.closing === true) {
        // Sent now, the message would go to a session that is about to close.
        return {
          state: "sleeping" as const,
          nextAttemptAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 1 })),
          reason: CLOSING_INTERRUPTED_TURN_REASON,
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
        // A Vibe prompt's durable request can outlive a gap in its read model.
        // Keep the same obligation so a concurrent interrupt still cancels it.
        if (isVibeWorkPrompt(obligation.threadId, messageId)) {
          return yield* retryFailureWork(
            "Vibe chat has not been projected yet",
            obligation.attempt,
          );
        }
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
          return yield* retryWorkAfter15Seconds("waiting until the chat is available for cleanup");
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

      // Check the account this delivery will run on, not the one the work
      // row was filed under: the chat may have moved off that account (its
      // sign-in expired, say) since the message was queued.
      const deliveryInstanceId =
        context.payload.modelSelection?.instanceId ?? threadNextTurnInstanceId(thread);
      const provider = (yield* providerRegistry.getProviders).find(
        (candidate) => candidate.instanceId === deliveryInstanceId,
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
      const completedTurnNeedsResume =
        isResumeWork &&
        persistedWorkTurn?.state === "completed" &&
        !providerTurnFinishedWork(thread, persistedWorkTurn.turnId);
      if (persistedWorkTurn?.state === "completed" && !completedTurnNeedsResume) {
        return { state: "completed" as const };
      }
      if (persistedWorkTurn?.state === "interrupted") {
        // Reuse the existing synthetic delivery and its atomic admission check.
        // Do not revive a second interruption of the recovery delivery itself.
        if (
          recoveryTurn !== undefined ||
          !sourceTurnAlreadyStarted ||
          context.hasLaterRealUserTurn ||
          !interruptedBySilenceWatchdog(
            thread,
            persistedWorkTurn.turnId,
            manualStopRequestedAt.get(thread.id),
          )
        ) {
          return { state: "cancelled" as const, reason: "recovery turn was interrupted" };
        }
        if (isVibeWorkerThreadId(thread.id)) {
          const item = Option.getOrUndefined(yield* vibeStore.getItemByWorkerThread(thread.id));
          if (!item || item.status !== "working" || item.submittedAt !== null) {
            return { state: "cancelled" as const, reason: "builder no longer awaiting work" };
          }
        } else if (isVibeReviewThreadId(thread.id)) {
          // A startup resume has a synthetic message id. Its original prompt
          // must still own the active ungraded round, even in a reused chat.
          const review = Option.getOrUndefined(yield* vibeStore.getReviewByThread(thread.id));
          if (
            !review ||
            review.status !== "running" ||
            review.grades.length > 0 ||
            review.promptMessageId !== (admissionSourceMessageId ?? messageId)
          ) {
            return { state: "cancelled" as const, reason: "review no longer awaiting grades" };
          }
          const item = Option.getOrUndefined(yield* vibeStore.getItem(review.itemId));
          if (item?.status !== "reviewing" || item.activeReviewId !== review.reviewId) {
            return { state: "cancelled" as const, reason: "review no longer active" };
          }
        } else if (isVibeThreadId(thread.id)) {
          return { state: "cancelled" as const, reason: "recovery turn was interrupted" };
        }
        if (isVibeThreadId(thread.id)) {
          const cause = yield* vibeStore.turnInterruption(thread.id, persistedWorkTurn.turnId);
          if (typeof cause !== "number") {
            return { state: "cancelled" as const, reason: "Vibe restart no longer current" };
          }
        }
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
            messageText: thread.interactionMode === "agent" ? AGENT_CONTINUE_PROMPT : RESUME_PROMPT,
            modelSelection: thread.modelSelection,
            interactionMode: providerInteractionMode(thread.interactionMode),
            createdAt: yield* nowIso,
          }).pipe(Effect.flatMap((request) => sendTurnWithModelPolicy(request, resumeSendOptions)))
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
        if (!isResumeWork) return { state: "completed" as const };
        const reason = "provider startup resume left no running session to supervise";
        // An acknowledged restart without a live session must not keep
        // replaying the same watchdog receipt indefinitely.
        return persistedWorkTurn?.state === "interrupted"
          ? yield* retryFailureWork(reason, obligation.attempt)
          : yield* retryWorkAfter15Seconds(reason);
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
        for (const reason of cause.reasons) {
          if (
            Cause.isFailReason(reason) &&
            isProviderValidationError(reason.error) &&
            reason.error.operation === VIBE_DEPLOY_ADMISSION_OPERATION
          ) {
            const detail = reason.error.issue;
            return nowIso.pipe(
              Effect.flatMap((createdAt) =>
                recordActiveTurnFailure({
                  threadId: obligation.threadId,
                  ...(messageId !== null ? { messageId } : {}),
                  deliveryCancelled: true,
                  detail,
                  failureKind: null,
                  createdAt,
                }),
              ),
              Effect.as({ state: "cancelled" as const, reason: detail }),
            );
          }
        }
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

  return {
    DEFERRED_RETRY_MAX_ATTEMPTS,
    recordActiveTurnFailure,
    recoverActiveTurnFailure,
    executeActiveTurnRecovery,
    executeStartupResume,
  };
}

export type ActiveTurnRecovery = ReturnType<typeof makeActiveTurnRecovery>;
