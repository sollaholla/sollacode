import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  type AssistantDeliveryMode,
  CheckpointRef,
  MessageId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { getProviderOrchestrationCapabilities } from "../../../provider/providerCapabilities.ts";
import {
  consumeAgentStopStreamDelta,
  INITIAL_AGENT_STOP_STREAM_STATE,
} from "@t3tools/shared/agentMode";

import { sanitizeProviderFailureText } from "../../../provider/providerFailureMessage.ts";
import { providerSessionWriteIsNews } from "../../providerSessionWrites.ts";
import { isGitRepository } from "../../../git/Utils.ts";
import { extractRuntimeEventFullOutput } from "../../activityFullOutput.ts";
import { type ProjectionThreadIngestionContext } from "../../Services/ProjectionSnapshotQuery.ts";
import { storeSnapshotImages } from "../../snapshotImageAttachments.ts";
import {
  assistantSegmentBaseKeyFromEvent,
  findMessageById,
  hasAssistantMessageForTurn,
  hasCheckpointForTurn,
  hasRenderableAssistantText,
  maxCheckpointTurnCount,
  normalizeRuntimeTurnState,
  orchestrationSessionStatusFromRuntimeState,
  proposedPlanIdForTurn,
  proposedPlanIdFromEvent,
  providerAssistantStreamKey,
  providerTurnKey,
  runtimeEventToActivities,
  runtimeEventWorkObservation,
  sameId,
  sessionStatusAllowsActiveTurn,
  toTurnId,
} from "./eventMapping.ts";
import {
  STRICT_PROVIDER_LIFECYCLE_GUARD,
  type ProviderRuntimeIngestionContext,
} from "./ingestionContext.ts";
import type { AssistantAndPlanBuffering } from "./assistantAndPlanBuffering.ts";

