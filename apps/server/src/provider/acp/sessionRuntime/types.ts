import type * as Cause from "effect/Cause";
import type * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type * as EffectAcpClient from "effect-acp/client";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/schema";

import type { AcpParsedSessionEvent, AcpSessionModeState } from "../AcpRuntimeModel.ts";

export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
}

export type AcpSessionRuntimeEvent = AcpParsedSessionEvent | AcpSessionEventStreamBarrier;

export const defaultSessionLoadTimeout = Duration.seconds(90);
export const defaultSessionLoadReplayIdleGap = Duration.seconds(2);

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
  /** Managed out-of-worktree scratch root, set as `SOLLA_SCRATCH_DIR`. */
  readonly sollaScratchDir?: string;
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

export interface PendingNativePromptDispatch {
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

export interface AcpSessionRuntimeService {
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

export interface AcpStartedState extends AcpSessionRuntimeStartResult {}

export type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

export interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
}

export interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

export type RunLoggedRequest = <A>(
  method: string,
  payload: unknown,
  effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
) => Effect.Effect<A, EffectAcpErrors.AcpError>;
