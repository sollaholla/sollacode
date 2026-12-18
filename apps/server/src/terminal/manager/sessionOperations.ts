import {
  TerminalNotRunningError,
  TerminalSessionLookupError,
  TerminalWriteError,
  type TerminalClearInput,
  type TerminalCloseInput,
  type TerminalError,
  type TerminalMetadataStreamEvent,
  type TerminalOpenInput,
  type TerminalReadInput,
  type TerminalResizeInput,
  type TerminalRestartInput,
  type TerminalSessionSnapshot,
  type TerminalThreadLayout,
  type TerminalWriteInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { increment, terminalRestartsTotal } from "../../observability/Metrics.ts";
import { canResumeAgentCli, shouldClearHistoryOnFailedResume } from "../agentCliResume.ts";
import { isLaunchContextFileName, parseTerminalLaunchContext } from "../launchContext.ts";
import type { TerminalPersistence } from "./historyPersistence.ts";
import type { makeProcessLifecycle } from "./processLifecycle.ts";
import {
  DEFAULT_OPEN_COLS,
  DEFAULT_OPEN_ROWS,
  MIN_PTY_RESIZE_COLS,
  MIN_PTY_RESIZE_ROWS,
  claimGeometryOwner,
  geometryOwnerAllowsResize,
  nowIso,
  nowMillis,
  resizePtyProcess,
  snapshot,
  summary,
  toSessionKey,
  type TerminalManagerState,
  type TerminalSessionState,
} from "./sessionState.ts";
import { normalizedRuntimeEnv } from "./shellSpawnEnv.ts";

type ProcessLifecycle = ReturnType<typeof makeProcessLifecycle>;

export interface TerminalSessionOperationsDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly logsDir: string;
  readonly persistence: TerminalPersistence;
  readonly lifecycle: ProcessLifecycle;
  readonly closedSessionTombstones: Set<string>;
  readonly threadLayouts: Map<string, TerminalThreadLayout>;
  readonly terminalMetadataListeners: Set<
    (event: TerminalMetadataStreamEvent) => Effect.Effect<void>
  >;
  readonly modifyManagerState: <A>(
    f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
  ) => Effect.Effect<A>;
  readonly withThreadLock: <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly getSession: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<Option.Option<TerminalSessionState>>;
  readonly requireSession: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<TerminalSessionState, TerminalSessionLookupError>;
  readonly sessionsForThread: (threadId: string) => Effect.Effect<Array<TerminalSessionState>>;
}

function resetSessionBuffers(session: TerminalSessionState): void {
  session.history = "";
  session.pendingHistoryControlSequence = "";
  session.pendingProcessEvents = [];
  session.pendingProcessEventIndex = 0;
  session.pendingProcessEventBytes = 0;
  session.processEventDrainRunning = false;
}

function createInitialSessionState(input: {
  readonly threadId: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly history: string;
  readonly updatedAt: string;
  readonly cols: number;
  readonly rows: number;
  readonly geometryOwnerClientId: string | null;
  readonly geometryOwnerActiveAtMs: number | null;
  readonly runtimeEnv: Record<string, string> | null;
}): TerminalSessionState {
  return {
    threadId: input.threadId,
    terminalId: input.terminalId,
    cwd: input.cwd,
    worktreePath: input.worktreePath,
    status: "starting",
    pid: null,
    history: input.history,
    pendingHistoryControlSequence: "",
    pendingProcessEvents: [],
    pendingProcessEventIndex: 0,
    pendingProcessEventBytes: 0,
    processEventDrainRunning: false,
    exitCode: null,
    exitSignal: null,
    updatedAt: input.updatedAt,
    eventSequence: 0,
    cols: input.cols,
    rows: input.rows,
    process: null,
    unsubscribeData: null,
    unsubscribeExit: null,
    hasRunningSubprocess: false,
    working: false,
    workingLastBusyAtMs: null,
    workingSince: null,
    lastDataAtMs: null,
    geometryOwnerClientId: input.geometryOwnerClientId,
    geometryOwnerActiveAtMs: input.geometryOwnerActiveAtMs,
    childCommandLabel: null,
    agentCliSessionId: null,
    agentMcpProviderSessionId: null,
    runtimeEnv: input.runtimeEnv,
  };
}

