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
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PtyAdapter from "./PtyAdapter.ts";
import { makeTerminalPersistence } from "./manager/historyPersistence.ts";
import { makeProcessLifecycle } from "./manager/processLifecycle.ts";
import { makeTerminalSessionOperations } from "./manager/sessionOperations.ts";
import {
  DEFAULT_HISTORY_BYTE_LIMIT,
  DEFAULT_HISTORY_LINE_LIMIT,
  DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS,
  DEFAULT_PENDING_PROCESS_EVENT_BYTE_LIMIT,
  DEFAULT_PROCESS_KILL_GRACE_MS,
  DEFAULT_SUBPROCESS_POLL_INTERVAL_MS,
  MIN_PTY_RESIZE_COLS,
  MIN_PTY_RESIZE_ROWS,
  TERMINAL_GEOMETRY_OWNER_STALE_MS,
  TERMINAL_HISTORY_TRUNCATION_MARKER,
  TERMINAL_LIVE_TRUNCATION_MARKER,
  geometryOwnerAllowsResize,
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
  prepareTerminalAgentLaunchers,
} from "./manager/shellSpawnEnv.ts";
import { makeTerminalStreamSubscriptions } from "./manager/streamSubscriptions.ts";
import {
  inspectPosixSubprocessFromRows,
  makeSubprocessMonitor,
  parsePosixProcessSnapshot,
  type PosixProcessRow,
} from "./manager/subprocessMonitor.ts";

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

  const publishEvent = Effect.fn("terminal.publishEvent")(function* (event: TerminalEvent) {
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

  const sessionOperations = makeTerminalSessionOperations({
    fileSystem,
    path,
    logsDir,
    persistence,
    lifecycle,
    closedSessionTombstones,
    terminalMetadataListeners,
    modifyManagerState,
    withThreadLock,
    getSession,
    requireSession,
    sessionsForThread,
  });

  yield* persistence.loadPersistedThreadLayouts();
  // Restore runs in the background, but session listings must not observe the
  // half-restored world: clients reconcile their pane layout against the
  // metadata list and would read a not-yet-restored terminal as "closed on
  // another machine" and drop its pane.
  const persistedSessionsRestored = yield* Deferred.make<void>();
  yield* sessionOperations
    .restorePersistedSessions()
    .pipe(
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

  const subscriptions = makeTerminalStreamSubscriptions({
    readManagerState,
    getSession,
    withThreadLock,
    openLocked: sessionOperations.openLocked,
    awaitPersistedSessionsRestored,
    persistence,
    closedSessionTombstones,
    threadLayouts,
    terminalEventListeners,
    terminalMetadataListeners,
    terminalLayoutListeners,
  });

  return TerminalManager.of({
    open: sessionOperations.open,
    attachStream: subscriptions.attachStream,
    list: subscriptions.list,
    read: sessionOperations.read,
    write: sessionOperations.write,
    resize: sessionOperations.resize,
    clear: sessionOperations.clear,
    restart: sessionOperations.restart,
    close: sessionOperations.close,
    subscribe: subscriptions.subscribe,
    subscribeMetadata: subscriptions.subscribeMetadata,
    getLayout: subscriptions.getLayout,
    setLayout: subscriptions.setLayout,
    subscribeLayouts: subscriptions.subscribeLayouts,
  });
});

export const layer = Layer.effect(TerminalManager, make()).pipe(Layer.provide(ProcessRunner.layer));
