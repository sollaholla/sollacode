import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { ProviderAdapterRequestError } from "../../Errors.ts";
import {
  ANTIGRAVITY_AUTH_CONTINUATION_PROMPT,
  acpUsageTotalTokens,
  antigravityAcpModeForTurn,
  antigravityAuthExhaustedMessage,
  isAntigravityUnauthenticatedErrorText,
  parseAntigravityAcpPromptUsage,
  sumAntigravityAcpUsage,
} from "../../antigravityAcp.ts";
import { providerOverloadRetryReason } from "../../providerOverloadRetry.ts";
import {
  asRecord,
  hasLiveActiveTurn,
  type ActiveTurn,
  type AntigravityAdapterContext,
  type LiveProcess,
  type OpenReactiveTurnOptions,
  type ProcessLaunchConfig,
  type ReactiveTurnSettleReason,
  type SessionContext,
  type TurnOutcome,
} from "./adapterContext.ts";
import type { BackgroundPolling } from "./backgroundPolling.ts";
import type { ProcessLifecycle } from "./processLifecycle.ts";

export interface TurnLifecycleCallbacks {
  readonly settleTurn: (
    context: SessionContext,
    turn: ActiveTurn,
    outcome: TurnOutcome,
  ) => Effect.Effect<void>;
  readonly openReactiveTurn: (
    context: SessionContext,
    proc: LiveProcess,
    options?: OpenReactiveTurnOptions,
  ) => Effect.Effect<ActiveTurn>;
  readonly scheduleReactiveTurnSettle: (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    reason: ReactiveTurnSettleReason,
  ) => Effect.Effect<void>;
}

/**
 * Watches in-flight ACP prompt RPCs, drains steered prompt turns, and handles
 * early-exit respawns plus transient 401 auth recovery.
 */
