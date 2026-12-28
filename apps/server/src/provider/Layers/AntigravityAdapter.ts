import type { ProviderSession, ThreadId } from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import type { ProviderAdapterRequestError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  ANTIGRAVITY_EFFORT_LEVELS,
  antigravityAcpModeForTurn,
  isAntigravityUnauthenticatedErrorText,
  splitAntigravityAcpModel,
} from "../antigravityAcp.ts";
import { matchDescendantCommandProcessGroup } from "../antigravityBackgroundTasks.ts";
import { ANTIGRAVITY_DRIVER_KIND } from "../antigravityRuntime.ts";
import {
  SESSION_CLOSE_TIMEOUT,
  conversationId,
  countRunningBackgroundTasks,
  hasLiveActiveTurn,
  hasObservedCurrentTurnPlannerEnd,
  hasOpenForegroundToolCalls,
  hasPendingInteractions,
  makeAntigravityAdapterContext,
  requestedLaunchConfig,
  sameLaunchConfig,
  type AntigravityAdapterConfig,
} from "./antigravityAdapter/adapterContext.ts";
import { makeBackgroundPolling } from "./antigravityAdapter/backgroundPolling.ts";
import { makeEventTranslation } from "./antigravityAdapter/eventTranslation.ts";
import { makeProcessLifecycle } from "./antigravityAdapter/processLifecycle.ts";
import { makeTurnRuntime } from "./antigravityAdapter/turnRuntime.ts";

export type { AntigravityAdapterConfig } from "./antigravityAdapter/adapterContext.ts";

/**
 * Keeps one persistent `agy acp --stdio` process per session across turns,
 * switching model, effort, and mode in-session, steering active turns via
 * concurrent `session/prompt`, cancelling turns in-process via `session/cancel`,
 * tracking background commands/timers/workflows/subagents via `task.*` events,
 * and surfacing reactive post-turn background wakeups as synthetic turns.
 */
