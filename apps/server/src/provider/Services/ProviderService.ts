/**
 * ProviderService - Service interface for provider sessions, turns, and checkpoints.
 *
 * Acts as the cross-provider facade used by transports (WebSocket/RPC). It
 * resolves provider adapters through `ProviderAdapterRegistry`, routes
 * session-scoped calls via `ProviderSessionDirectory`, and exposes one unified
 * provider event stream to callers.
 *
 * Uses Effect `Context.Service` for dependency injection and returns typed
 * domain errors for validation, session, codex, and checkpoint workflows.
 *
 * @module ProviderService
 */
import type {
  ProviderInterruptTurnInput,
  MessageId,
  ProviderPromoteQueuedTurnInput,
  ProviderStopTaskInput,
  ProviderInstanceId,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderStopSessionInput,
  ThreadId,
  ProviderTurnStartResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { ProviderAdapterError, ProviderServiceError } from "../Errors.ts";
import type {
  ProviderAdapterCapabilities,
  ProviderCapacityQueuePromoteResult,
  ProviderCapacityWaitStatus,
} from "./ProviderAdapter.ts";
import type { ProviderInstanceRoutingInfo } from "./ProviderAdapterRegistry.ts";

export interface ProviderSessionStartOptions {
  /**
   * Adopt a session that now matches the requested configuration instead of
   * restarting it. The command reactor uses this after its own preflight: any
   * matching session here was created by lifecycle work that won the race.
   */
  readonly reuseMatchingSession?: boolean;
}

export interface ProviderServiceNativeDispatchRoute {
  readonly providerInstanceId: ProviderInstanceId;
  readonly sessionGeneration: string | null;
  readonly messageDeliveryReceipts: boolean;
}

export interface DeliveredSollaToolUpdate {
  readonly toolNames: ReadonlyArray<string>;
  readonly prompt: string;
}

export interface ProviderServiceSendTurnOptions {
  /** A real wait at the provider worker. Null ends the wait, including cancellation. */
  readonly onCapacityWait?: (status: ProviderCapacityWaitStatus | null) => Effect.Effect<void>;
  /**
   * Runs after routing and live-target gates succeed, immediately before each
   * provider-native send attempt (including a definitely-undispatched
   * SessionNotFound recovery retry).
   */
  readonly beforeNativeDispatch?: Effect.Effect<void, ProviderAdapterError>;
  /**
   * Captures the exact persisted route that passed ProviderService's final
   * lifecycle check for this native attempt. Synthetic supervisors use this
   * to select the acceptance proof required by the adapter that actually
   * received the prompt, rather than a stale obligation owner.
   */
  readonly onNativeDispatchRoute?: (route: ProviderServiceNativeDispatchRoute) => void;
  /**
   * Runs once the prompt has entered the provider-native transport — for a
   * live steer or a fresh turn. Adapters whose `sendTurn` resolves only when
   * the turn ends (ACP) report admission here; others may never call it, in
   * which case `sendTurn` resolving is the admission boundary.
   */
  readonly onNativeDispatch?: Effect.Effect<void>;
  /**
   * Runs once after the provider accepts a turn that carried a newly added
   * Solla MCP tool delta so orchestration can project the collapsed chip.
   */
  readonly onSollaToolUpdateDelivered?: (update: DeliveredSollaToolUpdate) => void;
}

/**
 * ProviderServiceShape - Service API for provider session and turn orchestration.
 */
/** What `discardSessionHistory` did with a history the provider rejected. */
export type ProviderHistoryRecoveryOutcome = "compacted" | "discarded" | false;

export interface ProviderServiceShape {
  /** Reads saved transcript only; never starts a session or changes its durable binding. */
  readonly replayStoredTranscript?: (input: {
    readonly threadId: ThreadId;
    readonly providerInstanceId: ProviderInstanceId;
  }) => Effect.Effect<number, ProviderServiceError>;

  /**
   * Start a provider session.
   */
  readonly startSession: (
    threadId: ThreadId,
    input: ProviderSessionStartInput,
    options?: ProviderSessionStartOptions,
  ) => Effect.Effect<ProviderSession, ProviderServiceError>;

  /**
   * Send a provider turn.
   */
  readonly sendTurn: (
    input: ProviderSendTurnInput,
    options?: ProviderServiceSendTurnOptions,
  ) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;

  /**
   * Interrupt a running provider turn.
   */
  readonly interruptTurn: (
    input: ProviderInterruptTurnInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /** Promote a provider-native queued follow-up without cancelling its background work. */
  readonly promoteQueuedTurn: (
    input: ProviderPromoteQueuedTurnInput,
  ) => Effect.Effect<ReadonlyArray<MessageId>, ProviderServiceError>;

  /** Move a thread currently waiting in a provider's capacity queue to the front. */
  readonly promoteWaitingTurn?: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<ProviderCapacityQueuePromoteResult>;

  /**
   * Stop one background task or sub-agent by id without cancelling the turn.
   *
   * Fails with an unsupported-operation error on adapters that declare
   * `taskStop: false`, so the caller can report honestly rather than
   * pretending the kill landed.
   */
  readonly stopTask: (input: ProviderStopTaskInput) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Respond to a provider approval request.
   */
  readonly respondToRequest: (
    input: ProviderRespondToRequestInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Respond to a provider structured user-input request.
   */
  readonly respondToUserInput: (
    input: ProviderRespondToUserInputInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Stop a provider session.
   */
  readonly stopSession: (
    input: ProviderStopSessionInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Forget the provider's own transcript for a thread.
   *
   * For a history the provider can no longer accept -- a request body past
   * its size limit, reasoning records minted under a route it no longer runs
   * on -- retrying on the same session fails the same way every time. When
   * the adapter can compact its own session in place, that runs first and
   * keeps the session ("compacted"). Otherwise this stops the live session
   * and clears its resume cursor so the next start is a fresh session
   * carrying a bounded digest of the thread and a reminder that the full
   * record is still on disk ("discarded"). Resolves to false when the thread
   * has no provider binding to forget.
   */
  readonly discardSessionHistory: (input: {
    readonly threadId: ThreadId;
    readonly sourceMessageId: MessageId | null;
    /** Why the history is unusable; carried into the next session's recovery prompt. */
    readonly reason?: string;
  }) => Effect.Effect<ProviderHistoryRecoveryOutcome, ProviderServiceError>;

  /**
   * Compact an idle thread's provider session between turns, ahead of its
   * prompt cache lapsing. Brings the session back from its saved cursor when
   * it has been reaped. Resolves false when the thread has no binding, its
   * provider has no such compaction, or the session was busy or declined.
   */
  readonly compactIdleSession: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<boolean, ProviderServiceError>;

  /**
   * List active provider sessions.
   *
   * Aggregates runtime session lists from all registered adapters.
   */
  readonly listSessions: (options?: {
    readonly includeStale?: boolean;
  }) => Effect.Effect<ReadonlyArray<ProviderSession>>;

  /**
   * Read capabilities for the adapter bound to a configured provider instance.
   */
  readonly getCapabilities: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAdapterCapabilities, ProviderServiceError>;

  readonly getInstanceInfo: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderInstanceRoutingInfo, ProviderServiceError>;

  /**
   * Roll back provider conversation state by a number of turns.
   */
  readonly rollbackConversation: (input: {
    readonly threadId: ThreadId;
    readonly numTurns: number;
  }) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Persist an independent provider-native continuation for a forked thread.
   * Optional for test and third-party service implementations predating
   * conversation forking.
   */
  readonly forkSessionBinding?: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly runtimeMode: ProviderSession["runtimeMode"];
  }) => Effect.Effect<ProviderSession | null, ProviderServiceError>;

  /**
   * Canonical provider runtime event stream.
   *
   * Fan-out is owned by ProviderService (not by a standalone event-bus service).
   */
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;
}

/**
 * ProviderService - Service tag for provider orchestration.
 */
export class ProviderService extends Context.Service<ProviderService, ProviderServiceShape>()(
  "t3/provider/Services/ProviderService",
) {}
