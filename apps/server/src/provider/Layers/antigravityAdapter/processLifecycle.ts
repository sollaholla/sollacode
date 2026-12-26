import { lowerSpawnedJob } from "../../../process/processPriority.ts";
import { noteSpawnedChatProcess } from "../../chatProcessRoots.ts";
import { spawnTurnProcess } from "../../../vibe/processRegistry.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import type { ProviderAdapterRequestError } from "../../Errors.ts";
import {
  antigravitySupportsHttpMcp,
  buildAntigravityAcpArgs,
  findAcpConfigOption,
  isAntigravityNativeLogLine,
  isAntigravityUnauthenticatedErrorText,
  parseAntigravityAcpConfigOptions,
  parseAntigravityAcpLine,
  splitAntigravityAcpModel,
} from "../../antigravityAcp.ts";
import {
  antigravityTranscriptEnd,
  antigravityTranscriptPath,
} from "../../antigravityLiveOutput.ts";
import { withSollaThreadTag } from "../../sollaThreadTag.ts";
import {
  GRACEFUL_CLOSE_TIMEOUT,
  SESSION_CLOSE_TIMEOUT,
  applySessionMetadata,
  asRecord,
  conversationId,
  countRunningBackgroundTasks,
  hasLiveActiveTurn,
  isAdapterRequestError,
  requestedLaunchConfig,
  sameLaunchConfig,
  type ActiveTurn,
  type AntigravityAdapterContext,
  type LiveProcess,
  type ProcessLaunchConfig,
  type SessionConfigInput,
  type SessionContext,
  type TurnOutcome,
} from "./adapterContext.ts";
import type { BackgroundPolling } from "./backgroundPolling.ts";
import type { EventTranslation } from "./eventTranslation.ts";
import { openNativeHostTools, redactHostToolsCredential } from "./hostTools.ts";

export interface ProcessLifecycleDeps {
  readonly settleTurn: (
    context: SessionContext,
    turn: ActiveTurn,
    outcome: TurnOutcome,
  ) => Effect.Effect<void>;
  readonly recoverReactiveTurnAfterTransientAuthError: (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
  ) => Effect.Effect<void>;
}