export function makeTerminalSessionOperations(deps: TerminalSessionOperationsDeps) {
  const {
    fileSystem,
    path,
    logsDir,
    persistence,
    lifecycle,
    closedSessionTombstones,
    threadLayouts,
    terminalMetadataListeners,
    modifyManagerState,
    withThreadLock,
    getSession,
    requireSession,
    sessionsForThread,
  } = deps;

  const broadcastMetadataUpsert = Effect.fn("terminal.broadcastMetadataUpsert")(function* (
    session: TerminalSessionState,
  ) {
    const upsert: TerminalMetadataStreamEvent = {
      type: "upsert",
      terminal: summary(session),
    };
    for (const listener of terminalMetadataListeners) {
      yield* listener(upsert).pipe(Effect.ignoreCause({ log: true }));
    }
  });

  const openLocked = Effect.fn("terminal.openLocked")(function* (input: TerminalOpenInput) {
    const terminalId = input.terminalId;
    yield* persistence.assertValidCwd(input.cwd);

    const sessionKey = toSessionKey(input.threadId, terminalId);
    const existing = yield* getSession(input.threadId, terminalId);
    if (Option.isNone(existing)) {
      yield* persistence.flushPersist(input.threadId, terminalId);
      const resumeState = yield* persistence.readAgentCliResumeState(input.threadId, terminalId);
      const restoreAgentCli = canResumeAgentCli(resumeState);
      let history = yield* persistence.readHistory(input.threadId, terminalId);
      // Old TUI frames look like a prompt (`>`), so keeping them makes
      // restore type `claude --resume` before the new shell is ready.
      if (restoreAgentCli || shouldClearHistoryOnFailedResume(resumeState)) {
        history = "";
        yield* persistence.persistHistory(input.threadId, terminalId, history);
        if (!restoreAgentCli && resumeState) {
          yield* persistence.persistAgentCliResumeState(input.threadId, terminalId, {
            command: resumeState.command,
            sessionId: resumeState.sessionId,
            resumeOnRestore: false,
          });
        }
      }
      const cols =
        input.cols !== undefined && input.cols >= MIN_PTY_RESIZE_COLS
          ? input.cols
          : DEFAULT_OPEN_COLS;
      const rows =
        input.rows !== undefined && input.rows >= MIN_PTY_RESIZE_ROWS
          ? input.rows
          : DEFAULT_OPEN_ROWS;
      const session = createInitialSessionState({
        threadId: input.threadId,
        terminalId,
        cwd: input.cwd,
        worktreePath: input.worktreePath ?? null,
        history,
        updatedAt: yield* nowIso,
        cols,
        rows,
        geometryOwnerClientId: input.clientId ?? null,
        geometryOwnerActiveAtMs: input.clientId !== undefined ? yield* nowMillis : null,
        runtimeEnv: normalizedRuntimeEnv(input.env),
      });

      const createdSession = session;
      yield* modifyManagerState((state) => {
        const sessions = new Map(state.sessions);
        sessions.set(sessionKey, createdSession);
        return [undefined, { ...state, sessions }] as const;
      });

      yield* lifecycle.evictInactiveSessionsIfNeeded();
      yield* lifecycle.startSession(
        session,
        {
          threadId: input.threadId,
          terminalId,
          cwd: input.cwd,
          ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
          cols,
          rows,
          ...(input.env ? { env: input.env } : {}),
        },
        "started",
        restoreAgentCli,
      );
      return yield* snapshot(session);
    }

    const liveSession = existing.value;
    const nextRuntimeEnv = normalizedRuntimeEnv(input.env);
    const currentRuntimeEnv = liveSession.runtimeEnv;
    const targetCols =
      input.cols !== undefined && input.cols >= MIN_PTY_RESIZE_COLS ? input.cols : liveSession.cols;
    const targetRows =
      input.rows !== undefined && input.rows >= MIN_PTY_RESIZE_ROWS ? input.rows : liveSession.rows;
    const runtimeEnvChanged = !Equal.equals(currentRuntimeEnv, nextRuntimeEnv);
    const nextWorktreePath =
      input.worktreePath !== undefined ? (input.worktreePath ?? null) : liveSession.worktreePath;
    const launchContextChanged =
      liveSession.cwd !== input.cwd ||
      runtimeEnvChanged ||
      liveSession.worktreePath !== nextWorktreePath;

    if (launchContextChanged) {
      yield* lifecycle.stopProcess(liveSession);
      liveSession.cwd = input.cwd;
      liveSession.worktreePath = nextWorktreePath;
      liveSession.runtimeEnv = nextRuntimeEnv;
      resetSessionBuffers(liveSession);
      yield* persistence.persistHistory(
        liveSession.threadId,
        liveSession.terminalId,
        liveSession.history,
      );
    } else if (liveSession.status === "exited" || liveSession.status === "error") {
      liveSession.runtimeEnv = nextRuntimeEnv;
      liveSession.worktreePath = nextWorktreePath;
      resetSessionBuffers(liveSession);
      yield* persistence.persistHistory(
        liveSession.threadId,
        liveSession.terminalId,
        liveSession.history,
      );
    }

    if (!liveSession.process) {
      const resumeState = yield* persistence.readAgentCliResumeState(input.threadId, terminalId);
      const restoreAgentCli = canResumeAgentCli(resumeState);
      if (restoreAgentCli || shouldClearHistoryOnFailedResume(resumeState)) {
        liveSession.history = "";
        liveSession.pendingHistoryControlSequence = "";
        yield* persistence.persistHistory(
          liveSession.threadId,
          liveSession.terminalId,
          liveSession.history,
        );
      }
      // The respawner's grid is what the new process starts at; it owns it.
      claimGeometryOwner(liveSession, input.clientId, yield* nowMillis);
      yield* lifecycle.startSession(
        liveSession,
        {
          threadId: input.threadId,
          terminalId,
          cwd: input.cwd,
          worktreePath: liveSession.worktreePath,
          cols: targetCols,
          rows: targetRows,
          ...(input.env ? { env: input.env } : {}),
        },
        "started",
        restoreAgentCli,
      );
      return yield* snapshot(liveSession);
    }

    if (liveSession.cols !== targetCols || liveSession.rows !== targetRows) {
      // Re-opening an existing session must not stomp the grid a machine the
      // user is actively on has established; same arbitration as resize().
      const openNowMs = yield* nowMillis;
      if (geometryOwnerAllowsResize(liveSession, input.clientId, openNowMs)) {
        claimGeometryOwner(liveSession, input.clientId, openNowMs);
        yield* resizePtyProcess(liveSession, liveSession.process, targetCols, targetRows);
        liveSession.screen?.resize(targetCols, targetRows);
        liveSession.cols = targetCols;
        liveSession.rows = targetRows;
        liveSession.updatedAt = yield* nowIso;
      }
    }

    return yield* snapshot(liveSession);
  });

  const open = (input: TerminalOpenInput): Effect.Effect<TerminalSessionSnapshot, TerminalError> =>
    withThreadLock(
      input.threadId,
      Effect.suspend(() => {
        // An explicit open is user intent to have the session; a prior
        // explicit close must not keep it dead.
        closedSessionTombstones.delete(toSessionKey(input.threadId, input.terminalId));
        return openLocked(input);
      }),
    );

  const restorePersistedSessionFile = Effect.fn("terminal.restorePersistedSessionFile")(function* (
    name: string,
  ) {
    const filePath = path.join(logsDir, name);
    const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const context = raw.length > 0 ? parseTerminalLaunchContext(raw) : null;
    if (context === null) {
      yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.catch(() => Effect.void));
      return;
    }
    const existing = yield* getSession(context.threadId, context.terminalId);
    if (Option.isSome(existing)) {
      return;
    }
    const restoreUnderLock = Effect.fn("terminal.restorePersistedSessionUnderLock")(function* () {
      const current = yield* getSession(context.threadId, context.terminalId);
      if (Option.isSome(current)) {
        return;
      }
      yield* openLocked({
        threadId: context.threadId,
        terminalId: context.terminalId,
        cwd: context.cwd,
        worktreePath: context.worktreePath,
        cols: context.cols,
        rows: context.rows,
        ...(context.runtimeEnv ? { env: context.runtimeEnv } : {}),
      });
    });
    const handleRestoreFailure = Effect.fn("terminal.handleRestorePersistedSessionFailure")(
      function* (error: TerminalError) {
        yield* Effect.logWarning("failed to restore persisted terminal session", {
          threadId: context.threadId,
          terminalId: context.terminalId,
          cwd: context.cwd,
          error,
        });
        // A vanished cwd will fail every boot; drop the marker so
        // the session stops resurrecting as an error.
        if (error._tag === "TerminalCwdNotFoundError") {
          yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.catch(() => Effect.void));
        }
      },
    );
    yield* withThreadLock(context.threadId, restoreUnderLock()).pipe(
      Effect.catch(handleRestoreFailure),
    );
  });

  /**
   * Bring back every session that was still running when the server last
   * went down. Without this, panes stayed blank (and agent CLIs unresumed)
   * until a client happened to focus each one — and clients that never
   * focused a pane disagreed about which terminals existed at all.
   */
  const restorePersistedSessions = Effect.fn("terminal.restorePersistedSessions")(function* () {
    const names = yield* fileSystem
      .readDirectory(logsDir)
      .pipe(Effect.orElseSucceed((): string[] => []));
    const launchFiles = names.filter(isLaunchContextFileName);
    yield* Effect.forEach(launchFiles, restorePersistedSessionFile, {
      concurrency: 3,
      discard: true,
    });
  });

  const read = Effect.fn("terminal.read")(function* (
    input: TerminalReadInput,
  ): Effect.fn.Return<TerminalSessionSnapshot, TerminalError> {
    const session = yield* requireSession(input.threadId, input.terminalId);
    return yield* snapshot(session);
  });

  const write = Effect.fn("terminal.write")(function* (
    input: TerminalWriteInput,
  ): Effect.fn.Return<void, TerminalError> {
    const terminalId = input.terminalId;
    const session = yield* requireSession(input.threadId, terminalId);
    const process = session.process;
    if (!process || session.status !== "running") {
      if (session.status === "exited") return;
      return yield* new TerminalNotRunningError({
        threadId: input.threadId,
        terminalId,
      });
    }
    yield* Effect.try({
      try: () => process.write(input.data),
      catch: (cause) =>
        new TerminalWriteError({
          threadId: input.threadId,
          terminalId,
          terminalPid: process.pid,
          cause,
        }),
    });
    // Typing is the strongest signal of which machine the user is on: the
    // writer becomes the geometry owner so its next fit wins over passive
    // viewers. Broadcast only actual transfers, not every keystroke.
    const ownerChanged = claimGeometryOwner(session, input.clientId, yield* nowMillis);
    if (ownerChanged) {
      yield* broadcastMetadataUpsert(session);
    }
  });

  const resizeLocked = Effect.fn("terminal.resize")(function* (input: TerminalResizeInput) {
    const session = yield* getSession(input.threadId, input.terminalId);
    // ResizeObserver traffic can already be in flight when the UI closes the session.
    if (Option.isNone(session)) {
      return;
    }
    const process = session.value.process;
    if (!process || session.value.status !== "running") {
      return;
    }
    // A degenerate grid only ever comes from a mid-animation client layout
    // (a pane splitting, a drawer opening). Applying it is destructive on
    // Windows — ConPTY rewraps its whole buffer to the new width and
    // re-emits it into shared history — so keep the last sane size instead.
    if (input.cols < MIN_PTY_RESIZE_COLS || input.rows < MIN_PTY_RESIZE_ROWS) {
      return;
    }
    // A deliberate layout change, like typing, transfers control. Passive
    // ResizeObserver traffic still obeys the current owner's lease.
    const resizeNowMs = yield* nowMillis;
    const explicitClaim = input.claimGeometry === true && input.clientId !== undefined;
    if (!explicitClaim && !geometryOwnerAllowsResize(session.value, input.clientId, resizeNowMs)) {
      return;
    }
    const geometryChanged = session.value.cols !== input.cols || session.value.rows !== input.rows;
    // Same-size re-asserts must not reach the PTY: POSIX would swallow them,
    // but ConPTY re-renders on every resize call regardless of the size.
    if (geometryChanged) {
      yield* resizePtyProcess(session.value, process, input.cols, input.rows);
      session.value.screen?.resize(input.cols, input.rows);
      session.value.cols = input.cols;
      session.value.rows = input.rows;
    }
    const ownerChanged = claimGeometryOwner(session.value, input.clientId, resizeNowMs);
    if (geometryChanged || ownerChanged) {
      session.value.updatedAt = yield* nowIso;
      // Passive viewers must adopt the new grid or absolute cursor
      // addressing from full-screen programs lands on the wrong rows.
      yield* broadcastMetadataUpsert(session.value);
    }
  });

  const resize = (input: TerminalResizeInput): Effect.Effect<void, TerminalError> =>
    withThreadLock(input.threadId, resizeLocked(input));

  const clearLocked = Effect.fn("terminal.clearLocked")(function* (input: TerminalClearInput) {
    const terminalId = input.terminalId;
    const session = yield* requireSession(input.threadId, terminalId);
    yield* persistence.clearSessionHistory(session);
  });

  const clear = (input: TerminalClearInput): Effect.Effect<void, TerminalError> =>
    withThreadLock(input.threadId, clearLocked(input));

  const restartLocked = Effect.fn("terminal.restartLocked")(function* (
    input: TerminalRestartInput,
  ) {
    yield* increment(terminalRestartsTotal, { scope: "thread" });
    const terminalId = input.terminalId;
    yield* persistence.assertValidCwd(input.cwd);

    const sessionKey = toSessionKey(input.threadId, terminalId);
    closedSessionTombstones.delete(sessionKey);
    const existingSession = yield* getSession(input.threadId, terminalId);
    let session: TerminalSessionState;
    if (Option.isNone(existingSession)) {
      const cols = input.cols ?? DEFAULT_OPEN_COLS;
      const rows = input.rows ?? DEFAULT_OPEN_ROWS;
      session = createInitialSessionState({
        threadId: input.threadId,
        terminalId,
        cwd: input.cwd,
        worktreePath: input.worktreePath ?? null,
        history: "",
        updatedAt: yield* nowIso,
        cols,
        rows,
        geometryOwnerClientId: null,
        geometryOwnerActiveAtMs: null,
        runtimeEnv: normalizedRuntimeEnv(input.env),
      });
      const createdSession = session;
      yield* modifyManagerState((state) => {
        const sessions = new Map(state.sessions);
        sessions.set(sessionKey, createdSession);
        return [undefined, { ...state, sessions }] as const;
      });
      yield* lifecycle.evictInactiveSessionsIfNeeded();
    } else {
      session = existingSession.value;
      yield* lifecycle.stopProcess(session);
      session.cwd = input.cwd;
      session.worktreePath = input.worktreePath ?? null;
      session.runtimeEnv = normalizedRuntimeEnv(input.env);
    }

    const cols = input.cols ?? session.cols;
    const rows = input.rows ?? session.rows;

    resetSessionBuffers(session);
    yield* persistence.persistHistory(input.threadId, terminalId, session.history);
    yield* lifecycle.startSession(
      session,
      {
        threadId: input.threadId,
        terminalId,
        cwd: input.cwd,
        ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
        cols,
        rows,
        ...(input.env ? { env: input.env } : {}),
      },
      "restarted",
    );
    return yield* snapshot(session);
  });

  const restart = (
    input: TerminalRestartInput,
  ): Effect.Effect<TerminalSessionSnapshot, TerminalError> =>
    withThreadLock(input.threadId, restartLocked(input));

  const closeLocked = Effect.fn("terminal.closeLocked")(function* (input: TerminalCloseInput) {
    if (input.terminalId) {
      yield* lifecycle.closeSession(input.threadId, input.terminalId, input.deleteHistory === true);
      return;
    }

    const threadSessions = yield* sessionsForThread(input.threadId);
    yield* Effect.forEach(
      threadSessions,
      (session) => lifecycle.closeSession(input.threadId, session.terminalId, false),
      { discard: true },
    );

    if (input.deleteHistory) {
      yield* persistence.deleteAllHistoryForThread(input.threadId);
      threadLayouts.delete(input.threadId);
      const tombstonePrefix = `${input.threadId}\u0000`;
      for (const key of closedSessionTombstones) {
        if (key.startsWith(tombstonePrefix)) {
          closedSessionTombstones.delete(key);
        }
      }
    }
  });

  const close = (input: TerminalCloseInput): Effect.Effect<void, TerminalError> =>
    withThreadLock(input.threadId, closeLocked(input));

  return {
    openLocked,
    open,
    restorePersistedSessions,
    read,
    write,
    resize,
    clear,
    restart,
    close,
  };
}
