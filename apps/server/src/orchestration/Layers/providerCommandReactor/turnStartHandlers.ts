import {
  ApprovalRequestId,
  CommandId,
  EventId,
  MessageId,
  isVibeThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  isProjectStorageCleanupMessageId,
  isTextingNudgeMessageId,
} from "@t3tools/shared/automaticMessages";
import { isHeldMessageId } from "@t3tools/shared/heldMessages";
import { isResumePrompt } from "@t3tools/shared/resumePrompt";
import { formatVibeChatInactiveDetail, isVibeAutomatedPromptMessageId } from "@t3tools/shared/vibe";
import {
  isResponseApprovalResponseMessageId,
  isResponseRequestNudgeMessageId,
} from "@t3tools/shared/responseApprovalPrompt";
import { isPersonOnlyQuestionRequestId } from "@t3tools/shared/userQuestionPrompt";
import {
  applyOwnerChatInstruction,
  isOwnerInstructionMessageId,
  isVibeSteerToBuilder,
  recordOwnerAnswer,
} from "../../../vibe/ownerDecisions.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import { resolveThreadWorkspaceCwd } from "../../../checkpointing/Utils.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import type { ProviderServiceNativeDispatchRoute } from "../../../provider/Services/ProviderService.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  activeTurnWorkSourceId,
  isAgentAutoResumeMessageId,
  startupResumeSourceTurnId,
} from "../../agentModeContinuation.ts";
import { providerTextOf } from "../../messageSender.ts";
import {
  buildChatReplyUserInputAnswers,
  canReplaceThreadTitle,
  findOpenChatReplyUserInputRequests,
  isPersonIntentMessage,
  isUserInputContinuationMessageId,
  providerInteractionMode,
  threadMessageWindowMayBeTruncated,
  turnStartKeyForEvent,
  type ProviderIntentEvent,
  type TurnStartRequestedEvent,
} from "../ProviderCommandReactor.logic.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";
import type { TurnControlUtilities } from "./turnControlUtilities.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export function makeTurnStartHandlers(
  ctx: ProviderCommandReactorContext,
  utilities: TurnControlUtilities,
  hooks?: {
    readonly enqueueSteerEvent: (event: TurnStartRequestedEvent) => Effect.Effect<void>;
  },
) {
  const {
    orchestrationEngine,
    providerService,
    vibeStore,
    threadWorkObligations,
    threadWorkScheduler,
    serverCommandId,
    hasHandledTurnStartRecently,
    threadModelSelections,
    queueKeepingInterrupts,
    deferredSteerRetries,
    modelSelectionStillRequested,
    appendProviderFailureActivity,
    appendQueuedTurnPromotionActivity,
    appendQueuedTurnHandoffActivity,
    resolveProject,
    resolveThread,
    sendTurnWithModelPolicy,
    heldMessageNeverSent,
    buildSendTurnRequestForThread,
    maybeGenerateAndRenameWorktreeBranchForFirstTurn,
    maybeGenerateThreadTitleForFirstTurn,
    reconcileStaleSteerTarget,
    waitForMessageDelivery,
  } = ctx;

  const {
    releaseInterruptedTurnOwnership,
    forceSendBursts,
    canJoinForceSendTurn,
    dispatchingMessages,
    waitingForBackgroundWorkReason,
    backgroundTaskInFlight,
    userSendInterruption,
    replaceProviderTurn,
    projectStorageCleanupCanRun,
  } = utilities;

  const refusedSteerKeys = new Set<string>();
  const noteRefusedSteerOnTurn = (threadId: string, turnId: string, messageId: string) => {
    const key = `${threadId}:${turnId}:${messageId}`;
    refusedSteerKeys.add(key);
    if (refusedSteerKeys.size > 256) {
      const oldest = refusedSteerKeys.values().next().value;
      if (oldest !== undefined) refusedSteerKeys.delete(oldest);
    }
  };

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
        delivery: { messageId: event.payload.messageId, cancelled: true },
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

    // A real human chat reply (or inline Vibe steer) supersedes any open
    // question card on this thread so replying directly clears both the card
    // and any pending Vibe "Needs you" / push state.
    const isDirectHumanChatReply =
      isPersonIntentMessage(message) &&
      message.inputOrigin !== "agent-loop" &&
      !isUserInputContinuationMessageId(String(message.id));
    const openChatReplyQuestions = isDirectHumanChatReply
      ? findOpenChatReplyUserInputRequests(thread.activities)
      : [];

    // Assignment can change after dispatch. A wait refusal also prevents
    // recovery supervision from replaying this message after the lock lifts.
    if (
      isDirectHumanChatReply &&
      !isVibeAutomatedPromptMessageId(String(message.id)) &&
      vibeStore.getActiveComposerLockForThread
    ) {
      const activeLock = yield* vibeStore
        .getActiveComposerLockForThread(event.payload.threadId)
        .pipe(
          Effect.orElseSucceed(() => ({ message: "Could not verify the Vibe chat assignment." })),
        );
      if (activeLock) {
        const detail = formatVibeChatInactiveDetail("wait", activeLock.message);
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          delivery: { messageId: event.payload.messageId, cancelled: true },
          summary: activeLock.message,
          detail,
          turnId: null,
          createdAt: event.payload.createdAt,
        });
        return;
      }
    }
    const isExplicitUserResume =
      message.role === "user" &&
      isResumePrompt(message.text) &&
      message.inputOrigin !== "agent-loop" &&
      !isAgentAutoResumeMessageId(String(message.id)) &&
      startupResumeSourceTurnId({ threadId: thread.id, messageId: message.id }) === null;

    if (
      vibeStore.processes &&
      ((isPersonIntentMessage(message) &&
        !isResponseApprovalResponseMessageId(String(message.id))) ||
        isExplicitUserResume)
    ) {
      yield* vibeStore.processes
        .activateQueuedForUserResume(event.payload.threadId)
        .pipe(Effect.ignoreCause({ log: true }));
    }

    // Words the owner sends to a Vibe role's chat can answer its open card, and
    // can take back a waiver an earlier card gave.
    const ownerWords =
      isDirectHumanChatReply &&
      message.senderThreadId === undefined &&
      isOwnerInstructionMessageId(String(message.id));
    if (ownerWords) {
      yield* applyOwnerChatInstruction(vibeStore, {
        threadId: thread.id,
        text: message.text,
        sequence: event.sequence,
      });
      for (const request of openChatReplyQuestions) {
        // The board already keeps a steer to the Builder as a steering note.
        if (isVibeSteerToBuilder(thread.id, message.id)) break;
        if (isPersonOnlyQuestionRequestId(request.requestId) && isExplicitUserResume) continue;
        yield* recordOwnerAnswer(
          vibeStore,
          {
            threadId: thread.id,
            requestId: request.requestId,
            answers: buildChatReplyUserInputAnswers(request, message.text),
            sequence: event.sequence,
            messageId: message.id,
          },
          // The message itself carries the answer, whatever becomes of the card.
          Effect.succeed(true),
        );
      }
    }

    const resolveQuestionCardInChat = (request: (typeof openChatReplyQuestions)[number]) => {
      const idPrefix =
        request.kind === "response-approval"
          ? "response-approval-resolved"
          : "user-input-chat-resolved";
      return orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:${idPrefix}:${request.requestId}`),
          threadId: event.payload.threadId,
          activity: {
            id: EventId.make(`${idPrefix}:${request.requestId}`),
            tone: "info",
            kind: "user-input.resolved",
            summary: "Answered in chat",
            payload: {
              requestId: request.requestId,
              answers: buildChatReplyUserInputAnswers(request, message.text),
            },
            turnId: null,
            createdAt: event.payload.createdAt,
          },
          createdAt: event.payload.createdAt,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    };
    for (const request of openChatReplyQuestions) {
      // Another chat's message or a Resume is not the person answering.
      if (
        isPersonOnlyQuestionRequestId(request.requestId) &&
        (!ownerWords || isExplicitUserResume)
      ) {
        continue;
      }
      if (request.kind === "response-approval" || request.kind === "durable-question") {
        yield* resolveQuestionCardInChat(request);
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

      if (
        !isVibeThreadId(thread.id) &&
        canReplaceThreadTitle(thread.title, event.payload.titleSeed)
      ) {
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
    // The turn it could join is being shut down. Its work row delivers it after.
    if (queueKeepingInterrupts.get(thread.id)?.closing === true) return;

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

    // Native provider question cards (e.g. ask_question / AskUserQuestion) hold
    // an active callback in the adapter. Claim the turn-delivery obligation
    // before routing the reply into that callback (matching live steering) so
    // a slow adapter cannot double-deliver the same message, and revert it to
    // pending if the callback is stale and fallback turn delivery is needed.
    const openProviderQuestions = openChatReplyQuestions.filter(
      (request) => request.kind === "provider-question",
    );
    if (openProviderQuestions.length > 0) {
      const canSwallowDelivery =
        liveProviderSession !== undefined &&
        !replacesSession &&
        (message.attachments?.length ?? 0) === 0;
      const answerObligationKey = {
        threadId: event.payload.threadId,
        sourceTurnId: activeTurnWorkSourceId(event.payload.messageId),
        kind: "active-turn-recovery",
      } as const;
      let claimedObligation: { readonly obligationId: string; readonly attempt: number } | null =
        null;
      if (canSwallowDelivery) {
        const parked = yield* threadWorkObligations.getByKey(answerObligationKey);
        if (
          Option.isSome(parked) &&
          (parked.value.state === "pending" ||
            parked.value.state === "claimed" ||
            parked.value.state === "executing" ||
            parked.value.state === "sleeping")
        ) {
          const claimed = yield* threadWorkObligations
            .transition({
              obligationId: parked.value.obligationId,
              expectedState: parked.value.state,
              expectedAttempt: parked.value.attempt,
              state: "completed",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
              updatedAt: yield* nowIso,
            })
            .pipe(Effect.orElseSucceed(() => false));
          if (claimed) {
            claimedObligation = {
              obligationId: parked.value.obligationId,
              attempt: parked.value.attempt,
            };
          }
        }
      }
      let answeredLiveProviderQuestion = false;
      for (const request of openProviderQuestions) {
        if (liveProviderSession !== undefined && !replacesSession) {
          const delivered = yield* providerService
            .respondToUserInput({
              threadId: event.payload.threadId,
              requestId: ApprovalRequestId.make(request.requestId),
              answers: buildChatReplyUserInputAnswers(request, message.text),
            })
            .pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(false),
              ),
            );
          if (delivered) {
            answeredLiveProviderQuestion = true;
            continue;
          }
        }
        yield* resolveQuestionCardInChat(request);
      }
      if (answeredLiveProviderQuestion && canSwallowDelivery) {
        if (claimedObligation !== null) {
          yield* threadWorkObligations
            .transition({
              obligationId: claimedObligation.obligationId,
              expectedState: "completed",
              expectedAttempt: claimedObligation.attempt,
              expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
              state: "completed",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              updatedAt: yield* nowIso,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        return;
      }
      if (claimedObligation !== null) {
        yield* threadWorkObligations
          .transition({
            obligationId: claimedObligation.obligationId,
            expectedState: "completed",
            expectedAttempt: claimedObligation.attempt,
            expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
            state: "pending",
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            updatedAt: yield* nowIso,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }

    // Housekeeping can use the provider's existing input channel, but must never
    // replace or stop an active turn to make room for itself.
    if (
      (storageCleanup || isTextingNudgeMessageId(event.payload.messageId)) &&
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
          ((replacesSession && (liveProviderSession !== undefined || activeTurnId !== undefined)) ||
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
          // Preserve strict per-chat FIFO order: never let a later live-steer
          // message overtake an earlier non-held user message that is still
          // queued behind this turn and hasn't already been refused on it
          // (for example, an earlier message queued before a response-request
          // nudge started the turn). Explicit force-send bursts manage their
          // own selected messages directly.
          if (
            !storageCleanup &&
            !isResponseRequestNudgeMessageId(String(event.payload.messageId)) &&
            !canJoinForceSendTurn(thread, event.payload.messageId) &&
            threadWorkObligations.listPendingUserDeliveriesBefore
          ) {
            const earlierPending = yield* threadWorkObligations
              .listPendingUserDeliveriesBefore({
                threadId: event.payload.threadId,
                beforeCreatedAt: event.payload.createdAt,
                excludeSourceTurnId: steerObligationKey.sourceTurnId,
              })
              .pipe(Effect.orElseSucceed(() => []));
            const currentThread =
              earlierPending.length > 0
                ? ((yield* resolveThread(event.payload.threadId)) ?? thread)
                : thread;
            const currentMessageIndex = currentThread.messages.findIndex(
              (entry) => entry.id === event.payload.messageId,
            );
            const deliveredIds = new Set(
              currentThread.activities
                .filter((activity) => activity.kind === "message.delivered")
                .map((activity) => (activity.payload as Record<string, unknown> | null)?.messageId)
                .filter((id): id is string => typeof id === "string"),
            );
            const blockingEarlier = earlierPending.filter((row) => {
              const earlierMessageId = activeTurnMessageIdFromSourceTurnId(row.sourceTurnId);
              if (
                earlierMessageId === null ||
                earlierMessageId === event.payload.messageId ||
                isHeldMessageId(earlierMessageId) ||
                deliveredIds.has(String(earlierMessageId)) ||
                refusedSteerKeys.has(
                  `${event.payload.threadId}:${targetTurnId}:${earlierMessageId}`,
                )
              ) {
                return false;
              }
              const earlierIndex = currentThread.messages.findIndex(
                (entry) =>
                  entry.id === earlierMessageId &&
                  entry.role === "user" &&
                  entry.queueState !== "removed",
              );
              if (earlierIndex === -1) return false;
              return currentMessageIndex === -1 || earlierIndex < currentMessageIndex;
            });
            if (blockingEarlier.length > 0) {
              yield* Effect.logInfo("provider.steer.waiting-for-earlier-queued-message", {
                threadId: event.payload.threadId,
                messageId: event.payload.messageId,
                earlierMessageIds: blockingEarlier.map((row) =>
                  activeTurnMessageIdFromSourceTurnId(row.sourceTurnId),
                ),
              });
              const isFifoRetry = String(event.commandId ?? "").startsWith("fifo-steer-after:");
              if (!retry && !isFifoRetry && hooks?.enqueueSteerEvent) {
                for (const row of blockingEarlier) {
                  const earlierMessageId = activeTurnMessageIdFromSourceTurnId(row.sourceTurnId);
                  if (!earlierMessageId) continue;
                  const earlierContext = yield* ctx.getPersistedTurnStartContext(
                    event.payload.threadId,
                    MessageId.make(String(earlierMessageId)),
                  );
                  if (Option.isSome(earlierContext)) {
                    yield* hooks.enqueueSteerEvent({
                      ...event,
                      commandId: CommandId.make(
                        `fifo-steer-earlier:${event.eventId}:${earlierMessageId}`,
                      ),
                      payload: earlierContext.value.payload,
                    });
                  }
                }
                yield* hooks.enqueueSteerEvent({
                  ...event,
                  commandId: CommandId.make(
                    `fifo-steer-after:${event.eventId}:${event.payload.messageId}`,
                  ),
                });
              }
              yield* threadWorkScheduler.wake(
                event.payload.modelSelection?.instanceId ??
                  currentThread.session?.providerInstanceId ??
                  currentThread.modelSelection.instanceId,
              );
              return;
            }
          }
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
            // Work held for a provider slot gets a turn of its own later; it
            // must not ride along in the turn of a message that passed it.
            (parked.value.state === "pending" &&
              parked.value.blockedReason === WAITING_FOR_PROVIDER_CAPACITY_REASON) ||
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
                    parked.value.blockedReason === ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON)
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
                noteRefusedSteerOnTurn(
                  String(event.payload.threadId),
                  String(targetTurnId),
                  String(event.payload.messageId),
                );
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
                  .pipe(Effect.ignoreCause({ log: true }));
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

  return {
    processTurnStartRequested,
  };
}