export function makeProcessLifecycle(
  ctx: AntigravityAdapterContext,
  backgroundPolling: BackgroundPolling,
  eventTranslation: EventTranslation,
  deps: ProcessLifecycleDeps,
) {
  const {
    config,
    spawner,
    platform,
    fileSystem,
    path,
    agyHome,
    scope,
    isContextLive,
    base,
    emit,
    error,
    cancelPendingApprovals,
    failPendingRpcs,
    sendJsonLine,
    sendRpcRequest,
  } = ctx;

  const { stopAllRunningBackgroundTasks } = backgroundPolling;
  const {
    handlePermissionRequest,
    handleElicitationRequest,
    handleSessionUpdate,
    closeActiveAssistantSegment,
  } = eventTranslation;

  const closeProcess = Effect.fn("AntigravityAdapter.closeProcess")(function* (
    context: SessionContext,
    proc: LiveProcess,
    options: { readonly graceful: boolean },
  ) {
    if (context.process === proc) {
      context.process = undefined;
    }
    context.startingProcesses.delete(proc);
    proc.closed = true;
    stopAllRunningBackgroundTasks(
      context,
      proc,
      "Provider session ended before this task finished.",
    );
    if (!proc.closeFiber) {
      if (proc.closing) {
        yield* Deferred.await(proc.closedDone);
        return;
      }
      proc.closing = true;
      // Detach teardown from the caller fiber (and from a closing adapter
      // scope) so a caller timeout (such as the command reactor's 2-second
      // interrupt timeout) or shutdown finalizer cannot abort child cleanup
      // halfway through SIGTERM -> SIGKILL.
      proc.closeFiber = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          failPendingRpcs(proc, error("run", "Antigravity ACP session closed."));
          if (options.graceful) {
            yield* Queue.end(proc.stdinQueue).pipe(Effect.ignore);
            yield* proc.waitForExit.pipe(
              Effect.timeoutOption(GRACEFUL_CLOSE_TIMEOUT),
              Effect.asVoid,
            );
          } else {
            yield* Queue.shutdown(proc.stdinQueue).pipe(Effect.ignore);
          }
          const supervisor = proc.supervisorFiber;
          if (supervisor) {
            yield* Fiber.interrupt(supervisor);
          }
          yield* Scope.close(proc.scope, Exit.void);
        }).pipe(Effect.ensuring(Deferred.succeed(proc.closedDone, undefined).pipe(Effect.asVoid))),
      ).pipe(Effect.forkDetach);
    }
    yield* Fiber.await(proc.closeFiber);
  });

  const spawnProcess = Effect.fn("AntigravityAdapter.spawnProcess")(function* (
    context: SessionContext,
    launchConfig: ProcessLaunchConfig,
    options?: {
      readonly ownerTurn?: ActiveTurn | undefined;
      readonly shouldCommit?: (() => boolean) | undefined;
      readonly deferAttach?: boolean | undefined;
    },
  ) {
    // Two processes must never hold the same conversation at once.
    if (context.outdatedProcessGone) yield* Deferred.await(context.outdatedProcessGone);
    const canCommit = () =>
      isContextLive(context) && (options?.shouldCommit ? options.shouldCommit() : true);
    if (!canCommit()) {
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    const args = buildAntigravityAcpArgs({
      skipPermissions: launchConfig.runtimeMode === "full-access",
      redirectLogToStderr: platform !== "win32",
    });
    // Servers AGY starts inherit the chat's tag and managed scratch root.
    const turnEnvironment = withSollaThreadTag(
      config.environment,
      context.session.threadId,
      context.scratchDir,
    );
    const procScope = yield* Scope.make();
    const stdinQueue = yield* Queue.unbounded<string, Cause.Done>();
    const closedDone = yield* Deferred.make<void>();

    const handle = yield* Effect.gen(function* () {
      const resolvedLaunch = yield* resolveSpawnCommand(config.binaryPath, args, {
        env: turnEnvironment,
      });
      return yield* spawnTurnProcess(resolvedLaunch, turnEnvironment, (command) =>
        spawner
          .spawn(
            ChildProcess.make(command.command, command.args, {
              shell: command.shell,
              cwd: launchConfig.cwd,
              env: turnEnvironment,
              extendEnv: false,
              stdin: "pipe",
              stdout: "pipe",
              stderr: "pipe",
              // Keep force-kill strictly below ProviderCommandReactor's 2-second
              // interruptTurn timeout when escalating an unresponsive child.
              forceKillAfter: "1 second",
            }),
          )
          .pipe(
            Effect.tap(lowerSpawnedJob(command)),
            Effect.tap(noteSpawnedChatProcess(turnEnvironment.SOLLA_THREAD_ID)),
            Effect.provideService(Scope.Scope, procScope),
          ),
      );
    }).pipe(
      Effect.tapError(() =>
        Effect.all([Queue.shutdown(stdinQueue), Scope.close(procScope, Exit.void)], {
          discard: true,
        }),
      ),
      Effect.mapError((cause) =>
        isAdapterRequestError(cause) ? cause : error("run", String(cause)),
      ),
    );

    const pidNumber = Number(handle.pid);
    const proc: LiveProcess = {
      threadId: context.session.threadId,
      config: launchConfig,
      hostTools: undefined,
      scope: procScope,
      pid: Number.isSafeInteger(pidNumber) && pidNumber > 0 ? pidNumber : undefined,
      stdinQueue,
      waitForExit: handle.exitCode.pipe(Effect.ignore),
      closedDone,
      pendingRpc: new Map(),
      inFlightToolCalls: new Map(),
      backgroundTasks: new Map(),
      taskIdByToolCallId: new Map(),
      taskIdByNativeTaskId: new Map(),
      pendingSubagentSpawns: [],
      pendingSubagentRevivals: new Map(),
      pendingSubagentCompletions: new Map(),
      pollLock: Semaphore.makeUnsafe(1),
      thoughtSteps: new Set(),
      usageRecordedTranscriptSteps: new Set(),
      transcript: {
        conversation: undefined,
        cursor: { offset: 0n, skippingLine: false },
        seeded: false,
      },
      nextRpcId: 0,
      sessionId: undefined,
      configOptions: [],
      availableModelIds: new Set(),
      currentModelId: undefined,
      availableModeIds: new Set(),
      currentModeId: undefined,
      supervisorFiber: undefined,
      closeFiber: undefined,
      pollerFiber: undefined,
      livenessHeartbeatAtMillis: 0,
      reactiveSettleFiber: undefined,
      reactiveSettleEpoch: 0,
      lastTranscriptToolActivityStep: -1,
      lastTranscriptSystemMessageStep: -1,
      lastTranscriptPlannerEndStep: -1,
      settledTranscriptToolActivityStep: -1,
      settledTranscriptSystemMessageStep: -1,
      settledTranscriptPlannerEndStep: -1,
      activeTurn: undefined,
      ownerTurn: options?.ownerTurn,
      stderr: "",
      recycleAfterIdle: false,
      closing: false,
      closed: false,
    };

    if (!canCommit()) {
      yield* closeProcess(context, proc, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    context.startingProcesses.add(proc);

    yield* Stream.fromQueue(stdinQueue).pipe(
      Stream.encodeText,
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkIn(procScope),
    );

    const handleLine = Effect.fn("AntigravityAdapter.handleLine")(function* (line: string) {
      const message = parseAntigravityAcpLine(line);
      if (!message) return;
      if (message.kind === "malformed") {
        return yield* error("run", "Antigravity emitted malformed ACP JSON.");
      }
      if (message.kind === "response") {
        const numericId = typeof message.id === "number" ? message.id : Number(message.id);
        const pending = proc.pendingRpc.get(numericId);
        if (!pending) return;
        proc.pendingRpc.delete(numericId);
        // A follow-up replaced this prompt, so what agy writes next answers the follow-up. Done
        // here because that text may already be in the same read as this result.
        const turn = proc.activeTurn;
        if (
          pending.method === "session/prompt" &&
          turn?.activeAssistantItemId !== undefined &&
          turn.promptsInFlight > 1
        ) {
          closeActiveAssistantSegment(context, turn);
        }
        if (message.error) {
          Deferred.doneUnsafe(
            pending.deferred,
            Exit.fail(error(pending.method, message.error.message)),
          );
        } else {
          Deferred.doneUnsafe(pending.deferred, Exit.succeed(message.result));
        }
        return;
      }
      if (message.kind === "request") {
        if (message.method === "session/request_permission") {
          yield* handlePermissionRequest(context, proc, message.id, message.params).pipe(
            Effect.ignore,
            Effect.forkIn(proc.scope),
          );
          return;
        }
        if (message.method === "elicitation/create") {
          yield* handleElicitationRequest(context, proc, message.id, message.params).pipe(
            Effect.ignore,
            Effect.forkIn(proc.scope),
          );
          return;
        }
        yield* sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unsupported client method: ${message.method}` },
        }).pipe(Effect.asVoid);
        return;
      }
      if (message.method === "session/update") {
        yield* handleSessionUpdate(context, proc, message.params);
      }
    });

    const supervisor = Effect.gen(function* () {
      let failure: ProviderAdapterRequestError | undefined;
      const consumeStdout = handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => redactHostToolsCredential(proc, line)),
        Stream.runForEach(handleLine),
      );
      const consumeStderr = handle.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => redactHostToolsCredential(proc, line)),
        Stream.runForEach((chunk) =>
          /Run: attempt \d+ failed \(RESOURCE_EXHAUSTED \(code 429\)/.test(chunk)
            ? Effect.fail(
                error(
                  "run",
                  "Antigravity was rejected by Google with RESOURCE_EXHAUSTED (429). Check the account quota or switch accounts before retrying.",
                ),
              )
            : /Run: attempt \d+ failed \(UNAUTHENTICATED \(code 401\)/.test(chunk)
              ? Effect.suspend(() => {
                  const trimmed = chunk.trim();
                  proc.stderr = (proc.stderr + trimmed + "\n").slice(-16_384);
                  return Effect.fail(error("run", trimmed));
                })
              : Effect.sync(() => {
                  // Native glog lines may contain account details, ACP handshake JSON,
                  // and `quotaProject=` metadata. Keep only direct CLI errors.
                  if (!isAntigravityNativeLogLine(chunk)) {
                    proc.stderr = (proc.stderr + chunk + "\n").slice(-16_384);
                  }
                }),
        ),
      );

      yield* Effect.all([consumeStdout, consumeStderr], { concurrency: "unbounded" }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (Cause.hasInterruptsOnly(cause)) return;
            const underlying = Cause.squash(cause);
            failure = isAdapterRequestError(underlying)
              ? underlying
              : error("run", proc.stderr.trim() || String(cause));
          }),
        ),
      );

      if (failure !== undefined) {
        const turn = proc.activeTurn;
        proc.activeTurn = undefined;
        context.startingProcesses.delete(proc);
        proc.closed = true;
        if (context.process === proc) {
          context.process = undefined;
        }
        const isAuthFailure = isAntigravityUnauthenticatedErrorText(failure.detail);
        if (
          turn &&
          isAuthFailure &&
          !turn.settled &&
          !turn.interrupted &&
          !turn.authRecoveryInFlight
        ) {
          // Record the 401 BEFORE failing pending RPCs or awaiting Scope.close so
          // waking prompt watchers and steer cleanup immediately see the 401.
          turn.transientAuthFailure = turn.transientAuthFailure ?? failure.detail;
        }
        failPendingRpcs(proc, failure);
        stopAllRunningBackgroundTasks(
          context,
          proc,
          "Provider session ended before this task finished.",
        );
        yield* cancelPendingApprovals(context);
        if (!proc.closing) {
          proc.closing = true;
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Queue.shutdown(proc.stdinQueue).pipe(Effect.ignore);
              yield* Scope.close(proc.scope, Exit.void);
            }).pipe(
              Effect.ensuring(Deferred.succeed(proc.closedDone, undefined).pipe(Effect.asVoid)),
            ),
          );
        }
        if (
          turn &&
          !turn.settled &&
          !turn.interrupted &&
          !turn.authRecoveryInFlight &&
          (context.process === undefined || context.process === proc)
        ) {
          if (isAuthFailure) {
            if (turn.promptsInFlight === 0) {
              yield* deps
                .recoverReactiveTurnAfterTransientAuthError(context, proc, turn)
                .pipe(Effect.forkIn(scope));
            }
          } else {
            yield* deps.settleTurn(context, turn, { kind: "failed", failure });
          }
        }
      } else if (!proc.closing) {
        const exitResult = yield* handle.exitCode.pipe(Effect.result);
        const code = exitResult._tag === "Success" ? exitResult.success : "unknown";
        const exitFailure = error(
          "run",
          proc.stderr.trim() || `Antigravity exited ${code} without a successful terminal result.`,
        );
        context.startingProcesses.delete(proc);
        proc.closed = true;
        if (context.process === proc) {
          context.process = undefined;
        }
        failPendingRpcs(proc, exitFailure);
        stopAllRunningBackgroundTasks(
          context,
          proc,
          "Provider session ended before this task finished.",
        );
        yield* cancelPendingApprovals(context);
        const turn = proc.activeTurn;
        if (
          turn &&
          turn.synthetic &&
          !turn.settled &&
          !turn.interrupted &&
          !turn.authRecoveryInFlight
        ) {
          proc.activeTurn = undefined;
          if (
            turn.transientAuthFailure !== null ||
            isAntigravityUnauthenticatedErrorText(exitFailure.detail)
          ) {
            turn.transientAuthFailure = turn.transientAuthFailure ?? exitFailure.detail;
            yield* deps
              .recoverReactiveTurnAfterTransientAuthError(context, proc, turn)
              .pipe(Effect.forkIn(scope));
          } else {
            yield* deps.settleTurn(context, turn, { kind: "failed", failure: exitFailure });
          }
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          context.startingProcesses.delete(proc);
          proc.closed = true;
          if (context.process === proc) {
            context.process = undefined;
          }
          if (!proc.closing) {
            proc.closing = true;
            yield* Effect.gen(function* () {
              failPendingRpcs(
                proc,
                error(
                  "run",
                  proc.stderr.trim() || "Antigravity stopped without a successful terminal result.",
                ),
              );
              stopAllRunningBackgroundTasks(
                context,
                proc,
                "Provider session ended before this task finished.",
              );
              yield* cancelPendingApprovals(context);
              yield* Queue.shutdown(proc.stdinQueue).pipe(Effect.ignore);
              yield* Scope.close(proc.scope, Exit.void);
            }).pipe(
              Effect.ensuring(Deferred.succeed(proc.closedDone, undefined).pipe(Effect.asVoid)),
            );
          }
        }),
      ),
    );

    proc.supervisorFiber = yield* supervisor.pipe(Effect.forkIn(scope));

    // Handshake: initialize -> session/resume (when cursor exists) else session/new.
    const handshake = Effect.gen(function* () {
      const initialized = yield* sendRpcRequest(proc, "initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          elicitation: {
            form: {},
          },
        },
        clientInfo: { name: "solla-code", version: "0.0.0" },
      });
      const mcpServers = antigravitySupportsHttpMcp(initialized)
        ? yield* openNativeHostTools(proc, {
            instanceId: config.instanceId,
            fileSystem,
            path,
            home: agyHome,
          })
        : [];
      const existingConversation = conversationId(context.session.resumeCursor);
      const sessionResult =
        existingConversation !== undefined
          ? yield* sendRpcRequest(proc, "session/resume", {
              sessionId: existingConversation,
              cwd: launchConfig.cwd,
              mcpServers,
            })
          : yield* sendRpcRequest(proc, "session/new", {
              cwd: launchConfig.cwd,
              mcpServers,
            });
      applySessionMetadata(proc, sessionResult);
      const resolvedSessionId = proc.sessionId ?? existingConversation;
      if (!resolvedSessionId) {
        return yield* error("session/new", "Antigravity ACP did not return a sessionId.");
      }
      if (!canCommit()) {
        return yield* error("run", "Antigravity session stopped during startup.");
      }

      proc.sessionId = resolvedSessionId;

      // Position the transcript cursor at EOF on session attach so earlier
      // turns of a resumed conversation are never re-emitted.
      proc.transcript.conversation = resolvedSessionId;
      proc.transcript.seeded = true;
      if (agyHome) {
        const transcriptPath = antigravityTranscriptPath(path, {
          home: agyHome,
          conversationId: resolvedSessionId,
        });
        proc.transcript.cursor =
          transcriptPath === null
            ? { offset: 0n, skippingLine: false }
            : yield* antigravityTranscriptEnd(transcriptPath).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              );
      }

      if (!canCommit()) {
        return yield* error("run", "Antigravity session stopped during startup.");
      }

      context.session = {
        ...context.session,
        resumeCursor: { conversationId: resolvedSessionId },
      };

      emit({
        ...base(context.session.threadId),
        type: "session.started",
        payload: {
          resume: { conversationId: resolvedSessionId },
          message: "Antigravity session started.",
        },
      });
    });

    const handshakeResult = yield* handshake.pipe(Effect.result);
    if (handshakeResult._tag === "Failure") {
      yield* closeProcess(context, proc, { graceful: false });
      return yield* handshakeResult.failure;
    }

    if (!canCommit()) {
      yield* closeProcess(context, proc, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }

    if (!options?.deferAttach) {
      if (context.process && context.process !== proc && !context.process.closed) {
        yield* closeProcess(context, context.process, { graceful: false });
      }
      if (!canCommit()) {
        yield* closeProcess(context, proc, { graceful: false });
        return yield* error("run", "Antigravity session stopped during startup.");
      }
      context.startingProcesses.delete(proc);
      context.process = proc;
    }
    return proc;
  });

  const applySessionConfiguration = Effect.fn("AntigravityAdapter.applySessionConfiguration")(
    function* (proc: LiveProcess, input: SessionConfigInput) {
      const sessionId = proc.sessionId;
      if (!sessionId) return;

      const setOption = (configId: string, value: string) =>
        sendRpcRequest(proc, "session/set_config_option", {
          sessionId,
          configId,
          value,
        }).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              const next = parseAntigravityAcpConfigOptions(asRecord(response)?.configOptions);
              if (next.length > 0) proc.configOptions = next;
            }),
          ),
        );

      if (input.model !== undefined) {
        const { family } = splitAntigravityAcpModel(input.model);
        const modelOption = findAcpConfigOption(proc.configOptions, "model");
        if (modelOption) {
          const targetOption = modelOption.values.includes(input.model)
            ? input.model
            : modelOption.values.includes(family)
              ? family
              : undefined;
          if (targetOption !== undefined) {
            if (modelOption.currentValue !== targetOption) {
              yield* setOption("model", targetOption);
            }
          } else if (proc.currentModelId !== input.model) {
            yield* sendRpcRequest(proc, "session/set_model", {
              sessionId,
              modelId: input.model,
            });
            proc.currentModelId = input.model;
          }
        } else if (proc.currentModelId !== input.model) {
          yield* sendRpcRequest(proc, "session/set_model", {
            sessionId,
            modelId: input.model,
          });
          proc.currentModelId = input.model;
        }
      }

      if (input.effort !== undefined) {
        const thoughtOption = findAcpConfigOption(proc.configOptions, "thought_level");
        if (
          thoughtOption &&
          thoughtOption.values.includes(input.effort) &&
          thoughtOption.currentValue !== input.effort
        ) {
          yield* setOption("thought_level", input.effort);
        }
      }

      const modeOption = findAcpConfigOption(proc.configOptions, "mode");
      if (modeOption && modeOption.values.includes(input.mode)) {
        if (modeOption.currentValue !== input.mode) {
          yield* setOption("mode", input.mode);
          proc.currentModeId = input.mode;
        }
      } else if (proc.availableModeIds.has(input.mode) && proc.currentModeId !== input.mode) {
        yield* sendRpcRequest(proc, "session/set_mode", {
          sessionId,
          modeId: input.mode,
        });
        proc.currentModeId = input.mode;
      }
    },
  );

  const spawnConfiguredProcess = Effect.fn("AntigravityAdapter.spawnConfiguredProcess")(function* (
    context: SessionContext,
    launchConfig: ProcessLaunchConfig,
    sessionConfig: SessionConfigInput,
    options?: {
      readonly ownerTurn?: ActiveTurn | undefined;
      readonly shouldCommit?: (() => boolean) | undefined;
    },
  ) {
    const canCommit = () =>
      isContextLive(context) && (options?.shouldCommit ? options.shouldCommit() : true);
    const fresh = yield* spawnProcess(context, launchConfig, {
      ownerTurn: options?.ownerTurn,
      shouldCommit: options?.shouldCommit,
      deferAttach: true,
    });
    const configured = yield* applySessionConfiguration(fresh, sessionConfig).pipe(Effect.result);
    if (configured._tag === "Failure") {
      yield* closeProcess(context, fresh, { graceful: false });
      return yield* configured.failure;
    }
    if (!canCommit()) {
      yield* closeProcess(context, fresh, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    if (context.process && context.process !== fresh && !context.process.closed) {
      yield* closeProcess(context, context.process, { graceful: false });
    }
    if (!canCommit()) {
      yield* closeProcess(context, fresh, { graceful: false });
      return yield* error("run", "Antigravity session stopped during startup.");
    }
    context.startingProcesses.delete(fresh);
    context.process = fresh;
    return fresh;
  });

  const closeIdleProcessForRecycle = Effect.fn("AntigravityAdapter.closeIdleProcessForRecycle")(
    function* (context: SessionContext, proc: LiveProcess) {
      if (
        proc.closed ||
        hasLiveActiveTurn(context, proc) ||
        countRunningBackgroundTasks(proc) > 0
      ) {
        return;
      }
      if (proc.sessionId !== undefined) {
        yield* sendRpcRequest(proc, "session/close", { sessionId: proc.sessionId }).pipe(
          Effect.timeoutOption(SESSION_CLOSE_TIMEOUT),
          Effect.ignore,
        );
      }
      if (
        proc.closed ||
        hasLiveActiveTurn(context, proc) ||
        countRunningBackgroundTasks(proc) > 0
      ) {
        return;
      }
      yield* closeProcess(context, proc, { graceful: true });
    },
  );

  /**
   * Closes the process when the chat has asked for another access mode or folder
   * since it started, so the next turn launches with the right options and
   * resumes the conversation. A turn in progress keeps its process: call this
   * again when it settles.
   *
   * Its background commands end with it. They were started with the old access,
   * and `agy` opens a turn by itself when one finishes, which would still run
   * with that access.
   */
  const closeOutdatedProcess = Effect.fn("AntigravityAdapter.closeOutdatedProcess")(function* (
    context: SessionContext,
  ) {
    const proc = context.process;
    if (
      !proc ||
      proc.closed ||
      hasLiveActiveTurn(context, proc) ||
      sameLaunchConfig(proc.config, requestedLaunchConfig(context, config.cwd))
    ) {
      return;
    }
    context.outdatedProcessGone = proc.closedDone;
    stopAllRunningBackgroundTasks(
      context,
      proc,
      "Stopped because this chat's access mode or folder changed.",
    );
    yield* closeProcess(context, proc, { graceful: true });
  });

  return {
    closeProcess,
    closeIdleProcessForRecycle,
    closeOutdatedProcess,
    spawnProcess,
    applySessionConfiguration,
    spawnConfiguredProcess,
  };
}

export type ProcessLifecycle = ReturnType<typeof makeProcessLifecycle>;
