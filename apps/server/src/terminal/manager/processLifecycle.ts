import type { TerminalEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import { increment, terminalSessionsTotal } from "../../observability/Metrics.ts";
import type * as PtyAdapter from "../PtyAdapter.ts";
import { TerminalScreen } from "../TerminalScreen.ts";
import { isAgentCliCommand, shouldMarkAgentResumeOnRestore } from "../agentCliResume.ts";
import {
  capHistory,
  sanitizeTerminalHistoryChunk,
  type TerminalPersistence,
} from "./historyPersistence.ts";
import {
  FINAL_SUBPROCESS_POLL_TIMEOUT_MS,
  MAX_COALESCED_OUTPUT_CHARS,
  TerminalProcessSignalError,
  advanceEventSequence,
  cleanupProcessHandles,
  enqueueProcessEvent,
  nowIso,
  nowMillis,
  sampleSessionWorking,
  snapshot,
  terminalUtf8ByteLength,
  terminalWireLabel,
  toSessionKey,
  type DrainProcessEventAction,
  type ShellCandidate,
  type TerminalManagerState,
  type TerminalSessionState,
  type TerminalStartInput,
} from "./sessionState.ts";
import { resolveShellCandidates } from "./shellSpawnEnv.ts";

export interface ProcessLifecycleDeps {
  readonly platform: NodeJS.Platform;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly shellResolver: () => string;
  readonly historyLineLimit: number;
  readonly historyByteLimit: number;
  readonly pendingProcessEventByteLimit: number;
  readonly processKillGraceMs: number;
  readonly maxRetainedInactiveSessions: number;
  readonly workerScope: Scope.Closeable;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E, never>) => Fiber.Fiber<A, E>;
  readonly modifyManagerState: <A>(
    f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
  ) => Effect.Effect<A>;
  readonly getSession: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<Option.Option<TerminalSessionState>>;
  readonly closedSessionTombstones: Set<string>;
  readonly publishEvent: (event: TerminalEvent) => Effect.Effect<void>;
  readonly persistence: TerminalPersistence;
  readonly createAgentAwareSpawnEnv: (
    session: TerminalSessionState,
  ) => Effect.Effect<NodeJS.ProcessEnv, PtyAdapter.PtySpawnError>;
  readonly trySpawn: (
    shellCandidates: ReadonlyArray<ShellCandidate>,
    spawnEnv: NodeJS.ProcessEnv,
    session: TerminalSessionState,
  ) => Effect.Effect<
    { process: PtyAdapter.PtyProcess; shellLabel: string },
    PtyAdapter.PtySpawnError
  >;
  readonly restoreAgentCliAfterStart: (session: TerminalSessionState) => Effect.Effect<void>;
  readonly pollSubprocessActivity: (force?: boolean) => Effect.Effect<void>;
  readonly unregisterTerminal: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Effect.Effect<void>;
  readonly revokeTerminalAgentMcpCredential: (providerSessionId: string) => Effect.Effect<void>;
}

