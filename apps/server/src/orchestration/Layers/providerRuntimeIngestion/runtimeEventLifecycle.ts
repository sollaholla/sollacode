import {
  type OrchestrationThreadShell,
  type ProviderRuntimeEvent,
  type TurnId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { providerSessionWriteIsNews } from "../../providerSessionWrites.ts";
import {
  normalizeRuntimeTurnState,
  orchestrationSessionStatusFromRuntimeState,
  providerTurnKey,
  runtimeEventWorkObservation,
  sameId,
  sessionStatusAllowsActiveTurn,
  toTurnId,
} from "./eventMapping.ts";
import {
  STRICT_PROVIDER_LIFECYCLE_GUARD,
  type ProviderRuntimeIngestionContext,
} from "./ingestionContext.ts";

export interface RuntimeEventLifecycleState {
  readonly now: ProviderRuntimeEvent["createdAt"];
  readonly eventTurnId: TurnId | undefined;
  readonly activeTurnId: TurnId | null;
  readonly eventMatchesSession: boolean;
  readonly lifecycleWasStopped: boolean;
  readonly isLateSupersededTurnEvent: boolean;
  readonly shouldApplyThreadLifecycle: boolean;
}

export function makeRuntimeEventLifecycleProcessor(ctx: ProviderRuntimeIngestionContext) {
  const {
    orchestrationEngine,
    threadWorkScheduler,
    projectionTurnRepository,
    browserTabCleanupStateStore,
    providerCommandId,
    emittedAgentStopByTurnKey,
    planBrowserTabCleanup,
    forgetAgentStopStreamState,
    getExpectedProviderTurnIdForThread,
    liveProviderRunsTurn,
    getSourceProposedPlanReferenceForAcceptedTurnStart,
    markSourceProposedPlanImplemented,
    isDeferredRecoveryError,
  } = ctx;

  const processLifecycleEvent = (event: ProviderRuntimeEvent, thread: OrchestrationThreadShell) =>
    Effect.gen(function* () {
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
      // A late completion or error from an older turn that was already
      // superseded by a recovered or newer turn must never clobber the
      // recovered thread's session state or trigger a false failure alert.
      const isLateSupersededTurnEvent =
        (event.type === "turn.completed" || event.type === "runtime.error") &&
        eventTurnId !== undefined &&
        thread.latestTurn !== null &&
        !sameId(thread.latestTurn.turnId, eventTurnId) &&
        (activeTurnId === null || !sameId(activeTurnId, eventTurnId))
          ? yield* projectionTurnRepository
              .getByTurnId({ threadId: thread.id, turnId: eventTurnId })
              .pipe(
                Effect.map((existing) => {
                  if (Option.isSome(existing)) {
                    return (
                      existing.value.requestedAt < thread.latestTurn!.requestedAt ||
                      existing.value.state !== "running"
                    );
                  }
                  return event.type === "runtime.error" && thread.latestTurn!.state === "completed";
                }),
                Effect.orElseSucceed(() => false),
              )
          : false;
      const shouldApplyThreadLifecycle = (() => {
        if (!eventMatchesSession || exitPredatesSession || isLateSupersededTurnEvent) return false;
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
        !lifecycleWasStopped &&
        !isLateSupersededTurnEvent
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
                : (turnState === "interrupted" || turnState === "cancelled") &&
                    !turnEmittedAgentStop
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

      return {
        now,
        eventTurnId,
        activeTurnId,
        eventMatchesSession,
        lifecycleWasStopped,
        isLateSupersededTurnEvent,
        shouldApplyThreadLifecycle,
      } satisfies RuntimeEventLifecycleState;
    });

  return { processLifecycleEvent };
}
