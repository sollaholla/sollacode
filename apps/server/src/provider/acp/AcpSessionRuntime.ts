import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import {
  collectSessionConfigOptionValues,
  extractModelConfigId,
  findSessionConfigOption,
  mergeToolCallState,
  parseSessionModeState,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
  waitForSessionLoadReplayIdle,
  type SessionLoadGate,
  type AcpParsedSessionEvent,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "./AcpRuntimeModel.ts";
import { SOLLA_THREAD_ENV } from "../sollaThreadTag.ts";

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
}

export type AcpSessionRuntimeEvent = AcpParsedSessionEvent | AcpSessionEventStreamBarrier;

const defaultSessionLoadTimeout = Duration.seconds(90);
const defaultSessionLoadReplayIdleGap = Duration.seconds(2);

interface ProcessTableEntry {
  readonly pid: number;
  readonly parentPid: number;
  readonly processGroupId: number;
}

/**
 * Finds process groups descended from the ACP host but detached from its own
 * group. Grok deliberately starts tool shells in separate groups; killing
 * only the `grok agent stdio` group otherwise leaves those tools orphaned.
 */
export function descendantProcessGroupsFromPs(
  rootPid: number,
  protectedPid: number,
  psOutput: string,
): ReadonlyArray<number> {
  const entries = psOutput
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number))
    .flatMap(([pid, parentPid, processGroupId]) =>
      Number.isSafeInteger(pid) &&
      Number.isSafeInteger(parentPid) &&
      Number.isSafeInteger(processGroupId)
        ? [{ pid: pid!, parentPid: parentPid!, processGroupId: processGroupId! }]
        : [],
    ) satisfies ReadonlyArray<ProcessTableEntry>;
  const descendantPids = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      if (!descendantPids.has(entry.parentPid) || descendantPids.has(entry.pid)) continue;
      descendantPids.add(entry.pid);
      changed = true;
    }
  }
  const protectedGroupId = entries.find((entry) => entry.pid === protectedPid)?.processGroupId;
  return Array.from(
    new Set(
      entries
        .filter((entry) => entry.pid !== rootPid && descendantPids.has(entry.pid))
        .map((entry) => entry.processGroupId)
        .filter(
          (processGroupId) =>
            processGroupId > 0 && processGroupId !== rootPid && processGroupId !== protectedGroupId,
        ),
    ),
  );
}

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly forceKillAfter?: Duration.Input;
}

export interface AcpSessionRuntimeOptions {
  readonly spawn: AcpSpawnInput;
  /**
   * The chat this process works for. Set as `SOLLA_THREAD_ID` on top of the
   * spawn environment, so servers the agent starts can be traced back to it.
   */
  readonly sollaThreadId?: string;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly forkSessionId?: string;
  readonly sessionLoadTimeout?: Duration.Input;
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly authMethodId: string;
  /**
   * Picks the method to authenticate with from the agent's `initialize`
   * answer, falling back to `authMethodId`. An agent that does not recognise
   * the id it is sent may fall back to its own default, interactive one.
   */
  readonly resolveAuthMethodId?: (initializeResult: EffectAcpSchema.InitializeResponse) => string;
  readonly authenticateMeta?: Record<string, unknown>;
  /**
   * Caps `authenticate`. An agent with no usable sign-in can wait there for a
   * person to finish a login, which nobody is watching from a background start.
   */
  readonly authenticateTimeout?: Duration.Input;
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly filterMcpServers?: (
    servers: ReadonlyArray<EffectAcpSchema.McpServer>,
    agentCapabilities: EffectAcpSchema.AgentCapabilities | undefined,
  ) => ReadonlyArray<EffectAcpSchema.McpServer>;
  /**
   * When false, `start()` only initializes and authenticates. Provider health
   * probes use this so Grok's `session/new` cannot hang on the user's MCP
   * servers (npx-backed plugins) and fail the whole CLI as "timed out".
   */
  readonly createSession?: boolean;
  /**
   * Caps `session/new` / `session/fork`. Grok waits for the user's configured
   * MCP servers there (npx plugins included); without a bound, a hung plugin
   * leaves the GUI thread stuck while `grok` in a TTY still comes up.
   */
  readonly sessionCreateTimeout?: Duration.Input;
  /**
   * Extra `session/cancel` notifications after the first. Grok's TUI often
   * needs a second confirm (Enter / Esc while already cancelling) before the
   * turn actually stops; ACP clients can emulate that by repeating cancel.
   */
  readonly extraCancelNotifications?: number;
  /** Delay before each extra cancel so the provider can enter its cancelling state. */
  readonly extraCancelNotificationDelay?: Duration.Input;
  readonly cancelNotificationMeta?: Record<string, unknown>;
  /**
   * When true, `prompt` sends each `session/prompt` immediately instead of
   * serializing them behind the in-flight one. Grok queues concurrent prompts
   * natively (`_x.ai/queue/changed`) and runs them at the next turn boundary;
   * holding them client-side left mid-turn user messages invisible to the
   * agent for the whole turn, marked delivered but never sent.
   */
  readonly concurrentPrompts?: boolean;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
}

