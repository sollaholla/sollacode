/**
 * ProviderAdapter - Provider-specific runtime adapter contract.
 *
 * Defines the provider-native session/protocol operations that `ProviderService`
 * routes to after resolving the target provider. Implementations should focus
 * on provider behavior only and avoid cross-provider orchestration concerns.
 *
 * @module ProviderAdapter
 */
import type {
  ApprovalRequestId,
  ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderUserInputAnswers,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ModelSelection,
  MessageId,
  RuntimeMode,
  RuntimeTaskId,
  ThreadId,
  ProviderTurnStartResult,
  TurnId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { SessionAgentContextDelivery } from "../sessionAgentContext.ts";

/** What a question's waiting handler is released with. */
export interface UserInputReply {
  readonly answers: ProviderUserInputAnswers;
  /** Agent mode chose the answers because nobody answered in time. */
  readonly automatic?: boolean | undefined;
}

export type ProviderSessionModelSwitchMode = "in-session" | "unsupported";

/**
 * Whether the adapter can accept input into an already-running turn.
 *
 * "native" (the default) joins the running turn, so a message typed mid-turn
 * reaches the model straight away. "unsupported" means the message cannot
 * reach it until the turn ends; the orchestrator then stops the running turn
 * so the parked message is delivered as the next turn promptly instead of
 * waiting behind a long one. Deep Code's one-shot `--exec` is the motivating
 * case.
 */
export type ProviderLiveSteeringMode = "native" | "unsupported";

export interface ProviderAdapterCapabilities {
  /** startSession keeps the existing session whenever hasSession is true: the
   * same session with the same `createdAt`, taking on the requested access mode
   * and folder for its next turn. */
  readonly reusesExistingSession?: boolean;

  /**
   * Declares whether changing the model on an existing session is supported.
   */
  readonly sessionModelSwitch: ProviderSessionModelSwitchMode;

  /**
   * Declares whether a mid-turn message can join the running turn. Defaults to
   * "native" when omitted.
   */
  readonly liveSteering?: ProviderLiveSteeringMode;

  /**
   * Whether one background task or sub-agent can be stopped by id without
   * cancelling the whole turn.
   *
   * An adapter that emits `task.started` MUST declare this `true`. The
   * orchestrator reads the pair as an ownership test: a stop aimed at a session
   * that cannot stop tasks is treated as a stop aimed at a row that session
   * never started -- a leftover from a provider switch -- and the row is
   * settled rather than left claiming to run. An adapter that announced tasks
   * without a kill would make that inference wrong, and the panel would report
   * live work as stopped.
   */
  readonly taskStop?: boolean;

  /** Whether the provider can destructively roll back persisted turns. */
  readonly threadRollback?: boolean;

  /** Whether the provider can materialize an independent conversation fork. */
  readonly threadFork?: boolean;

  /** Whether this instance may be selected for auxiliary text generation. */
  readonly textGeneration?: boolean;

  /**
   * Whether a successful send is followed by an exact durable
   * `message.delivered` runtime receipt.
   */
  readonly messageDeliveryReceipts?: boolean;

  /**
   * The runtime reaches this thread's MCP tools over its own transport, so it
   * never receives the shell-client instructions. Declare it only after seeing
   * real tool calls through the native transport.
   */
  readonly nativeHostTools?: boolean;

  /**
   * How long this provider's shell tool lets one command run before ending it.
   * Waits made through the shell client are shortened to fit. Unset when the
   * tool leaves a long command running and reports its output later.
   */
  readonly shellCommandLimitMs?: number;

  /**
   * Where the adapter puts the thread's standing agent or side-chat context
   * (`sessionAgentContext.ts`): `session-start` when its session instructions
   * are fixed at start (Claude's system prompt), `every-turn` when it sends
   * them with each turn and the provider records them only when they change
   * (Codex collaboration instructions). Unset: the context leads every user
   * message.
   */
  readonly sessionAgentContext?: SessionAgentContextDelivery;

  /**
   * The session instructions carry `AGENT_MODE_RULES`, so the Agent-mode
   * continue message can stay one line. Unset: it is sent with the rules.
   */
  readonly agentModeRulesInSession?: boolean;
}

export interface ProviderThreadTurnSnapshot {
  readonly id: TurnId;
  readonly items: ReadonlyArray<unknown>;
}

export interface ProviderThreadSnapshot {
  readonly threadId: ThreadId;
  readonly turns: ReadonlyArray<ProviderThreadTurnSnapshot>;
}

export interface ProviderSessionForkInput {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly sourceResumeCursor: unknown;
  readonly providerInstanceId: ProviderInstanceId;
  readonly runtimeMode: RuntimeMode;
  readonly cwd?: string;
  readonly modelSelection?: ModelSelection;
}

export interface ProviderAdapterSendTurnOptions {
  /** Runs after the adapter enters its provider-native prompt or steer call. */
  readonly onNativeDispatch?: Effect.Effect<void>;
}

export interface ProviderCapacityWaitStatus {
  readonly limit: number;
  readonly queuePosition: number;
  readonly queueTotal: number;
  readonly activeCount: number;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  /** No slot would help: background work waits so that people keep the usage that is left. */
  readonly savingUsage?: boolean | undefined;
}

export interface ProviderCapacityQueuePromoteResult {
  readonly promoted: boolean;
  readonly reason?: "already-front" | "already-active" | "not-waiting" | undefined;
  readonly queuePosition?: number | undefined;
  readonly queueTotal?: number | undefined;
}

export interface ProviderAdapterShape<TError> {
  /**
   * Provider kind implemented by this adapter.
   */
  readonly provider: ProviderDriverKind;
  readonly capabilities: ProviderAdapterCapabilities;

  /**
   * Start a provider-backed session.
   */
  readonly startSession: (
    input: ProviderSessionStartInput,
  ) => Effect.Effect<ProviderSession, TError>;

  /**
   * Materialize a provider-native conversation fork without starting an
   * agent loop. Adapters that cannot fork independently may omit this and the
   * provider service will materialize the fork by starting a target session.
   */
  readonly forkSession?: (
    input: ProviderSessionForkInput,
  ) => Effect.Effect<ProviderSession, TError>;

  /** Reserve capacity before validating and preparing a native send attempt. */
  readonly withTurnAdmission?: <A extends { readonly turn: ProviderTurnStartResult }, E, R>(
    input: ProviderSendTurnInput,
    send: Effect.Effect<A, E, R>,
    onCapacityWait?: (status: ProviderCapacityWaitStatus | null) => Effect.Effect<void>,
  ) => Effect.Effect<A, E | TError, R>;

  /** Move a thread currently waiting in this adapter's admission queue to the front. */
  readonly promoteWaitingTurn?: (
    threadId: ThreadId,
  ) => Effect.Effect<ProviderCapacityQueuePromoteResult, TError>;

  /**
   * Send a turn to an active provider session.
   */
  readonly sendTurn: (
    input: ProviderSendTurnInput,
    options?: ProviderAdapterSendTurnOptions,
  ) => Effect.Effect<ProviderTurnStartResult, TError>;

  /**
   * Interrupt an active turn.
   */
  readonly interruptTurn: (threadId: ThreadId, turnId?: TurnId) => Effect.Effect<void, TError>;

  /** Promote every provider-native queued follow-up without cancelling background work. */
  readonly promoteQueuedTurn?: (
    threadId: ThreadId,
    messageIds?: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyArray<MessageId>, TError>;

  /**
   * Stop one background task or sub-agent by id, leaving the turn running.
   *
   * Optional: adapters whose runtime exposes no per-task kill omit it and
   * declare `taskStop: false`.
   */
  readonly stopTask?: (threadId: ThreadId, taskId: RuntimeTaskId) => Effect.Effect<void, TError>;

  /**
   * Respond to an interactive approval request.
   */
  readonly respondToRequest: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Effect.Effect<void, TError>;

  /**
   * Respond to a structured user-input request.
   *
   * With `automatic`, Agent mode chose the answers because nobody answered in
   * time. The agent must be told so in its question tool's result, worded by
   * `@t3tools/shared/agentModeAnswer`, while `user-input.resolved` keeps the
   * plain answers for the transcript. Per provider:
   *
   * - Claude, Codex, OpenCode: the statement is the answer.
   * - Grok: the option stays selected and the statement is its note.
   * - Antigravity: the option stays selected and the statement is the write-in;
   *   a field without a write-in cannot carry it.
   * - Muse: the statement is the free-text answer; multi-select cannot carry it.
   * - Codex MCP forms, Claude elicitations, Kimi, Cursor and MCP bridges: not
   *   supported, because the caller matches the answer exactly.
   * - Deep Code: has no structured questions.
   */
  readonly respondToUserInput: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
    options?: { readonly automatic?: boolean | undefined },
  ) => Effect.Effect<void, TError>;

  /**
   * Stop one provider session.
   */
  readonly stopSession: (threadId: ThreadId) => Effect.Effect<void, TError>;

  /**
   * List currently active provider sessions for this adapter.
   */
  readonly listSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  /**
   * Check whether this adapter owns an active session id.
   */
  readonly hasSession: (threadId: ThreadId) => Effect.Effect<boolean>;

  /**
   * Read a provider thread snapshot.
   */
  readonly readThread: (threadId: ThreadId) => Effect.Effect<ProviderThreadSnapshot, TError>;

  /** Restore durable assistant messages without opening or resuming a provider session. */
  readonly replayStoredTranscript?: (input: {
    readonly threadId: ThreadId;
    readonly sessionId: string;
  }) => Effect.Effect<number, TError>;

  /**
   * Compact the provider's own session history in place so the next request
   * fits the model's context window again, keeping the session and its
   * working memory. Resolves true when the provider confirmed the compaction;
   * false when it declined. Adapters without a native compaction leave this
   * undefined and the caller falls back to a fresh session with a digest.
   */
  readonly compactSessionHistory?: (threadId: ThreadId) => Effect.Effect<boolean, TError>;

  /**
   * Compact an idle session's history between turns, ahead of its prompt
   * cache lapsing, so the next message does not re-read all of it at full
   * price. Resolves true when the provider compacted; false when the session
   * was busy or declined. Only adapters whose provider caches prompts for a
   * limited time implement this.
   */
  readonly compactIdleSession?: (threadId: ThreadId) => Effect.Effect<boolean, TError>;

  /**
   * Roll back a provider thread by N turns.
   */
  readonly rollbackThread: (
    threadId: ThreadId,
    numTurns: number,
  ) => Effect.Effect<ProviderThreadSnapshot, TError>;

  /**
   * Stop all sessions owned by this adapter.
   */
  readonly stopAll: () => Effect.Effect<void, TError>;

  /**
   * Close idle persistent provider processes and mark active ones to recycle
   * once idle so subsequent turns pick up updated host credentials without
   * interrupting in-flight turns or losing conversation cursors.
   */
  readonly recycleWarmSessions?: () => Effect.Effect<void>;

  /**
   * Canonical runtime event stream emitted by this adapter.
   */
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;
}
