import { followBackgroundTurnLimits } from "./providerCommandReactor/backgroundTurnLimits.ts";
import { followSharedBackend } from "./providerCommandReactor/sharedBackendHandoff.ts";
import { getProviderOrchestrationCapabilities } from "../../provider/providerCapabilities.ts";
import { isHeldMessageId, removedHeldMessageIds } from "@t3tools/shared/heldMessages";
import {
  isProjectStorageCleanupMessageId,
  isTextingNudgeMessageId,
} from "@t3tools/shared/automaticMessages";
import {
  MessageId,
  type OrchestrationEvent,
  ThreadId,
  type ServerProvider,
  type TurnId,
  RuntimeTaskId,
} from "@t3tools/contracts";
import { emittedAgentStop, isProviderAuthenticationFailure } from "@t3tools/shared/agentMode";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TxRef from "effect/TxRef";
import {
  makeDrainableWorker,
  makeKeyedDrainableWorker,
  type DrainableWorker,
} from "@t3tools/shared/DrainableWorker";

import { increment, orchestrationEventsProcessedTotal } from "../../observability/Metrics.ts";
import * as SessionAgentContext from "../../provider/sessionAgentContext.ts";
import { formatAutomaticResumptionPausedMessage } from "../../provider/providerFailureMessage.ts";
import { type ThreadWorkObligation } from "../../persistence/Services/ThreadWorkObligations.ts";
import { type ThreadWorkHandler } from "../Services/ThreadWorkScheduler.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  outstandingBackgroundTasks,
  agentLoopSignedOffSinceUserIntent,
} from "../agentModeContinuation.ts";
import { isPersonStop } from "../turnInterrupts.ts";
import { isBrowserTabCleanupMessageId } from "@t3tools/shared/browserTabCleanup";
import { isProjectCheckMessageId } from "@t3tools/shared/projectCheck";
import { describeOutOfMemoryExit } from "@t3tools/shared/serverExit";
import { isResponseRequestNudgeMessageId } from "@t3tools/shared/responseApprovalPrompt";
import {
  heldMessageReleaseKind,
  type ProviderIntentEvent,
  type AssistantMessageSentEvent,
  type TurnStartRequestedEvent,
  type QueuedTurnPromoteRequestedEvent,
  queuedPromotionCoveredMessageIds,
  isDirectUserSteerCandidate,
  needsMuseTranscriptReplay,
} from "./ProviderCommandReactor.logic.ts";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
import {
  makeProviderCommandReactorContext,
  type ProviderCommandReactorLiveOptions,
} from "./providerCommandReactor/reactorContext.ts";
import { makeTurnControlHandlers } from "./providerCommandReactor/turnControlHandlers.ts";
import { makeApprovalAndForkHandlers } from "./providerCommandReactor/approvalAndForkHandlers.ts";
import { makeRecoveryWorkHandlers } from "./providerCommandReactor/recoveryWorkHandlers.ts";

export type { ProviderCommandReactorLiveOptions } from "./providerCommandReactor/reactorContext.ts";