export function makeTurnPromptRecovery(
  ctx: AntigravityAdapterContext,
  backgroundPolling: BackgroundPolling,
  processLifecycle: ProcessLifecycle,
  lifecycle: TurnLifecycleCallbacks,
) {
  const {
    authRetryDelayMs,
    maxAuthRetryAttempts,
    scope,
    isContextLive,
    base,
    emit,
    error,
    cancelReactiveSettle,
    enqueuePrompt,
  } = ctx;

  const { pollSessionState, ensureSessionPoller } = backgroundPolling;
  const { closeProcess, spawnConfiguredProcess } = processLifecycle;
  const { settleTurn, openReactiveTurn, scheduleReactiveTurnSettle } = lifecycle;

  const awaitAuthRetryBackoff = Effect.fn("AntigravityAdapter.awaitAuthRetryBackoff")(function* (
    context: SessionContext,
    active: ActiveTurn,
    detail: string,
  ) {
    if (
      active.interrupted ||
      active.settled ||
      context.active !== active ||
      !isContextLive(context)
    ) {
      return { ok: false as const, kind: "interrupted" as const };
    }
    if (maxAuthRetryAttempts <= 0 || context.consecutiveAuthFailureCount >= maxAuthRetryAttempts) {
      return {
        ok: false as const,
        kind: "exhausted" as const,
        failure: error("run", antigravityAuthExhaustedMessage(maxAuthRetryAttempts)),
      };
    }
    context.consecutiveAuthFailureCount += 1;
    const attempt = context.consecutiveAuthFailureCount;
    const delayMs = Math.max(0, Math.trunc(authRetryDelayMs(attempt)));
    emit({
      ...base(context.session.threadId, active.id),
      type: "session.state.changed",
      payload: {
        state: "running",
        reason: providerOverloadRetryReason({
          attempt,
          maxAttempts: maxAuthRetryAttempts,
          delayMs,
        }),
        detail: {
          status: 401,
          attempt,
          maxAttempts: maxAuthRetryAttempts,
          delayMs,
          detail,
        },
      },
    });
    if (delayMs > 0) {
      yield* Effect.raceFirst(
        Effect.sleep(Duration.millis(delayMs)),
        Deferred.await(active.interruptedDeferred),
      );
    }
    if (
      active.interrupted ||
      active.settled ||
      context.active !== active ||
      !isContextLive(context)
    ) {
      return { ok: false as const, kind: "interrupted" as const };
    }
    return { ok: true as const, attempt, delayMs };
  });

  const settleTurnIfDrained = Effect.fn("AntigravityAdapter.settleTurnIfDrained")(function* (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
  ) {
    if (turn.promptsInFlight > 0) return;
    if (turn.authRecoveryInFlight) return;
    if (
      turn.assistantUsageError === null &&
      (turn.assistantApiError === null || turn.assistantApiError.retryable) &&
      turn.transientAuthFailure !== null &&
      !turn.interrupted &&
      !turn.settled
    ) {
      if (proc.activeTurn === turn) {
        proc.activeTurn = undefined;
      }
      yield* recoverReactiveTurnAfterTransientAuthError(context, proc, turn).pipe(
        Effect.forkIn(scope),
      );
      return;
    }
    Deferred.doneUnsafe(turn.allPromptsDone, Exit.void);
    if (turn.interrupted || turn.settled) return;

    // One last transcript pass before `turn.completed` so thoughts and newly
    // spawned background tasks / subagents land in order before turn completion.
    const pollOutcome = yield* pollSessionState(context, proc, { settlingTurn: true });
    if (turn.interrupted || turn.settled) return;

    if (proc.activeTurn === turn) {
      proc.activeTurn = undefined;
    }

    if (turn.lastStopReason === "cancelled") {
      yield* settleTurn(context, turn, { kind: "interrupted" });
      return;
    }

    if (turn.lastError !== undefined) {
      yield* settleTurn(context, turn, { kind: "failed", failure: turn.lastError });
      return;
    }

    if (
      !turn.textReceived &&
      turn.lastPermissionError !== null &&
      turn.assistantApiError === null
    ) {
      yield* settleTurn(context, turn, {
        kind: "failed",
        failure: error(
          "run",
          `Antigravity stopped because a command was blocked by permissions (${turn.lastPermissionError}). Switch this thread to Full Access to allow unsandboxed commands.`,
        ),
      });
      return;
    }

    yield* settleTurn(context, turn, { kind: "completed", usage: turn.accumulatedUsage });
    const completedBackgroundTask =
      pollOutcome.completedBackgroundTaskDuringSettle || turn.completedBackgroundTaskDuringTurn;
    const sawWakeupSystemMessage =
      pollOutcome.sawWakeupSystemMessageDuringSettle || turn.sawWakeupSystemMessageDuringTurn;
    if (
      turn.assistantUsageError === null &&
      turn.assistantApiError === null &&
      completedBackgroundTask &&
      !proc.closed &&
      !hasLiveActiveTurn(context, proc)
    ) {
      const wakeupTurn = yield* openReactiveTurn(context, proc, {
        source: sawWakeupSystemMessage ? "wakeup_transcript" : "wakeup_pending_transcript",
      });
      yield* scheduleReactiveTurnSettle(context, proc, wakeupTurn, "wakeup");
    }
  });

  const finishPromptInTurn = Effect.fn("AntigravityAdapter.finishPromptInTurn")(function* (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    outcome:
      | { readonly ok: true; readonly result: unknown }
      | { readonly ok: false; readonly failure: ProviderAdapterRequestError },
  ) {
    if (outcome.ok) {
      const resultRecord = asRecord(outcome.result);
      const stopReason =
        typeof resultRecord?.stopReason === "string" ? resultRecord.stopReason : undefined;
      if (stopReason !== undefined) {
        turn.lastStopReason = stopReason;
      }
      const promptUsage = parseAntigravityAcpPromptUsage(resultRecord?.usage);
      if (promptUsage) {
        turn.accumulatedUsage = sumAntigravityAcpUsage(turn.accumulatedUsage, promptUsage);
        turn.lastPromptUsage = promptUsage;
        context.settledTokens += acpUsageTotalTokens(promptUsage);
      }
    } else {
      turn.lastError = outcome.failure;
    }

    turn.promptsInFlight = Math.max(0, turn.promptsInFlight - 1);
    if (turn.promptsInFlight > 0) {
      // Another steered `session/prompt` is still running on this turn.
      // `agy acp` resolves the earlier prompt immediately when steered; do not
      // settle until the last prompt in flight completes.
      return;
    }

    yield* settleTurnIfDrained(context, proc, turn);
  });

  const watchPromptInTurn = Effect.fn("AntigravityAdapter.watchPromptInTurn")(function* (input: {
    readonly context: SessionContext;
    readonly initialProc: LiveProcess;
    readonly initialDeferred: Deferred.Deferred<unknown, ProviderAdapterRequestError>;
    readonly active: ActiveTurn;
    readonly launchConfig: ProcessLaunchConfig;
    readonly model: string | undefined;
    readonly effort: string | undefined;
    readonly mode: "plan" | "auto" | "accept-edits" | "default";
    readonly initialPromptBlocks: ReadonlyArray<Record<string, unknown>>;
    readonly canRespawnOnEarlyExit: boolean;
  }) {
    const { context, active, launchConfig, model, effort, mode, initialPromptBlocks } = input;
    let currentProc = input.initialProc;
    let currentDeferred = input.initialDeferred;
    let canRespawnOnEarlyExit = input.canRespawnOnEarlyExit;

    const canCommitTurn = () =>
      isContextLive(context) && !active.interrupted && !active.settled && context.active === active;

    const respawnAfterTransientAuthFailure = Effect.fn(
      "AntigravityAdapter.respawnAfterTransientAuthFailure",
    )(function* (initialDetail: string) {
      let authDetail = initialDetail.trim();
      while (true) {
        if (currentProc.activeTurn === active) {
          currentProc.activeTurn = undefined;
        }
        // Always await prior process teardown (`closedDone`) before spawning a
        // replacement with `session/resume` so the old child cannot overlap.
        yield* closeProcess(context, currentProc, { graceful: false });
        const backoff = yield* awaitAuthRetryBackoff(context, active, authDetail);
        if (!backoff.ok) {
          return backoff;
        }
        const respawned = yield* spawnConfiguredProcess(
          context,
          launchConfig,
          {
            model: active.model ?? model,
            effort: context.effort ?? effort,
            mode,
          },
          { ownerTurn: active, shouldCommit: canCommitTurn },
        ).pipe(Effect.result);
        if (respawned._tag === "Failure") {
          if (isAntigravityUnauthenticatedErrorText(respawned.failure.detail) && canCommitTurn()) {
            authDetail = respawned.failure.detail;
            continue;
          }
          if (!canCommitTurn()) {
            return { ok: false as const, kind: "interrupted" as const };
          }
          return { ok: false as const, kind: "failed" as const, failure: respawned.failure };
        }
        const freshProc = respawned.success;
        if (!canCommitTurn()) {
          if (
            (context.process === freshProc &&
              (context.active === undefined || context.active === active)) ||
            !isContextLive(context)
          ) {
            yield* closeProcess(context, freshProc, { graceful: false });
          }
          return { ok: false as const, kind: "interrupted" as const };
        }
        currentProc = freshProc;
        active.baselineToolActivityStep = currentProc.settledTranscriptToolActivityStep;
        active.baselineSystemMessageStep = currentProc.settledTranscriptSystemMessageStep;
        active.baselinePlannerEndStep = currentProc.settledTranscriptPlannerEndStep;
        currentProc.activeTurn = active;
        yield* ensureSessionPoller(context, currentProc);
        if (!canCommitTurn()) {
          if (currentProc.activeTurn === active) {
            currentProc.activeTurn = undefined;
          }
          if (
            (context.process === currentProc &&
              (context.active === undefined || context.active === active)) ||
            !isContextLive(context)
          ) {
            yield* closeProcess(context, currentProc, { graceful: false });
          }
          return { ok: false as const, kind: "interrupted" as const };
        }
        const retryPromptBlocks =
          active.toolCallsSeen > 0 || active.textReceived
            ? [{ type: "text" as const, text: ANTIGRAVITY_AUTH_CONTINUATION_PROMPT }]
            : (active.latestPromptBlocks ?? initialPromptBlocks);
        const retried = yield* enqueuePrompt(currentProc, retryPromptBlocks).pipe(Effect.result);
        if (retried._tag === "Failure") {
          const retryAuthDetail =
            active.transientAuthFailure ??
            (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
              ? retried.failure.detail
              : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                ? currentProc.stderr.trim()
                : null);
          if (retryAuthDetail !== null && canCommitTurn()) {
            authDetail = retryAuthDetail;
            continue;
          }
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === active) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          return { ok: false as const, kind: "failed" as const, failure: retried.failure };
        }
        active.promptsInFlight = 1;
        return { ok: true as const, proc: currentProc, deferred: retried.success };
      }
    });

    const recoverAuthFailure = Effect.fn("AntigravityAdapter.recoverAuthFailure")(function* (
      authDetail: string,
    ) {
      active.authRecoveryInFlight = true;
      active.transientAuthFailure = null;
      active.assistantWarningBuffer = "";
      active.assistantApiError = null;
      active.suppressingAuthErrorSegment = false;
      const recovered = yield* respawnAfterTransientAuthFailure(authDetail).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            active.authRecoveryInFlight = false;
          }),
        ),
      );
      if (recovered.ok) {
        currentProc = recovered.proc;
        currentDeferred = recovered.deferred;
        active.promptsInFlight = 1;
        canRespawnOnEarlyExit = false;
        return true;
      }
      if (recovered.kind === "interrupted") {
        active.promptsInFlight = 0;
        yield* settleTurn(context, active, { kind: "interrupted" });
        return false;
      }
      active.promptsInFlight = 0;
      yield* settleTurn(context, active, { kind: "failed", failure: recovered.failure });
      return false;
    });

    while (true) {
      const result = yield* Deferred.await(currentDeferred).pipe(Effect.result);

      if (
        active.authRecoveryInFlight ||
        (context.process !== undefined && currentProc !== context.process)
      ) {
        // Another prompt watcher on this turn already owns transient 401 recovery
        // (or already attached a replacement process whose `promptsInFlight` was
        // reset to 1). Exit quietly without mutating the recovered turn's count.
        return;
      }

      const authDetail =
        active.transientAuthFailure ??
        (result._tag === "Failure" && isAntigravityUnauthenticatedErrorText(result.failure.detail)
          ? result.failure.detail
          : null);

      if (authDetail !== null && canCommitTurn()) {
        if (result._tag === "Success") {
          const resultRecord = asRecord(result.success);
          const promptUsage = parseAntigravityAcpPromptUsage(resultRecord?.usage);
          if (promptUsage) {
            active.accumulatedUsage = sumAntigravityAcpUsage(active.accumulatedUsage, promptUsage);
            active.lastPromptUsage = promptUsage;
            context.settledTokens += acpUsageTotalTokens(promptUsage);
          }
        }
        if (yield* recoverAuthFailure(authDetail)) {
          continue;
        }
        return;
      }

      if (
        result._tag === "Failure" &&
        canRespawnOnEarlyExit &&
        currentProc.closed &&
        !active.sawServerActivity &&
        canCommitTurn() &&
        active.promptsInFlight === 1
      ) {
        canRespawnOnEarlyExit = false;
        const respawned = yield* spawnConfiguredProcess(
          context,
          launchConfig,
          {
            model: active.model ?? model,
            effort: context.effort ?? effort,
            mode,
          },
          { ownerTurn: active, shouldCommit: canCommitTurn },
        ).pipe(Effect.result);
        if (respawned._tag === "Success") {
          if (!canCommitTurn()) {
            if (
              (context.process === respawned.success &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, respawned.success, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return;
          }
          if (currentProc.activeTurn === active) {
            currentProc.activeTurn = undefined;
          }
          currentProc = respawned.success;
          currentProc.activeTurn = active;
          yield* ensureSessionPoller(context, currentProc);
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === active) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return;
          }
          const retried = yield* enqueuePrompt(
            currentProc,
            active.latestPromptBlocks ?? initialPromptBlocks,
          ).pipe(Effect.result);
          if (retried._tag === "Success") {
            currentDeferred = retried.success;
            continue;
          }
          const earlyRetryAuthDetail =
            active.transientAuthFailure ??
            (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
              ? retried.failure.detail
              : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                ? currentProc.stderr.trim()
                : null);
          if (earlyRetryAuthDetail !== null && canCommitTurn()) {
            if (yield* recoverAuthFailure(earlyRetryAuthDetail)) {
              continue;
            }
            return;
          }
          yield* finishPromptInTurn(context, currentProc, active, {
            ok: false,
            failure: retried.failure,
          });
          return;
        }
        if (isAntigravityUnauthenticatedErrorText(respawned.failure.detail) && canCommitTurn()) {
          if (yield* recoverAuthFailure(respawned.failure.detail)) {
            continue;
          }
          return;
        }
        if (!canCommitTurn()) {
          active.promptsInFlight = 0;
          yield* settleTurn(context, active, { kind: "interrupted" });
          return;
        }
        yield* finishPromptInTurn(context, currentProc, active, {
          ok: false,
          failure: respawned.failure,
        });
        return;
      }

      yield* finishPromptInTurn(
        context,
        currentProc,
        active,
        result._tag === "Success"
          ? { ok: true, result: result.success }
          : { ok: false, failure: result.failure },
      );
      return;
    }
  });

  const recoverReactiveTurnAfterTransientAuthError = (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const canCommitTurn = () =>
        isContextLive(context) && !turn.interrupted && !turn.settled && context.active === turn;
      if (!canCommitTurn() || turn.authRecoveryInFlight) return;
      const authDetail = (turn.transientAuthFailure ?? "UNAUTHENTICATED (code 401)").trim();
      turn.authRecoveryInFlight = true;
      turn.transientAuthFailure = null;
      turn.assistantWarningBuffer = "";
      turn.assistantApiError = null;
      turn.suppressingAuthErrorSegment = false;

      // Still the same turn, so it keeps the options it was running with.
      const launchConfig = proc.config;
      const mode = antigravityAcpModeForTurn({
        interactionMode: undefined,
        runtimeMode: launchConfig.runtimeMode,
      });
      const continuationPromptBlocks = [
        { type: "text" as const, text: ANTIGRAVITY_AUTH_CONTINUATION_PROMPT },
      ];

      const recovered = yield* Effect.gen(function* () {
        yield* cancelReactiveSettle(proc);
        let currentProc = proc;
        let currentDetail = authDetail;
        while (true) {
          if (currentProc.activeTurn === turn) {
            currentProc.activeTurn = undefined;
          }
          yield* closeProcess(context, currentProc, { graceful: false });
          const backoff = yield* awaitAuthRetryBackoff(context, turn, currentDetail);
          if (!backoff.ok) {
            return backoff;
          }
          const respawned = yield* spawnConfiguredProcess(
            context,
            launchConfig,
            {
              model: turn.model ?? context.session.model,
              effort: context.effort,
              mode,
            },
            { ownerTurn: turn, shouldCommit: canCommitTurn },
          ).pipe(Effect.result);
          if (respawned._tag === "Failure") {
            if (
              isAntigravityUnauthenticatedErrorText(respawned.failure.detail) &&
              canCommitTurn()
            ) {
              currentDetail = respawned.failure.detail;
              continue;
            }
            if (!canCommitTurn()) {
              return { ok: false as const, kind: "interrupted" as const };
            }
            return { ok: false as const, kind: "failed" as const, failure: respawned.failure };
          }
          const freshProc = respawned.success;
          if (!canCommitTurn()) {
            if (
              (context.process === freshProc &&
                (context.active === undefined || context.active === turn)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, freshProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          currentProc = freshProc;
          turn.baselineToolActivityStep = currentProc.settledTranscriptToolActivityStep;
          turn.baselineSystemMessageStep = currentProc.settledTranscriptSystemMessageStep;
          turn.baselinePlannerEndStep = currentProc.settledTranscriptPlannerEndStep;
          currentProc.activeTurn = turn;
          yield* ensureSessionPoller(context, currentProc);
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === turn) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === turn)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          const retried = yield* enqueuePrompt(currentProc, continuationPromptBlocks).pipe(
            Effect.result,
          );
          if (retried._tag === "Failure") {
            const retryAuthDetail =
              turn.transientAuthFailure ??
              (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
                ? retried.failure.detail
                : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                  ? currentProc.stderr.trim()
                  : null);
            if (retryAuthDetail !== null && canCommitTurn()) {
              currentDetail = retryAuthDetail;
              continue;
            }
            if (!canCommitTurn()) {
              if (currentProc.activeTurn === turn) {
                currentProc.activeTurn = undefined;
              }
              if (
                (context.process === currentProc &&
                  (context.active === undefined || context.active === turn)) ||
                !isContextLive(context)
              ) {
                yield* closeProcess(context, currentProc, { graceful: false });
              }
              return { ok: false as const, kind: "interrupted" as const };
            }
            return { ok: false as const, kind: "failed" as const, failure: retried.failure };
          }
          turn.synthetic = false;
          turn.promptsInFlight = 1;
          turn.latestPromptBlocks = continuationPromptBlocks;
          return { ok: true as const, proc: currentProc, deferred: retried.success };
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            turn.authRecoveryInFlight = false;
          }),
        ),
      );

      if (!recovered.ok) {
        if (recovered.kind === "interrupted") {
          yield* settleTurn(context, turn, { kind: "interrupted" });
        } else {
          yield* settleTurn(context, turn, { kind: "failed", failure: recovered.failure });
        }
        return;
      }

      yield* watchPromptInTurn({
        context,
        initialProc: recovered.proc,
        initialDeferred: recovered.deferred,
        active: turn,
        launchConfig,
        model: turn.model ?? context.session.model,
        effort: context.effort,
        mode,
        initialPromptBlocks: continuationPromptBlocks,
        canRespawnOnEarlyExit: false,
      });
    });

  return {
    awaitAuthRetryBackoff,
    settleTurnIfDrained,
    finishPromptInTurn,
    watchPromptInTurn,
    recoverReactiveTurnAfterTransientAuthError,
  };
}