export const makeAntigravityAdapter = Effect.fn("makeAntigravityAdapter")(function* (
  config: AntigravityAdapterConfig,
) {
  const ctx = yield* makeAntigravityAdapterContext(config);
  const {
    spawner,
    platform,
    scope,
    events,
    sessions,
    isContextLive,
    now,
    base,
    emit,
    error,
    unsupported,
    cancelPendingApprovals,
    cancelReactiveSettle,
    maybeStopIdlePoller,
    sendJsonLine,
    sendRpcRequest,
    enqueuePrompt,
    makeActiveTurn,
  } = ctx;

  const backgroundPolling = makeBackgroundPolling(ctx, {
    openReactiveTurn: (context, proc, options) =>
      turnRuntime.openReactiveTurn(context, proc, options),
    scheduleReactiveTurnSettle: (context, proc, turn, reason) =>
      turnRuntime.scheduleReactiveTurnSettle(context, proc, turn, reason),
    closeIdleProcessForRecycle: (context, proc) =>
      processLifecycle.closeIdleProcessForRecycle(context, proc),
  });
  const eventTranslation = makeEventTranslation(ctx, backgroundPolling, {
    openReactiveTurn: (context, proc, options) =>
      turnRuntime.openReactiveTurn(context, proc, options),
    scheduleReactiveTurnSettle: (context, proc, turn, reason) =>
      turnRuntime.scheduleReactiveTurnSettle(context, proc, turn, reason),
  });
  const processLifecycle = makeProcessLifecycle(ctx, backgroundPolling, eventTranslation, {
    settleTurn: (context, turn, outcome) => turnRuntime.settleTurn(context, turn, outcome),
    recoverReactiveTurnAfterTransientAuthError: (context, proc, turn) =>
      turnRuntime.recoverReactiveTurnAfterTransientAuthError(context, proc, turn),
  });
  const turnRuntime = makeTurnRuntime(ctx, backgroundPolling, eventTranslation, processLifecycle);

  const { completeBackgroundTask, stopAllRunningBackgroundTasks, ensureSessionPoller } =
    backgroundPolling;
  const {
    closeProcess,
    closeIdleProcessForRecycle,
    closeOutdatedProcess,
    applySessionConfiguration,
    spawnConfiguredProcess,
  } = processLifecycle;
  const {
    settleTurn,
    scheduleReactiveTurnSettle,
    interruptActiveTurn,
    buildPromptBlocks,
    awaitAuthRetryBackoff,
    settleTurnIfDrained,
    watchPromptInTurn,
  } = turnRuntime;

  const startSession: ProviderAdapterShape<ProviderAdapterRequestError>["startSession"] = Effect.fn(
    "AntigravityAdapter.startSession",
  )(function* (input) {
    const existing = sessions.get(input.threadId);
    if (existing) {
      const cwd = input.cwd ?? existing.session.cwd;
      if (input.runtimeMode !== existing.session.runtimeMode || cwd !== existing.session.cwd) {
        existing.session = {
          ...existing.session,
          runtimeMode: input.runtimeMode,
          cwd,
          updatedAt: now(),
        };
        if (input.scratchDir) existing.scratchDir = input.scratchDir;
        yield* closeOutdatedProcess(existing);
      }
      return existing.session;
    }
    if (input.resumeCursor != null && !conversationId(input.resumeCursor)) {
      return yield* error("startSession", "The Antigravity conversation cursor is invalid.");
    }
    const timestamp = now();
    const session: ProviderSession = {
      provider: ANTIGRAVITY_DRIVER_KIND,
      providerInstanceId: config.instanceId,
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
      status: "ready",
      cwd: input.cwd ?? config.cwd,
      ...(input.modelSelection ? { model: input.modelSelection.model } : {}),
      ...(input.resumeCursor ? { resumeCursor: input.resumeCursor } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    sessions.set(input.threadId, {
      session,
      ...(input.scratchDir ? { scratchDir: input.scratchDir } : {}),
      admissionLock: Semaphore.makeUnsafe(1),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      claimedTaskLogs: new Set(),
      knownSubagentTitles: new Map(),
      startingProcesses: new Set(),
      settledTokens: 0,
      lastContextWindow: null,
      effort: getModelSelectionStringOptionValue(input.modelSelection, "effort"),
      consecutiveAuthFailureCount: 0,
    });
    return session;
  });

  const interruptTurn: ProviderAdapterShape<ProviderAdapterRequestError>["interruptTurn"] =
    Effect.fn("AntigravityAdapter.interruptTurn")(function* (threadId, turnId) {
      const context = sessions.get(threadId);
      if (!context) return;
      yield* interruptActiveTurn(context, turnId);
    });

  const stopTask: NonNullable<ProviderAdapterShape<ProviderAdapterRequestError>["stopTask"]> =
    Effect.fn("AntigravityAdapter.stopTask")(function* (threadId, taskId) {
      const context = sessions.get(threadId);
      const proc = context?.process;
      if (!context || !proc || proc.closed || proc.sessionId === undefined) return;
      const task = proc.backgroundTasks.get(String(taskId));
      if (!task || task.status !== "running") return;

      // Targeted stop for background shell commands on POSIX: terminate only that
      // command's process group so every other task, subagent, and the warm ACP
      // session remain untouched.
      if (
        task.kind === "command" &&
        task.commandLine &&
        platform !== "win32" &&
        proc.pid !== undefined
      ) {
        const psOutput = yield* spawner
          .string(
            ChildProcess.make("ps", ["-axww", "-o", "pid=,ppid=,pgid=,command="], {
              stdout: "pipe",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.timeout("500 millis"),
            Effect.orElseSucceed(() => ""),
          );
        const pgid = matchDescendantCommandProcessGroup({
          rootPid: proc.pid,
          protectedPid: globalThis.process.pid,
          commandLine: task.commandLine,
          psOutput,
        });
        if (pgid !== null) {
          // Mark stopped BEFORE signaling the process group so immediate child
          // exit notifications on ACP stdout cannot race as a natural failure
          // and open a wakeup turn.
          completeBackgroundTask(context, proc, task, {
            status: "stopped",
            summary: "Stopped by the user",
          });
          yield* Effect.try(() => globalThis.process.kill(-pgid, "SIGTERM")).pipe(Effect.ignore);
          yield* Effect.sleep(Duration.millis(150));
          yield* Effect.try(() => globalThis.process.kill(-pgid, "SIGKILL")).pipe(Effect.ignore);
          yield* maybeStopIdlePoller(proc);
          if (proc.recycleAfterIdle) {
            yield* closeIdleProcessForRecycle(context, proc).pipe(Effect.ignore);
          }
          return;
        }
      }

      // Subagents, timers/schedules, workflows, Windows commands, or commands
      // without an unambiguous child process group are cancelled in-process via
      // ACP `session/cancel` while keeping the `agy acp` session warm.
      // Mark tasks stopped BEFORE sending `session/cancel` so an immediate
      // cancellation update cannot race as a natural completion.
      stopAllRunningBackgroundTasks(context, proc, "Stopped by the user");
      yield* sendJsonLine(proc, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: proc.sessionId },
      }).pipe(Effect.ignore);
      if (proc.activeTurn?.synthetic && proc.activeTurn.promptsInFlight === 0) {
        yield* settleTurn(context, proc.activeTurn, { kind: "interrupted" });
      } else {
        yield* maybeStopIdlePoller(proc);
        if (proc.recycleAfterIdle) {
          yield* closeIdleProcessForRecycle(context, proc).pipe(Effect.ignore);
        }
      }
    });

  const sendTurn: ProviderAdapterShape<ProviderAdapterRequestError>["sendTurn"] = Effect.fn(
    "AntigravityAdapter.sendTurn",
  )(function* (input, options) {
    const context = sessions.get(input.threadId);
    if (!context) return yield* error("sendTurn", "Session not found.");

    return yield* context.admissionLock.withPermit(
      Effect.uninterruptibleMask(() =>
        Effect.gen(function* () {
          const liveContext = sessions.get(input.threadId);
          if (!liveContext || liveContext !== context) {
            return yield* error("sendTurn", "Session not found.");
          }

          const liveSteerTarget = input.liveSteerTarget;
          if (liveSteerTarget !== undefined) {
            const active = context.active;
            const proc = context.process;
            if (
              liveSteerTarget.providerInstanceId !== config.instanceId ||
              !active ||
              active.settled ||
              active.interrupted ||
              active.authRecoveryInFlight ||
              active.transientAuthFailure !== null ||
              active.id !== liveSteerTarget.activeTurnId ||
              context.session.status !== "running" ||
              !proc ||
              proc.closed ||
              proc.sessionId === undefined
            ) {
              return yield* error(
                "turn/steer",
                `Live steer target '${liveSteerTarget.activeTurnId}' is no longer the active Antigravity turn for thread '${input.threadId}'.`,
              );
            }
          }

          const model = input.modelSelection?.model ?? context.session.model;
          const selectedEffort =
            getModelSelectionStringOptionValue(input.modelSelection, "effort") ??
            (input.modelSelection ? undefined : context.effort);
          const effort =
            selectedEffort ?? (model ? splitAntigravityAcpModel(model).effort : undefined);
          if (effort !== undefined && !ANTIGRAVITY_EFFORT_LEVELS.has(effort)) {
            return yield* error(
              "sendTurn",
              "Antigravity effort must be low, medium, high, or xhigh.",
            );
          }

          const promptBlocksFor = yield* buildPromptBlocks({
            rawInput: input.input,
            attachments: input.attachments ?? [],
            interactionMode: input.interactionMode,
          });
          if (!isContextLive(context)) {
            return yield* error("sendTurn", "Session not found.");
          }

          // If a quiescent synthetic reactive turn is only waiting on its settle
          // debounce and the user sent a fresh non-steer turn, settle it cleanly first.
          if (
            liveSteerTarget === undefined &&
            context.active &&
            context.active.synthetic &&
            !context.active.authRecoveryInFlight &&
            context.active.transientAuthFailure === null &&
            context.active.promptsInFlight === 0 &&
            (context.active.textSinceLastTool || context.active.plannerEndObserved) &&
            !hasPendingInteractions(context) &&
            context.process &&
            !hasOpenForegroundToolCalls(context.process, context.active.id)
          ) {
            yield* settleTurn(context, context.active, {
              kind: "completed",
              usage: context.active.accumulatedUsage,
            });
          }

          // Steer path: join the active turn on the same warm `agy acp` process.
          const steeringTurn =
            liveSteerTarget !== undefined
              ? context.active
              : context.active &&
                  !context.active.settled &&
                  !context.active.interrupted &&
                  (context.active.promptsInFlight > 0 ||
                    context.active.synthetic ||
                    context.active.authRecoveryInFlight ||
                    context.active.transientAuthFailure !== null)
                ? context.active
                : undefined;

          if (steeringTurn) {
            if (steeringTurn.authRecoveryInFlight || steeringTurn.transientAuthFailure !== null) {
              return yield* error(
                "turn/steer",
                "Antigravity is retrying after a transient authentication error.",
              );
            }
            const proc = context.process;
            if (!proc || proc.closed || proc.sessionId === undefined) {
              return yield* error("turn/steer", "Antigravity ACP process is no longer running.");
            }
            // The turn being joined keeps the access mode and folder it started with.
            const promptBlocks = promptBlocksFor(proc.config.cwd);
            const desiredMode = antigravityAcpModeForTurn({
              interactionMode: input.interactionMode,
              runtimeMode: proc.config.runtimeMode,
            });
            yield* cancelReactiveSettle(proc);
            const wasSynthetic = steeringTurn.synthetic;
            // Reserve a prompt slot immediately so the superseded prompt resolving
            // from `agy acp` cannot settle the turn before our steer completes.
            steeringTurn.synthetic = false;
            steeringTurn.promptsInFlight += 1;

            const releaseReservedSteerSlot = (failure?: ProviderAdapterRequestError) =>
              Effect.gen(function* () {
                if (
                  steeringTurn.authRecoveryInFlight ||
                  (context.process !== undefined && context.process !== proc)
                ) {
                  // A 401 recovery fiber already took ownership of this turn (or
                  // replaced `proc` with a fresh process). Do not corrupt its
                  // `promptsInFlight`, `transientAuthFailure`, or `lastError`.
                  return;
                }
                steeringTurn.promptsInFlight = Math.max(0, steeringTurn.promptsInFlight - 1);
                const stderrText = proc.stderr.trim();
                const effectiveFailure =
                  failure ??
                  (proc.closed && !steeringTurn.interrupted && !steeringTurn.settled
                    ? error(
                        "run",
                        stderrText ||
                          "Antigravity ACP process exited before the steer prompt could be sent.",
                      )
                    : undefined);
                if (
                  effectiveFailure &&
                  isAntigravityUnauthenticatedErrorText(effectiveFailure.detail)
                ) {
                  steeringTurn.transientAuthFailure =
                    steeringTurn.transientAuthFailure ?? effectiveFailure.detail;
                } else if (
                  stderrText.length > 0 &&
                  isAntigravityUnauthenticatedErrorText(stderrText)
                ) {
                  steeringTurn.transientAuthFailure =
                    steeringTurn.transientAuthFailure ?? stderrText;
                }
                if (
                  steeringTurn.promptsInFlight === 0 &&
                  wasSynthetic &&
                  steeringTurn.transientAuthFailure === null &&
                  !steeringTurn.interrupted &&
                  !steeringTurn.settled
                ) {
                  if (proc.closed && effectiveFailure) {
                    steeringTurn.lastError = steeringTurn.lastError ?? effectiveFailure;
                  } else if (!proc.closed) {
                    // Rejecting the steer config on a live reactive turn must not
                    // prematurely settle the reactive turn as completed, and must
                    // re-arm its reactive settle timer so it never wedges running.
                    steeringTurn.synthetic = true;
                    if (
                      proc.activeTurn === steeringTurn &&
                      !hasPendingInteractions(context) &&
                      !hasOpenForegroundToolCalls(proc, steeringTurn.id)
                    ) {
                      if (hasObservedCurrentTurnPlannerEnd(proc, steeringTurn)) {
                        steeringTurn.plannerEndObserved = true;
                      }
                      yield* scheduleReactiveTurnSettle(
                        context,
                        proc,
                        steeringTurn,
                        steeringTurn.plannerEndObserved ||
                          steeringTurn.assistantUsageError !== null ||
                          (steeringTurn.assistantApiError !== null &&
                            !steeringTurn.assistantApiError.retryable)
                          ? "planner_end"
                          : steeringTurn.textSinceLastTool ||
                              steeringTurn.assistantWarningBuffer.length > 0
                            ? "text"
                            : steeringTurn.sawServerActivity || steeringTurn.toolCallsSeen > 0
                              ? "tool"
                              : "wakeup",
                      );
                    }
                    return;
                  }
                } else if (
                  steeringTurn.promptsInFlight === 0 &&
                  proc.closed &&
                  effectiveFailure &&
                  steeringTurn.transientAuthFailure === null &&
                  !steeringTurn.interrupted &&
                  !steeringTurn.settled
                ) {
                  steeringTurn.lastError = steeringTurn.lastError ?? effectiveFailure;
                }
                yield* settleTurnIfDrained(context, proc, steeringTurn);
              });

            const configResult = yield* applySessionConfiguration(proc, {
              model,
              effort,
              mode: desiredMode,
            }).pipe(Effect.result);
            if (configResult._tag === "Failure") {
              yield* releaseReservedSteerSlot(configResult.failure);
              return yield* configResult.failure;
            }

            if (
              steeringTurn.interrupted ||
              steeringTurn.settled ||
              steeringTurn.authRecoveryInFlight ||
              steeringTurn.transientAuthFailure !== null ||
              proc.closed
            ) {
              yield* releaseReservedSteerSlot();
              return yield* error(
                "turn/steer",
                "Antigravity turn ended before the steer prompt could be sent.",
              );
            }

            const steerPromptResult = yield* enqueuePrompt(proc, promptBlocks).pipe(Effect.result);
            if (steerPromptResult._tag === "Failure") {
              yield* releaseReservedSteerSlot(steerPromptResult.failure);
              return yield* error("turn/steer", steerPromptResult.failure.detail);
            }

            steeringTurn.latestPromptBlocks = promptBlocks;
            if (model !== undefined) {
              steeringTurn.model = model;
              context.session = { ...context.session, model, updatedAt: now() };
            }
            context.effort = effort;

            yield* options?.onNativeDispatch ?? Effect.void;
            if (input.messageId) {
              emit({
                ...base(input.threadId, steeringTurn.id),
                type: "message.delivered",
                payload: { messageId: input.messageId },
              });
            }

            yield* watchPromptInTurn({
              context,
              initialProc: proc,
              initialDeferred: steerPromptResult.success,
              active: steeringTurn,
              launchConfig: proc.config,
              model,
              effort,
              mode: desiredMode,
              initialPromptBlocks: promptBlocks,
              canRespawnOnEarlyExit: false,
            }).pipe(Effect.forkIn(scope));

            return {
              threadId: input.threadId,
              turnId: steeringTurn.id,
              resumeCursor: context.session.resumeCursor,
            };
          }

          // Fresh turn path.
          const active = yield* makeActiveTurn({
            model,
            synthetic: false,
            promptsInFlight: 1,
            proc: context.process,
          });
          // One reading for the whole turn, taken as it becomes active: a change
          // that lands later belongs to the next turn.
          const launchConfig = requestedLaunchConfig(context, config.cwd);
          const promptBlocks = promptBlocksFor(launchConfig.cwd);
          const desiredMode = antigravityAcpModeForTurn({
            interactionMode: input.interactionMode,
            runtimeMode: launchConfig.runtimeMode,
          });
          active.latestPromptBlocks = promptBlocks;
          context.active = active;
          context.effort = effort;
          context.session = {
            ...context.session,
            status: "running",
            ...(model !== undefined ? { model } : {}),
            activeTurnId: active.id,
            updatedAt: now(),
          };

          const canCommitFreshTurn = () =>
            isContextLive(context) &&
            !active.interrupted &&
            !active.settled &&
            context.active === active;

          const ensureWarmProcess = Effect.fn("AntigravityAdapter.ensureWarmProcess")(function* () {
            while (true) {
              if (!canCommitFreshTurn()) {
                return yield* error(
                  "sendTurn",
                  "Antigravity turn was interrupted before dispatch.",
                );
              }
              let proc = context.process;
              let reused = false;
              if (
                proc &&
                (proc.closed ||
                  proc.recycleAfterIdle ||
                  !sameLaunchConfig(proc.config, launchConfig))
              ) {
                yield* closeProcess(context, proc, { graceful: true });
                proc = undefined;
              }
              if (proc && !proc.closed && proc.sessionId !== undefined) {
                reused = true;
                proc.stderr = "";
                const applied = yield* applySessionConfiguration(proc, {
                  model,
                  effort,
                  mode: desiredMode,
                }).pipe(Effect.result);
                if (applied._tag === "Success" && !proc.closed) {
                  return { proc, reused };
                }
                // Idle process died right as we tried to reuse it; respawn once with session/resume.
                yield* closeProcess(context, proc, { graceful: false });
              }
              if (!canCommitFreshTurn()) {
                return yield* error(
                  "sendTurn",
                  "Antigravity turn was interrupted before dispatch.",
                );
              }
              const freshResult = yield* spawnConfiguredProcess(
                context,
                launchConfig,
                {
                  model,
                  effort,
                  mode: desiredMode,
                },
                { ownerTurn: active, shouldCommit: canCommitFreshTurn },
              ).pipe(Effect.result);
              if (freshResult._tag === "Success") {
                return { proc: freshResult.success, reused: false };
              }
              if (
                isAntigravityUnauthenticatedErrorText(freshResult.failure.detail) &&
                canCommitFreshTurn()
              ) {
                active.authRecoveryInFlight = true;
                const backoff = yield* awaitAuthRetryBackoff(
                  context,
                  active,
                  freshResult.failure.detail,
                ).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      active.authRecoveryInFlight = false;
                    }),
                  ),
                );
                if (backoff.ok) {
                  continue;
                }
                if (backoff.kind === "interrupted") {
                  return yield* error(
                    "sendTurn",
                    "Antigravity turn was interrupted before dispatch.",
                  );
                }
                return yield* backoff.failure;
              }
              return yield* freshResult.failure;
            }
          });

          const ensured = yield* ensureWarmProcess().pipe(Effect.result);
          if (ensured._tag === "Failure") {
            active.promptsInFlight = 0;
            if (active.interrupted || !isContextLive(context)) {
              yield* settleTurn(context, active, { kind: "interrupted" });
            } else {
              yield* settleTurn(context, active, { kind: "failed", failure: ensured.failure });
            }
            return yield* ensured.failure;
          }

          let { proc, reused } = ensured.success;
          if (!canCommitFreshTurn()) {
            if (!reused || !isContextLive(context)) {
              yield* closeProcess(context, proc, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return yield* error("sendTurn", "Antigravity turn was interrupted before dispatch.");
          }

          emit({
            ...base(input.threadId, active.id),
            type: "turn.started",
            payload: model ? { model } : {},
          });

          active.baselineToolActivityStep = proc.settledTranscriptToolActivityStep;
          active.baselineSystemMessageStep = proc.settledTranscriptSystemMessageStep;
          active.baselinePlannerEndStep = proc.settledTranscriptPlannerEndStep;
          proc.activeTurn = active;

          let promptDeferredResult = yield* enqueuePrompt(proc, promptBlocks).pipe(Effect.result);
          if (promptDeferredResult._tag === "Failure" && reused && canCommitFreshTurn()) {
            yield* closeProcess(context, proc, { graceful: false });
            const respawned = yield* ensureWarmProcess().pipe(Effect.result);
            if (respawned._tag === "Failure") {
              active.promptsInFlight = 0;
              if (active.interrupted || !isContextLive(context)) {
                yield* settleTurn(context, active, { kind: "interrupted" });
              } else {
                yield* settleTurn(context, active, { kind: "failed", failure: respawned.failure });
              }
              return yield* respawned.failure;
            }
            proc = respawned.success.proc;
            if (!canCommitFreshTurn()) {
              yield* closeProcess(context, proc, { graceful: false });
              active.promptsInFlight = 0;
              yield* settleTurn(context, active, { kind: "interrupted" });
              return yield* error("sendTurn", "Antigravity turn was interrupted before dispatch.");
            }
            reused = false;
            active.baselineToolActivityStep = proc.settledTranscriptToolActivityStep;
            active.baselineSystemMessageStep = proc.settledTranscriptSystemMessageStep;
            active.baselinePlannerEndStep = proc.settledTranscriptPlannerEndStep;
            proc.activeTurn = active;
            promptDeferredResult = yield* enqueuePrompt(proc, promptBlocks).pipe(Effect.result);
          }

          if (promptDeferredResult._tag === "Failure") {
            active.promptsInFlight = 0;
            if (active.interrupted || !isContextLive(context)) {
              yield* settleTurn(context, active, { kind: "interrupted" });
            } else {
              yield* settleTurn(context, active, {
                kind: "failed",
                failure: promptDeferredResult.failure,
              });
            }
            return yield* promptDeferredResult.failure;
          }

          const initialDeferred = promptDeferredResult.success;
          yield* options?.onNativeDispatch ?? Effect.void;
          if (input.messageId) {
            emit({
              ...base(input.threadId, active.id),
              type: "message.delivered",
              payload: { messageId: input.messageId },
            });
          }

          yield* ensureSessionPoller(context, proc);

          yield* watchPromptInTurn({
            context,
            initialProc: proc,
            initialDeferred,
            active,
            launchConfig,
            model,
            effort,
            mode: desiredMode,
            initialPromptBlocks: promptBlocks,
            canRespawnOnEarlyExit: reused,
          }).pipe(Effect.forkIn(scope));

          return {
            threadId: input.threadId,
            turnId: active.id,
            resumeCursor: context.session.resumeCursor,
          };
        }),
      ),
    );
  });

  const respondToRequest: ProviderAdapterShape<ProviderAdapterRequestError>["respondToRequest"] =
    Effect.fn("AntigravityAdapter.respondToRequest")(function* (threadId, requestId, decision) {
      const context = sessions.get(threadId);
      if (!context) return yield* error("respondToRequest", "Session not found.");
      const pending = context.pendingApprovals.get(requestId);
      if (!pending) return;
      yield* Deferred.succeed(pending.decision, decision).pipe(Effect.asVoid);
    });

  const respondToUserInput: ProviderAdapterShape<ProviderAdapterRequestError>["respondToUserInput"] =
    Effect.fn("AntigravityAdapter.respondToUserInput")(
      function* (threadId, requestId, answers, options) {
        const context = sessions.get(threadId);
        if (!context) return yield* error("respondToUserInput", "Session not found.");
        const pending = context.pendingUserInputs.get(requestId);
        if (!pending) {
          return yield* error(
            "respondToUserInput",
            `Unknown pending user-input request: ${requestId}`,
          );
        }
        yield* Deferred.succeed(pending.reply, {
          answers,
          automatic: options?.automatic,
        }).pipe(Effect.asVoid);
      },
    );

  const stopSession = Effect.fn("AntigravityAdapter.stopSession")(function* (threadId: ThreadId) {
    const context = sessions.get(threadId);
    if (!context) return;
    // Remove before teardown so in-flight spawns or retries immediately see
    // `!isContextLive(context)` and cannot attach to a recreated session.
    sessions.delete(threadId);
    yield* interruptActiveTurn(context);
    yield* cancelPendingApprovals(context);
    for (const starting of Array.from(context.startingProcesses)) {
      yield* closeProcess(context, starting, { graceful: false });
    }
    const proc = context.process;
    if (proc && !proc.closed) {
      if (proc.sessionId !== undefined) {
        yield* sendRpcRequest(proc, "session/close", { sessionId: proc.sessionId }).pipe(
          Effect.timeoutOption(SESSION_CLOSE_TIMEOUT),
          Effect.ignore,
        );
      }
      yield* closeProcess(context, proc, { graceful: true });
    }
    for (const starting of Array.from(context.startingProcesses)) {
      yield* closeProcess(context, starting, { graceful: false });
    }
    if (context.outdatedProcessGone) yield* Deferred.await(context.outdatedProcessGone);
    emit({
      ...base(threadId),
      type: "session.exited",
      payload: { reason: "Session stopped.", recoverable: true, exitKind: "graceful" },
    });
  });

  const recycleWarmSessions = Effect.fn("AntigravityAdapter.recycleWarmSessions")(function* () {
    const activeContexts = [...sessions.values()];
    yield* Effect.forEach(
      activeContexts,
      (context) =>
        Effect.gen(function* () {
          for (const starting of context.startingProcesses) {
            starting.recycleAfterIdle = true;
          }
          const proc = context.process;
          if (!proc || proc.closed) return;
          proc.recycleAfterIdle = true;
          if (!hasLiveActiveTurn(context, proc) && countRunningBackgroundTasks(proc) === 0) {
            yield* closeIdleProcessForRecycle(context, proc).pipe(Effect.ignore);
          }
        }),
      { concurrency: "unbounded", discard: true },
    );
  });

  const stopAll = () => Effect.forEach([...sessions.keys()], stopSession, { discard: true });
  yield* Effect.addFinalizer(() => stopAll().pipe(Effect.ignore));

  return {
    provider: ANTIGRAVITY_DRIVER_KIND,
    capabilities: {
      reusesExistingSession: true,
      sessionModelSwitch: "in-session",
      // `agy acp --stdio` supports concurrent `session/prompt` mid-turn and
      // in-process `session/cancel` without killing or restarting the server.
      liveSteering: "native",
      taskStop: true,
      threadRollback: false,
      threadFork: false,
      textGeneration: true,
      messageDeliveryReceipts: true,
    },
    startSession,
    sendTurn,
    interruptTurn,
    stopTask,
    stopSession,
    stopAll,
    recycleWarmSessions,
    listSessions: () =>
      Effect.sync(() =>
        [...sessions.values()].map((context) => ({
          ...context.session,
          activeBackgroundTaskCount: countRunningBackgroundTasks(context.process),
        })),
      ),
    hasSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
    respondToRequest,
    respondToUserInput,
    readThread: () => unsupported("native transcript read"),
    rollbackThread: () => unsupported("rollback"),
    streamEvents: Stream.fromPubSub(events),
  } satisfies ProviderAdapterShape<ProviderAdapterRequestError>;
});