const make = (options?: ProviderCommandReactorLiveOptions) =>
  Effect.gen(function* () {
    const ctx = yield* makeProviderCommandReactorContext(options);
    const {
      processStartedAtEpochMs,
      serverConfig,
      orchestrationEngine,
      projectionSnapshotQuery,
      providerService,
      providerSessionDirectory,
      providerRegistry,
      threadWorkObligations,
      threadWorkScheduler,
      projectCheckStore,
      sollaSkillsStore,
      wakeDeliveryStateWaiters,
      threadModelSelections,
      noteManualStopRequested,
      queueKeepingInterrupts,
      noteQueueKeepingInterrupt,
      deferredSteerRetries,
      pendingForks,
      providerSessionModelSelections,
      setThreadSession,
      resolveThread,
      ensureSessionForThread,
      appendTaskStoppedActivity,
      messagesFollowingThreadSelection,
    } = ctx;

    const turnControl = makeTurnControlHandlers(ctx, {
      enqueueSteerEvent: (event) => steerDispatcher.enqueue(event),
    });
    const {
      forceSendBursts,
      isQueueAcceptance,
      canJoinForceSendTurn,
      processTurnStartRequested,
      processTaskStopRequested,
      processTurnInterruptRequested,
      enqueueHeldMessageRelease,
      processQueuedMessageSendNowRequested,
      processQueuedTurnPromoteRequested,
      processCapacityQueuePromoteRequested,
    } = turnControl;

    const approvalAndFork = makeApprovalAndForkHandlers(ctx, turnControl);
    const {
      processApprovalResponseRequested,
      processUserInputResponseRequested,
      processPlanRefreshRequested,
      processSessionStopRequested,
      processThreadForked,
    } = approvalAndFork;

    const recovery = makeRecoveryWorkHandlers(ctx, turnControl, options);
    const {
      pauseThreadForProviderAuthenticationFailure,
      historyRecoveriesByThread,
      recoverThreadWorkFailure,
      getPersistedProviderTurnById,
      executeActiveTurnRecovery,
      executeStartupResume,
      executeAgentContinuation,
      executeAuthenticationResume,
    } = recovery;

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
            isResponseRequestNudgeMessageId(sourceMessageId) ||
            isTextingNudgeMessageId(sourceMessageId))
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
          const cached = threadModelSelections.get(event.payload.threadId);
          const assigned = cached ?? thread.modelSelection;
          const selection = (yield* ctx.resolveSharedSelection(assigned.instanceId)) ?? cached;
          yield* ensureSessionForThread(
            event.payload.threadId,
            event.occurredAt,
            selection ? { modelSelection: selection, assigned } : {},
          );
          return;
        }
        case "thread.turn-start-requested":
          yield* processTurnStartRequested(event, liveSteerDispatchStarted);
          return;
        case "thread.turn-interrupt-requested": {
          const interrupt = isPersonStop(event)
            ? undefined
            : queueKeepingInterrupts.get(event.payload.threadId);
          yield* processTurnInterruptRequested(event).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (interrupt !== undefined) interrupt.closing = false;
              }),
            ),
          );
          return;
        }
        case "thread.queued-message-send-now-requested":
          yield* processQueuedMessageSendNowRequested(event);
          return;
        case "thread.queued-turn-promote-requested":
          yield* processQueuedTurnPromoteRequested(event);
          return;
        case "thread.capacity-queue-promote-requested":
          yield* processCapacityQueuePromoteRequested(event);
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

    const reactorScope = yield* Effect.scope;
    const worker = yield* makeDrainableWorker(processDomainEventSafely);
    // A human steering a live turn is a priority path. In particular, do not
    // queue it behind runtime-mode/session work that may itself be blocked in a
    // native thread/resume request. Initial turns and synthetic Agent/startup
    // turns stay on the ordinary FIFO worker; only input that can target an
    // already-running provider turn uses this lane.
    const steerTasksInFlight = yield* TxRef.make(0);
    const steerTasksDrain = TxRef.get(steerTasksInFlight).pipe(
      Effect.tap((count) => (count > 0 ? Effect.txRetry : Effect.void)),
      Effect.tx,
    );
    const steerWorkers = yield* makeKeyedDrainableWorker((event: TurnStartRequestedEvent) =>
      Effect.gen(function* () {
        const dispatchStarted = yield* Deferred.make<void>();
        // Fork into the reactor scope rather than the per-thread worker's child
        // scope so reclaiming an idle steer lane does not interrupt an active
        // steer task before it finishes.
        const task = yield* Effect.acquireUseRelease(
          TxRef.update(steerTasksInFlight, (count) => count + 1).pipe(Effect.tx),
          () => processDomainEventSafely(event, Deferred.succeed(dispatchStarted, undefined)),
          () => TxRef.update(steerTasksInFlight, (count) => count - 1).pipe(Effect.tx),
        ).pipe(Effect.forkIn(reactorScope, { startImmediately: true }));
        // Start same-thread steers in queue order, but do not await one
        // provider response before beginning the next correction.
        yield* Effect.raceFirst(
          Deferred.await(dispatchStarted),
          Fiber.await(task).pipe(Effect.asVoid),
        );
      }),
    );
    const steerDispatcher: DrainableWorker<TurnStartRequestedEvent> = yield* makeDrainableWorker(
      Effect.fn("dispatchSteerEvent")(function* (event: TurnStartRequestedEvent) {
        yield* steerWorkers.enqueue(String(event.payload.threadId), event);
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
    const controlWorkers = yield* makeKeyedDrainableWorker((event: ProviderIntentEvent) =>
      processDomainEventSafely(event),
    );
    const controlDispatcher = yield* makeDrainableWorker(
      Effect.fn("dispatchControlEvent")(function* (event: ProviderIntentEvent) {
        yield* controlWorkers.enqueue(String(event.payload.threadId), event);
      }),
    );
    // Promotion may wait for a queued prompt to reach Grok, so it cannot share
    // the cancellation lane (Stop must wake that wait) or the steer lane (the
    // target steer may be what creates the native queue row). Keep duplicate
    // promotions FIFO per thread while leaving both causal producers free.
    const promotionWorkers = yield* makeKeyedDrainableWorker(
      (event: QueuedTurnPromoteRequestedEvent) => processDomainEventSafely(event),
    );
    const promotionDispatcher = yield* makeDrainableWorker(
      Effect.fn("dispatchPromotionEvent")(function* (event: QueuedTurnPromoteRequestedEvent) {
        yield* promotionWorkers.enqueue(String(event.payload.threadId), event);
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
          if (autonomousResume && ctx.vibeStore.processes) {
            const activeVibeOwner = yield* ctx.vibeStore.processes
              .isActiveOwner(obligation.threadId)
              .pipe(Effect.orElseSucceed(() => true));
            if (!activeVibeOwner) {
              return { state: "cancelled" as const, reason: "Vibe item is queued or inactive" };
            }
          }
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
      const { outOfMemoryExit } = serverConfig;
      const detail = outOfMemoryExit
        ? `Solla Code restarted before this task finished. ${describeOutOfMemoryExit(outOfMemoryExit)}`
        : "Solla Code restarted before this task finished.";
      for (const task of tasks) {
        yield* appendTaskStoppedActivity({
          threadId: task.threadId,
          taskId: RuntimeTaskId.make(task.taskId),
          createdAt,
          detail,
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

      const resolveThreadForStreamEvent = (
        threadId: ThreadId,
        eventType: OrchestrationEvent["type"],
      ) =>
        resolveThread(threadId).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            return Effect.logWarning(
              "provider command reactor failed to read thread for stream event",
              {
                eventType,
                threadId,
                cause: Cause.pretty(cause),
              },
            ).pipe(Effect.as(undefined));
          }),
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
          queueKeepingInterrupts.delete(event.payload.threadId);
          threadModelSelections.delete(event.payload.threadId);
          providerSessionModelSelections.delete(event.payload.threadId);
          deferredSteerRetries.delete(event.payload.threadId);
          SessionAgentContext.clearSessionAgentContext(event.payload.threadId);
          sollaSkillsStore?.setEnabled(event.payload.threadId, false);
          projectCheckStore?.set(event.payload.threadId, null);
          yield* Effect.all(
            [
              steerWorkers.closeKey(threadKey),
              controlWorkers.closeKey(threadKey),
              promotionWorkers.closeKey(threadKey),
            ],
            { concurrency: "unbounded", discard: true },
          );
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
            const thread = yield* resolveThreadForStreamEvent(threadId, event.type);
            // Running and delivery can arrive in either order. Whichever
            // arrives second releases the explicitly selected messages.
            if (thread?.session?.activeTurnId === activity.turnId) {
              for (const message of thread.messages) {
                if (
                  heldMessageReleaseKind(message, event.type) !== null &&
                  canJoinForceSendTurn(thread, message.id)
                ) {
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
          const thread = yield* resolveThreadForStreamEvent(event.payload.threadId, event.type);
          if (thread) {
            // Let the normal delivery path check whether the current turn can
            // accept the message and whether an interruption would affect live tasks.
            let ordinaryWaiting: boolean | undefined;
            for (const message of thread.messages) {
              const releaseKind = heldMessageReleaseKind(message, event.type);
              if (releaseKind === null) continue;
              if (releaseKind === "behind-turn") {
                // Asked once per event: in most chats every ordinary message has been delivered.
                ordinaryWaiting ??= yield* threadWorkObligations
                  .hasWaitingUserDelivery(thread.id)
                  .pipe(Effect.orElseSucceed(() => true));
                if (!ordinaryWaiting) continue;
              }
              yield* enqueueHeldMessageRelease(thread, message, event);
            }
          }
        }
        if (
          event.type === "thread.queued-turn-promote-requested" ||
          event.type === "thread.capacity-queue-promote-requested"
        ) {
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
          if (event.type === "thread.turn-interrupt-requested" && !isPersonStop(event)) {
            noteQueueKeepingInterrupt(event.payload);
          } else if (
            event.type === "thread.turn-interrupt-requested" ||
            event.type === "thread.session-stop-requested"
          ) {
            noteManualStopRequested(event.payload.threadId, event.payload.createdAt);
          }
          return yield* controlDispatcher.enqueue(event);
        }
        // Recorded on arrival, not behind the worker's queue: a send accepted in
        // the meantime compares against this and must see the newest choice.
        if (event.type === "thread.meta-updated") {
          if (event.payload.modelSelection !== undefined) {
            threadModelSelections.set(event.payload.threadId, event.payload.modelSelection);
            yield* threadWorkScheduler.wake(event.payload.modelSelection.instanceId);
          }
          return;
        }
        if (
          event.type === "thread.turn-start-requested" &&
          (yield* isLiveUserSteer(event).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause);
              }
              return Effect.logWarning("provider command reactor live-steer check failed", {
                threadId: event.payload.threadId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false));
            }),
          ))
        ) {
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

      const processEventSafely = (event: OrchestrationEvent) =>
        processEvent(event).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            return Effect.logError("provider command reactor failed to route domain event", {
              eventType: event.type,
              ...("threadId" in event.payload ? { threadId: event.payload.threadId } : {}),
              cause: Cause.pretty(cause),
            });
          }),
        );

      // Subscribe to the hot stream before start returns. An immediate user
      // message can otherwise publish before this consumer exists.
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, processEventSafely),
        { startImmediately: true },
      );
      yield* followSharedBackend(ctx);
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
      yield* followBackgroundTurnLimits(ctx);
      yield* threadWorkScheduler.start();
      yield* threadWorkScheduler.wake();
    });

    const drainQueuedWork = Effect.gen(function* () {
      yield* Effect.all(
        [worker.drain, controlDispatcher.drain, steerDispatcher.drain, promotionDispatcher.drain],
        { concurrency: "unbounded" },
      );
      yield* Effect.all([controlWorkers.drain, steerWorkers.drain, promotionWorkers.drain], {
        concurrency: "unbounded",
        discard: true,
      });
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
