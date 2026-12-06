import { VmAgentTask, VmAgentTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { toPersistenceSqlError } from "../../Errors.ts";

/**
 * How many times a one-time occurrence that never reached the agent is retried.
 *
 * The failure this guards against is transient — a dispatch that raced an
 * already-running turn, an agent whose conversation was busy the whole time —
 * so the work never happened and trying again is what the user wanted. But a
 * retry that never gives up writes a failed run every backoff interval for as
 * long as the app runs, which turns one dropped occurrence into an endless
 * column of failures. Three attempts is enough to outlast a busy conversation
 * and few enough to stay readable.
 */
export const MISSED_OCCURRENCE_ATTEMPTS = 3;

/** How long after a missed occurrence the retry is scheduled. */
export const MISSED_OCCURRENCE_BACKOFF_MINUTES = 5;

/** How long finished runs are kept before they can be pruned. */
export const RUN_HISTORY_RETENTION_DAYS = 14;

/** How many finished runs survive the cutoff regardless of age. */
export const RUN_HISTORY_KEEP_RECENT = 20;

/** The same, for the notifications those runs raised. */
export const NOTIFICATION_KEEP_RECENT = 50;

/** How long archived inbox mail survives before it is deleted outright. */
export const ARCHIVED_NOTIFICATION_RETENTION_HOURS = 48;

export const AgentRef = Schema.Struct({ vmAgentId: VmAgentTask.fields.vmAgentId });
export const TaskRef = Schema.Struct({
  vmAgentId: VmAgentTask.fields.vmAgentId,
  taskId: VmAgentTaskId,
});

export const mapWorkspaceSqlError = (operation: string) =>
  Effect.mapError(toPersistenceSqlError(`VmAgentWorkspaceStore.${operation}:query`));