export function makeProcessRuntimeEvent(
  ctx: ProviderRuntimeIngestionContext,
  buffering: AssistantAndPlanBuffering,
) {
  const {
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    providerRegistry,
    threadWorkScheduler,
    projectionTurnRepository,
    browserTabCleanupStateStore,
    activityFullOutputRepository,
    serverSettingsService,
    serverConfig,
    providerCommandId,
    clearDeliveredContextRecovery,
    agentStopStreamStateByTurnKey,
    emittedAgentStopByTurnKey,
    registerBrowserTabCleanupTurn,
    planBrowserTabCleanup,
    observeContextCompactionMetric,
    rememberTaskDescription,
    lookupTaskDescription,
    resolveThreadIngestionContext,
    resolveThreadShell,
    forgetAgentStopStreamState,
    getExpectedProviderTurnIdForThread,
    liveProviderRunsTurn,
    getSourceProposedPlanReferenceForAcceptedTurnStart,
    markSourceProposedPlanImplemented,
    isDeferredRecoveryError,
  } = ctx;

  const {
    bufferedAssistantTextByMessageId,
    bufferedProposedPlanById,
    rememberAssistantMessageId,
    forgetAssistantMessageId,
    getAssistantMessageIdsForTurn,
    clearAssistantMessageIdsForTurn,
    setAssistantSegmentStateForTurn,
    clearAssistantSegmentStateForTurn,
    getActiveAssistantMessageIdForTurn,
    getOrCreateAssistantMessageId,
    appendBufferedAssistantText,
    clearBufferedAssistantText,
    appendBufferedProposedPlan,
    flushBufferedAssistantMessagesForTurn,
    finalizeAssistantMessage,
    finalizeActiveAssistantSegmentForTurn,
    finalizeBufferedProposedPlan,
    clearTurnStateForSession,
  } = buffering;

  const processRuntimeEvent = (event: ProviderRuntimeEvent) =>
    Effect.gen(function* () {
      if (event.type === "message.delivered") {
        yield* clearDeliveredContextRecovery(event);
      }
      const thread = yield* resolveThreadShell(event.threadId);
      if (!thread) return;
      yield* observeContextCompactionMetric(event);

      let loadedThreadContext: ProjectionThreadIngestionContext | null | undefined;
      const getLoadedThreadContext = () =>
        Effect.gen(function* () {
          if (loadedThreadContext !== undefined) {
            return loadedThreadContext;
          }
          loadedThreadContext = (yield* resolveThreadIngestionContext(thread.id)) ?? null;
          return loadedThreadContext;
        });

      const now = event.createdAt;
      const eventTurnId = toTurnId(event.turnId);
      const activeTurnId = thread.session?.activeTurnId ?? null;
      const pendingTurnStart = yield* projectionTurnRepository.getOldestPendingTurnStartByThreadId({
        threadId: thread.id,
      });
      // Durable pending input owns the launch even when the native session's
      // handshake has already reported ready. User Stop removes these rows.
      const hasPendingTurnStart = Option.isSome(pendingTurnStart);

      const conflictsWithActiveTurn =
        activeTurnId !== null && eventTurnId !== undefined && !sameId(activeTurnId, eventTurnId);
      const missingTurnForActiveTurn = activeTurnId !== null && eventTurnId === undefined;

      // A turn.started that conflicts with the active turn is legitimate when
      // the server itself has a turn start pending for this thread AND the
      // provider session already tracks the event's turn as its active turn:
      // steering a running turn makes some providers (e.g. opencode) open a
      // new turn without ever completing the superseded one. A stale
      // turn.started for some other turn id still gets rejected.
      const conflictingTurnStartIsPendingTurnStart =
        event.type === "turn.started" && conflictsWithActiveTurn
          ? sameId(yield* getExpectedProviderTurnIdForThread(thread.id), eventTurnId) &&
            Option.isSome(pendingTurnStart)
          : false;

      // A provider can flush ready/start/error events after Stop. Those events
      // describe the cancelled process; only a new server-owned start may reopen it.
      const stoppedWithoutPendingStart =
        thread.session?.status === "stopped" && !hasPendingTurnStart;
      const interruptedCurrentTurn =
        thread.latestTurn?.state === "interrupted" &&
        !hasPendingTurnStart &&
        (activeTurnId === null || sameId(activeTurnId, thread.latestTurn.turnId));
      // The pending row is not the only proof of a server-owned start. Send now
      // stops the running turn (clearing every pending row) and then starts the
      // queued message, and a supervisor that settles its obligation clears the
      // row too. The new turn's start then arrived here as if it were a
      // flushed event from the stopped turn, was dropped, and the chat read
      // "interrupted" while the provider worked on (2026-11-13, Codex, after
      // "Stop and send now"; every later message hit the same wall). A start
      // for a different turn that the live provider is running right now is
      // that new turn, not the cancelled one.
      const startsLiveSuccessorTurn =
        event.type === "turn.started" &&
        (stoppedWithoutPendingStart || interruptedCurrentTurn) &&
        eventTurnId !== undefined &&
        !sameId(thread.latestTurn?.turnId ?? null, eventTurnId)
          ? yield* liveProviderRunsTurn(thread.id, eventTurnId)
          : false;
      const lifecycleWasStopped =
        (stoppedWithoutPendingStart || interruptedCurrentTurn) && !startsLiveSuccessorTurn;

      // A replaced process can flush lifecycle events after the target session
      // has been installed. Its exit must not stop the new provider (or clear
      // that provider's buffered turn state). Timestamps also reject an exit
      // already queued before a same-instance restart.
      const eventMatchesSession =
        !thread.session ||
        thread.session.providerName === null ||
        (thread.session.providerName === event.provider &&
          (event.providerInstanceId === undefined ||
            thread.session.providerInstanceId === undefined ||
            thread.session.providerInstanceId === event.providerInstanceId));
      const exitPredatesSession =
        event.type === "session.exited" &&
        thread.session !== undefined &&
        thread.session !== null &&
        event.createdAt < thread.session.updatedAt;
      const shouldApplyThreadLifecycle = (() => {
        if (!eventMatchesSession || exitPredatesSession) return false;
        if (lifecycleWasStopped && event.type !== "session.exited") return false;
        if (!STRICT_PROVIDER_LIFECYCLE_GUARD) {
          return true;
        }
        switch (event.type) {
          case "session.exited":
            return true;
          case "session.started":
          case "thread.started":
            return true;
          case "turn.started":
            return !conflictsWithActiveTurn || conflictingTurnStartIsPendingTurnStart;
          case "turn.completed":
            // A resumed CLI can emit its previous result before admitting the
            // queued prompt. No turn is running yet, so that result cannot
            // complete the new start. The durable pending row, independent of
            // native readiness, authorizes the real turn.started that follows.
            if (hasPendingTurnStart && activeTurnId === null) {
              return false;
            }
            if (conflictsWithActiveTurn || missingTurnForActiveTurn) {
              return false;
            }
            // Only the active turn may close the lifecycle state.
            if (activeTurnId !== null && eventTurnId !== undefined) {
              return sameId(activeTurnId, eventTurnId);
            }
            // If no active turn is tracked, accept completion scoped to this thread.
            return true;
          default:
            return true;
        }
      })();
      const acceptedTurnStartedSourcePlan =
        event.type === "turn.started" && shouldApplyThreadLifecycle
          ? yield* getSourceProposedPlanReferenceForAcceptedTurnStart(thread.id, eventTurnId)
          : null;
      const turnEmittedAgentStop =
        event.type === "turn.completed" && eventTurnId !== undefined
          ? Option.getOrElse(
              yield* Cache.getOption(
                emittedAgentStopByTurnKey,
                providerTurnKey(thread.id, eventTurnId),
              ),
              () => false,
            )
          : false;
      if (event.type === "turn.completed" && eventTurnId !== undefined) {
        yield* forgetAgentStopStreamState(thread.id, eventTurnId);
      }
      const browserTabCleanupPlan =
        event.type === "turn.completed" &&
        shouldApplyThreadLifecycle &&
        normalizeRuntimeTurnState(event.payload.state) === "completed" &&
        !turnEmittedAgentStop &&
        eventTurnId !== undefined
          ? yield* planBrowserTabCleanup({
              thread,
              turnId: eventTurnId,
              updatedAt: now,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("browser-tab-cleanup.plan-failed", {
                  threadId: thread.id,
                  turnId: eventTurnId,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as({ _tag: "None" } as const)),
              ),
            )
          : ({ _tag: "None" } as const);

      const runtimeObservation = runtimeEventWorkObservation(event);
      const observationMatchesActiveTurn =
        activeTurnId === null ||
        eventTurnId === undefined ||
        sameId(activeTurnId, eventTurnId) ||
        conflictingTurnStartIsPendingTurnStart;
      if (
        runtimeObservation !== null &&
        eventMatchesSession &&
        observationMatchesActiveTurn &&
        !lifecycleWasStopped
      ) {
        yield* threadWorkScheduler.observeRuntime({
          threadId: thread.id,
          ...runtimeObservation,
        });
      }

      if (
        event.type === "session.started" ||
        event.type === "session.state.changed" ||
        event.type === "session.exited" ||
        event.type === "thread.started" ||
        event.type === "turn.started" ||
        event.type === "turn.completed"
      ) {
        const hasPersistedErrorPause =
          thread.session?.status === "error" &&
          thread.session.activeTurnId === null &&
          Boolean(thread.session.lastError?.trim());
        const status = (() => {
          switch (event.type) {
            case "session.state.changed": {
              const runtimeStatus = orchestrationSessionStatusFromRuntimeState(event.payload.state);
              // A trailing `session_state:idle` after a failed turn must not
              // erase the paused error state back to `ready`.
              if (
                runtimeStatus === "ready" &&
                event.payload.reason === "session_state:idle" &&
                hasPersistedErrorPause
              ) {
                return "error";
              }
              return runtimeStatus;
            }
            case "turn.started":
              return "running";
            case "session.exited":
              // Idle reaping stops the subprocess after 30 minutes to free RAM,
              // but a chat already paused on an error (e.g. a usage limit) stays
              // paused until the person resumes, switches models, or resets it.
              return hasPersistedErrorPause ? "error" : "stopped";
            case "turn.completed": {
              const turnState = normalizeRuntimeTurnState(event.payload.state);
              return turnState === "failed"
                ? "error"
                : turnState === "interrupted" || turnState === "cancelled"
                  ? "interrupted"
                  : "ready";
            }
            case "session.started":
            case "thread.started":
              // Native session readiness and durable pending input are separate:
              // a queued launch must not turn an already ready session back to starting.
              return activeTurnId !== null ? "running" : "ready";
          }
        })();
        const nextActiveTurnId =
          event.type === "turn.started"
            ? (eventTurnId ?? null)
            : event.type === "turn.completed" || event.type === "session.exited"
              ? null
              : event.type === "session.state.changed" &&
                  !sessionStatusAllowsActiveTurn(
                    orchestrationSessionStatusFromRuntimeState(event.payload.state),
                  )
                ? null
                : activeTurnId;
        const lastError =
          event.type === "session.state.changed" && event.payload.state === "error"
            ? (event.payload.reason ?? thread.session?.lastError ?? "Provider session error")
            : event.type === "turn.completed" &&
                normalizeRuntimeTurnState(event.payload.state) === "failed"
              ? event.payload.failureKind === "retryable-upstream"
                ? // The reactor retries this silently; the session's `failureKind`
                  // routes it there. A lastError here would pause the thread
                  // during every backoff.
                  null
                : (event.payload.errorMessage ?? thread.session?.lastError ?? "Turn failed")
              : status === "ready" || status === "interrupted"
                ? null
                : (thread.session?.lastError ?? null);
        const failureKind =
          event.type === "turn.completed" &&
          normalizeRuntimeTurnState(event.payload.state) === "failed"
            ? (event.payload.failureKind ?? thread.session?.failureKind ?? null)
            : event.type === "turn.started" ||
                event.type === "session.started" ||
                event.type === "thread.started" ||
                status === "ready" ||
                status === "interrupted"
              ? null
              : (thread.session?.failureKind ?? null);

        if (shouldApplyThreadLifecycle) {
          // A failed turn an obligation is retrying leaves no session error
          // behind: the spinner keeps spinning and the retry writes the next
          // session.
          const failedTurnIsDeferredRecovery =
            event.type === "turn.completed" &&
            normalizeRuntimeTurnState(event.payload.state) === "failed"
              ? yield* isDeferredRecoveryError({ event, thread })
              : false;
          if (event.type === "turn.started" && acceptedTurnStartedSourcePlan !== null) {
            yield* markSourceProposedPlanImplemented(
              acceptedTurnStartedSourcePlan.sourceThreadId,
              acceptedTurnStartedSourcePlan.sourcePlanId,
              thread.id,
              now,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "provider runtime ingestion failed to mark source proposed plan",
                  {
                    eventId: event.eventId,
                    eventType: event.type,
                    cause: Cause.pretty(cause),
                  },
                ),
              ),
            );
          }

          const runtimeMode = thread.session?.runtimeMode ?? "full-access";
          // A state change that resolves to the session the thread already
          // has is a heartbeat, not news, and writing it pushes a fresh
          // session object to every client for nothing. A reminder still
          // dispatches unconditionally: it carries an atomic follow-up turn,
          // which is not part of the session at all.
          const sessionIsNews = providerSessionWriteIsNews(
            thread.session === undefined || thread.session === null
              ? undefined
              : {
                  status: thread.session.status,
                  providerName: thread.session.providerName,
                  providerInstanceId: thread.session.providerInstanceId,
                  runtimeMode: thread.session.runtimeMode,
                  activeTurnId: thread.session.activeTurnId,
                  lastError: thread.session.lastError,
                  failureKind: thread.session.failureKind,
                },
            {
              status,
              providerName: event.provider,
              providerInstanceId: event.providerInstanceId,
              runtimeMode,
              activeTurnId: nextActiveTurnId,
              lastError,
              failureKind,
            },
          );
          if (
            !failedTurnIsDeferredRecovery &&
            (sessionIsNews || browserTabCleanupPlan._tag === "SendReminder")
          ) {
            const sessionSetCommandId =
              browserTabCleanupPlan._tag === "SendReminder"
                ? browserTabCleanupPlan.commandId
                : yield* providerCommandId(event, "thread-session-set");
            yield* orchestrationEngine.dispatch({
              type: "thread.session.set",
              commandId: sessionSetCommandId,
              threadId: thread.id,
              session: {
                threadId: thread.id,
                status,
                providerName: event.provider,
                ...(event.providerInstanceId !== undefined
                  ? { providerInstanceId: event.providerInstanceId }
                  : {}),
                runtimeMode,
                activeTurnId: nextActiveTurnId,
                lastError,
                failureKind,
                updatedAt: now,
              },
              ...(thread.session
                ? {
                    expectedSession: {
                      updatedAt: thread.session.updatedAt,
                      activeTurnId: thread.session.activeTurnId,
                    },
                  }
                : {}),
              ...(browserTabCleanupPlan._tag === "SendReminder"
                ? { atomicFollowupTurn: browserTabCleanupPlan.atomicFollowupTurn }
                : {}),
              createdAt: now,
            });
          }
          if (browserTabCleanupPlan._tag !== "None") {
            yield* browserTabCleanupStateStore
              .commitCompletion(browserTabCleanupPlan.completion)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("browser-tab-cleanup.record-failed", {
                    threadId: thread.id,
                    turnId: eventTurnId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
          }
        }
      }

      const assistantDelta =
        event.type === "content.delta" && event.payload.streamKind === "assistant_text"
          ? event.payload.delta
          : undefined;
      const proposedPlanDelta =
        event.type === "turn.proposed.delta" ? event.payload.delta : undefined;

      let projectedAssistantDelta = assistantDelta;
      let streamedAgentStop = false;
      const assistantTurnId = toTurnId(event.turnId) ?? thread.session?.activeTurnId ?? undefined;
      if (projectedAssistantDelta !== undefined && assistantTurnId !== undefined) {
        // Assistant items within one provider turn are separate stream
        // segments (for example, a progress update followed by the final
        // answer). Never carry a partial control-token candidate from one
        // assistant item into the next. Custom agents in Default mode also
        // emit AGENT_STOP; honoring it only in Agent mode left those threads
        // looking crashed and auto-resuming.
        const streamKey = providerAssistantStreamKey(thread.id, assistantTurnId, event.itemId);
        const streamState = yield* Cache.get(agentStopStreamStateByTurnKey, streamKey);
        const consumed = consumeAgentStopStreamDelta(streamState, projectedAssistantDelta);
        yield* Cache.set(agentStopStreamStateByTurnKey, streamKey, consumed.state);
        projectedAssistantDelta = consumed.delta;
        streamedAgentStop = consumed.emittedStop;
      }

      if (projectedAssistantDelta && projectedAssistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        // Grok often opens a turn with a newline-only chunk. Starting an
        // assistant item from that draws an empty card. Do not invent a
        // Working/tool activity for those blanks — the existing Working row
        // already covers an in-progress turn.
        if (projectedAssistantDelta.trim().length === 0) {
          const activeMessageId =
            turnId === undefined
              ? Option.none()
              : yield* getActiveAssistantMessageIdForTurn(thread.id, turnId);
          if (Option.isNone(activeMessageId)) {
            projectedAssistantDelta = undefined;
          }
        }
      }
      if (projectedAssistantDelta && projectedAssistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        const assistantMessageId = yield* getOrCreateAssistantMessageId({
          threadId: thread.id,
          event,
          ...(turnId ? { turnId } : {}),
        });
        if (turnId) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }

        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        if (assistantDeliveryMode === "buffered") {
          const spillChunk = yield* appendBufferedAssistantText(
            assistantMessageId,
            projectedAssistantDelta,
          );
          if (spillChunk.length > 0) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: yield* providerCommandId(event, "assistant-delta-buffer-spill"),
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: spillChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
        } else {
          yield* orchestrationEngine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: yield* providerCommandId(event, "assistant-delta"),
            threadId: thread.id,
            messageId: assistantMessageId,
            delta: projectedAssistantDelta,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
        }
      }

      if (streamedAgentStop && assistantTurnId !== undefined) {
        yield* Cache.set(
          emittedAgentStopByTurnKey,
          providerTurnKey(thread.id, assistantTurnId),
          true,
        );
        yield* providerService
          .interruptTurn({
            threadId: thread.id,
            turnId: assistantTurnId,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("agent-stop.stream-interrupt-failed", {
                threadId: thread.id,
                turnId: assistantTurnId,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }

      const pauseForUserTurnId =
        event.type === "request.opened" || event.type === "user-input.requested"
          ? toTurnId(event.turnId)
          : undefined;
      if (pauseForUserTurnId) {
        const threadContext = yield* getLoadedThreadContext();
        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        const flushedMessageIds =
          assistantDeliveryMode === "buffered"
            ? yield* flushBufferedAssistantMessagesForTurn({
                event,
                threadId: thread.id,
                turnId: pauseForUserTurnId,
                createdAt: now,
                commandTag:
                  event.type === "request.opened"
                    ? "assistant-delta-flush-on-request-opened"
                    : "assistant-delta-flush-on-user-input-requested",
              })
            : new Set<MessageId>();
        yield* finalizeActiveAssistantSegmentForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-complete-on-request-opened"
              : "assistant-complete-on-user-input-requested",
          finalDeltaCommandTag:
            event.type === "request.opened"
              ? "assistant-delta-finalize-on-request-opened"
              : "assistant-delta-finalize-on-user-input-requested",
          hasProjectedMessage:
            threadContext !== null &&
            hasAssistantMessageForTurn(threadContext.messages, pauseForUserTurnId, {
              streamingOnly: true,
            }),
          flushedMessageIds,
        });
      }

      if (proposedPlanDelta && proposedPlanDelta.length > 0) {
        const planId = proposedPlanIdFromEvent(event, thread.id);
        yield* appendBufferedProposedPlan(planId, proposedPlanDelta, now);
      }

      const museAssistantSnapshot =
        getProviderOrchestrationCapabilities(event.provider)
          .replacesStreamedAssistantWithSnapshots &&
        (event.type === "item.updated" || event.type === "item.completed") &&
        event.payload.itemType === "assistant_message" &&
        event.itemId !== undefined &&
        typeof event.payload.detail === "string";

      if (museAssistantSnapshot && eventMatchesSession) {
        // Muse's durable view replays complete item snapshots, not the
        // ephemeral deltas that produced them. A snapshot must replace a
        // persisted partial item, including when streaming was buffered.
        const messageId = MessageId.make(`assistant:${event.itemId}`);
        const turnId = toTurnId(event.turnId);
        const threadContext = yield* getLoadedThreadContext();
        const existing = findMessageById(threadContext?.messages ?? [], messageId);
        const consumed = consumeAgentStopStreamDelta(
          INITIAL_AGENT_STOP_STREAM_STATE,
          event.payload.detail,
        );
        const completed = event.type === "item.completed";
        const buffered = yield* Cache.getOption(bufferedAssistantTextByMessageId, messageId);
        const deliveredText = (existing?.text ?? "") + Option.getOrElse(buffered, () => "");
        const oldPrefix =
          !completed &&
          deliveredText.length > consumed.delta.length &&
          deliveredText.startsWith(consumed.delta);
        // Replayed open snapshots cannot reopen completed items or truncate
        // a longer prefix already delivered before a disconnect.
        if (!(existing && !existing.streaming && !completed) && !oldPrefix) {
          yield* clearBufferedAssistantText(messageId);
          if (hasRenderableAssistantText(consumed.delta) || existing) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: yield* providerCommandId(event, "muse-assistant-snapshot"),
              threadId: thread.id,
              messageId,
              delta: consumed.delta,
              textMode: "replace",
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
          if (turnId) {
            yield* Cache.set(
              agentStopStreamStateByTurnKey,
              providerAssistantStreamKey(thread.id, turnId, event.itemId),
              consumed.state,
            );
            if (consumed.emittedStop) {
              yield* Cache.set(emittedAgentStopByTurnKey, providerTurnKey(thread.id, turnId), true);
            }
            if (!completed) {
              yield* rememberAssistantMessageId(thread.id, turnId, messageId);
              yield* setAssistantSegmentStateForTurn(thread.id, turnId, {
                baseKey: assistantSegmentBaseKeyFromEvent(event),
                nextSegmentIndex: 1,
                activeMessageId: messageId,
              });
            }
          }
        }
        if (completed && (existing || hasRenderableAssistantText(consumed.delta))) {
          yield* clearBufferedAssistantText(messageId);
          yield* orchestrationEngine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: yield* providerCommandId(event, "muse-assistant-snapshot-complete"),
            ...(event.historicalReplay ? { historicalReplay: true as const } : {}),
            threadId: thread.id,
            messageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
          if (turnId) {
            yield* forgetAssistantMessageId(thread.id, turnId, messageId);
            const active = yield* getActiveAssistantMessageIdForTurn(thread.id, turnId);
            if (Option.isSome(active) && active.value === messageId) {
              yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
            }
          }
        }
      }

      const assistantCompletion =
        !museAssistantSnapshot &&
        event.type === "item.completed" &&
        event.payload.itemType === "assistant_message"
          ? {
              messageId: MessageId.make(
                `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
              ),
              fallbackText: event.payload.detail,
            }
          : undefined;
      const proposedPlanCompletion =
        event.type === "turn.proposed.completed"
          ? {
              planId: proposedPlanIdFromEvent(event, thread.id),
              turnId: toTurnId(event.turnId),
              planMarkdown: event.payload.planMarkdown,
            }
          : undefined;

      if (assistantCompletion) {
        const threadContext = yield* getLoadedThreadContext();
        const messages = threadContext?.messages ?? [];
        const turnId = toTurnId(event.turnId);
        const activeAssistantMessageId = turnId
          ? yield* getActiveAssistantMessageIdForTurn(thread.id, turnId)
          : Option.none<MessageId>();
        const hasAssistantMessagesForTurn =
          turnId !== undefined ? hasAssistantMessageForTurn(messages, turnId) : false;
        const assistantMessageId = Option.getOrElse(
          activeAssistantMessageId,
          () => assistantCompletion.messageId,
        );
        const existingAssistantMessage = findMessageById(messages, assistantMessageId);
        const shouldApplyFallbackCompletionText =
          !existingAssistantMessage || existingAssistantMessage.text.length === 0;

        const shouldSkipRedundantCompletion =
          Option.isNone(activeAssistantMessageId) &&
          turnId !== undefined &&
          hasAssistantMessagesForTurn &&
          (assistantCompletion.fallbackText?.trim().length ?? 0) === 0;

        if (!shouldSkipRedundantCompletion) {
          if (turnId && Option.isNone(activeAssistantMessageId)) {
            yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
          }

          yield* finalizeAssistantMessage({
            event,
            threadId: thread.id,
            messageId: assistantMessageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
            commandTag: "assistant-complete",
            finalDeltaCommandTag: "assistant-delta-finalize",
            hasProjectedMessage: existingAssistantMessage !== undefined,
            ...(assistantCompletion.fallbackText !== undefined && shouldApplyFallbackCompletionText
              ? { fallbackText: assistantCompletion.fallbackText }
              : {}),
          });

          if (turnId) {
            yield* forgetAssistantMessageId(thread.id, turnId, assistantMessageId);
          }
        }

        if (turnId) {
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
        }
      }

      if (proposedPlanCompletion) {
        const threadContext = yield* getLoadedThreadContext();
        yield* finalizeBufferedProposedPlan({
          event,
          threadId: thread.id,
          threadProposedPlans: threadContext?.proposedPlans ?? [],
          planId: proposedPlanCompletion.planId,
          ...(proposedPlanCompletion.turnId ? { turnId: proposedPlanCompletion.turnId } : {}),
          fallbackMarkdown: proposedPlanCompletion.planMarkdown,
          updatedAt: now,
        });
      }

      if (event.type === "turn.completed") {
        const threadContext = yield* getLoadedThreadContext();
        const messages = threadContext?.messages ?? [];
        const proposedPlans = threadContext?.proposedPlans ?? [];
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          const assistantMessageIds = yield* getAssistantMessageIdsForTurn(thread.id, turnId);
          yield* Effect.forEach(
            assistantMessageIds,
            (assistantMessageId) =>
              finalizeAssistantMessage({
                event,
                threadId: thread.id,
                messageId: assistantMessageId,
                turnId,
                createdAt: now,
                commandTag: "assistant-complete-finalize",
                finalDeltaCommandTag: "assistant-delta-finalize-fallback",
                hasProjectedMessage: findMessageById(messages, assistantMessageId) !== undefined,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          yield* clearAssistantMessageIdsForTurn(thread.id, turnId);
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);

          // Flush every plan this turn streamed but never completed - one per
          // plan id, so a turn's second plan is not folded into its first.
          const turnPlanId = proposedPlanIdForTurn(thread.id, turnId);
          const bufferedTurnPlanIds = Array.from(
            yield* Cache.keys(bufferedProposedPlanById),
          ).filter((planId) => planId === turnPlanId || planId.startsWith(`${turnPlanId}:`));
          yield* Effect.forEach(
            bufferedTurnPlanIds,
            (planId) =>
              finalizeBufferedProposedPlan({
                event,
                threadId: thread.id,
                threadProposedPlans: proposedPlans,
                planId,
                turnId,
                updatedAt: now,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
        }
      }

      if (event.type === "session.exited" && shouldApplyThreadLifecycle) {
        yield* clearTurnStateForSession(thread.id);
      }

      // A runtime error a retry owns leaves neither a session error nor a
      // work-log card behind. Computed once for the lifecycle write and the
      // activity fan-out below.
      const runtimeErrorIsDeferredRecovery =
        event.type === "runtime.error" ? yield* isDeferredRecoveryError({ event, thread }) : false;

      if (event.type === "runtime.error") {
        // Providers hand us their own wording, and it lands straight on the
        // thread banner. Strip the plumbing here so no adapter has to remember
        // to: 2026-09-18 this surfaced "Provider adapter request failed (grok)
        // for session/prompt: …" in front of an otherwise readable sentence.
        const runtimeErrorMessage = sanitizeProviderFailureText(event.payload.message);

        const shouldApplyRuntimeError =
          eventMatchesSession &&
          (!STRICT_PROVIDER_LIFECYCLE_GUARD ||
            (!lifecycleWasStopped &&
              (activeTurnId === null ||
                eventTurnId === undefined ||
                sameId(activeTurnId, eventTurnId))));

        if (shouldApplyRuntimeError && !runtimeErrorIsDeferredRecovery) {
          yield* orchestrationEngine.dispatch({
            type: "thread.session.set",
            commandId: yield* providerCommandId(event, "runtime-error-session-set"),
            threadId: thread.id,
            ...(thread.session
              ? {
                  expectedSession: {
                    updatedAt: thread.session.updatedAt,
                    activeTurnId: thread.session.activeTurnId,
                  },
                }
              : {}),
            session: {
              threadId: thread.id,
              status: "error",
              providerName: event.provider,
              ...(event.providerInstanceId !== undefined
                ? { providerInstanceId: event.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              activeTurnId: eventTurnId ?? null,
              lastError: runtimeErrorMessage,
              failureKind: event.payload.failureKind ?? null,
              updatedAt: now,
            },
            createdAt: now,
          });
        }
      }

      if (event.type === "thread.metadata.updated" && event.payload.name) {
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: yield* providerCommandId(event, "thread-meta-update"),
          threadId: thread.id,
          title: event.payload.name,
        });
      }

      if (event.type === "turn.diff.updated") {
        const turnId = toTurnId(event.turnId);
        const checkpointContext = turnId
          ? yield* projectionSnapshotQuery
              .getThreadCheckpointContext(thread.id)
              .pipe(Effect.map(Option.getOrUndefined))
          : undefined;
        const workspaceCwd =
          checkpointContext?.worktreePath ?? checkpointContext?.workspaceRoot ?? undefined;
        if (
          turnId &&
          checkpointContext &&
          workspaceCwd &&
          (yield* Effect.promise(() => isGitRepository(workspaceCwd)))
        ) {
          // Skip if a checkpoint already exists for this turn. A real
          // (non-placeholder) capture from CheckpointReactor should not
          // be clobbered, and dispatching a duplicate placeholder for the
          // same turnId would produce an unstable checkpointTurnCount.
          if (hasCheckpointForTurn(checkpointContext.checkpoints, turnId)) {
            // Already tracked; no-op.
          } else {
            const assistantMessageId = MessageId.make(
              `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
            );
            yield* orchestrationEngine.dispatch({
              type: "thread.turn.diff.complete",
              commandId: yield* providerCommandId(event, "thread-turn-diff-complete"),
              threadId: thread.id,
              turnId,
              completedAt: now,
              checkpointRef: CheckpointRef.make(`provider-diff:${event.eventId}`),
              status: "missing",
              files: [],
              assistantMessageId,
              checkpointTurnCount: maxCheckpointTurnCount(checkpointContext.checkpoints) + 1,
              createdAt: now,
            });
          }
        }
      }

      if (
        (event.type === "task.progress" || event.type === "task.completed") &&
        event.payload.title
      ) {
        // Explicit identity can arrive after discovery; unlike description it is not a current step.
        yield* rememberTaskDescription(thread.id, event.payload.taskId, event.payload.title);
      }
      if (event.type === "task.started" || event.type === "task.progress") {
        const description = event.payload.description?.trim();
        // task.started names the task; task.progress carries the subagent's
        // current step ("Running <tool>"). Keep the first name so the
        // completion row is titled after the task, not after its last step.
        if (
          description &&
          (event.type === "task.started" ||
            (yield* lookupTaskDescription(thread.id, event.payload.taskId)) === undefined)
        ) {
          yield* rememberTaskDescription(thread.id, event.payload.taskId, description);
        }
      }
      let taskTitle: string | undefined;
      if (event.type === "task.completed") {
        taskTitle = yield* lookupTaskDescription(thread.id, event.payload.taskId);
        if (!taskTitle) {
          const taskContext = yield* resolveThreadIngestionContext(thread.id, event.payload.taskId);
          taskTitle = taskContext?.taskTitle ?? undefined;
        }
      }

      const activities = runtimeErrorIsDeferredRecovery
        ? []
        : runtimeEventToActivities(event, taskTitle);
      yield* Effect.forEach(activities, (activity) =>
        Effect.all([
          providerCommandId(event, "thread-activity-append"),
          storeSnapshotImages({
            activity,
            threadId: thread.id,
            attachmentsDir: serverConfig.attachmentsDir,
          }),
        ]).pipe(
          Effect.flatMap(([commandId, imageStoredActivity]) =>
            Effect.gen(function* () {
              const fullOutput = extractRuntimeEventFullOutput(event, imageStoredActivity);
              let storedActivity = imageStoredActivity;
              if (fullOutput !== null) {
                const persisted = yield* activityFullOutputRepository
                  .upsert({
                    threadId: thread.id,
                    activityId: imageStoredActivity.id,
                    content: fullOutput.content,
                    format: fullOutput.format,
                    createdAt: imageStoredActivity.createdAt,
                  })
                  .pipe(
                    Effect.as(true),
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.failCause(cause)
                        : Effect.logWarning("activity full output could not be stored", {
                            threadId: thread.id,
                            activityId: imageStoredActivity.id,
                            cause: Cause.pretty(cause),
                          }).pipe(Effect.as(false)),
                    ),
                  );
                if (
                  persisted &&
                  imageStoredActivity.payload !== null &&
                  typeof imageStoredActivity.payload === "object" &&
                  !Array.isArray(imageStoredActivity.payload)
                ) {
                  storedActivity = {
                    ...imageStoredActivity,
                    payload: {
                      ...(imageStoredActivity.payload as Record<string, unknown>),
                      hasFullOutput: true,
                      outputFormat: fullOutput.format,
                    },
                  };
                }
              }
              return yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: thread.id,
                activity: storedActivity,
                ...(event.historicalReplay ? { historicalReplay: true as const } : {}),
                createdAt: storedActivity.createdAt,
              });
            }),
          ),
        ),
      ).pipe(Effect.asVoid);

      if (
        event.type === "turn.started" &&
        shouldApplyThreadLifecycle &&
        eventTurnId !== undefined
      ) {
        yield* registerBrowserTabCleanupTurn(thread.id, eventTurnId, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("browser-tab-cleanup.turn-register-failed", {
              threadId: thread.id,
              turnId: eventTurnId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }

      if (event.type === "account.rate-limits.updated") {
        const usageInstanceId =
          event.providerInstanceId ?? defaultInstanceIdForDriver(event.provider);
        yield* providerRegistry.recordAccountUsage({
          instanceId: usageInstanceId,
          driver: event.provider,
          accountUsage: event.payload.rateLimits,
          reportedAt: event.createdAt,
        });
      }
    });

  return { processRuntimeEvent };
}
