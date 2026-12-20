import { formatVibeChatInactiveDetail } from "@t3tools/shared/vibe";
import {
  CommandId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationThread,
  type TurnId,
} from "@t3tools/contracts";
import {
  hasBackgroundHeldSelection,
  isHeldMessageId,
  removedHeldMessageIds,
} from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import { isResponseRequestNudgeMessageId } from "@t3tools/shared/responseApprovalPrompt";
import { isBrowserTabCleanupMessageId } from "@t3tools/shared/browserTabCleanup";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "@t3tools/shared/settingsPrompt";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import { activeTurnWorkSourceId, threadWorkObligationId } from "../../agentModeContinuation.ts";
import {
  queuedPromotionCoveredMessageIds,
  type ProviderIntentEvent,
  type TurnStartRequestedEvent,
} from "../ProviderCommandReactor.logic.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";
import type { TurnControlUtilities } from "./turnControlUtilities.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export function makeQueuedMessageHandlers(
  ctx: ProviderCommandReactorContext,
  utilities: TurnControlUtilities,
  hooks: {
    readonly enqueueSteerEvent: (event: TurnStartRequestedEvent) => Effect.Effect<void>;
  },
) {
  const {
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    vibeStore,
    threadWorkObligations,
    threadWorkScheduler,
    serverCommandId,
    serverEventId,
    appendProviderFailureActivity,
    appendQueuedTurnPromotionActivity,
    formatFailureDetail,
    resolveThread,
    heldMessageNeverSent,
    stopProviderSession,
    followThreadSelection,
    getPersistedTurnStartContext,
  } = ctx;

  const {
    releaseInterruptedTurnOwnership,
    FORCE_SEND_BURST_STALE_MS,
    forceSendBursts,
    canJoinForceSendTurn,
  } = utilities;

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
    if (message.role !== "user") return;
    const isHeldQueued = isHeldMessageId(message.id) && message.queueState === "queued";
    const isPendingNonHeldUserSend =
      !isHeldQueued &&
      trigger.type === "thread.session-set" &&
      message.queueState !== "removed" &&
      message.inputOrigin !== "agent-loop" &&
      !isProjectStorageCleanupMessageId(message.id) &&
      !isResponseRequestNudgeMessageId(String(message.id)) &&
      !isBrowserTabCleanupMessageId(String(message.id));
    if (!isHeldQueued && !isPendingNonHeldUserSend) return;
    if (vibeStore.getActiveComposerLockForThread) {
      const activeLock = yield* vibeStore
        .getActiveComposerLockForThread(thread.id)
        .pipe(Effect.orElseSucceed(() => true));
      if (activeLock) return;
    }
    // Parked and delivered rows must stay put. A claimed or executing send
    // is owned by the scheduler, even if the provider announces it before its receipt.
    const owner = yield* threadWorkObligations.getByKey({
      threadId: thread.id,
      sourceTurnId: activeTurnWorkSourceId(message.id),
      kind: "active-turn-recovery",
    });
    if (isPendingNonHeldUserSend) {
      if (
        Option.isNone(owner) ||
        (owner.value.state !== "pending" &&
          !(
            owner.value.state === "sleeping" &&
            owner.value.blockedReason === ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON
          ))
      ) {
        return;
      }
    } else if (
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

      if (vibeStore.getActiveComposerLockForThread) {
        const activeLock = yield* vibeStore
          .getActiveComposerLockForThread(threadId)
          .pipe(
            Effect.orElseSucceed(() => ({ message: "Could not verify the Vibe chat assignment." })),
          );
        if (activeLock) {
          yield* appendProviderFailureActivity({
            threadId,
            kind: "provider.turn.start.failed",
            delivery: { messageId, cancelled: true },
            summary: activeLock.message,
            detail: formatVibeChatInactiveDetail("wait", activeLock.message),
            turnId: null,
            createdAt: event.payload.createdAt,
          });
          return;
        }
      }

      if (vibeStore.processes) {
        yield* vibeStore.processes
          .activateQueuedForUserResume(threadId)
          .pipe(Effect.ignoreCause({ log: true }));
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

  const processCapacityQueuePromoteRequested = Effect.fn("processCapacityQueuePromoteRequested")(
    function* (
      event: Extract<ProviderIntentEvent, { type: "thread.capacity-queue-promote-requested" }>,
    ) {
      const threadId = event.payload.threadId;
      const fallbackResult: import("../../../provider/Services/ProviderAdapter.ts").ProviderCapacityQueuePromoteResult =
        { promoted: false, reason: "not-waiting" };
      const result = yield* (
        providerService.promoteWaitingTurn?.({ threadId }) ?? Effect.succeed(fallbackResult)
      ).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          return Effect.logWarning("provider.capacity-queue.promote.failed", {
            threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(fallbackResult));
        }),
      );
      yield* Effect.logInfo("provider.capacity-queue.promote.result", {
        threadId,
        promoted: result.promoted,
        reason: result.reason ?? null,
        queuePosition: result.queuePosition ?? null,
        queueTotal: result.queueTotal ?? null,
      });
      const thread = yield* resolveThread(threadId);
      if (thread) {
        yield* threadWorkScheduler.wake(
          thread.modelSelection.instanceId ?? thread.session?.providerInstanceId,
        );
      }
    },
  );

  return {
    enqueueHeldMessageRelease,
    processQueuedMessageSendNowRequested,
    processQueuedTurnPromoteRequested,
    processCapacityQueuePromoteRequested,
  };
}
