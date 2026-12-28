import type { TurnId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { ProviderAdapterRequestError } from "../../Errors.ts";
import { acpUsageTotalTokens, antigravityAcpTurnUsage } from "../../antigravityAcp.ts";
import { ANTIGRAVITY_DRIVER_KIND } from "../../antigravityRuntime.ts";
import {
  CANCEL_GRACE_TIMEOUT,
  REACTIVE_SETTLE_AFTER_TEXT,
  REACTIVE_SETTLE_AFTER_USAGE,
  REACTIVE_SETTLE_AFTER_WAKEUP,
  REACTIVE_SETTLE_TOOLS_ONLY,
  countRunningBackgroundTasks,
  hasLiveActiveTurn,
  hasOpenForegroundToolCalls,
  hasPendingInteractions,
  type ActiveTurn,
  type AntigravityAdapterContext,
  type LiveProcess,
  type OpenReactiveTurnOptions,
  type ReactiveTurnSettleReason,
  type SessionContext,
  type TurnOutcome,
} from "./adapterContext.ts";
import type { BackgroundPolling } from "./backgroundPolling.ts";
import type { EventTranslation } from "./eventTranslation.ts";
import type { ProcessLifecycle } from "./processLifecycle.ts";
import { makeBuildPromptBlocks } from "./turnPromptBlocks.ts";
import { makeTurnPromptRecovery } from "./turnPromptRecovery.ts";

export function makeTurnRuntime(
  ctx: AntigravityAdapterContext,
  backgroundPolling: BackgroundPolling,
  eventTranslation: EventTranslation,
  processLifecycle: ProcessLifecycle,
) {
  const {
    reactiveSettleAfterPlannerEndDuration,
    scope,
    now,
    base,
    emit,
    error,
    cancelPendingApprovals,
    cancelReactiveSettle,
    maybeStopIdlePoller,
    sendJsonLine,
    makeActiveTurn,
    flushStreamThinking,
    emitContextUsageSnapshot,
  } = ctx;

  const {
    stopAllRunningBackgroundTasks,
    promoteInFlightBackgroundableTools,
    pollSessionState,
    ensureSessionPoller,
  } = backgroundPolling;

  const { closeActiveAssistantSegment } = eventTranslation;
  const { closeProcess, closeIdleProcessForRecycle, closeOutdatedProcess } = processLifecycle;

  const recycleIfMarkedIdle = (context: SessionContext, proc: LiveProcess | undefined) =>
    proc &&
    proc.recycleAfterIdle &&
    !proc.closed &&
    !hasLiveActiveTurn(context, proc) &&
    countRunningBackgroundTasks(proc) === 0
      ? closeIdleProcessForRecycle(context, proc).pipe(Effect.ignore)
      : Effect.void;

  const settleTurn = Effect.fn("AntigravityAdapter.settleTurn")(function* (
    context: SessionContext,
    turn: ActiveTurn,
    outcome: TurnOutcome,
  ) {
    if (turn.settled) return;
    if (turn.assistantUsageError !== null && !turn.interrupted) {
      outcome = { kind: "failed", failure: error("run", turn.assistantUsageError.trim()) };
    } else if (turn.assistantApiError !== null && outcome.kind === "completed") {
      const detail = `Antigravity: ${turn.assistantApiError.detail.trim()}`;
      outcome = {
        kind: "failed",
        failure: turn.assistantApiError.retryable
          ? // Retried silently on the transient-upstream backoff, which resumes the
            // started turn with a recovery nudge rather than resending the request.
            new ProviderAdapterRequestError({
              provider: ANTIGRAVITY_DRIVER_KIND,
              method: "run",
              detail,
              failureKind: "retryable-upstream",
            })
          : error("run", detail),
      };
    }
    turn.settled = true;
    Deferred.doneUnsafe(turn.allPromptsDone, Exit.void);
    Deferred.doneUnsafe(turn.interruptedDeferred, Exit.void);
    if (outcome.kind === "completed" && turn.transientAuthFailure === null) {
      context.consecutiveAuthFailureCount = 0;
    }
    const proc = context.process;
    if (proc) {
      yield* cancelReactiveSettle(proc);
      const settledUpToStep = Math.max(
        proc.settledTranscriptToolActivityStep,
        proc.settledTranscriptPlannerEndStep,
        proc.lastTranscriptToolActivityStep,
        proc.lastTranscriptPlannerEndStep,
      );
      proc.settledTranscriptToolActivityStep = proc.lastTranscriptToolActivityStep;
      proc.settledTranscriptPlannerEndStep = proc.lastTranscriptPlannerEndStep;
      proc.settledTranscriptSystemMessageStep = Math.max(
        proc.settledTranscriptSystemMessageStep,
        Math.min(proc.lastTranscriptSystemMessageStep, settledUpToStep),
      );
    }
    if (context.active === turn) {
      context.active = undefined;
    }
    if (proc?.activeTurn === turn) {
      proc.activeTurn = undefined;
    }
    context.session = {
      ...context.session,
      status: "ready",
      activeTurnId: undefined,
      updatedAt: now(),
    };

    if (outcome.kind === "interrupted") {
      closeActiveAssistantSegment(context, turn);
      const interruptedUsage = turn.accumulatedUsage ?? turn.transcriptUsage;
      const interruptedTurnUsage = interruptedUsage
        ? antigravityAcpTurnUsage(interruptedUsage, turn.model)
        : null;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.completed",
        payload: {
          state: "interrupted",
          ...(interruptedUsage ? { usage: interruptedUsage } : {}),
          ...(interruptedTurnUsage ? { turnUsage: interruptedTurnUsage } : {}),
        },
      });
      if (proc) {
        yield* maybeStopIdlePoller(proc);
        yield* recycleIfMarkedIdle(context, proc);
      }
      yield* closeOutdatedProcess(context);
      return;
    }

    if (outcome.kind === "failed") {
      closeActiveAssistantSegment(context, turn);
      const failureKind =
        outcome.failure.failureKind === "retryable-upstream"
          ? outcome.failure.failureKind
          : undefined;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "runtime.error",
        payload: { message: outcome.failure.detail, ...(failureKind ? { failureKind } : {}) },
      });
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.completed",
        payload: {
          state: "failed",
          errorMessage: outcome.failure.detail,
          ...(failureKind ? { failureKind } : {}),
        },
      });
      if (proc) {
        yield* maybeStopIdlePoller(proc);
        yield* recycleIfMarkedIdle(context, proc);
      }
      yield* closeOutdatedProcess(context);
      return;
    }

    // Any command/timer/workflow still open when the turn signs off is running
    // in the background; announce it before `turn.completed` so the panel and
    // Agent-mode continuation gate see it immediately.
    if (proc && !proc.closed) {
      promoteInFlightBackgroundableTools(context, proc);
    }

    flushStreamThinking(context, turn, { force: true, advanceSegment: true });
    closeActiveAssistantSegment(context, turn);
    const effectiveUsage = outcome.usage ?? turn.transcriptUsage;
    const contextBreakdown = turn.lastPromptUsage ?? turn.lastTranscriptStepUsage ?? effectiveUsage;
    const turnUsage = effectiveUsage ? antigravityAcpTurnUsage(effectiveUsage, turn.model) : null;
    if (outcome.usage === null && effectiveUsage !== null) {
      context.settledTokens += acpUsageTotalTokens(effectiveUsage);
    }
    if (effectiveUsage && contextBreakdown) {
      const usedTokens = context.lastContextWindow?.used ?? acpUsageTotalTokens(contextBreakdown);
      emitContextUsageSnapshot(context, turn, {
        usedTokens,
        ...(context.lastContextWindow?.max !== undefined
          ? { maxTokens: context.lastContextWindow.max }
          : {}),
        breakdown: contextBreakdown,
      });
    }
    emit({
      ...base(context.session.threadId, turn.id),
      type: "turn.completed",
      payload: {
        state: "completed",
        ...(effectiveUsage ? { usage: effectiveUsage } : {}),
        ...(turnUsage ? { turnUsage } : {}),
      },
    });
    // Last, after `turn.completed`: a turn agy started by itself settles inside
    // the process's own scope, so closing the process ends this effect too.
    yield* closeOutdatedProcess(context);
    if (proc && !proc.closed) {
      if (countRunningBackgroundTasks(proc) > 0) {
        yield* ensureSessionPoller(context, proc);
      } else {
        yield* maybeStopIdlePoller(proc);
        yield* recycleIfMarkedIdle(context, proc);
      }
    }
  });

  const openReactiveTurn = (
    context: SessionContext,
    proc: LiveProcess,
    options?: OpenReactiveTurnOptions,
  ): Effect.Effect<ActiveTurn> =>
    Effect.gen(function* () {
      const existing = proc.activeTurn ?? context.active;
      if (existing && !existing.settled && !existing.interrupted) return existing;
      const turn = yield* makeActiveTurn({
        model: context.session.model,
        synthetic: true,
        promptsInFlight: 0,
        proc,
        wakeupPendingTranscript: options?.source === "wakeup_pending_transcript",
      });
      context.active = turn;
      proc.activeTurn = turn;
      context.session = {
        ...context.session,
        status: "running",
        activeTurnId: turn.id,
        updatedAt: now(),
      };
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.started",
        payload: turn.model ? { model: turn.model } : {},
      });
      yield* ensureSessionPoller(context, proc);
      return turn;
    });

  const scheduleReactiveTurnSettle = (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    reason: ReactiveTurnSettleReason,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Never downgrade or extend a reactive turn that has already produced
      // ACP activity with a delayed `"wakeup"` timer.
      if (
        reason === "wakeup" &&
        (turn.sawServerActivity || turn.textSinceLastTool || turn.toolCallsSeen > 0)
      ) {
        return;
      }
      yield* cancelReactiveSettle(proc);
      if (proc.closed || proc.activeTurn !== turn) return;
      if (!turn.synthetic || turn.promptsInFlight > 0 || turn.settled || turn.interrupted) return;
      if (hasPendingInteractions(context) || hasOpenForegroundToolCalls(proc, turn.id)) return;
      const myEpoch = proc.reactiveSettleEpoch;
      const delay =
        reason === "planner_end" ||
        turn.plannerEndObserved ||
        turn.transientAuthFailure !== null ||
        turn.assistantUsageError !== null ||
        (turn.assistantApiError !== null && !turn.assistantApiError.retryable)
          ? reactiveSettleAfterPlannerEndDuration
          : reason === "usage" && (turn.textSinceLastTool || turn.assistantWarningBuffer.length > 0)
            ? REACTIVE_SETTLE_AFTER_USAGE
            : reason === "text" &&
                (turn.textSinceLastTool || turn.assistantWarningBuffer.length > 0)
              ? REACTIVE_SETTLE_AFTER_TEXT
              : reason === "wakeup"
                ? REACTIVE_SETTLE_AFTER_WAKEUP
                : REACTIVE_SETTLE_TOOLS_ONLY;
      const canStillSettle = () =>
        !proc.closed &&
        proc.activeTurn === turn &&
        turn.synthetic &&
        turn.promptsInFlight === 0 &&
        !turn.settled &&
        !turn.interrupted &&
        !hasPendingInteractions(context) &&
        !hasOpenForegroundToolCalls(proc, turn.id) &&
        proc.reactiveSettleEpoch === myEpoch;
      proc.reactiveSettleFiber = yield* Effect.sleep(delay).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (!canStillSettle()) return;
            const pollOutcome = yield* pollSessionState(context, proc, {
              fromReactiveSettle: true,
              settlingTurn: true,
            });
            if (!canStillSettle()) return;
            if (pollOutcome.sawPlannerToolCalls) {
              if (proc.reactiveSettleEpoch === myEpoch) {
                proc.reactiveSettleFiber = undefined;
              }
              yield* scheduleReactiveTurnSettle(context, proc, turn, "thought");
              return;
            }
            // Detach before `settleTurn` so `settleTurn`'s `cancelReactiveSettle(proc)`
            // does not self-interrupt the settling fiber before `turn.completed` emits.
            if (proc.reactiveSettleEpoch === myEpoch) {
              proc.reactiveSettleFiber = undefined;
            }
            if (
              turn.assistantUsageError === null &&
              (turn.assistantApiError === null || turn.assistantApiError.retryable) &&
              turn.transientAuthFailure !== null
            ) {
              yield* promptRecovery
                .recoverReactiveTurnAfterTransientAuthError(context, proc, turn)
                .pipe(Effect.forkIn(scope));
              return;
            }
            yield* settleTurn(context, turn, { kind: "completed", usage: turn.accumulatedUsage });
            const completedBackgroundTask =
              pollOutcome.completedBackgroundTaskDuringSettle ||
              turn.completedBackgroundTaskDuringTurn;
            const sawWakeupSystemMessage =
              pollOutcome.sawWakeupSystemMessageDuringSettle ||
              turn.sawWakeupSystemMessageDuringTurn;
            if (
              turn.assistantUsageError === null &&
              turn.assistantApiError === null &&
              completedBackgroundTask &&
              !proc.closed &&
              !hasLiveActiveTurn(context, proc)
            ) {
              const nextWakeup = yield* openReactiveTurn(context, proc, {
                source: sawWakeupSystemMessage ? "wakeup_transcript" : "wakeup_pending_transcript",
              });
              yield* scheduleReactiveTurnSettle(context, proc, nextWakeup, "wakeup");
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (proc.reactiveSettleEpoch === myEpoch) {
              proc.reactiveSettleFiber = undefined;
            }
          }),
        ),
        Effect.forkIn(proc.scope),
      );
    });

  const interruptActiveTurn = Effect.fn("AntigravityAdapter.interruptActiveTurn")(function* (
    context: SessionContext,
    turnId?: TurnId,
  ) {
    const active = context.active;
    if (!active || (turnId && turnId !== active.id)) return;
    if (active.interrupted) {
      Deferred.doneUnsafe(active.interruptedDeferred, Exit.void);
      yield* settleTurn(context, active, { kind: "interrupted" });
      return;
    }
    active.interrupted = true;
    Deferred.doneUnsafe(active.interruptedDeferred, Exit.void);
    for (const starting of Array.from(context.startingProcesses)) {
      if (starting.ownerTurn === active) {
        yield* closeProcess(context, starting, { graceful: false }).pipe(
          Effect.ignore,
          Effect.forkDetach,
        );
      }
    }
    const proc = context.process;
    let cancelledInProcess = false;

    yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* cancelPendingApprovals(context);
        if (proc && !proc.closed && proc.sessionId !== undefined) {
          yield* cancelReactiveSettle(proc);
          stopAllRunningBackgroundTasks(context, proc, "Stopped when the turn was interrupted.");
          // Cancel in-process via ACP `session/cancel` so the warm `agy acp`
          // process stays alive for subsequent turns with zero server restart.
          yield* sendJsonLine(proc, {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: proc.sessionId },
          }).pipe(Effect.ignore);
          if (active.promptsInFlight === 0) {
            // Synthetic reactive turn has no open `session/prompt` RPC to wait on.
            cancelledInProcess = true;
            if (proc.activeTurn === active) {
              proc.activeTurn = undefined;
            }
          } else {
            const drained = yield* Deferred.await(active.allPromptsDone).pipe(
              Effect.timeoutOption(CANCEL_GRACE_TIMEOUT),
            );
            if (Option.isSome(drained) && !proc.closed) {
              cancelledInProcess = true;
              if (proc.activeTurn === active) {
                proc.activeTurn = undefined;
              }
            } else {
              if (proc.activeTurn === active) {
                proc.activeTurn = undefined;
              }
              yield* closeProcess(context, proc, { graceful: false });
            }
          }
        }
      }),
      Effect.gen(function* () {
        // If the caller's interrupt timeout aborted before `session/cancel`
        // completed, detach and kill the wedged child in the background so
        // the next turn starts cleanly on a resumed process.
        if (!cancelledInProcess && proc && !proc.closed) {
          if (proc.activeTurn === active) {
            proc.activeTurn = undefined;
          }
          if (context.process === proc) {
            context.process = undefined;
          }
          yield* closeProcess(context, proc, { graceful: false }).pipe(
            Effect.ignore,
            Effect.forkDetach,
          );
        }
        yield* settleTurn(context, active, { kind: "interrupted" });
      }),
    );
  });

  const buildPromptBlocks = makeBuildPromptBlocks(ctx);
  const promptRecovery = makeTurnPromptRecovery(ctx, backgroundPolling, processLifecycle, {
    settleTurn,
    openReactiveTurn,
    scheduleReactiveTurnSettle,
  });

  return {
    settleTurn,
    scheduleReactiveTurnSettle,
    openReactiveTurn,
    interruptActiveTurn,
    buildPromptBlocks,
    awaitAuthRetryBackoff: promptRecovery.awaitAuthRetryBackoff,
    settleTurnIfDrained: promptRecovery.settleTurnIfDrained,
    finishPromptInTurn: promptRecovery.finishPromptInTurn,
    watchPromptInTurn: promptRecovery.watchPromptInTurn,
    recoverReactiveTurnAfterTransientAuthError:
      promptRecovery.recoverReactiveTurnAfterTransientAuthError,
  };
}

export type TurnRuntime = ReturnType<typeof makeTurnRuntime>;