export function makeProcessLifecycle(deps: ProcessLifecycleDeps) {
  const {
    platform,
    baseEnv,
    shellResolver,
    historyLineLimit,
    historyByteLimit,
    pendingProcessEventByteLimit,
    processKillGraceMs,
    maxRetainedInactiveSessions,
    workerScope,
    runFork,
    modifyManagerState,
    getSession,
    closedSessionTombstones,
    publishEvent,
    persistence,
    createAgentAwareSpawnEnv,
    trySpawn,
    restoreAgentCliAfterStart,
    pollSubprocessActivity,
    unregisterTerminal,
    revokeTerminalAgentMcpCredential,
  } = deps;

  const clearKillFiber = Effect.fn("terminal.clearKillFiber")(function* (
    process: PtyAdapter.PtyProcess | null,
  ) {
    if (!process) return;
    const fiber: Option.Option<Fiber.Fiber<void, never>> = yield* modifyManagerState<
      Option.Option<Fiber.Fiber<void, never>>
    >((state) => {
      const existing: Option.Option<Fiber.Fiber<void, never>> = Option.fromNullishOr(
        state.killFibers.get(process),
      );
      if (Option.isNone(existing)) {
        return [Option.none<Fiber.Fiber<void, never>>(), state] as const;
      }
      const killFibers = new Map(state.killFibers);
      killFibers.delete(process);
      return [existing, { ...state, killFibers }] as const;
    });
    if (Option.isSome(fiber)) {
      yield* Fiber.interrupt(fiber.value).pipe(Effect.ignore);
    }
  });

  const registerKillFiber = Effect.fn("terminal.registerKillFiber")(function* (
    process: PtyAdapter.PtyProcess,
    fiber: Fiber.Fiber<void, never>,
  ) {
    yield* modifyManagerState((state) => {
      const killFibers = new Map(state.killFibers);
      killFibers.set(process, fiber);
      return [undefined, { ...state, killFibers }] as const;
    });
  });

  const runKillEscalation = Effect.fn("terminal.runKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    const terminated = yield* Effect.try({
      try: () => process.kill("SIGTERM"),
      catch: (cause) =>
        new TerminalProcessSignalError({
          cause,
          signal: "SIGTERM",
          terminalPid: process.pid,
        }),
    }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("failed to kill terminal process", {
          threadId,
          terminalId,
          signal: "SIGTERM",
          cause: error,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!terminated) {
      return;
    }

    yield* Effect.sleep(processKillGraceMs);

    yield* Effect.try({
      try: () => process.kill("SIGKILL"),
      catch: (cause) =>
        new TerminalProcessSignalError({
          cause,
          signal: "SIGKILL",
          terminalPid: process.pid,
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to force-kill terminal process", {
          threadId,
          terminalId,
          signal: "SIGKILL",
          cause: error,
        }),
      ),
    );
  });

  const startKillEscalation = Effect.fn("terminal.startKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    const fiber = yield* runKillEscalation(process, threadId, terminalId).pipe(
      Effect.ensuring(
        modifyManagerState((state) => {
          if (!state.killFibers.has(process)) {
            return [undefined, state] as const;
          }
          const killFibers = new Map(state.killFibers);
          killFibers.delete(process);
          return [undefined, { ...state, killFibers }] as const;
        }),
      ),
      Effect.forkIn(workerScope),
    );

    yield* registerKillFiber(process, fiber);
  });

  const evictInactiveSessionsIfNeeded = Effect.fn("terminal.evictInactiveSessionsIfNeeded")(
    function* () {
      yield* modifyManagerState((state) => {
        const inactiveSessions = [...state.sessions.values()].filter(
          (session) => session.status !== "running",
        );
        if (inactiveSessions.length <= maxRetainedInactiveSessions) {
          return [undefined, state] as const;
        }

        inactiveSessions.sort(
          (left, right) =>
            left.updatedAt.localeCompare(right.updatedAt) ||
            left.threadId.localeCompare(right.threadId) ||
            left.terminalId.localeCompare(right.terminalId),
        );

        const sessions = new Map(state.sessions);

        const toEvict = inactiveSessions.length - maxRetainedInactiveSessions;
        for (const session of inactiveSessions.slice(0, toEvict)) {
          const key = toSessionKey(session.threadId, session.terminalId);
          session.screen?.dispose();
          sessions.delete(key);
        }

        return [undefined, { ...state, sessions }] as const;
      });
    },
  );

  const drainProcessEvents = Effect.fnUntraced(function* (
    session: TerminalSessionState,
    expectedPid: number,
  ) {
    while (true) {
      const eventNowMs = yield* nowMillis;
      const action: DrainProcessEventAction = yield* Effect.sync(() => {
        if (session.pid !== expectedPid || !session.process || session.status !== "running") {
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.pendingProcessEventBytes = 0;
          session.processEventDrainRunning = false;
          return { type: "idle" } as const;
        }

        const nextEvent = session.pendingProcessEvents[session.pendingProcessEventIndex];
        if (!nextEvent) {
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.pendingProcessEventBytes = 0;
          session.processEventDrainRunning = false;
          return { type: "idle" } as const;
        }

        if (nextEvent.type === "output" || nextEvent.type === "truncated") {
          // Coalesce the buffered run of output into one event. A resume or
          // replay flood arrives as thousands of small PTY reads; publishing
          // each one separately makes every attached client pay a full
          // render + history-diff pass per chunk, which turns a large
          // transcript into minutes of visible fast-forwarding.
          let data = "";
          while (session.pendingProcessEventIndex < session.pendingProcessEvents.length) {
            const pending = session.pendingProcessEvents[session.pendingProcessEventIndex];
            if (!pending || (pending.type !== "output" && pending.type !== "truncated")) {
              break;
            }
            if (data.length > 0 && data.length + pending.data.length > MAX_COALESCED_OUTPUT_CHARS) {
              break;
            }
            data += pending.data;
            session.pendingProcessEventIndex += 1;
            session.pendingProcessEventBytes = Math.max(
              0,
              session.pendingProcessEventBytes - terminalUtf8ByteLength(pending.data),
            );
          }
          if (session.pendingProcessEventIndex >= session.pendingProcessEvents.length) {
            session.pendingProcessEvents = [];
            session.pendingProcessEventIndex = 0;
            session.pendingProcessEventBytes = 0;
          }
          const sanitized = sanitizeTerminalHistoryChunk(
            session.pendingHistoryControlSequence,
            data,
          );
          session.pendingHistoryControlSequence = sanitized.pendingControlSequence;
          const screenParsed = session.screen?.write(sanitized.visibleText);
          if (sanitized.visibleText.length > 0) {
            session.history = capHistory(
              `${session.history}${sanitized.visibleText}`,
              historyLineLimit,
              historyByteLimit,
            );
          }
          session.lastDataAtMs = eventNowMs;
          const workingChanged = sampleSessionWorking(session, eventNowMs);
          const eventStamp = advanceEventSequence(session);

          return {
            type: "output",
            threadId: session.threadId,
            terminalId: session.terminalId,
            sequence: eventStamp.sequence,
            history: sanitized.visibleText.length > 0 ? session.history : null,
            data,
            workingChanged,
            screenParsed,
          } as const;
        }

        session.pendingProcessEventIndex += 1;
        if (session.pendingProcessEventIndex >= session.pendingProcessEvents.length) {
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.pendingProcessEventBytes = 0;
        }

        const process = session.process;
        cleanupProcessHandles(session);
        session.process = null;
        session.pid = null;
        session.hasRunningSubprocess = false;
        session.working = false;
        session.workingLastBusyAtMs = null;
        session.workingSince = null;
        session.childCommandLabel = null;
        const agentMcpProviderSessionId = session.agentMcpProviderSessionId;
        session.agentMcpProviderSessionId = null;
        session.status = "exited";
        session.pendingHistoryControlSequence = "";
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.pendingProcessEventBytes = 0;
        session.processEventDrainRunning = false;
        session.exitCode = Number.isInteger(nextEvent.event.exitCode)
          ? nextEvent.event.exitCode
          : null;
        session.exitSignal = Number.isInteger(nextEvent.event.signal)
          ? nextEvent.event.signal
          : null;
        const eventStamp = advanceEventSequence(session);

        return {
          type: "exit",
          process,
          threadId: session.threadId,
          terminalId: session.terminalId,
          sequence: eventStamp.sequence,
          exitCode: session.exitCode,
          exitSignal: session.exitSignal,
          agentMcpProviderSessionId,
        } as const;
      });

      if (action.type === "idle") {
        return;
      }

      if (action.type === "output") {
        if (action.screenParsed) yield* Effect.promise(() => action.screenParsed!);
        if (session.pid !== expectedPid || session.status !== "running") return;
        if (action.history !== null) {
          yield* persistence.queuePersist(action.threadId, action.terminalId, action.history);
        }

        yield* publishEvent({
          type: "output",
          threadId: action.threadId,
          terminalId: action.terminalId,
          sequence: action.sequence,
          data: action.data,
        });
        if (
          session.outputPaused &&
          session.pendingProcessEventBytes < pendingProcessEventByteLimit / 2
        ) {
          session.outputPaused = false;
          session.process?.resume?.();
        }
        if (action.workingChanged) {
          const activity = yield* modifyManagerState((state) => {
            const live = state.sessions.get(toSessionKey(action.threadId, action.terminalId));
            if (!live) {
              return [null, state] as const;
            }
            const eventStamp = advanceEventSequence(live);
            return [
              {
                type: "activity" as const,
                threadId: live.threadId,
                terminalId: live.terminalId,
                sequence: eventStamp.sequence,
                hasRunningSubprocess: live.hasRunningSubprocess,
                label: terminalWireLabel(live),
              },
              state,
            ] as const;
          });
          if (activity) {
            yield* publishEvent(activity);
          }
        }
        continue;
      }

      yield* clearKillFiber(action.process);
      if (action.agentMcpProviderSessionId) {
        yield* revokeTerminalAgentMcpCredential(action.agentMcpProviderSessionId);
      }
      yield* unregisterTerminal({
        threadId: action.threadId,
        terminalId: action.terminalId,
      });
      // The shell ended on its own (user typed exit, process died) — that
      // session must not come back at the next server boot.
      yield* persistence.deleteLaunchContext(action.threadId, action.terminalId);
      yield* publishEvent({
        type: "exited",
        threadId: action.threadId,
        terminalId: action.terminalId,
        sequence: action.sequence,
        exitCode: action.exitCode,
        exitSignal: action.exitSignal,
      });
      yield* evictInactiveSessionsIfNeeded();
      return;
    }
  });

  const stopProcess = Effect.fn("terminal.stopProcess")(function* (session: TerminalSessionState) {
    const agentMcpProviderSessionId = session.agentMcpProviderSessionId;
    session.agentMcpProviderSessionId = null;
    if (agentMcpProviderSessionId) {
      yield* revokeTerminalAgentMcpCredential(agentMcpProviderSessionId);
    }
    const process = session.process;
    if (!process) return;

    const updatedAt = yield* nowIso;
    yield* modifyManagerState((state) => {
      cleanupProcessHandles(session);
      // Closing can race an asynchronous parser/subscriber. Preserve output
      // already read from the PTY before discarding the live delivery queue.
      for (const event of session.pendingProcessEvents.slice(session.pendingProcessEventIndex)) {
        if (event.type === "exit") continue;
        const sanitized = sanitizeTerminalHistoryChunk(
          session.pendingHistoryControlSequence,
          event.data,
        );
        session.pendingHistoryControlSequence = sanitized.pendingControlSequence;
        session.screen?.write(sanitized.visibleText);
        session.history = capHistory(
          session.history + sanitized.visibleText,
          historyLineLimit,
          historyByteLimit,
        );
      }
      session.process = null;
      session.pid = null;
      session.hasRunningSubprocess = false;
      session.working = false;
      session.workingLastBusyAtMs = null;
      session.workingSince = null;
      session.childCommandLabel = null;
      session.status = "exited";
      session.pendingHistoryControlSequence = "";
      session.pendingProcessEvents = [];
      session.pendingProcessEventIndex = 0;
      session.pendingProcessEventBytes = 0;
      session.processEventDrainRunning = false;
      session.updatedAt = updatedAt;
      return [undefined, state] as const;
    });

    yield* clearKillFiber(process);
    yield* unregisterTerminal({
      threadId: session.threadId,
      terminalId: session.terminalId,
    });
    yield* startKillEscalation(process, session.threadId, session.terminalId);
    yield* evictInactiveSessionsIfNeeded();
  });

  const startSession = Effect.fn("terminal.startSession")(function* (
    session: TerminalSessionState,
    input: TerminalStartInput,
    eventType: "started" | "restarted",
    restoreAgentCli = false,
  ) {
    yield* stopProcess(session);
    yield* Effect.annotateCurrentSpan({
      "terminal.thread_id": session.threadId,
      "terminal.id": session.terminalId,
      "terminal.event_type": eventType,
      "terminal.cwd": input.cwd,
    });

    const startingAt = yield* nowIso;
    session.screen?.dispose();
    session.screen = new TerminalScreen({
      cols: input.cols,
      rows: input.rows,
      scrollback: historyLineLimit,
    });
    session.screen.write(session.history);
    yield* modifyManagerState((state) => {
      session.status = "starting";
      session.cwd = input.cwd;
      session.worktreePath = input.worktreePath ?? null;
      session.cols = input.cols;
      session.rows = input.rows;
      session.exitCode = null;
      session.exitSignal = null;
      session.hasRunningSubprocess = false;
      session.working = false;
      session.workingLastBusyAtMs = null;
      session.workingSince = null;
      session.childCommandLabel = null;
      session.agentCliSessionId = null;
      session.agentMcpProviderSessionId = null;
      session.pendingProcessEvents = [];
      session.pendingProcessEventIndex = 0;
      session.pendingProcessEventBytes = 0;
      session.processEventDrainRunning = false;
      session.updatedAt = startingAt;
      return [undefined, state] as const;
    });

    let ptyProcess: PtyAdapter.PtyProcess | null = null;
    let startedShell: string | null = null;

    const startResult = yield* Effect.result(
      increment(terminalSessionsTotal, { lifecycle: eventType }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const shellCandidates = resolveShellCandidates(shellResolver, platform, baseEnv);
            const terminalEnv = yield* createAgentAwareSpawnEnv(session);
            const spawnResult = yield* trySpawn(shellCandidates, terminalEnv, session);
            ptyProcess = spawnResult.process;
            if (ptyProcess.windowsPty) {
              // The screen must use the host's ConPTY resize semantics too.
              session.screen?.dispose();
              session.screen = new TerminalScreen({
                cols: input.cols,
                rows: input.rows,
                scrollback: historyLineLimit,
                windowsPty: ptyProcess.windowsPty,
              });
              session.screen.write(session.history);
            }
            startedShell = spawnResult.shellLabel;

            const processPid = ptyProcess.pid;
            const unsubscribeData = ptyProcess.onData((data) => {
              if (
                !enqueueProcessEvent(
                  session,
                  processPid,
                  { type: "output", data },
                  pendingProcessEventByteLimit,
                )
              ) {
                return;
              }
              runFork(drainProcessEvents(session, processPid));
            });
            const unsubscribeExit = ptyProcess.onExit((event) => {
              if (
                !enqueueProcessEvent(
                  session,
                  processPid,
                  { type: "exit", event },
                  pendingProcessEventByteLimit,
                )
              ) {
                return;
              }
              runFork(drainProcessEvents(session, processPid));
            });

            let eventStamp: ReturnType<typeof advanceEventSequence> = {
              updatedAt: session.updatedAt,
              sequence: session.eventSequence,
            };
            yield* modifyManagerState((state) => {
              session.process = ptyProcess;
              session.pid = processPid;
              session.status = "running";
              session.unsubscribeData = unsubscribeData;
              session.unsubscribeExit = unsubscribeExit;
              eventStamp = advanceEventSequence(session);
              return [undefined, state] as const;
            });

            yield* publishEvent({
              type: eventType,
              threadId: session.threadId,
              terminalId: session.terminalId,
              sequence: eventStamp.sequence,
              snapshot: yield* snapshot(session),
            });
          }),
        ),
      ),
    );

    if (startResult._tag === "Success") {
      yield* persistence.persistLaunchContext(session);
      // Keep the durable pane document in lockstep with restartable sessions.
      // This write is intentionally silent: metadata already announces the
      // new session, while a client may still be preparing a split-specific
      // layout that should not be overwritten by a default-group broadcast.
      yield* persistence.ensureTerminalInThreadLayout(session.threadId, session.terminalId);
      if (restoreAgentCli) {
        runFork(restoreAgentCliAfterStart(session));
      }
      return;
    }

    {
      const error = startResult.failure;
      const agentMcpProviderSessionId = session.agentMcpProviderSessionId;
      session.agentMcpProviderSessionId = null;
      if (agentMcpProviderSessionId) {
        yield* revokeTerminalAgentMcpCredential(agentMcpProviderSessionId);
      }
      if (ptyProcess) {
        yield* startKillEscalation(ptyProcess, session.threadId, session.terminalId);
      }

      yield* modifyManagerState((state) => {
        cleanupProcessHandles(session);
        session.status = "error";
        session.pid = null;
        session.process = null;
        session.hasRunningSubprocess = false;
        session.working = false;
        session.workingLastBusyAtMs = null;
        session.workingSince = null;
        session.childCommandLabel = null;
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.pendingProcessEventBytes = 0;
        session.processEventDrainRunning = false;
        advanceEventSequence(session);
        return [undefined, state] as const;
      });
      yield* unregisterTerminal({
        threadId: session.threadId,
        terminalId: session.terminalId,
      });

      yield* evictInactiveSessionsIfNeeded();

      const message = error.message;
      yield* publishEvent({
        type: "error",
        threadId: session.threadId,
        terminalId: session.terminalId,
        sequence: session.eventSequence,
        message,
      });
      yield* Effect.logError("failed to start terminal", {
        threadId: session.threadId,
        terminalId: session.terminalId,
        cause: error,
        ...(startedShell ? { shell: startedShell } : {}),
      });
    }
  });

  const MAX_CLOSED_SESSION_TOMBSTONES = 1_024;
  const recordClosedSessionTombstone = (key: string) => {
    closedSessionTombstones.delete(key);
    while (closedSessionTombstones.size >= MAX_CLOSED_SESSION_TOMBSTONES) {
      const oldest = closedSessionTombstones.values().next().value;
      if (oldest === undefined) break;
      closedSessionTombstones.delete(oldest);
    }
    closedSessionTombstones.add(key);
  };

  const closeSession = Effect.fn("terminal.closeSession")(function* (
    threadId: string,
    terminalId: string,
    deleteHistoryOnClose: boolean,
  ) {
    const key = toSessionKey(threadId, terminalId);
    recordClosedSessionTombstone(key);
    const session = yield* getSession(threadId, terminalId);
    const closedEventSequence = Option.isSome(session) ? session.value.eventSequence + 1 : 0;

    if (Option.isSome(session)) {
      yield* stopProcess(session.value);
      yield* unregisterTerminal({ threadId, terminalId });
      yield* persistence.persistHistory(threadId, terminalId, session.value.history);
      session.value.screen?.dispose();
    }

    yield* persistence.flushPersist(threadId, terminalId);

    const removed = yield* modifyManagerState((state) => {
      if (!state.sessions.has(key)) {
        return [false, state] as const;
      }
      const sessions = new Map(state.sessions);
      sessions.delete(key);
      return [true, { ...state, sessions }] as const;
    });

    if (removed) {
      yield* publishEvent({
        type: "closed",
        threadId,
        terminalId,
        sequence: closedEventSequence,
      });
    }

    // Explicitly closed sessions never come back at boot, whether or not the
    // caller also wanted the history gone.
    yield* persistence.deleteLaunchContext(threadId, terminalId);
    yield* persistence.removeTerminalFromThreadLayout(threadId, terminalId);
    if (deleteHistoryOnClose) {
      yield* persistence.deleteHistory(threadId, terminalId);
    }
  });

  const shutdownSessions = Effect.gen(function* () {
    // Capture a CLI that started after the last periodic scan. Without this
    // final bounded pass, a fast app shutdown can preserve the shell launch
    // context but miss the provider session ID needed to resume its TUI.
    const finalPoll = yield* pollSubprocessActivity(true).pipe(
      Effect.timeoutOption(FINAL_SUBPROCESS_POLL_TIMEOUT_MS),
    );
    if (Option.isNone(finalPoll)) {
      yield* Effect.logWarning("timed out capturing terminal subprocesses during shutdown", {
        timeoutMs: FINAL_SUBPROCESS_POLL_TIMEOUT_MS,
      });
    }

    const sessions = yield* modifyManagerState(
      (state) =>
        [
          [...state.sessions.values()],
          {
            ...state,
            sessions: new Map(),
          },
        ] as const,
    );

    yield* Effect.forEach(
      sessions,
      (session) => {
        if (session.hasRunningSubprocess && isAgentCliCommand(session.childCommandLabel)) {
          return persistence.persistAgentCliResumeState(session.threadId, session.terminalId, {
            command: session.childCommandLabel,
            sessionId: session.agentCliSessionId,
            resumeOnRestore: shouldMarkAgentResumeOnRestore(
              session.childCommandLabel,
              session.agentCliSessionId,
            ),
          });
        }
        return Effect.void;
      },
      { discard: true },
    );

    const cleanupSession = Effect.fn("terminal.cleanupSession")(function* (
      session: TerminalSessionState,
    ) {
      const agentMcpProviderSessionId = session.agentMcpProviderSessionId;
      session.agentMcpProviderSessionId = null;
      if (agentMcpProviderSessionId) {
        yield* revokeTerminalAgentMcpCredential(agentMcpProviderSessionId);
      }
      cleanupProcessHandles(session);
      session.screen?.dispose();
      if (!session.process) return;
      yield* clearKillFiber(session.process);
      yield* runKillEscalation(session.process, session.threadId, session.terminalId);
    });

    yield* Effect.forEach(sessions, cleanupSession, {
      concurrency: "unbounded",
      discard: true,
    });
  }).pipe(Effect.ignoreCause({ log: true }));

  return {
    clearKillFiber,
    runKillEscalation,
    startKillEscalation,
    evictInactiveSessionsIfNeeded,
    drainProcessEvents,
    stopProcess,
    startSession,
    closeSession,
    shutdownSessions,
  };
}
