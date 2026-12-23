import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import {
  ProjectionProjectDbRowSchema,
  ProjectionThreadMessageDbRowSchema,
  ProjectionThreadProposedPlanDbRowSchema,
  ProjectionThreadDbRowSchema,
  ProjectionThreadActivityDbRowSchema,
  ProjectionThreadSessionDbRowSchema,
  ProjectionCheckpointDbRowSchema,
  ProjectionLatestTurnDbRowSchema,
  ProjectionLatestToolDbRowSchema,
  ProjectionStateDbRowSchema,
  ProjectionCountsRowSchema,
} from "./rowSchemas.ts";
import { makeSnapshotLookupPreparedQueries } from "./snapshotLookupPreparedQueries.ts";

export function makeSnapshotPreparedQueries(sql: SqlClient.SqlClient) {
  const listProjectRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectDbRowSchema,
    execute: () =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        ORDER BY created_at ASC, project_id ASC
      `,
  });

  const listThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          previous_titles_json AS "previousTitles",
          created_by_thread_id AS "createdByThreadId",
          browser_profile_thread_id AS "browserProfileThreadId",
          is_side_chat AS "isSideChat",
          side_chat_parent_thread_id AS "sideChatParentThreadId",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          pending_work_kind AS "pendingWorkKind",
          pending_work_state AS "pendingWorkState",
          pending_work_since AS "pendingWorkSince",
          pending_work_waiting_for AS "pendingWorkWaitingFor",
          pending_work_slot_wait_json AS "pendingWorkSlotWaitJson",
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listActiveThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          previous_titles_json AS "previousTitles",
          created_by_thread_id AS "createdByThreadId",
          browser_profile_thread_id AS "browserProfileThreadId",
          is_side_chat AS "isSideChat",
          side_chat_parent_thread_id AS "sideChatParentThreadId",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          pending_work_kind AS "pendingWorkKind",
          pending_work_state AS "pendingWorkState",
          pending_work_since AS "pendingWorkSince",
          pending_work_waiting_for AS "pendingWorkWaitingFor",
          pending_work_slot_wait_json AS "pendingWorkSlotWaitJson",
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY project_id ASC, created_at ASC, thread_id ASC
      `,
  });

  const listArchivedThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          previous_titles_json AS "previousTitles",
          created_by_thread_id AS "createdByThreadId",
          browser_profile_thread_id AS "browserProfileThreadId",
          is_side_chat AS "isSideChat",
          side_chat_parent_thread_id AS "sideChatParentThreadId",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          pending_work_kind AS "pendingWorkKind",
          pending_work_state AS "pendingWorkState",
          pending_work_since AS "pendingWorkSince",
          pending_work_waiting_for AS "pendingWorkWaitingFor",
          pending_work_slot_wait_json AS "pendingWorkSlotWaitJson",
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NOT NULL
        ORDER BY project_id ASC, archived_at DESC, thread_id DESC
      `,
  });

  const listThreadMessageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: () =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          input_origin AS "inputOrigin",
          sender_thread_id AS "senderThreadId",
          sender_thread_title AS "senderThreadTitle",
          delegation_id AS "delegationId",
          voice_transcript AS "voiceTranscript",
          reply_to_message_id AS "replyToMessageId",
          reply_to_excerpt AS "replyToExcerpt",
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        ORDER BY thread_id ASC, created_at ASC, message_id ASC
      `,
  });

  const listThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: () =>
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
        ORDER BY thread_id ASC, created_at ASC, plan_id ASC
      `,
  });

  const listThreadActivityRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        ORDER BY
          thread_id ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          failure_kind AS "failureKind",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `,
  });

  const listActiveThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.provider_session_id AS "providerSessionId",
          sessions.provider_thread_id AS "providerThreadId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.failure_kind AS "failureKind",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listArchivedThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.provider_session_id AS "providerSessionId",
          sessions.provider_thread_id AS "providerThreadId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.failure_kind AS "failureKind",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listCheckpointRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCheckpointDbRowSchema,
    execute: () =>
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
        WHERE checkpoint_turn_count IS NOT NULL
        ORDER BY thread_id ASC, checkpoint_turn_count ASC
      `,
  });

  const listLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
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
        CROSS JOIN projection_turns turns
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
        ORDER BY turns.thread_id ASC
      `,
  });

  const listActiveLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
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
        CROSS JOIN projection_turns turns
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
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listArchivedLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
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
        CROSS JOIN projection_turns turns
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
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  // Verified via EXPLAIN QUERY PLAN: SQLite evaluates each correlated scalar
  // subquery once per active thread as a covering-index LIMIT 1 seek on
  // `idx_projection_thread_activities_thread_kind_created_id`, then joins
  // `latest` by PRIMARY KEY (`activity_id=?`).
  const listActiveLatestToolRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestToolDbRowSchema,
    execute: () =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          latest.summary AS "summary",
          latest.payload_json AS "payloadJson",
          latest.created_at AS "createdAt",
          latest.activity_id AS "activityId"
        FROM projection_threads threads
        JOIN projection_thread_activities latest
          ON latest.thread_id = threads.thread_id
          AND latest.activity_id IN (
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.completed' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.updated' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.started' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1)
          )
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
      `,
  });

  const listArchivedLatestToolRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestToolDbRowSchema,
    execute: () =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          latest.summary AS "summary",
          latest.payload_json AS "payloadJson",
          latest.created_at AS "createdAt",
          latest.activity_id AS "activityId"
        FROM projection_threads threads
        JOIN projection_thread_activities latest
          ON latest.thread_id = threads.thread_id
          AND latest.activity_id IN (
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.completed' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.updated' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.started' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1)
          )
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
      `,
  });

  const listProjectionStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionStateDbRowSchema,
    execute: () =>
      sql`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence",
          updated_at AS "updatedAt"
        FROM projection_state
      `,
  });

  const readProjectionCounts = SqlSchema.findOne({
    Request: Schema.Void,
    Result: ProjectionCountsRowSchema,
    execute: () =>
      sql`
        SELECT
          (SELECT COUNT(*) FROM projection_projects) AS "projectCount",
          (SELECT COUNT(*) FROM projection_threads) AS "threadCount"
      `,
  });

  const lookupQueries = makeSnapshotLookupPreparedQueries(sql);

  return {
    listProjectRows,
    listThreadRows,
    listActiveThreadRows,
    listArchivedThreadRows,
    listThreadMessageRows,
    listThreadProposedPlanRows,
    listThreadActivityRows,
    listThreadSessionRows,
    listActiveThreadSessionRows,
    listArchivedThreadSessionRows,
    listCheckpointRows,
    listLatestTurnRows,
    listActiveLatestTurnRows,
    listArchivedLatestTurnRows,
    listActiveLatestToolRows,
    listArchivedLatestToolRows,
    listProjectionStateRows,
    readProjectionCounts,
    ...lookupQueries,
  };
}

export type SnapshotPreparedQueries = ReturnType<typeof makeSnapshotPreparedQueries>;