export interface AcpSessionPromptOptions {
  /** Runs after the matching native prompt request enters the ACP outgoing queue. */
  readonly onNativeDispatch?: Effect.Effect<void>;
}

interface PendingNativePromptDispatch {
  readonly onNativeDispatch: Effect.Effect<void>;
}

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
}

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly authenticateResult?: EffectAcpSchema.AuthenticateResponse;
  readonly sessionSetupResult:
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse;
  readonly modelConfigId: string | undefined;
}

export class AcpSessionRuntime extends Context.Service<
  AcpSessionRuntime,
  {
    /**
     * Registers a handler for `session/request_permission`.
     * @see https://agentclientprotocol.com/protocol/schema#session/request_permission
     */
    readonly handleRequestPermission: EffectAcpClient.AcpClient["Service"]["handleRequestPermission"];
    /**
     * Registers a handler for `session/elicitation`.
     * @see https://agentclientprotocol.com/protocol/schema#session/elicitation
     */
    readonly handleElicitation: EffectAcpClient.AcpClient["Service"]["handleElicitation"];
    /**
     * Registers a handler for `fs/read_text_file`.
     * @see https://agentclientprotocol.com/protocol/schema#fs/read_text_file
     */
    readonly handleReadTextFile: EffectAcpClient.AcpClient["Service"]["handleReadTextFile"];
    /**
     * Registers a handler for `fs/write_text_file`.
     * @see https://agentclientprotocol.com/protocol/schema#fs/write_text_file
     */
    readonly handleWriteTextFile: EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"];
    /**
     * Registers a handler for `terminal/create`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/create
     */
    readonly handleCreateTerminal: EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"];
    /**
     * Registers a handler for `terminal/output`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/output
     */
    readonly handleTerminalOutput: EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"];
    /**
     * Registers a handler for `terminal/wait_for_exit`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/wait_for_exit
     */
    readonly handleTerminalWaitForExit: EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"];
    /**
     * Registers a handler for `terminal/kill`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/kill
     */
    readonly handleTerminalKill: EffectAcpClient.AcpClient["Service"]["handleTerminalKill"];
    /**
     * Registers a handler for `terminal/release`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/release
     */
    readonly handleTerminalRelease: EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"];
    /**
     * Registers a handler for `session/update`.
     * @see https://agentclientprotocol.com/protocol/schema#session/update
     */
    readonly handleSessionUpdate: EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"];
    /**
     * Registers a handler for `session/elicitation/complete`.
     * @see https://agentclientprotocol.com/protocol/schema#session/elicitation/complete
     */
    readonly handleElicitationComplete: EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"];
    /**
     * Registers a fallback extension request handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleUnknownExtRequest: EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"];
    /**
     * Registers a fallback extension notification handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleUnknownExtNotification: EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"];
    /**
     * Registers a typed extension request handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleExtRequest: EffectAcpClient.AcpClient["Service"]["handleExtRequest"];
    /**
     * Registers a typed extension notification handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleExtNotification: EffectAcpClient.AcpClient["Service"]["handleExtNotification"];
    /**
     * Initializes the ACP connection, authenticates, and loads, resumes, or creates the session.
     * Concurrent calls share the same in-flight startup and a failed startup may be retried.
     */
    readonly start: () => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    /** Stream of parsed ACP session events emitted after startup. */
    readonly getEvents: () => Stream.Stream<AcpSessionRuntimeEvent, never>;
    /** Waits until the current event consumer has processed every queued event. */
    readonly drainEvents: Effect.Effect<void>;
    /** Latest mode state observed from session setup and `session/update` notifications. */
    readonly getModeState: Effect.Effect<AcpSessionModeState | undefined>;
    /** Latest configuration options observed from session setup and configuration writes. */
    readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
    /**
     * Sends a prompt turn to the active session.
     * @see https://agentclientprotocol.com/protocol/schema#session/prompt
     */
    readonly prompt: (
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
      options?: AcpSessionPromptOptions,
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    /**
     * Sends a real ACP `session/cancel` notification for the active session.
     * @see https://agentclientprotocol.com/protocol/schema#session/cancel
     */
    readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
    /** Terminates the ACP child process, escalating to SIGKILL after the configured bound. */
    readonly shutdown: Effect.Effect<void>;
    /** Closes a supported ACP session, cancelling all work owned by that session. */
    readonly closeSession: Effect.Effect<void, EffectAcpErrors.AcpError>;
    /**
     * Selects the active mode through the negotiated `mode` configuration option.
     * This is a no-op when the requested mode is already active.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setMode: (
      modeId: string,
    ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
    /**
     * Updates a session configuration option and the runtime configuration snapshot.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setConfigOption: (
      configId: string,
      value: string | boolean,
    ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
    /**
     * Selects the base model through the negotiated model configuration option.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    /**
     * Selects the active model through the unstable ACP `session/set_model` capability.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_model
     */
    readonly setSessionModel: (
      modelId: string,
      meta?: Record<string, unknown>,
    ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
    /**
     * Sends a generic ACP extension request and records it through the request logger.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly request: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
    /**
     * Sends a generic ACP extension notification.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly notify: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  }
>()("t3/provider/acp/AcpSessionRuntime") {}

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
}

interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

export const make = (
  options: AcpSessionRuntimeOptions,
): Effect.Effect<
  AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeScope = yield* Scope.Scope;
    const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
    const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
    const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallState>());
    const assistantItemRuntimeId = yield* crypto.randomUUIDv4.pipe(
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed to generate an ACP assistant item runtime identifier.",
            cause,
          }),
      ),
    );
    const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({ nextSegmentIndex: 0 });
    const configOptionsRef = yield* Ref.make(sessionConfigOptionsFromSetup(undefined));
    const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
    const promptSerializationSemaphore = yield* Semaphore.make(1);
    const activePromptFibersRef = yield* Ref.make<
      ReadonlyArray<Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>>
    >([]);
    const pendingNativePromptDispatchesRef = yield* Ref.make<
      ReadonlyMap<string, PendingNativePromptDispatch>
    >(new Map());
    const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());

    const logRequest = (event: AcpSessionRequestLogEvent) =>
      options.requestLogger ? options.requestLogger(event) : Effect.void;

    const withOptionalRpcTimeout = <A>(
      method: string,
      timeout: Duration.Input | undefined,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> => {
      if (timeout === undefined) {
        return effect;
      }
      return effect.pipe(
        Effect.timeoutOption(Duration.fromInputUnsafe(timeout)),
        Effect.flatMap((result) =>
          Option.match(result, {
            onNone: () =>
              Effect.fail(
                new EffectAcpErrors.AcpTransportError({
                  operation: "call-rpc",
                  method,
                  detail: `${method} timed out waiting for RPC response`,
                  cause: undefined,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
    };

    const runLoggedRequest = <A>(
      method: string,
      payload: unknown,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      logRequest({ method, payload, status: "started" }).pipe(
        Effect.flatMap(() =>
          effect.pipe(
            Effect.tap((result) =>
              logRequest({
                method,
                payload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method,
                payload,
                status: "failed",
                cause,
              }),
            ),
          ),
        ),
      );

    // Start from a scrubbed server environment so internal host tokens and
    // loader flags never leak into coding-agent subprocesses, then overlay the
    // caller's session env and thread attribution tag.
    const spawnEnv: NodeJS.ProcessEnv = {
      ...scrubServerProcessEnv(process.env),
      ...options.spawn.env,
      ...(options.sollaThreadId ? { [SOLLA_THREAD_ENV]: options.sollaThreadId } : {}),
    };
    const spawnCommand = yield* resolveSpawnCommand(options.spawn.command, options.spawn.args, {
      env: spawnEnv,
      extendEnv: false,
    });
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
          env: spawnEnv,
          extendEnv: false,
          ...(options.spawn.forceKillAfter !== undefined
            ? { forceKillAfter: options.spawn.forceKillAfter }
            : {}),
          shell: spawnCommand.shell,
        }),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpSpawnError({
              command: options.spawn.command,
              cause,
            }),
        ),
      );

    const hostPlatform = yield* HostProcessPlatform;
    const discoveredDescendantProcessGroups =
      hostPlatform === "win32"
        ? Effect.succeed<ReadonlyArray<number>>([])
        : spawner
            .string(
              ChildProcess.make("ps", ["-axo", "pid=,ppid=,pgid="], {
                stdout: "pipe",
                stderr: "ignore",
              }),
            )
            .pipe(
              Effect.map((output) =>
                descendantProcessGroupsFromPs(Number(child.pid), globalThis.process.pid, output),
              ),
              Effect.timeout("500 millis"),
              // Process enumeration is defense in depth. The normal process
              // group teardown still runs if `ps` is unavailable or wedged.
              Effect.orElseSucceed(() => []),
            );
    const knownDetachedProcessGroupsRef = yield* Ref.make<ReadonlyArray<number>>([]);
    const captureDescendantProcessGroups = discoveredDescendantProcessGroups.pipe(
      Effect.flatMap((discovered) =>
        Ref.update(knownDetachedProcessGroupsRef, (known) =>
          Array.from(new Set([...known, ...discovered])),
        ),
      ),
    );
    const signalProcessGroups = (processGroupIds: ReadonlyArray<number>, signal: NodeJS.Signals) =>
      Effect.forEach(
        processGroupIds,
        (processGroupId) =>
          Effect.try(() => globalThis.process.kill(-processGroupId, signal)).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
    const shutdown = Effect.gen(function* () {
      // Capture once more, but retain snapshots taken before cancel/close: a
      // provider can exit during the cooperative request and reparent its tool
      // shells, at which point a fresh descendant walk can no longer see them.
      yield* captureDescendantProcessGroups;
      const detachedGroups = yield* Ref.get(knownDetachedProcessGroupsRef);
      yield* signalProcessGroups(detachedGroups, "SIGTERM");
      if (detachedGroups.length > 0) {
        // Escalate while the captured PGIDs are still fresh. Waiting through
        // the host's multi-second force-kill bound first creates an avoidable
        // window in which the OS could recycle a departed numeric PGID for an
        // unrelated process group.
        yield* Effect.sleep("100 millis");
        yield* signalProcessGroups(detachedGroups, "SIGKILL");
      }
      yield* child
        .kill({
          forceKillAfter: options.spawn.forceKillAfter ?? "2 seconds",
        })
        .pipe(Effect.ignore);
    });

    const resolveNativePromptDispatch = Effect.fn("AcpSessionRuntime.resolveNativePromptDispatch")(
      function* (event: EffectAcpProtocol.AcpRequestEnqueuedEvent) {
        if (
          event.method !== "session/prompt" ||
          !Predicate.hasProperty(event.payload, "messageId") ||
          !Predicate.isString(event.payload.messageId)
        ) {
          return;
        }
        const messageId = event.payload.messageId;
        const onNativeDispatch = yield* Ref.modify(pendingNativePromptDispatchesRef, (pending) => {
          const registration = pending.get(messageId);
          if (!registration) {
            return [Effect.void, pending] as const;
          }
          const next = new Map(pending);
          next.delete(messageId);
          return [registration.onNativeDispatch, next] as const;
        });
        yield* onNativeDispatch;
      },
    );

    const unregisterNativePromptDispatch = (
      messageId: string,
      registration: PendingNativePromptDispatch,
    ) =>
      Ref.update(pendingNativePromptDispatchesRef, (pending) => {
        if (pending.get(messageId) !== registration) {
          return pending;
        }
        const next = new Map(pending);
        next.delete(messageId);
        return next;
      });

    const acpContext = yield* Layer.build(
      EffectAcpClient.layerChildProcess(child, {
        ...(options.protocolLogging?.logIncoming !== undefined
          ? { logIncoming: options.protocolLogging.logIncoming }
          : {}),
        ...(options.protocolLogging?.logOutgoing !== undefined
          ? { logOutgoing: options.protocolLogging.logOutgoing }
          : {}),
        ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
        onRequestEnqueued: resolveNativePromptDispatch,
      }),
    ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

    const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

    yield* acp.handleSessionUpdate((notification) =>
      Effect.gen(function* () {
        const gate = yield* Ref.get(sessionLoadGateRef);
        if (Option.isSome(gate) && gate.value.active) {
          const lastActivityAtMillis = yield* Clock.currentTimeMillis;
          yield* Ref.set(
            sessionLoadGateRef,
            Option.some({
              ...gate.value,
              lastActivityAtMillis,
            }),
          );
          return;
        }
        if (sessionUpdateIsReplay(notification)) {
          return;
        }
        const startState = yield* Ref.get(startStateRef);
        // One runtime projects one root ACP session. Child-session updates need
        // explicit lineage routing and must never be flattened into this stream.
        if (
          startState._tag !== "Started" ||
          notification.sessionId !== startState.result.sessionId
        ) {
          return;
        }
        yield* handleSessionUpdate({
          queue: eventQueue,
          modeStateRef,
          toolCallsRef,
          assistantSegmentRef,
          assistantItemRuntimeId,
          params: notification,
        });
      }),
    );
    const initializeClientCapabilities = {
      fs: {
        readTextFile: false,
        writeTextFile: false,
        ...options.clientCapabilities?.fs,
      },
      terminal: options.clientCapabilities?.terminal ?? false,
      ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
      ...(options.clientCapabilities?.elicitation
        ? { elicitation: options.clientCapabilities.elicitation }
        : {}),
      ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
    } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

    const getStartedState = Effect.gen(function* () {
      const state = yield* Ref.get(startStateRef);
      if (state._tag === "Started") {
        return state.result;
      }
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP session runtime has not been started",
        cause: "ACP session runtime has not been started",
      });
    });

    const validateConfigOptionValue = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const configOption = findSessionConfigOption(yield* Ref.get(configOptionsRef), configId);
        if (!configOption) {
          return;
        }
        if (configOption.type === "boolean") {
          if (typeof value === "boolean") {
            return;
          }
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
            data: {
              configId: configOption.id,
              expectedType: "boolean",
              receivedValue: value,
            },
          });
        }
        if (typeof value !== "string") {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
            data: {
              configId: configOption.id,
              expectedType: "string",
              receivedValue: value,
            },
          });
        }
        const allowedValues = collectSessionConfigOptionValues(configOption);
        if (allowedValues.includes(value)) {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
          data: {
            configId: configOption.id,
            allowedValues,
            receivedValue: value,
          },
        });
      });

    const updateConfigOptions = (
      response:
        | EffectAcpSchema.SetSessionConfigOptionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ): Effect.Effect<void> => Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(response));

    const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
      Ref.update(modeStateRef, (current) =>
        current ? { ...current, currentModeId: modeId } : current,
      );

    const setConfigOption = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
      validateConfigOptionValue(configId, value).pipe(
        Effect.flatMap(() => getStartedState),
        Effect.flatMap((started) =>
          Ref.get(configOptionsRef).pipe(
            Effect.flatMap((configOptions) => {
              const existing = findSessionConfigOption(configOptions, configId);
              if (existing && configOptionCurrentValueMatches(existing, value)) {
                return Effect.succeed({
                  configOptions,
                } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
              }
              const requestPayload =
                typeof value === "boolean"
                  ? ({
                      sessionId: started.sessionId,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: started.sessionId,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              return runLoggedRequest(
                "session/set_config_option",
                requestPayload,
                acp.agent.setSessionConfigOption(requestPayload),
              ).pipe(Effect.tap((response) => updateConfigOptions(response)));
            }),
          ),
        ),
      );

    const startOnce = Effect.gen(function* () {
      const initializePayload = {
        protocolVersion: 1,
        clientCapabilities: initializeClientCapabilities,
        clientInfo: options.clientInfo,
      } satisfies EffectAcpSchema.InitializeRequest;

      const initializeResult = yield* runLoggedRequest(
        "initialize",
        initializePayload,
        acp.agent.initialize(initializePayload),
      );

      const authenticatePayload = {
        methodId: options.resolveAuthMethodId?.(initializeResult) ?? options.authMethodId,
        ...(options.authenticateMeta ? { _meta: options.authenticateMeta } : {}),
      } satisfies EffectAcpSchema.AuthenticateRequest;

      const authenticateResult = yield* runLoggedRequest(
        "authenticate",
        authenticatePayload,
        withOptionalRpcTimeout(
          "authenticate",
          options.authenticateTimeout,
          acp.agent.authenticate(authenticatePayload),
        ),
      );

      if (options.createSession === false) {
        return {
          sessionId: "",
          initializeResult,
          authenticateResult,
          sessionSetupResult: { sessionId: "" },
          modelConfigId: undefined,
        } satisfies AcpSessionRuntimeStartResult;
      }

      const mcpServers = yield* resolveSessionMcpServers({
        servers: options.mcpServers ?? [],
        agentCapabilities: initializeResult.agentCapabilities,
        filterMcpServers: options.filterMcpServers,
      });

      let sessionId: string;
      let sessionSetupResult:
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse
        | EffectAcpSchema.ForkSessionResponse;
      if (options.forkSessionId) {
        const forkPayload = {
          sessionId: options.forkSessionId,
          cwd: options.cwd,
          mcpServers,
        } satisfies EffectAcpSchema.ForkSessionRequest;
        const forked = yield* runLoggedRequest(
          "session/fork",
          forkPayload,
          withOptionalRpcTimeout(
            "session/fork",
            options.sessionCreateTimeout,
            acp.agent.forkSession(forkPayload),
          ),
        );
        sessionId = forked.sessionId;
        sessionSetupResult = forked;
      } else if (options.resumeSessionId) {
        const loadPayload = {
          sessionId: options.resumeSessionId,
          cwd: options.cwd,
          mcpServers,
        } satisfies EffectAcpSchema.LoadSessionRequest;
        const sessionLoadTimeout = Duration.fromInputUnsafe(
          options.sessionLoadTimeout ?? defaultSessionLoadTimeout,
        );
        const sessionLoadReplayIdleGap = Duration.fromInputUnsafe(
          options.sessionLoadReplayIdleGap ?? defaultSessionLoadReplayIdleGap,
        );

        yield* Ref.set(
          sessionLoadGateRef,
          Option.some({
            active: true,
            lastActivityAtMillis: undefined,
            idleGap: sessionLoadReplayIdleGap,
            initializeResult,
          }),
        );

        sessionId = options.resumeSessionId;
        sessionSetupResult = yield* Effect.gen(function* () {
          yield* logRequest({
            method: "session/load",
            payload: loadPayload,
            status: "started",
          });

          const idleFiber = yield* waitForSessionLoadReplayIdle({
            gateRef: sessionLoadGateRef,
          }).pipe(Effect.forkIn(runtimeScope));
          const loaded = yield* Effect.raceFirst(
            acp.agent.loadSession(loadPayload),
            Fiber.join(idleFiber),
          ).pipe(
            Effect.ensuring(Fiber.interrupt(idleFiber).pipe(Effect.ignore)),
            Effect.timeoutOption(sessionLoadTimeout),
            Effect.flatMap((result) =>
              Option.match(result, {
                onNone: () =>
                  Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      operation: "call-rpc",
                      method: "session/load",
                      detail: "session/load timed out waiting for RPC response or replay idle gap",
                      cause: undefined,
                    }),
                  ),
                onSome: Effect.succeed,
              }),
            ),
            Effect.tap((result) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "failed",
                cause,
              }),
            ),
          );

          return loaded;
        }).pipe(Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none())));
      } else {
        const createPayload = {
          cwd: options.cwd,
          mcpServers,
        } satisfies EffectAcpSchema.NewSessionRequest;
        const created = yield* runLoggedRequest(
          "session/new",
          createPayload,
          withOptionalRpcTimeout(
            "session/new",
            options.sessionCreateTimeout,
            acp.agent.createSession(createPayload),
          ),
        );
        sessionId = created.sessionId;
        sessionSetupResult = created;
      }

      yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
      yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

      const nextState = {
        sessionId,
        initializeResult,
        authenticateResult,
        sessionSetupResult,
        modelConfigId: extractModelConfigId(sessionSetupResult),
      } satisfies AcpStartedState;
      return nextState;
    });

    const start = Effect.gen(function* () {
      const deferred = yield* Deferred.make<
        AcpSessionRuntimeStartResult,
        EffectAcpErrors.AcpError
      >();
      const effect = yield* Ref.modify(startStateRef, (state) => {
        switch (state._tag) {
          case "Started":
            return [Effect.succeed(state.result), state] as const;
          case "Starting":
            return [Deferred.await(state.deferred), state] as const;
          case "NotStarted":
            return [
              startOnce.pipe(
                Effect.tap((result) =>
                  Ref.set(startStateRef, { _tag: "Started", result }).pipe(
                    Effect.andThen(Deferred.succeed(deferred, result)),
                  ),
                ),
                Effect.onError((cause) =>
                  Deferred.failCause(deferred, cause).pipe(
                    Effect.andThen(Ref.set(startStateRef, { _tag: "NotStarted" })),
                  ),
                ),
              ),
              { _tag: "Starting", deferred } satisfies AcpStartState,
            ] as const;
        }
      });
      return yield* effect;
    });

    return {
      handleRequestPermission: acp.handleRequestPermission,
      handleElicitation: acp.handleElicitation,
      handleReadTextFile: acp.handleReadTextFile,
      handleWriteTextFile: acp.handleWriteTextFile,
      handleCreateTerminal: acp.handleCreateTerminal,
      handleTerminalOutput: acp.handleTerminalOutput,
      handleTerminalWaitForExit: acp.handleTerminalWaitForExit,
      handleTerminalKill: acp.handleTerminalKill,
      handleTerminalRelease: acp.handleTerminalRelease,
      handleSessionUpdate: acp.handleSessionUpdate,
      handleElicitationComplete: acp.handleElicitationComplete,
      handleUnknownExtRequest: acp.handleUnknownExtRequest,
      handleUnknownExtNotification: acp.handleUnknownExtNotification,
      handleExtRequest: acp.handleExtRequest,
      handleExtNotification: acp.handleExtNotification,
      start: () => start,
      getEvents: () => Stream.fromQueue(eventQueue),
      drainEvents: Effect.gen(function* () {
        const acknowledge = yield* Deferred.make<void>();
        yield* Queue.offer(eventQueue, {
          _tag: "EventStreamBarrier",
          acknowledge,
        });
        yield* Deferred.await(acknowledge);
      }),
      getModeState: Ref.get(modeStateRef),
      getConfigOptions: Ref.get(configOptionsRef),
      prompt: (payload, promptOptions) => {
        const sendPrompt = Effect.gen(function* () {
          const started = yield* getStartedState;
          yield* closeActiveAssistantSegment({
            queue: eventQueue,
            assistantSegmentRef,
          });
          let messageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
          if (messageId === undefined && promptOptions?.onNativeDispatch) {
            messageId = yield* crypto.randomUUIDv4.pipe(
              Effect.mapError(
                (cause) =>
                  new EffectAcpErrors.AcpTransportError({
                    detail: "Failed to generate an ACP prompt message identifier.",
                    cause,
                  }),
              ),
            );
          }
          const requestPayload = {
            sessionId: started.sessionId,
            ...payload,
            ...(messageId === undefined ? {} : { messageId }),
          } satisfies EffectAcpSchema.PromptRequest;
          const cancelledResponse = {
            stopReason: "cancelled",
          } satisfies EffectAcpSchema.PromptResponse;
          const nativeDispatchRegistration = promptOptions?.onNativeDispatch
            ? { onNativeDispatch: promptOptions.onNativeDispatch }
            : undefined;
          const promptRpc = Effect.gen(function* () {
            if (nativeDispatchRegistration && messageId !== undefined) {
              yield* Ref.update(pendingNativePromptDispatchesRef, (pending) =>
                new Map(pending).set(messageId, nativeDispatchRegistration),
              );
            }
            return yield* runLoggedRequest(
              "session/prompt",
              requestPayload,
              acp.agent.prompt(requestPayload),
            );
          }).pipe(
            Effect.ensuring(
              nativeDispatchRegistration && messageId !== undefined
                ? unregisterNativePromptDispatch(messageId, nativeDispatchRegistration)
                : Effect.void,
            ),
          );
          const promptRpcFiber = yield* promptRpc.pipe(Effect.forkIn(runtimeScope));
          yield* Ref.update(activePromptFibersRef, (fibers) => [...fibers, promptRpcFiber]);
          return yield* Fiber.join(promptRpcFiber).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.succeed(cancelledResponse)
                : Effect.failCause(cause),
            ),
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Fiber.interrupt(promptRpcFiber).pipe(Effect.ignore);
                yield* Ref.update(activePromptFibersRef, (fibers) =>
                  fibers.filter((fiber) => fiber !== promptRpcFiber),
                );
              }),
            ),
            Effect.tap(() =>
              closeActiveAssistantSegment({
                queue: eventQueue,
                assistantSegmentRef,
              }),
            ),
          );
        });
        return options.concurrentPrompts === true
          ? sendPrompt
          : promptSerializationSemaphore.withPermit(sendPrompt);
      },
      cancel: getStartedState.pipe(
        Effect.flatMap((started) =>
          Effect.gen(function* () {
            yield* captureDescendantProcessGroups;
            const cancelPayload = {
              sessionId: started.sessionId,
              ...(options.cancelNotificationMeta ? { _meta: options.cancelNotificationMeta } : {}),
            } satisfies EffectAcpSchema.CancelNotification;
            const sendCancel = acp.agent.cancel(cancelPayload).pipe(Effect.ignore);
            // Deliver cancel to the agent before tearing down the local prompt
            // RPC, otherwise Grok keeps generating after the GUI already looks
            // stopped. Repeat when requested so a second confirm matches the
            // TUI's Enter/Esc-while-cancelling gesture.
            yield* sendCancel;
            const extraCancels = options.extraCancelNotifications ?? 0;
            for (let extra = 0; extra < extraCancels; extra += 1) {
              if (options.extraCancelNotificationDelay !== undefined) {
                yield* Effect.sleep(options.extraCancelNotificationDelay);
              }
              yield* sendCancel;
            }
            const activePromptFibers = yield* Ref.get(activePromptFibersRef);
            yield* Effect.forEach(
              activePromptFibers,
              (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore),
              { concurrency: "unbounded" },
            );
          }),
        ),
      ),
      closeSession: captureDescendantProcessGroups.pipe(
        Effect.andThen(getStartedState),
        Effect.flatMap((started) => {
          const closeCapability =
            started.initializeResult.agentCapabilities?.sessionCapabilities?.close;
          if (closeCapability === undefined || closeCapability === null) {
            return Effect.void;
          }
          const payload = {
            sessionId: started.sessionId,
          } satisfies EffectAcpSchema.CloseSessionRequest;
          return runLoggedRequest("session/close", payload, acp.agent.closeSession(payload)).pipe(
            Effect.asVoid,
          );
        }),
      ),
      shutdown,
      setMode: (modeId) =>
        Ref.get(modeStateRef).pipe(
          Effect.flatMap((modeState) => {
            if (modeState?.currentModeId === modeId) {
              return Effect.succeed({} satisfies EffectAcpSchema.SetSessionModeResponse);
            }
            return setConfigOption("mode", modeId).pipe(
              Effect.tap(() => updateCurrentModeId(modeId)),
              Effect.as({} satisfies EffectAcpSchema.SetSessionModeResponse),
            );
          }),
        ),
      setConfigOption,
      setModel: (model) =>
        getStartedState.pipe(
          Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
          Effect.asVoid,
        ),
      setSessionModel: (modelId, meta) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId: started.sessionId,
              modelId,
              ...(meta !== undefined ? { _meta: meta } : {}),
            } satisfies EffectAcpSchema.SetSessionModelRequest;
            return runLoggedRequest(
              "session/set_model",
              requestPayload,
              acp.agent.setSessionModel(requestPayload),
            );
          }),
        ),
      request: (method, payload) =>
        runLoggedRequest(method, payload, acp.raw.request(method, payload)),
      notify: acp.raw.notify,
    } satisfies AcpSessionRuntime["Service"];
  });

export const layer = (
  options: AcpSessionRuntimeOptions,
): Layer.Layer<
  AcpSessionRuntime,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto
> => Layer.effect(AcpSessionRuntime, make(options));

function mcpServerTransport(server: EffectAcpSchema.McpServer): "http" | "sse" | "stdio" {
  return "type" in server ? server.type : "stdio";
}

const resolveSessionMcpServers = (input: {
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly agentCapabilities: EffectAcpSchema.AgentCapabilities | undefined;
  readonly filterMcpServers: AcpSessionRuntimeOptions["filterMcpServers"];
}): Effect.Effect<ReadonlyArray<EffectAcpSchema.McpServer>> =>
  Effect.gen(function* () {
    const next = input.filterMcpServers
      ? input.filterMcpServers(input.servers, input.agentCapabilities)
      : input.servers;
    for (const server of input.servers) {
      if (next.includes(server)) {
        continue;
      }
      const transport = mcpServerTransport(server);
      yield* Effect.logWarning(
        `Dropping ACP MCP server because the agent did not advertise ${transport} transport support.`,
        { name: server.name, transport },
      );
    }
    return next;
  });

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

const handleSessionUpdate = ({
  queue,
  modeStateRef,
  toolCallsRef,
  assistantSegmentRef,
  assistantItemRuntimeId,
  params,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly toolCallsRef: Ref.Ref<Map<string, AcpToolCallState>>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly assistantItemRuntimeId: string;
  readonly params: EffectAcpSchema.SessionNotification;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const parsed = parseSessionUpdateEvent(params);
    if (parsed.modeId) {
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? current : updateModeState(current, parsed.modeId!),
      );
    }
    for (const event of parsed.events) {
      if (event._tag === "ToolCallUpdated") {
        yield* closeActiveAssistantSegment({
          queue,
          assistantSegmentRef,
        });
        const { previous, merged } = yield* Ref.modify(toolCallsRef, (current) => {
          const previous = current.get(event.toolCall.toolCallId);
          const nextToolCall = mergeToolCallState(previous, event.toolCall);
          const next = new Map(current);
          // Settled calls stay in the map for a while. Grok can follow a
          // completion with a second, nearly empty frame for the same id;
          // merging that against nothing re-emitted the call as a bare
          // "Tool" row. Bounded so a long session cannot grow without limit.
          next.set(nextToolCall.toolCallId, nextToolCall);
          pruneSettledToolCalls(next);
          return [{ previous, merged: nextToolCall }, next] as const;
        });
        if (!shouldEmitToolCallUpdate(previous, merged)) {
          continue;
        }
        yield* Queue.offer(queue, {
          _tag: "ToolCallUpdated",
          toolCall: merged,
          rawPayload: event.rawPayload,
        });
        continue;
      }
      if (event._tag === "ContentDelta") {
        if (event.text.trim().length === 0) {
          const assistantSegmentState = yield* Ref.get(assistantSegmentRef);
          if (!assistantSegmentState.activeItemId) {
            continue;
          }
        }
        const itemId = yield* ensureActiveAssistantSegment({
          queue,
          assistantSegmentRef,
          sessionId: params.sessionId,
          assistantItemRuntimeId,
        });
        yield* Queue.offer(queue, {
          ...event,
          itemId,
        });
        continue;
      }
      yield* Queue.offer(queue, event);
    }
  });

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) {
    return modeState;
  }
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? {
        ...modeState,
        currentModeId: normalized,
      }
    : modeState;
}

const MAX_RETAINED_SETTLED_TOOL_CALLS = 64;

const isSettledToolCall = (state: AcpToolCallState | undefined): boolean =>
  state?.status === "completed" || state?.status === "failed";

/** Drop the oldest settled calls once more than the retention bound remain. */
function pruneSettledToolCalls(toolCalls: Map<string, AcpToolCallState>): void {
  let settled = 0;
  for (const state of toolCalls.values()) {
    if (isSettledToolCall(state)) settled += 1;
  }
  if (settled <= MAX_RETAINED_SETTLED_TOOL_CALLS) return;
  for (const [toolCallId, state] of toolCalls) {
    if (!isSettledToolCall(state)) continue;
    toolCalls.delete(toolCallId);
    settled -= 1;
    if (settled <= MAX_RETAINED_SETTLED_TOOL_CALLS) return;
  }
}

function shouldEmitToolCallUpdate(
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
): boolean {
  if (next.status === "completed" || next.status === "failed") {
    // A repeated completion frame that adds nothing visible is not a second
    // tool call; re-emitting it doubled the row in the timeline.
    if (!isSettledToolCall(previous)) return true;
    return previous?.title !== next.title || previous?.detail !== next.detail;
  }
  if (!next.detail) {
    return false;
  }
  return previous === undefined || previous.title !== next.title || previous.detail !== next.detail;
}

const assistantItemId = (sessionId: string, runtimeId: string, segmentIndex: number) =>
  `assistant:${sessionId}:runtime:${runtimeId}:segment:${segmentIndex}`;

const ensureActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
  sessionId,
  assistantItemRuntimeId,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly sessionId: string;
  readonly assistantItemRuntimeId: string;
}) =>
  Ref.modify<AcpAssistantSegmentState, EnsureActiveAssistantSegmentResult>(
    assistantSegmentRef,
    (current) => {
      if (current.activeItemId) {
        return [{ itemId: current.activeItemId }, current] as const;
      }
      const itemId = assistantItemId(sessionId, assistantItemRuntimeId, current.nextSegmentIndex);
      return [
        {
          itemId,
          startedEvent: {
            _tag: "AssistantItemStarted",
            itemId,
          } satisfies Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>,
        },
        {
          nextSegmentIndex: current.nextSegmentIndex + 1,
          activeItemId: itemId,
        } satisfies AcpAssistantSegmentState,
      ] as const;
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.startedEvent
        ? Queue.offer(queue, result.startedEvent).pipe(Effect.as(result.itemId))
        : Effect.succeed(result.itemId),
    ),
  );

const closeActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
}) =>
  Ref.modify(assistantSegmentRef, (current) => {
    if (!current.activeItemId) {
      return [undefined, current] as const;
    }
    return [
      {
        _tag: "AssistantItemCompleted",
        itemId: current.activeItemId,
      } satisfies AcpParsedSessionEvent,
      {
        nextSegmentIndex: current.nextSegmentIndex,
      } satisfies AcpAssistantSegmentState,
    ] as const;
  }).pipe(Effect.flatMap((event) => (event ? Queue.offer(queue, event) : Effect.void)));
