import {
  IsoDateTime,
  NonNegativeInt,
  OrchestrationProposedPlanId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import {
  FullThreadDiffContextLookupInput,
  ProjectionCheckpointDbRowSchema,
  ProjectionFullThreadDiffContextRowSchema,
  ProjectionLatestTurnDbRowSchema,
  ProjectionThreadProposedPlanDbRowSchema,
  ProjectionThreadSessionDbRowSchema,
  ThreadCheckpointWindowLookupInput,
  ThreadHistoryCountsRowSchema,
  ThreadIdLookupInput,
} from "./rowSchemas.ts";

export function makeThreadStateAndCheckpointPreparedQueries(sql: SqlClient.SqlClient) {
  const listThreadProposedPlanRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          closed_at AS "closedAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${threadId}
        ORDER BY created_at ASC, plan_id ASC
      `,
  });

  const getLatestClientModelSelectionRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: Schema.Struct({ sequence: NonNegativeInt, createdAt: IsoDateTime }),
    execute: ({ threadId }) => sql`
      SELECT sequence, occurred_at AS "createdAt"
      FROM orchestration_events
      WHERE aggregate_kind = 'thread'
        AND stream_id = ${threadId}
        AND event_type = 'thread.meta-updated'
        AND actor_kind = 'client'
        AND json_type(payload_json, '$.modelSelection') = 'object'
      ORDER BY sequence DESC
      LIMIT 1
    `,
  });

  const getThreadHistoryCountsRow = SqlSchema.findOne({
    Request: ThreadIdLookupInput,
    Result: ThreadHistoryCountsRowSchema,
    execute: ({ threadId }) => sql`
      SELECT
        (SELECT COUNT(*) FROM projection_thread_messages WHERE thread_id = ${threadId})
          AS "totalMessages",
        (SELECT COUNT(*) FROM projection_thread_activities WHERE thread_id = ${threadId})
          AS "totalActivities"
    `,
  });

  const getThreadSessionRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          failure_kind AS "failureKind",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `,
  });

  const getLatestTurnRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = COALESCE(
            threads.latest_turn_id,
            (
              SELECT candidate.turn_id
              FROM projection_turns candidate
              WHERE candidate.thread_id = threads.thread_id
                AND candidate.turn_id IS NOT NULL
              ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
              LIMIT 1
            )
          )
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        LIMIT 1
      `,
  });

  // The plan a thread is implementing outlives the turn that carried it, so an
  // implementation thread keeps its plan in view after its first turn ends.
  // Rides the partial idx_projection_turns_source_proposed_plan (migration 079).
  const getThreadSourceProposedPlanRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: Schema.Struct({
      sourceProposedPlanThreadId: ThreadId,
      sourceProposedPlanId: OrchestrationProposedPlanId,
    }),
    execute: ({ threadId }) =>
      sql`
        SELECT
          source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND source_proposed_plan_id IS NOT NULL
          AND source_proposed_plan_thread_id IS NOT NULL
        ORDER BY requested_at DESC, row_id DESC
        LIMIT 1
      `,
  });

  const listCheckpointRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          COALESCE(completed_at, started_at, requested_at) AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  const listRecentCheckpointRowsByThread = SqlSchema.findAll({
    Request: ThreadCheckpointWindowLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId, limit }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          COALESCE(completed_at, started_at, requested_at) AS "completedAt"
        FROM (
          SELECT *
          FROM projection_turns
          WHERE thread_id = ${threadId}
            AND checkpoint_turn_count IS NOT NULL
          ORDER BY checkpoint_turn_count DESC
          LIMIT ${limit}
        ) AS recent_thread_checkpoints
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  const getFullThreadDiffContextRow = SqlSchema.findOneOption({
    Request: FullThreadDiffContextLookupInput,
    Result: ProjectionFullThreadDiffContextRowSchema,
    execute: ({ threadId, checkpointTurnCount }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath",
          (
            SELECT MAX(turns.checkpoint_turn_count)
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count IS NOT NULL
          ) AS "latestCheckpointTurnCount",
          (
            SELECT turns.checkpoint_ref
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count = ${checkpointTurnCount}
            LIMIT 1
          ) AS "toCheckpointRef"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  return {
    listThreadProposedPlanRowsByThread,
    getLatestClientModelSelectionRow,
    getThreadHistoryCountsRow,
    getThreadSessionRowByThread,
    getLatestTurnRowByThread,
    getThreadSourceProposedPlanRow,
    listCheckpointRowsByThread,
    listRecentCheckpointRowsByThread,
    getFullThreadDiffContextRow,
  };
}
