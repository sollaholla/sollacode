import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection, RuntimeMode } from "./orchestration.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ChatMode, SharedBackendConcurrency } from "./settings/server.ts";

/** Stable identifier for one live shared-backend pool managed by the server. */
export const SharedBackendPoolId = TrimmedNonEmptyString.pipe(Schema.brand("SharedBackendPoolId"));
export type SharedBackendPoolId = typeof SharedBackendPoolId.Type;

export const SharedBackendPoolState = Schema.Literals([
  "idle",
  "starting",
  "active",
  "draining",
  "rotating",
  "error",
]);
export type SharedBackendPoolState = typeof SharedBackendPoolState.Type;

export const SharedBackendThreadPhase = Schema.Literals(["active", "queued", "draining"]);
export type SharedBackendThreadPhase = typeof SharedBackendThreadPhase.Type;

/**
 * Scheduling lane for a shared backend pool, allowing interactive user chats
 * and long-running background workloads to be separated cleanly without
 * breaking pool contracts.
 */
export const SharedBackendLane = Schema.Literals(["interactive", "background"]);
export type SharedBackendLane = typeof SharedBackendLane.Type;

/**
 * Optional, app-wide pool scope metadata describing the trust/routing context
 * of a shared pool. Kept generic and extensible across ordinary chats, side
 * chats, delegated chats, custom agents, background workers, and future drivers.
 */
export const SharedBackendPoolScope = Schema.Struct({
  lane: Schema.optionalKey(SharedBackendLane),
  /** Generic open surface identifier (for example `"chat"`, `"side-chat"`, `"delegated"`). */
  surface: Schema.optionalKey(TrimmedNonEmptyString),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
});
export type SharedBackendPoolScope = typeof SharedBackendPoolScope.Type;

export const SharedBackendCacheHitRate = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);
export type SharedBackendCacheHitRate = typeof SharedBackendCacheHitRate.Type;

/**
 * Live status projection for one shared provider session pool.
 *
 * A single pool may serve multiple distinct thread working directories and Git
 * worktrees simultaneously inside one trust boundary; `anchorCwd` records the
 * pool's stable anchor directory (for example a repo or project root) rather
 * than sharding 1:1 by ephemeral thread worktree paths.
 */
export const SharedBackendPoolStatus = Schema.Struct({
  poolId: SharedBackendPoolId,
  instanceId: ProviderInstanceId,
  trustBoundaryKey: TrimmedNonEmptyString,
  modelSelection: Schema.NullOr(ModelSelection),
  state: SharedBackendPoolState,
  maxActiveThreads: SharedBackendConcurrency,
  activeThreadIds: Schema.Array(ThreadId),
  queuedThreadIds: Schema.Array(ThreadId),
  completedTurns: NonNegativeInt,
  contextTokens: Schema.NullOr(NonNegativeInt),
  contextLimitTokens: Schema.NullOr(NonNegativeInt),
  cacheHitRate: Schema.NullOr(SharedBackendCacheHitRate),
  /** Stable anchor directory for the shared backend process (never an ephemeral worktree). */
  anchorCwd: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  /** Number of distinct thread worktrees or working directories currently active in this pool. */
  activeWorktreeCount: Schema.optionalKey(NonNegativeInt),
  /** Optional generic scope metadata for lane, surface, permission mode, and project affinity. */
  scope: Schema.optionalKey(SharedBackendPoolScope),
  startedAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
  lastError: Schema.NullOr(TrimmedNonEmptyString),
});
export type SharedBackendPoolStatus = typeof SharedBackendPoolStatus.Type;

/**
 * Per-thread admission and queue projection for a chat routed through a shared
 * backend pool, preserving per-thread directory/worktree/branch metadata so
 * checkpoints, diffs, git status, terminals, and cleanup remain per-thread.
 */
export const SharedBackendThreadQueueState = Schema.Struct({
  threadId: ThreadId,
  poolId: SharedBackendPoolId,
  instanceId: ProviderInstanceId,
  phase: SharedBackendThreadPhase,
  /** 1-based queue position while `phase === "queued"`; `null` otherwise. */
  queuePosition: Schema.NullOr(PositiveInt),
  queueDepth: NonNegativeInt,
  /** Effective working directory for this thread's turn (worktree path or workspace root). */
  workingDirectory: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  /** Thread's preserved Git worktree path, when isolated in a worktree. */
  worktreePath: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  /** Thread's preserved Git branch name, when bound to a branch. */
  branch: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type SharedBackendThreadQueueState = typeof SharedBackendThreadQueueState.Type;

export const SharedBackendStatusSnapshot = Schema.Struct({
  chatMode: ChatMode,
  pools: Schema.Array(SharedBackendPoolStatus),
  threads: Schema.Array(SharedBackendThreadQueueState),
  updatedAt: IsoDateTime,
});
export type SharedBackendStatusSnapshot = typeof SharedBackendStatusSnapshot.Type;

export const SharedBackendGetStatusInput = Schema.Struct({});
export type SharedBackendGetStatusInput = typeof SharedBackendGetStatusInput.Type;

export const SharedBackendSubscribeInput = Schema.Struct({});
export type SharedBackendSubscribeInput = typeof SharedBackendSubscribeInput.Type;

export const SharedBackendSetConcurrencyInput = Schema.Struct({
  /**
   * Provider instance whose concurrency override to update. Omit or pass `null`
   * to update the global default `maxActiveThreads`.
   */
  instanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  /**
   * Concurrency ceiling (`1..32`). Pass `null` together with an `instanceId` to
   * clear that instance's override and fall back to the global default.
   */
  maxActiveThreads: Schema.NullOr(SharedBackendConcurrency),
}).check(
  Schema.makeFilter(
    (input) =>
      input.maxActiveThreads !== null ||
      (input.instanceId !== undefined && input.instanceId !== null),
    {
      title: "SharedBackendSetConcurrencyInput",
      description: "maxActiveThreads may only be null when clearing a specific instanceId override",
    },
  ),
);
export type SharedBackendSetConcurrencyInput = typeof SharedBackendSetConcurrencyInput.Type;

export const SharedBackendRotatePoolInput = Schema.Struct({
  poolId: Schema.optionalKey(Schema.NullOr(SharedBackendPoolId)),
  instanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type SharedBackendRotatePoolInput = typeof SharedBackendRotatePoolInput.Type;

export const SharedBackendStopPoolInput = Schema.Struct({
  poolId: Schema.optionalKey(Schema.NullOr(SharedBackendPoolId)),
  instanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type SharedBackendStopPoolInput = typeof SharedBackendStopPoolInput.Type;

export class SharedBackendError extends Schema.TaggedErrorClass<SharedBackendError>()(
  "SharedBackendError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
