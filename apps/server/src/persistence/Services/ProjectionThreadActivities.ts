/**
 * ProjectionThreadActivityRepository - Projection repository interface for thread activity.
 *
 * Owns persistence operations for activity timeline entries projected from
 * orchestration events.
 *
 * @module ProjectionThreadActivityRepository
 */
import {
  EventId,
  IsoDateTime,
  NonNegativeInt,
  OrchestrationThreadActivityTone,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ProjectionThreadActivity = Schema.Struct({
  activityId: EventId,
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  tone: OrchestrationThreadActivityTone,
  kind: Schema.String,
  summary: Schema.String,
  payload: Schema.Unknown,
  sequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});
export type ProjectionThreadActivity = typeof ProjectionThreadActivity.Type;

export const ListProjectionThreadActivitiesInput = Schema.Struct({
  threadId: ThreadId,
});
export type ListProjectionThreadActivitiesInput = typeof ListProjectionThreadActivitiesInput.Type;

export const DeleteProjectionThreadActivitiesInput = Schema.Struct({
  threadId: ThreadId,
});
export type DeleteProjectionThreadActivitiesInput =
  typeof DeleteProjectionThreadActivitiesInput.Type;

export const DeleteSupersededToolUpdatesInput = Schema.Struct({
  threadId: ThreadId,
  toolCallId: Schema.String,
  /**
   * Lower bound on `created_at` so the delete stays on the indexed
   * (thread_id, kind, created_at) range instead of scanning a thread's whole
   * tool.updated history. Frames older than this window are left for the
   * background compactor.
   */
  sinceCreatedAt: IsoDateTime,
});
export type DeleteSupersededToolUpdatesInput = typeof DeleteSupersededToolUpdatesInput.Type;

export const DeleteSupersededEphemeralTelemetryInput = Schema.Struct({
  threadId: ThreadId,
  kind: Schema.Literals(["context-window.updated", "provider.usage.updated"]),
  keepActivityId: EventId,
});
export type DeleteSupersededEphemeralTelemetryInput =
  typeof DeleteSupersededEphemeralTelemetryInput.Type;

/**
 * ProjectionThreadActivityRepositoryShape - Service API for projected thread activity.
 */
export interface ProjectionThreadActivityRepositoryShape {
  /**
   * Insert or replace a projected thread activity row.
   *
   * Upserts by `activityId` and JSON-encodes payload.
   */
  readonly upsert: (
    row: ProjectionThreadActivity,
    options?: { readonly preserveChronology?: boolean },
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * List projected thread activity rows for a thread.
   *
   * Returned in ascending runtime sequence order (or creation order when
   * sequence is unavailable).
   */
  readonly listByThreadId: (
    input: ListProjectionThreadActivitiesInput,
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadActivity>, ProjectionRepositoryError>;

  /**
   * Delete projected thread activity rows by thread.
   */
  readonly deleteByThreadId: (
    input: DeleteProjectionThreadActivitiesInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Delete the progressive `tool.updated` frames a `tool.completed` activity
   * has just superseded. In history every superseded frame is a second copy
   * of text the completed row already carries; snapshot reads have dropped
   * them since 0.1.278, and deleting here keeps them from accumulating in
   * storage at all. An interrupted tool has no completion, so its last frame
   * is never touched.
   */
  readonly deleteSupersededToolUpdates: (
    input: DeleteSupersededToolUpdatesInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Keep only the newest row per `(threadId, kind)` for high-frequency
   * ephemeral telemetry (`context-window.updated`, `provider.usage.updated`)
   * so long-lived chats never accumulate unbounded status rows.
   */
  readonly deleteSupersededEphemeralTelemetry: (
    input: DeleteSupersededEphemeralTelemetryInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

/**
 * ProjectionThreadActivityRepository - Service tag for thread activity persistence.
 */
export class ProjectionThreadActivityRepository extends Context.Service<
  ProjectionThreadActivityRepository,
  ProjectionThreadActivityRepositoryShape
>()("t3/persistence/Services/ProjectionThreadActivities/ProjectionThreadActivityRepository") {}
