import { providerTextOf } from "../../messageSender.ts";
import {
  hasBackgroundHeldSelection,
  isHeldMessageId,
  removedHeldMessageIds,
} from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import {
  CommandId,
  EventId,
  MessageId,
  ModelSelection,
  type OrchestrationEvent,
  type OrchestrationThread,
  type ProviderInstanceId,
  type OrchestrationSession,
  ThreadId,
  type ProviderSession,
  type TurnId,
} from "@t3tools/contracts";
import {
  isResponseApprovalResponseMessageId,
  RESPONSE_APPROVAL_QUESTION_ID,
} from "@t3tools/shared/responseApprovalPrompt";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "@t3tools/shared/settingsPrompt";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { resolveThreadWorkspaceCwd } from "../../../checkpointing/Utils.ts";
import { type ProviderServiceNativeDispatchRoute } from "../../../provider/Services/ProviderService.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import {
  activeTurnWorkSourceId,
  agentContinuationShouldAwaitBackgroundTask,
  isAgentAutoResumeMessageId,
  startupResumeSourceTurnId,
  threadWorkObligationId,
} from "../../agentModeContinuation.ts";
import {
  type ProviderIntentEvent,
  type TurnStartRequestedEvent,
  turnStartKeyForEvent,
  threadMessageWindowMayBeTruncated,
  isPersonIntentMessage,
  canReplaceThreadTitle,
  queuedPromotionCoveredMessageIds,
  findOpenResponseApprovalRequestIds,
  providerInteractionMode,
} from "../ProviderCommandReactor.logic.ts";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
import type { ProviderCommandReactorContext } from "./reactorContext.ts";

export function makeTurnControlHandlers(
  ctx: ProviderCommandReactorContext,
  hooks: {
    readonly enqueueSteerEvent: (event: TurnStartRequestedEvent) => Effect.Effect<void>;
  },
) {
  const {
    processStartedAtEpochMs,
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    threadWorkObligations,
    threadWorkScheduler,
    serverCommandId,
    serverEventId,
    hasHandledTurnStartRecently,
    threadModelSelections,
    deferredSteerRetries,
    modelSelectionStillRequested,
    appendProviderFailureActivity,
    appendQueuedTurnPromotionActivity,
    appendQueuedTurnHandoffActivity,
    formatFailureDetail,
    setThreadSession,
    resolveProject,
    resolveThread,
    sendTurnWithModelPolicy,
    heldMessageNeverSent,
    buildSendTurnRequestForThread,
    maybeGenerateAndRenameWorktreeBranchForFirstTurn,
    maybeGenerateThreadTitleForFirstTurn,
    reconcileStaleSteerTarget,
    appendTaskStoppedActivity,
    stopProviderSession,
    waitForMessageDelivery,
    followThreadSelection,
    getPersistedTurnStartContext,
  } = ctx;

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

  const projectStorageCleanupEligibility = Effect.fn("projectStorageCleanupEligibility")(function* (
    threadId: ThreadId,
  ) {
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
  });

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
      (candidate) => candidate.threadId === event.payload.threadId && candidate.status !== "closed",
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
        yield* Effect.logWarning("provider cooperative interrupt required a forced session stop", {
          threadId: event.payload.threadId,
          detail: cooperativeInterruptFailure,
        });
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
    yield* hooks.enqueueSteerEvent({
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
        Option.exists(existingRow, (row) => row.blockedReason === QUEUED_MESSAGE_REMOVED_REASON) ||
        thread.messages.some((entry) => entry.id === messageId && entry.queueState === "removed")
      )
        return;
      // The thread snapshot is bounded, so an old queued message can be absent
      // from `messages` while still being real -- and an old queued message is
      // exactly what this button is for. A durable obligation row is proof it
      // existed, so either witness is enough. Refusing on the snapshot alone
      // would reintroduce the hole the decider deliberately leaves open.
      if (!thread.messages.some((entry) => entry.id === messageId) && Option.isNone(existingRow)) {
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

  return {
    releaseInterruptedTurnOwnership,
    FORCE_SEND_BURST_STALE_MS,
    forceSendBursts,
    isQueueAcceptance,
    canJoinForceSendTurn,
    dispatchingMessages,
    waitingForBackgroundWorkReason,
    backgroundTaskInFlight,
    userSendInterruption,
    replaceProviderTurn,
    projectStorageCleanupEligibility,
    projectStorageCleanupCanRun,
    processTurnStartRequested,
    processTaskStopRequested,
    processTurnInterruptRequested,
    enqueueHeldMessageRelease,
    processQueuedMessageSendNowRequested,
    processQueuedTurnPromoteRequested,
  };
}

export type TurnControlHandlers = ReturnType<typeof makeTurnControlHandlers>;
