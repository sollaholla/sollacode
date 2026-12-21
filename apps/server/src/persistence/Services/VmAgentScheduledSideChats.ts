import type {
  IsoDateTime,
  ThreadId,
  TurnId,
  VmAgentDelegationId,
  VmAgentId,
  VmAgentTaskId,
  VmAgentTaskRunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../Errors.ts";

export type VmAgentScheduledSideChatSourceKind = "side-chat" | "delegation";

export interface ActiveScheduledRunProvenance {
  readonly vmAgentId: VmAgentId;
  readonly parentThreadId: ThreadId;
  readonly scheduleTaskId: VmAgentTaskId;
  readonly scheduleRunId: VmAgentTaskRunId;
}

export interface VmAgentScheduledSideChatRecord {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId;
  readonly vmAgentId: VmAgentId;
  readonly scheduleTaskId: VmAgentTaskId;
  readonly scheduleRunId: VmAgentTaskRunId;
  readonly sourceKind: VmAgentScheduledSideChatSourceKind;
  readonly delegationId: VmAgentDelegationId | null;
  readonly createdAt: IsoDateTime;
  readonly autoArchivedAt: IsoDateTime | null;
  readonly restoredAt: IsoDateTime | null;
}

export interface RecordVmAgentScheduledSideChatInput {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId;
  readonly vmAgentId: VmAgentId;
  readonly scheduleTaskId: VmAgentTaskId;
  readonly scheduleRunId: VmAgentTaskRunId;
  readonly sourceKind: VmAgentScheduledSideChatSourceKind;
  readonly delegationId: VmAgentDelegationId | null;
  readonly createdAt: IsoDateTime;
}

export interface ScheduledSideChatCleanupCandidate {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId;
  readonly completedTurnId: TurnId;
  readonly completedAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
}

export interface VmAgentScheduledSideChatStoreShape {
  /**
   * Resolves confirmed schedule provenance for the currently executing turn on
   * `sourceThreadId`. Returns `Option.none()` whenever ownership is manual,
   * unrelated, or uncertain.
   */
  readonly resolveActiveScheduledRunProvenance: (
    sourceThreadId: ThreadId,
  ) => Effect.Effect<Option.Option<ActiveScheduledRunProvenance>, ProjectionRepositoryError>;

  /** Record a confirmed schedule-generated side chat (idempotent on threadId). */
  readonly record: (
    input: RecordVmAgentScheduledSideChatInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Look up stored schedule provenance for a side chat thread. */
  readonly getByThreadId: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<VmAgentScheduledSideChatRecord>, ProjectionRepositoryError>;

  /**
   * List currently eligible completed schedule-generated side chats for one
   * `(parentThreadId, scheduleTaskId)` ordered most-recently-completed first.
   */
  readonly listCleanupCandidates: (input: {
    readonly parentThreadId: ThreadId;
    readonly scheduleTaskId: VmAgentTaskId;
  }) => Effect.Effect<ReadonlyArray<ScheduledSideChatCleanupCandidate>, ProjectionRepositoryError>;
}

export class VmAgentScheduledSideChatStore extends Context.Service<
  VmAgentScheduledSideChatStore,
  VmAgentScheduledSideChatStoreShape
>()("t3/persistence/Services/VmAgentScheduledSideChats/VmAgentScheduledSideChatStore") {}
