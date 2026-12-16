/**
 * Core driver-agnostic types and SPIs for Solla Code's app-wide Shared Backend
 * runtime.
 *
 * Lives strictly under `apps/server/src/provider/sharedBackend/` with zero
 * coupling to Vibe or any specific provider driver.
 *
 * @module provider/sharedBackend/types
 */
import type {
  MessageId,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  SharedBackendLane,
  SharedBackendPoolId,
  SharedBackendPoolScope,
  SharedBackendPoolState,
  SharedBackendThreadQueueState,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { SharedBackendThreadSurface } from "@t3tools/shared/sharedBackendSurface";

import type { McpProviderSessionConfig } from "../../mcp/McpProviderSession.ts";

/**
 * High-level app surface classification used by `SharedBackendEligibilityPolicy`
 * and `SharedBackendTrustBoundaryResolver`.
 */
export type { SharedBackendThreadSurface };

/**
 * Resolved trust boundary for a Shared Backend pool.
 *
 * Crucially, `key` NEVER includes ephemeral per-thread `worktreePath` or `cwd`:
 * sibling threads in distinct Git worktrees inside the same project/runtime
 * trust boundary share one warm pool anchored at `anchorCwd`.
 */
export interface SharedBackendTrustBoundary {
  readonly key: string;
  readonly lane: SharedBackendLane;
  readonly surface: SharedBackendThreadSurface;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly projectId: ProjectId | null;
  /** Stable non-ephemeral anchor directory (project workspace root or neutral anchor). */
  readonly anchorCwd: string;
  readonly scope: SharedBackendPoolScope;
}

/**
 * Canonical pool lookup key combining provider instance, effective shared model
 * selection, and trust boundary.
 */
export interface SharedBackendPoolKey {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly modelSelection: ModelSelection;
  readonly trustBoundary: SharedBackendTrustBoundary;
}

/**
 * Prior conversation turn summary attached to a multiplexed thread so follow-up
 * turns in the same thread keep full continuity.
 */
export interface SharedMuxHistoryMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/**
 * An image the user attached to a pooled turn. The pool agent cannot take
 * inline image input over the mux tools, so it opens the server's saved copy
 * at `path` with its own file tool.
 */
export interface SharedMuxAttachment {
  readonly name: string;
  readonly mimeType: string;
  readonly path: string;
}

/**
 * Submission payload for routing one chat turn through `SharedThreadMultiplexer`.
 * Preserves each thread's exact directory/worktree/branch metadata so file
 * operations, checkpoints, diffs, and terminals stay strictly per-thread.
 */
export interface SharedMuxTurnSubmission {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly messageId?: MessageId | undefined;
  readonly prompt: string;
  /** Explicit effective working directory for this thread (`worktreePath ?? projectWorkspaceRoot ?? anchorCwd`). */
  readonly workingDirectory: string;
  /** Preserved Git worktree path when the thread is isolated in a worktree. */
  readonly worktreePath: string | null;
  /** Stable project workspace root, if the thread belongs to a project. */
  readonly projectWorkspaceRoot: string | null;
  /** Preserved Git branch name when bound to a branch. */
  readonly branch: string | null;
  readonly projectId: ProjectId | null;
  readonly surface: SharedBackendThreadSurface;
  readonly previousMessages?: ReadonlyArray<SharedMuxHistoryMessage> | undefined;
  readonly attachments?: ReadonlyArray<SharedMuxAttachment> | undefined;
  readonly submittedAt: string;
}

/**
 * Active thread payload delivered to the shared backend agent over MCP
 * (`mux_list_active_threads` and `mux_read_thread`).
 */
export interface ActiveMuxThreadView {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly prompt: string;
  readonly workingDirectory: string;
  readonly worktreePath: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly branch: string | null;
  readonly surface: SharedBackendThreadSurface;
  readonly previousMessages: ReadonlyArray<SharedMuxHistoryMessage>;
  readonly attachments: ReadonlyArray<SharedMuxAttachment>;
  readonly updates: ReadonlyArray<{
    readonly progress: string;
    readonly status: "working" | "waiting";
    readonly at: string;
  }>;
  readonly submittedAt: string;
}

export type SharedMuxRoutingViolationKind =
  | "UNKNOWN_THREAD"
  | "THREAD_NOT_ACTIVE"
  | "ALREADY_COMPLETED"
  | "THREAD_CANCELLED"
  | "EMPTY_RESPONSE"
  | "POOL_MISMATCH";

export interface SharedMuxConcurrencyView {
  readonly maxActiveThreads: number;
  readonly activeCount: number;
  readonly queuedCount: number;
  readonly completedCount: number;
  readonly drainingOverLimit: boolean;
  readonly acceptingAdmissions: boolean;
}

export interface SharedMuxRoutingViolationCounts {
  readonly unknownThread: number;
  readonly threadNotActive: number;
  readonly alreadyCompleted: number;
  readonly threadCancelled: number;
  readonly emptyResponse: number;
  readonly poolMismatch: number;
}

export type SharedMuxTurnOutcome =
  | {
      readonly status: "completed";
      readonly response: string;
      readonly summary?: string | undefined;
    }
  | {
      readonly status: "interrupted";
      readonly reason: string;
    }
  | {
      readonly status: "failed";
      readonly errorMessage: string;
    };

/**
 * Live token and prompt-cache telemetry emitted by a `SharedBackendSessionHost`.
 */
export interface SharedBackendHostUsage {
  readonly contextTokens: number | null;
  readonly contextLimitTokens: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
  readonly thoughtTokens: number;
  readonly cacheHitRate: number | null;
}

export interface SharedBackendHostMcpConfig {
  readonly name: string;
  readonly url: string;
  readonly authorizationHeader: string;
}

export interface SharedBackendHostStartInput {
  readonly poolId: SharedBackendPoolId;
  readonly instanceId: ProviderInstanceId;
  /**
   * Logical non-ephemeral anchor directory for this pool (for example the
   * project workspace root or neutral quick-chat root). Never a thread worktree.
   */
  readonly anchorCwd: string;
  /**
   * Filesystem roots this shared backend session is permitted to work across
   * (project root, Solla worktrees dir, backupWorktreesDir, admitted worktrees).
   */
  readonly allowedRoots: ReadonlyArray<string>;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly mcpServer: SharedBackendHostMcpConfig;
  /**
   * The pool's full `shared-backend-mux` credential. Adapter-backed hosts bind
   * it to their hidden host thread so the provider attaches it like a chat's
   * own MCP session (natively or through the shell client).
   */
  readonly mcpCredential: McpProviderSessionConfig;
  readonly systemPromptAppend: string;
  readonly disableSubagents: boolean;
  readonly onUsage?: (usage: SharedBackendHostUsage) => Effect.Effect<void>;
  readonly onForbiddenToolAttempt?: (event: {
    readonly toolName: string;
    readonly denied: boolean;
  }) => Effect.Effect<void>;
  readonly onUnexpectedExit?: (detail: string) => Effect.Effect<void>;
}

export interface SharedBackendHostPromptResult {
  readonly stopReason: string;
  readonly assistantText: string;
  readonly usage?: SharedBackendHostUsage | undefined;
}

export class SharedBackendHostError extends Schema.TaggedErrorClass<SharedBackendHostError>()(
  "SharedBackendHostError",
  {
    driverKind: Schema.String,
    message: Schema.String,
    retryable: Schema.Boolean,
    code: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Strictly driver-agnostic shared-session host interface.
 *
 * Antigravity runs its own `agy acp` host; every other built-in provider runs
 * through `AdapterSharedBackendHost`, which drives the provider's adapter.
 */
export interface SharedBackendSessionHost {
  readonly driverKind: ProviderDriverKind;
  readonly sessionId: string;
  readonly pid: number | undefined;
  readonly sendPrompt: (
    text: string,
  ) => Effect.Effect<SharedBackendHostPromptResult, SharedBackendHostError>;
  readonly cancelTurn: Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export interface SharedBackendSessionHostFactory {
  readonly driverKind: ProviderDriverKind;
  /** The provider's own sub-agent tool names, named in the pool's rules. */
  readonly forbiddenSubagentTools?: ReadonlyArray<string> | undefined;
  /**
   * Runtime modes this host can serve, when narrower than the eligibility
   * policy. Other turns stay on dedicated sessions (`runtime_mode_isolated`).
   */
  readonly supportedRuntimeModes?: ReadonlySet<RuntimeMode> | undefined;
  readonly start: (
    input: SharedBackendHostStartInput,
  ) => Effect.Effect<SharedBackendSessionHost, SharedBackendHostError>;
}

export interface SharedBackendPoolSnapshotSlice {
  readonly poolId: SharedBackendPoolId;
  readonly instanceId: ProviderInstanceId;
  readonly trustBoundaryKey: string;
  readonly modelSelection: ModelSelection;
  readonly state: SharedBackendPoolState;
  readonly maxActiveThreads: number;
  readonly activeThreadIds: ReadonlyArray<ThreadId>;
  readonly queuedThreadIds: ReadonlyArray<ThreadId>;
  readonly completedTurns: number;
  readonly contextTokens: number | null;
  readonly contextLimitTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly anchorCwd: string | null;
  readonly activeWorktreeCount: number;
  readonly scope: SharedBackendPoolScope;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly lastError: string | null;
  readonly threads: ReadonlyArray<SharedBackendThreadQueueState>;
}
