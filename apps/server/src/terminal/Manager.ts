/**
 * TerminalManager - Terminal session orchestration service interface.
 *
 * Owns terminal lifecycle operations, output fanout, and session state
 * transitions for thread-scoped terminals.
 *
 * @module TerminalManager
 */
import {
  ProviderInstanceId,
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
  ThreadId,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalClearInput,
  type TerminalCloseInput,
  type TerminalEvent,
  type TerminalGetLayoutInput,
  type TerminalGetLayoutResult,
  type TerminalLayoutStreamEvent,
  type TerminalListInput,
  type TerminalMetadataStreamEvent,
  type TerminalOpenInput,
  type TerminalReadInput,
  type TerminalResizeInput,
  type TerminalRestartInput,
  type TerminalSessionSnapshot,
  type TerminalSetLayoutInput,
  type TerminalSummary,
  type TerminalThreadLayout,
  type TerminalWriteInput,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../config.ts";
import { HostApprovalAskpass } from "../hostApproval/sudoAskpass.ts";
import { TERMINAL_AGENT_PROVIDER_INSTANCE_ID } from "../mcp/McpServerInstructions.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { increment, terminalRestartsTotal } from "../observability/Metrics.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PtyAdapter from "./PtyAdapter.ts";
import { canResumeAgentCli, shouldClearHistoryOnFailedResume } from "./agentCliResume.ts";
import { isLaunchContextFileName, parseTerminalLaunchContext } from "./launchContext.ts";
import { makeTerminalPersistence } from "./manager/historyPersistence.ts";
import { makeProcessLifecycle } from "./manager/processLifecycle.ts";
import {
  DEFAULT_HISTORY_BYTE_LIMIT,
  DEFAULT_HISTORY_LINE_LIMIT,
  DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS,
  DEFAULT_OPEN_COLS,
  DEFAULT_OPEN_ROWS,
  DEFAULT_PENDING_PROCESS_EVENT_BYTE_LIMIT,
  DEFAULT_PROCESS_KILL_GRACE_MS,
  DEFAULT_SUBPROCESS_POLL_INTERVAL_MS,
  MIN_PTY_RESIZE_COLS,
  MIN_PTY_RESIZE_ROWS,
  TERMINAL_GEOMETRY_OWNER_STALE_MS,
  TERMINAL_HISTORY_TRUNCATION_MARKER,
  TERMINAL_LIVE_TRUNCATION_MARKER,
  claimGeometryOwner,
  geometryOwnerAllowsResize,
  isDuplicateAttachSnapshotEvent,
  nowIso,
  nowMillis,
  resizePtyProcess,
  shouldPublishTerminalMetadataEvent,
  snapshot,
  summary,
  terminalEventToAttachEvent,
  terminalUtf8ByteLength,
  toSessionKey,
  type ShellCandidate,
  type TerminalManagerOptions,
  type TerminalManagerState,
  type TerminalSessionState,
  type TerminalStartInput,
} from "./manager/sessionState.ts";
import {
  defaultShellResolver,
  makeShellSpawner,
  normalizedRuntimeEnv,
  prepareTerminalAgentLaunchers,
} from "./manager/shellSpawnEnv.ts";
import {
  inspectPosixSubprocessFromRows,
  makeSubprocessMonitor,
  parsePosixProcessSnapshot,
  type PosixProcessRow,
} from "./manager/subprocessMonitor.ts";
import { reconcileTerminalThreadLayoutGroups, terminalIdsInThreadLayout } from "./threadLayout.ts";

export {
  MIN_PTY_RESIZE_COLS,
  MIN_PTY_RESIZE_ROWS,
  TERMINAL_GEOMETRY_OWNER_STALE_MS,
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
  geometryOwnerAllowsResize,
  inspectPosixSubprocessFromRows,
  parsePosixProcessSnapshot,
  type PosixProcessRow,
  type ShellCandidate,
  type TerminalSessionState,
  type TerminalStartInput,
};

/**
 * TerminalManager - Service tag for terminal session orchestration.
 */
export class TerminalManager extends Context.Service<
  TerminalManager,
  {
    /**
     * Open or attach to a terminal session.
     *
     * Reuses an existing session for the same thread/terminal id and restores
     * persisted history on first open.
     */
    readonly open: (
      input: TerminalOpenInput,
    ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

    /**
     * Attach to a terminal and stream its initial snapshot followed by live events.
     *
     * Returns an unsubscribe function.
     */
    readonly attachStream: (
      input: TerminalAttachInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void, TerminalError>;

    /**
     * List known sessions without attaching. Optional `threadId` narrows the
     * inventory; this never spawns a pane.
     */
    readonly list: (
      input: TerminalListInput,
    ) => Effect.Effect<ReadonlyArray<TerminalSummary>, TerminalError>;

    /**
     * Return the current snapshot of an existing session, including history.
     * Does not spawn, resize, or attach a stream.
     */
    readonly read: (
      input: TerminalReadInput,
    ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

    /**
     * Write input bytes to a terminal session.
     */
    readonly write: (input: TerminalWriteInput) => Effect.Effect<void, TerminalError>;

    /**
     * Resize the PTY backing a terminal session.
     */
    readonly resize: (input: TerminalResizeInput) => Effect.Effect<void, TerminalError>;

    /**
     * Clear terminal output history.
     */
    readonly clear: (input: TerminalClearInput) => Effect.Effect<void, TerminalError>;

    /**
     * Restart a terminal session in place.
     *
     * Always resets history before spawning the new process.
     */
    readonly restart: (
      input: TerminalRestartInput,
    ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

    /**
     * Close an active terminal session.
     *
     * When `terminalId` is omitted, closes all sessions for the thread.
     */
    readonly close: (input: TerminalCloseInput) => Effect.Effect<void, TerminalError>;

    /**
     * Subscribe to terminal runtime events with a direct callback.
     *
     * Returns an unsubscribe function.
     */
    readonly subscribe: (
      listener: (event: TerminalEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;

    /**
     * Subscribe to lightweight terminal metadata with an initial full snapshot.
     *
     * Returns an unsubscribe function.
     */
    readonly subscribeMetadata: (
      listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;

    /**
     * Read the server-authoritative pane layout for a thread, if any client
     * has published one.
     */
    readonly getLayout: (
      input: TerminalGetLayoutInput,
    ) => Effect.Effect<TerminalGetLayoutResult, TerminalError>;

    /**
     * Publish a thread's pane layout. Last write wins; the accepted document
     * (with its bumped revision) is broadcast to layout subscribers and
     * persisted across server restarts.
     */
    readonly setLayout: (
      input: TerminalSetLayoutInput,
    ) => Effect.Effect<TerminalThreadLayout, TerminalError>;

    /**
     * Subscribe to pane layout documents with an initial full snapshot.
     *
     * Returns an unsubscribe function.
     */
    readonly subscribeLayouts: (
      listener: (event: TerminalLayoutStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
  }
>()("t3/terminal/Manager/TerminalManager") {}

const decodeApiKeyInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

export const make = Effect.fn("TerminalManager.make")(function* () {
  const { terminalLogsDir, port } = yield* ServerConfig.ServerConfig;
  const ptyAdapter = yield* PtyAdapter.PtyAdapter;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const settings = yield* ServerSettingsService;
  const askpassOption = yield* Effect.serviceOption(HostApprovalAskpass);
  return yield* makeWithOptions({
    logsDir: terminalLogsDir,
    ptyAdapter,
    resolveProviderEnvironment: Effect.fn("terminal.resolveProviderEnvironment")(
      function* (environment) {
        let nextEnvironment = environment;
        if (Option.isSome(askpassOption)) {
          const currentSettings = yield* settings.getSettings.pipe(
            Effect.orElseSucceed(() => ({ remoteElevationApproval: false })),
          );
          if (currentSettings.remoteElevationApproval) {
            const askpassEnv = askpassOption.value.buildTerminalEnv(port);
            if (Object.keys(askpassEnv).length > 0) {
              nextEnvironment = { ...nextEnvironment, ...askpassEnv };
            }
          }
        }
        const rawInstanceId = nextEnvironment.SOLLA_API_KEY_ACCOUNT_INSTANCE;
        if (!rawInstanceId) return nextEnvironment;
        const instanceId = decodeApiKeyInstanceId(rawInstanceId);
        if (Option.isNone(instanceId))
          return yield* new PtyAdapter.PtySpawnError({
            adapter: "terminal-manager",
            cause: new Error("Invalid API-key provider instance."),
          });
        const selected = yield* settings.getProviderApiKey(instanceId.value).pipe(
          Effect.mapError(
            () =>
              new PtyAdapter.PtySpawnError({
                adapter: "terminal-manager",
                cause: new Error(
                  "The selected API key could not be loaded. Check Providers settings.",
                ),
              }),
          ),
        );
        return selected
          ? {
              ...nextEnvironment,
              DEEPCODE_API_KEY: selected.apiKey,
              DEEPCODE_BASE_URL: selected.account.baseUrl,
            }
          : nextEnvironment;
      },
    ),
    registerTerminalProcesses: portDiscovery.registerTerminalProcesses,
    unregisterTerminal: portDiscovery.unregisterTerminal,
    issueTerminalAgentMcpCredential: ({ threadId }) =>
      McpSessionRegistry.issueActiveMcpCredential({
        threadId: ThreadId.make(threadId),
        providerInstanceId: ProviderInstanceId.make(TERMINAL_AGENT_PROVIDER_INSTANCE_ID),
        capabilities: new Set(["artifacts", "collaboration", "history", "preview", "terminals"]),
      }).pipe(Effect.map((issued) => issued?.config ?? null)),
    revokeTerminalAgentMcpCredential: McpSessionRegistry.revokeActiveMcpProviderSession,
    touchTerminalAgentMcpCredential: McpSessionRegistry.touchActiveMcpProviderSession,
  });
});

export const makeWithOptions = Effect.fn("TerminalManager.makeWithOptions")(function* (
  options: TerminalManagerOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  const logsDir = options.logsDir;
  const historyLineLimit = options.historyLineLimit ?? DEFAULT_HISTORY_LINE_LIMIT;
  const historyByteLimit = Math.max(
    terminalUtf8ByteLength(TERMINAL_HISTORY_TRUNCATION_MARKER),
    options.historyByteLimit ?? DEFAULT_HISTORY_BYTE_LIMIT,
  );
  const pendingProcessEventByteLimit = Math.max(
    terminalUtf8ByteLength(TERMINAL_LIVE_TRUNCATION_MARKER),
    options.pendingProcessEventByteLimit ?? DEFAULT_PENDING_PROCESS_EVENT_BYTE_LIMIT,
  );
  const platform = yield* HostProcessPlatform;
  // Terminals must inherit the user's full environment (minus the blocklist
  // applied in createTerminalSpawnEnv) — an allowlist here silently strips
  // things like PSModulePath, DISPLAY, proxies, and toolchain variables.
  // `options.env` is the test seam.
  const baseEnv = options.env ?? process.env;
  const shellResolver = options.shellResolver ?? (() => defaultShellResolver(platform, baseEnv));
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const subprocessPollIntervalMs =
    options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
  const processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
  const maxRetainedInactiveSessions =
    options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;
  const registerTerminalProcesses = options.registerTerminalProcesses ?? (() => Effect.void);
  const unregisterTerminal = options.unregisterTerminal ?? (() => Effect.void);
  const issueTerminalAgentMcpCredential =
    options.issueTerminalAgentMcpCredential ?? (() => Effect.succeed(null));
  const revokeTerminalAgentMcpCredential =
    options.revokeTerminalAgentMcpCredential ?? (() => Effect.void);
  const touchTerminalAgentMcpCredential =
    options.touchTerminalAgentMcpCredential ?? (() => Effect.void);
  const terminalAgentLauncherDirectory = path.join(logsDir, ".agent-launchers");
  const grokTerminalConfigPath = path.join(terminalAgentLauncherDirectory, "grok-config.toml");

  yield* fileSystem.makeDirectory(logsDir, { recursive: true }).pipe(Effect.orDie);

  const terminalAgentLaunchersReady =
    options.issueTerminalAgentMcpCredential !== undefined
      ? yield* prepareTerminalAgentLaunchers({
          fileSystem,
          path,
          platform,
          terminalAgentLauncherDirectory,
          grokTerminalConfigPath,
        })
      : false;

  const managerStateRef = yield* SynchronizedRef.make<TerminalManagerState>({
    sessions: new Map(),
    killFibers: new Map(),
  });
  const threadLocksRef = yield* SynchronizedRef.make(new Map<string, Semaphore.Semaphore>());
  const terminalEventListeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  /**
   * Metadata subscribers, addressable outside the TerminalEvent bus. Resize
   * has no wire event (older clients would fail to decode a new union
   * member), so geometry changes push refreshed summaries here directly.
   */
  const terminalMetadataListeners = new Set<
    (event: TerminalMetadataStreamEvent) => Effect.Effect<void>
  >();
  const terminalLayoutListeners = new Set<
    (event: TerminalLayoutStreamEvent) => Effect.Effect<void>
  >();
  const threadLayouts = new Map<string, TerminalThreadLayout>();

  /**
   * Explicitly closed sessions must stay closed: a viewer that still has the
   * pane mounted (or reconnects later) attaches with a cwd, and the attach
   * path would otherwise silently respawn the session — resurrecting a
   * terminal one machine just closed and permanently diverging the pane
   * layout between machines. An explicit open/restart clears the tombstone.
   */
  const closedSessionTombstones = new Set<string>();
  const workerScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));

  const publishEvent = (event: TerminalEvent) =>
    Effect.gen(function* () {
      for (const listener of terminalEventListeners) {
        yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
      }
    });

  const readManagerState = SynchronizedRef.get(managerStateRef);

  const modifyManagerState = <A>(
    f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
  ) => SynchronizedRef.modify(managerStateRef, f);

  const getThreadSemaphore = (threadId: string) =>
    SynchronizedRef.modifyEffect(threadLocksRef, (current) => {
      const existing: Option.Option<Semaphore.Semaphore> = Option.fromNullishOr(
        current.get(threadId),
      );
      return Option.match(existing, {
        onNone: () =>
          Semaphore.make(1).pipe(
            Effect.map((semaphore) => {
              const next = new Map(current);
              next.set(threadId, semaphore);
              return [semaphore, next] as const;
            }),
          ),
        onSome: (semaphore) => Effect.succeed([semaphore, current] as const),
      });
    });

  const withThreadLock = <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.flatMap(getThreadSemaphore(threadId), (semaphore) => semaphore.withPermit(effect));

  const getSession = Effect.fn("terminal.getSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<Option.Option<TerminalSessionState>> {
    return yield* Effect.map(readManagerState, (state) =>
      Option.fromNullishOr(state.sessions.get(toSessionKey(threadId, terminalId))),
    );
  });

  const requireSession = Effect.fn("terminal.requireSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<TerminalSessionState, TerminalSessionLookupError> {
    return yield* Effect.flatMap(getSession(threadId, terminalId), (session) =>
      Option.match(session, {
        onNone: () =>
          Effect.fail(
            new TerminalSessionLookupError({
              threadId,
              terminalId,
            }),
          ),
        onSome: Effect.succeed,
      }),
    );
  });

  const sessionsForThread = Effect.fn("terminal.sessionsForThread")(function* (threadId: string) {
    return yield* readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()].filter((session) => session.threadId === threadId),
      ),
    );
  });

  const persistence = yield* makeTerminalPersistence({
    fileSystem,
    path,
    logsDir,
    historyLineLimit,
    historyByteLimit,
    threadLayouts,
    terminalLayoutListeners,
    publishEvent,
    readManagerState,
  });

  const subprocessMonitor = makeSubprocessMonitor({
    fileSystem,
    path,
    platform,
    baseEnv,
    processRunner,
    options,
    readManagerState,
    modifyManagerState,
    getSession,
    publishEvent,
    readAgentCliResumeState: persistence.readAgentCliResumeState,
    persistAgentCliResumeState: persistence.persistAgentCliResumeState,
    clearSessionHistory: persistence.clearSessionHistory,
    registerTerminalProcesses,
    touchTerminalAgentMcpCredential,
  });

  const shellSpawner = makeShellSpawner({
    platform,
    baseEnv,
    ptyAdapter: options.ptyAdapter,
    resolveProviderEnvironment: options.resolveProviderEnvironment,
    terminalAgentLaunchersReady,
    terminalAgentLauncherDirectory,
    grokTerminalConfigPath,
    issueTerminalAgentMcpCredential,
    revokeTerminalAgentMcpCredential,
  });

  const lifecycle = makeProcessLifecycle({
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
    createAgentAwareSpawnEnv: shellSpawner.createAgentAwareSpawnEnv,
    trySpawn: shellSpawner.trySpawn,
    restoreAgentCliAfterStart: subprocessMonitor.restoreAgentCliAfterStart,
    pollSubprocessActivity: subprocessMonitor.pollSubprocessActivity,
    unregisterTerminal,
    revokeTerminalAgentMcpCredential,
  });

  yield* Effect.forever(
    subprocessMonitor.hasRunningSessions.pipe(
      Effect.flatMap((active) =>
        active
          ? subprocessMonitor
              .pollSubprocessActivity()
              .pipe(Effect.flatMap(() => Effect.sleep(subprocessPollIntervalMs)))
          : Effect.sleep(subprocessPollIntervalMs),
      ),
    ),
  ).pipe(Effect.forkIn(workerScope));

  yield* Effect.addFinalizer(() => lifecycle.shutdownSessions);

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
      const session: TerminalSessionState = {
        threadId: input.threadId,
        terminalId,
        cwd: input.cwd,
        worktreePath: input.worktreePath ?? null,
        status: "starting",
        pid: null,
        history,
        pendingHistoryControlSequence: "",
        pendingProcessEvents: [],
        pendingProcessEventIndex: 0,
        pendingProcessEventBytes: 0,
        processEventDrainRunning: false,
        exitCode: null,
        exitSignal: null,
        updatedAt: yield* nowIso,
        eventSequence: 0,
        cols,
        rows,
        process: null,
        unsubscribeData: null,
        unsubscribeExit: null,
        hasRunningSubprocess: false,
        working: false,
        workingLastBusyAtMs: null,
        workingSince: null,
        lastDataAtMs: null,
        geometryOwnerClientId: input.clientId ?? null,
        geometryOwnerActiveAtMs: input.clientId !== undefined ? yield* nowMillis : null,
        childCommandLabel: null,
        agentCliSessionId: null,
        agentMcpProviderSessionId: null,
        runtimeEnv: normalizedRuntimeEnv(input.env),
      };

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
      liveSession.history = "";
      liveSession.pendingHistoryControlSequence = "";
      liveSession.pendingProcessEvents = [];
      liveSession.pendingProcessEventIndex = 0;
      liveSession.pendingProcessEventBytes = 0;
      liveSession.processEventDrainRunning = false;
      yield* persistence.persistHistory(
        liveSession.threadId,
        liveSession.terminalId,
        liveSession.history,
      );
    } else if (liveSession.status === "exited" || liveSession.status === "error") {
      liveSession.runtimeEnv = nextRuntimeEnv;
      liveSession.worktreePath = nextWorktreePath;
      liveSession.history = "";
      liveSession.pendingHistoryControlSequence = "";
      liveSession.pendingProcessEvents = [];
      liveSession.pendingProcessEventIndex = 0;
      liveSession.pendingProcessEventBytes = 0;
      liveSession.processEventDrainRunning = false;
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

  const open: TerminalManager["Service"]["open"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.suspend(() => {
        // An explicit open is user intent to have the session; a prior
        // explicit close must not keep it dead.
        closedSessionTombstones.delete(toSessionKey(input.threadId, input.terminalId));
        return openLocked(input);
      }),
    );

  /**
   * Bring back every session that was still running when the server last
   * went down. Without this, panes stayed blank (and agent CLIs unresumed)
   * until a client happened to focus each one — and clients that never
   * focused a pane disagreed about which terminals existed at all.
   */
  const restorePersistedSessions = Effect.fn("terminal.restorePersistedSessions")(function* () {
    const names = yield* fileSystem
      .readDirectory(logsDir)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    const launchFiles = names.filter(isLaunchContextFileName);
    yield* Effect.forEach(
      launchFiles,
      (name) =>
        Effect.gen(function* () {
          const filePath = path.join(logsDir, name);
          const raw = yield* fileSystem
            .readFileString(filePath)
            .pipe(Effect.catch(() => Effect.succeed("")));
          const context = raw.length > 0 ? parseTerminalLaunchContext(raw) : null;
          if (context === null) {
            yield* fileSystem
              .remove(filePath, { force: true })
              .pipe(Effect.catch(() => Effect.void));
            return;
          }
          const existing = yield* getSession(context.threadId, context.terminalId);
          if (Option.isSome(existing)) {
            return;
          }
          yield* withThreadLock(
            context.threadId,
            Effect.gen(function* () {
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
            }),
          ).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                yield* Effect.logWarning("failed to restore persisted terminal session", {
                  threadId: context.threadId,
                  terminalId: context.terminalId,
                  cwd: context.cwd,
                  error,
                });
                // A vanished cwd will fail every boot; drop the marker so
                // the session stops resurrecting as an error.
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  (error as { _tag: string })._tag === "TerminalCwdNotFoundError"
                ) {
                  yield* fileSystem
                    .remove(filePath, { force: true })
                    .pipe(Effect.catch(() => Effect.void));
                }
              }),
            ),
          );
        }),
      { concurrency: 3, discard: true },
    );
  });

  yield* persistence.loadPersistedThreadLayouts();
  // Restore runs in the background, but session listings must not observe the
  // half-restored world: clients reconcile their pane layout against the
  // metadata list and would read a not-yet-restored terminal as "closed on
  // another machine" and drop its pane.
  const persistedSessionsRestored = yield* Deferred.make<void>();
  yield* restorePersistedSessions().pipe(
    Effect.andThen(persistence.reconcilePersistedThreadLayouts()),
    Effect.ensuring(Deferred.succeed(persistedSessionsRestored, undefined)),
    Effect.forkIn(workerScope),
  );
  const awaitPersistedSessionsRestored = Deferred.await(persistedSessionsRestored).pipe(
    // A hung restore (stuck PTY spawn) must not starve clients of terminal
    // metadata forever; after the cap the listing is served as-is.
    Effect.timeoutOption("15 seconds"),
    Effect.asVoid,
  );

  const openOrAttachForStream = (input: TerminalAttachInput) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const terminalId = input.terminalId;
        const existing = yield* getSession(input.threadId, terminalId);

        if (Option.isNone(existing)) {
          // Attaching is viewing, not creating: a pane that outlived an
          // explicit close on another machine must not resurrect the session.
          if (!input.cwd || closedSessionTombstones.has(toSessionKey(input.threadId, terminalId))) {
            return yield* new TerminalSessionLookupError({
              threadId: input.threadId,
              terminalId,
            });
          }

          return yield* openLocked({
            ...input,
            terminalId,
            cwd: input.cwd,
          });
        }

        const session = existing.value;

        if (!session.process && input.cwd && input.restartIfNotRunning === true) {
          return yield* openLocked({
            ...input,
            terminalId,
            cwd: input.cwd,
          });
        }

        // Attach streams output to another viewer. Do not let that viewer's
        // grid (a phone, a narrow pane) resize the shared PTY — desktop
        // geometry stays authoritative until something calls resize().
        return yield* snapshot(session);
      }),
    );

  const readAllTerminalMetadata = () =>
    readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()]
          .map(summary)
          .sort(
            (left, right) =>
              right.updatedAt.localeCompare(left.updatedAt) ||
              left.threadId.localeCompare(right.threadId) ||
              left.terminalId.localeCompare(right.terminalId),
          ),
      ),
    );

  const readTerminalMetadata = (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) =>
    getSession(input.threadId, input.terminalId).pipe(
      Effect.map((session) => (Option.isSome(session) ? summary(session.value) : null)),
    );

  const subscribe: TerminalManager["Service"]["subscribe"] = (listener) =>
    Effect.sync(() => {
      terminalEventListeners.add(listener);
      return () => {
        terminalEventListeners.delete(listener);
      };
    });

  const attachStream: TerminalManager["Service"]["attachStream"] = (input, listener) => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;

      unsubscribe = yield* subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }

        if (!deliverLive) {
          bufferedEvents.push(event);
          return Effect.void;
        }

        const attachEvent = terminalEventToAttachEvent(event);
        return attachEvent ? listener(attachEvent) : Effect.void;
      });

      const initialSnapshot = yield* openOrAttachForStream(input);

      yield* listener({
        type: "snapshot",
        snapshot: initialSnapshot,
      });

      for (const event of bufferedEvents) {
        if (isDuplicateAttachSnapshotEvent(event, initialSnapshot)) {
          continue;
        }

        const attachEvent = terminalEventToAttachEvent(event);
        if (attachEvent) {
          yield* listener(attachEvent);
        }
      }

      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const metadataEventFromTerminalEvent = (
    event: TerminalEvent,
  ): Effect.Effect<TerminalMetadataStreamEvent | null> => {
    if (!shouldPublishTerminalMetadataEvent(event)) {
      return Effect.succeed(null);
    }

    if (event.type === "closed") {
      return Effect.succeed({
        type: "remove" as const,
        threadId: event.threadId,
        terminalId: event.terminalId,
      });
    }

    return readTerminalMetadata({
      threadId: event.threadId,
      terminalId: event.terminalId,
    }).pipe(
      Effect.map((terminal) =>
        terminal
          ? {
              type: "upsert" as const,
              terminal,
            }
          : null,
      ),
    );
  };

  const offerMetadataEvent = (
    listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    event: TerminalEvent,
  ) =>
    metadataEventFromTerminalEvent(event).pipe(
      Effect.flatMap((metadataEvent) => (metadataEvent ? listener(metadataEvent) : Effect.void)),
    );

  const subscribeMetadata: TerminalManager["Service"]["subscribeMetadata"] = (listener) => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;

      const unsubscribeEvents = yield* subscribe((event) => {
        if (!deliverLive) {
          bufferedEvents.push(event);
          return Effect.void;
        }

        return offerMetadataEvent(listener, event);
      });
      // Direct-notify channel for changes without a wire event (resize).
      const directListener = (event: TerminalMetadataStreamEvent) =>
        deliverLive ? listener(event) : Effect.void;
      terminalMetadataListeners.add(directListener);
      unsubscribe = () => {
        unsubscribeEvents();
        terminalMetadataListeners.delete(directListener);
      };

      yield* awaitPersistedSessionsRestored;
      const terminals = yield* readAllTerminalMetadata();
      yield* listener({
        type: "snapshot",
        terminals,
      });

      for (const event of bufferedEvents) {
        yield* offerMetadataEvent(listener, event);
      }

      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const getLayout: TerminalManager["Service"]["getLayout"] = Effect.fn("terminal.getLayout")(
    (input) => Effect.succeed({ layout: threadLayouts.get(input.threadId) ?? null }),
  );

  const setLayout: TerminalManager["Service"]["setLayout"] = (input) =>
    // The boot repair owns persisted documents until all restartable
    // sessions have been restored. Wait before taking the per-thread lock,
    // since restore itself needs that lock to recreate each session.
    awaitPersistedSessionsRestored.pipe(
      Effect.andThen(
        withThreadLock(
          input.threadId,
          Effect.gen(function* () {
            // A delayed focused client must not put an explicitly closed pane
            // back into the durable document. Explicit open clears the tombstone.
            const terminalIds = terminalIdsInThreadLayout(input.groups).filter(
              (terminalId) =>
                !closedSessionTombstones.has(toSessionKey(input.threadId, terminalId)),
            );
            const groups = reconcileTerminalThreadLayoutGroups(input.groups, terminalIds);
            return yield* persistence.persistThreadLayoutGroups(input.threadId, groups, true, true);
          }),
        ),
      ),
    );

  const subscribeLayouts: TerminalManager["Service"]["subscribeLayouts"] = (listener) => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const buffered: TerminalLayoutStreamEvent[] = [];
      let deliverLive = false;
      const bufferingListener = (event: TerminalLayoutStreamEvent) => {
        if (!deliverLive) {
          buffered.push(event);
          return Effect.void;
        }
        return listener(event);
      };
      terminalLayoutListeners.add(bufferingListener);
      unsubscribe = () => {
        terminalLayoutListeners.delete(bufferingListener);
      };

      yield* listener({
        type: "snapshot",
        layouts: [...threadLayouts.values()],
      });
      for (const event of buffered) {
        yield* listener(event);
      }
      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const list: TerminalManager["Service"]["list"] = Effect.fn("terminal.list")(function* (input) {
    yield* awaitPersistedSessionsRestored;
    const terminals = yield* readAllTerminalMetadata();
    if (input.threadId === undefined) {
      return terminals;
    }
    return terminals.filter((terminal) => terminal.threadId === input.threadId);
  });

  const read: TerminalManager["Service"]["read"] = Effect.fn("terminal.read")(function* (input) {
    const session = yield* requireSession(input.threadId, input.terminalId);
    return yield* snapshot(session);
  });

  const write: TerminalManager["Service"]["write"] = Effect.fn("terminal.write")(function* (input) {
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
      const upsert: TerminalMetadataStreamEvent = {
        type: "upsert",
        terminal: summary(session),
      };
      for (const listener of terminalMetadataListeners) {
        yield* listener(upsert).pipe(Effect.ignoreCause({ log: true }));
      }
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
      const upsert: TerminalMetadataStreamEvent = {
        type: "upsert",
        terminal: summary(session.value),
      };
      for (const listener of terminalMetadataListeners) {
        yield* listener(upsert).pipe(Effect.ignoreCause({ log: true }));
      }
    }
  });

  const resize: TerminalManager["Service"]["resize"] = (input) =>
    withThreadLock(input.threadId, resizeLocked(input));

  const clear: TerminalManager["Service"]["clear"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const terminalId = input.terminalId;
        const session = yield* requireSession(input.threadId, terminalId);
        yield* persistence.clearSessionHistory(session);
      }),
    );

  const restart: TerminalManager["Service"]["restart"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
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
          session = {
            threadId: input.threadId,
            terminalId,
            cwd: input.cwd,
            worktreePath: input.worktreePath ?? null,
            status: "starting",
            pid: null,
            history: "",
            pendingHistoryControlSequence: "",
            pendingProcessEvents: [],
            pendingProcessEventIndex: 0,
            pendingProcessEventBytes: 0,
            processEventDrainRunning: false,
            exitCode: null,
            exitSignal: null,
            updatedAt: yield* nowIso,
            eventSequence: 0,
            cols,
            rows,
            process: null,
            unsubscribeData: null,
            unsubscribeExit: null,
            hasRunningSubprocess: false,
            working: false,
            workingLastBusyAtMs: null,
            workingSince: null,
            lastDataAtMs: null,
            geometryOwnerClientId: null,
            geometryOwnerActiveAtMs: null,
            childCommandLabel: null,
            agentCliSessionId: null,
            agentMcpProviderSessionId: null,
            runtimeEnv: normalizedRuntimeEnv(input.env),
          };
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

        session.history = "";
        session.pendingHistoryControlSequence = "";
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.pendingProcessEventBytes = 0;
        session.processEventDrainRunning = false;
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
      }),
    );

  const close: TerminalManager["Service"]["close"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        if (input.terminalId) {
          yield* lifecycle.closeSession(
            input.threadId,
            input.terminalId,
            input.deleteHistory === true,
          );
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
        }
      }),
    );

  return TerminalManager.of({
    open,
    attachStream,
    list,
    read,
    write,
    resize,
    clear,
    restart,
    close,
    subscribe,
    subscribeMetadata,
    getLayout,
    setLayout,
    subscribeLayouts,
  });
});

export const layer = Layer.effect(TerminalManager, make()).pipe(Layer.provide(ProcessRunner.layer));
