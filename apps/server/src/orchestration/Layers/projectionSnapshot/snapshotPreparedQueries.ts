import { PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import { NonNegativeInt, ThreadId } from "@t3tools/contracts";
import { isHeldMessageId } from "@t3tools/shared/heldMessages";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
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
  ProjectionThreadSearchRequest,
  ProjectionThreadSearchRow,
  WorkspaceRootLookupInput,
  ProjectIdLookupInput,
  ThreadIdLookupInput,
  ThreadMessageLookupInput,
  ThreadDeliveredMessagesInput,
  ThreadTurnLookupInput,
  ProjectionThreadTurnStartContextRowSchema,
  ProjectionDeliveredMessageRowSchema,
  ThreadTurnStartContextLookupInput,
  ProjectionProviderTurnByIdRowSchema,
  ProjectionProviderTurnForMessageRowSchema,
  ProjectionLatestTurnStartContextRowSchema,
  ProjectionProjectLookupRowSchema,
  ProjectionThreadIdLookupRowSchema,
  ProjectionThreadCheckpointContextThreadRowSchema,
  clientHeldMessageQueueStates,
  type heldMessageQueueStates,
  heldMessageReceiptStates,
  toPersistenceSqlOrDecodeError,
} from "./rowSchemas.ts";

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
          completed_at AS "completedAt"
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

  const searchActiveThreadTitleRows = SqlSchema.findAll({
    Request: Schema.Struct({ pattern: Schema.String, limit: Schema.Int }),
    Result: ProjectionThreadSearchRow,
    execute: ({ pattern, limit }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          'user' AS source,
          threads.title AS "matchText",
          threads.updated_at AS "messageCreatedAt",
          threads.title AS "threadTitle",
          threads.archived_at IS NOT NULL AS archived
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.deleted_at IS NULL
          AND projects.deleted_at IS NULL
          AND threads.title LIKE ${pattern} ESCAPE '!'
        ORDER BY
          archived ASC,
          threads.updated_at DESC,
          threads.thread_id ASC
        LIMIT ${limit}
      `,
  });

  const searchActiveThreadRows = SqlSchema.findAll({
    Request: ProjectionThreadSearchRequest,
    Result: ProjectionThreadSearchRow,
    execute: ({ pattern, ftsQuery, limit }) =>
      sql`
        WITH ranked AS (
          SELECT
            threads.thread_id AS thread_id,
            threads.project_id AS project_id,
            threads.title AS thread_title,
            threads.archived_at IS NOT NULL AS archived,
            CASE messages.role
              WHEN 'user' THEN 'user'
              ELSE 'assistant'
            END AS source,
            messages.text AS match_text,
            messages.created_at AS message_created_at,
            CASE messages.role
              WHEN 'user' THEN 0
              ELSE 1
            END AS match_rank,
            threads.updated_at AS thread_updated_at,
            ROW_NUMBER() OVER (
              PARTITION BY threads.thread_id
              ORDER BY
                CASE messages.role
                  WHEN 'user' THEN 0
                  ELSE 1
                END ASC,
                messages.created_at DESC,
                messages.message_id ASC
            ) AS thread_match_rank
          FROM projection_thread_messages AS messages
          INNER JOIN projection_threads AS threads
            ON threads.thread_id = messages.thread_id
          INNER JOIN projection_projects AS projects
            ON projects.project_id = threads.project_id
          WHERE threads.deleted_at IS NULL
            AND projects.deleted_at IS NULL
            AND messages.is_streaming = 0
            AND (
              messages.role = 'user'
              OR (
                messages.role = 'assistant'
                AND messages.message_id IN (
                  SELECT turns.assistant_message_id
                  FROM projection_turns AS turns
                  WHERE turns.assistant_message_id IS NOT NULL
                )
              )
            )
            AND messages.rowid IN (
              SELECT rowid
              FROM projection_thread_messages_fts
              WHERE projection_thread_messages_fts MATCH ${ftsQuery ?? ""}
            )
            AND messages.text LIKE ${pattern} ESCAPE '!'
        )
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          source,
          match_text AS "matchText",
          message_created_at AS "messageCreatedAt",
          thread_title AS "threadTitle",
          archived
        FROM ranked
        WHERE thread_match_rank = 1
        ORDER BY
          archived ASC,
          match_rank ASC,
          thread_updated_at DESC,
          thread_id ASC
        LIMIT ${limit}
      `,
  });

  const getActiveProjectRowByWorkspaceRoot = SqlSchema.findOneOption({
    Request: WorkspaceRootLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ workspaceRoot }) =>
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
        WHERE workspace_root = ${workspaceRoot}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, project_id ASC
        LIMIT 1
      `,
  });

  const getActiveProjectRowById = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ projectId }) =>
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
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getFirstActiveThreadIdByProject = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionThreadIdLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          thread_id AS "threadId"
        FROM projection_threads
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
        LIMIT 1
      `,
  });

  const getThreadCheckpointContextThreadRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadCheckpointContextThreadRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getActiveThreadRowById = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadDbRowSchema,
    execute: ({ threadId }) =>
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
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        LIMIT 1
      `,
  });

  const getLatestTurnStartContextRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestTurnStartContextRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          json_extract(events.payload_json, '$.interactionMode') AS "interactionMode"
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
        JOIN orchestration_events events
          ON events.aggregate_kind = 'thread'
          AND events.stream_id = threads.thread_id
          AND events.event_type = 'thread.turn-start-requested'
          AND json_extract(events.payload_json, '$.messageId') = COALESCE(
            turns.pending_message_id,
            (
              SELECT prior.pending_message_id
              FROM projection_turns AS prior
              WHERE prior.thread_id = turns.thread_id
                AND prior.turn_id IS NOT NULL
                AND prior.turn_id <> turns.turn_id
                AND prior.pending_message_id IS NOT NULL
                AND prior.row_id < turns.row_id
              ORDER BY prior.row_id DESC
              LIMIT 1
            )
          )
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        ORDER BY events.sequence DESC
        LIMIT 1
      `,
  });

  /**
   * Delivery receipts straight from the activity projection, unbounded.
   *
   * The carry walk in ProviderCommandReactor decides "was this message already
   * delivered?" and its other answer - did the message start a provider turn -
   * is durable. A message steered into an ALREADY-RUNNING turn never starts one,
   * so its only proof is a `message.delivered` (or `provider.queue.promoted`)
   * activity, and reading that from the bounded thread snapshot made the proof
   * age out: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT is 200 rows, which on a
   * tool-heavy thread is minutes against a 45-minute carry window. Once the
   * receipt scrolled out the message looked undelivered again and was re-folded
   * into every later turn, so the same text arrived two, three, N times.
   *
   * Indexed by (thread_id, kind, created_at, activity_id) - migration 036.
   * Control actions instead use the indexed event-log range: activity sequence
   * is a provider-session cursor and cannot be compared with command order.
   */
  const getDeliveredMessageRows = SqlSchema.findAll({
    Request: Schema.Struct({
      ...ThreadDeliveredMessagesInput.fields,
      sequenceWindow: Schema.optionalKey(
        Schema.Struct({
          after: NonNegativeInt,
          before: NonNegativeInt,
        }),
      ),
    }),
    Result: ProjectionDeliveredMessageRowSchema,
    execute: ({ threadId, since, sequenceWindow }) =>
      sequenceWindow === undefined
        ? sql`
            SELECT kind, payload_json AS "payload"
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND kind IN ('message.delivered', 'provider.queue.promoted')
              AND created_at >= ${since}
          `
        : sql`
            SELECT json_extract(payload_json, '$.activity.kind') AS kind,
              json_extract(payload_json, '$.activity.payload') AS "payload"
            FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
              AND sequence > ${sequenceWindow.after}
              AND sequence < ${sequenceWindow.before}
              AND event_type = 'thread.activity-appended'
              AND json_extract(payload_json, '$.activity.kind')
                IN ('message.delivered', 'provider.queue.promoted')
          `,
  });

  /**
   * Every delivery and removal receipt since `since`, for
   * {@link heldMessageReceiptStates}. A few thousand small rows on the largest
   * thread; pinned to the kind index so it never walks the thread's activities.
   */
  const listHeldMessageReceiptRows = SqlSchema.findAll({
    Request: ThreadDeliveredMessagesInput,
    Result: ProjectionDeliveredMessageRowSchema,
    execute: ({ threadId, since }) =>
      sql`
        SELECT
          kind,
          payload_json AS "payload"
        FROM projection_thread_activities
          INDEXED BY idx_projection_thread_activities_thread_kind_created_id
        WHERE thread_id = ${threadId}
          AND kind IN (
            'message.delivered',
            'provider.queue.promoted',
            'queue.message-removed',
            'queue.messages-cancelled'
          )
          AND created_at >= ${since}
      `,
  });

  /**
   * Queue states for the held messages in a window of message rows: the work
   * obligation when one is left, otherwise the receipts. Messages neither can
   * answer stay unstamped, as before — including one whose obligation the
   * projector has not written yet.
   */
  const resolveHeldMessageQueueStates = (
    threadId: ThreadId,
    messageRows: ReadonlyArray<{ readonly messageId: string; readonly createdAt: string }>,
    obligationRows: Parameters<typeof heldMessageQueueStates>[0],
    operation: string,
  ) =>
    Effect.gen(function* () {
      const states = clientHeldMessageQueueStates(obligationRows);
      let since: string | null = null;
      for (const row of messageRows) {
        if (!isHeldMessageId(row.messageId) || states.has(row.messageId)) continue;
        if (since === null || row.createdAt < since) since = row.createdAt;
      }
      if (since === null) return states;
      const receiptRows = yield* listHeldMessageReceiptRows({ threadId, since }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            `ProjectionSnapshotQuery.${operation}:listHeldReceipts:query`,
            `ProjectionSnapshotQuery.${operation}:listHeldReceipts:decodeRows`,
          ),
        ),
      );
      for (const [messageId, state] of heldMessageReceiptStates(receiptRows)) {
        if (!states.has(messageId)) states.set(messageId, state);
      }
      return states;
    });

  const getThreadTurnStartContextRow = SqlSchema.findOneOption({
    Request: ThreadTurnStartContextLookupInput,
    Result: ProjectionThreadTurnStartContextRowSchema,
    execute: ({ threadId, messageId, targetTurnId }) =>
      sql`
        SELECT
          events.payload_json AS payload,
          events.sequence AS sequence,
          EXISTS (
            SELECT 1
            FROM orchestration_events AS later
            INNER JOIN projection_thread_messages AS later_message
              ON later_message.message_id = json_extract(later.payload_json, '$.messageId')
              AND later_message.thread_id = events.stream_id
              AND later_message.role = 'user'
              -- Scheduled tasks, browser cleanup, and resolved-blocker prompts
              -- use the agent-loop origin but still own the next work slot.
              -- Resumes and queued project cleanup do not supersede active work.
              AND later_message.message_id NOT LIKE 'agent-auto-resume-message:%'
              AND later_message.message_id NOT LIKE 'startup-auto-resume-message:%'
              AND later_message.message_id NOT GLOB ${`${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}*`}
            WHERE later.aggregate_kind = 'thread'
              AND later.stream_id = events.stream_id
              AND later.event_type = 'thread.turn-start-requested'
              -- Editing/removing a queued message withdraws that intent. Its
              -- durable removal receipt must not suppress the active turn's resume.
              AND NOT EXISTS (
                SELECT 1 FROM projection_thread_activities AS removed
                WHERE removed.thread_id = later.stream_id
                  AND removed.kind = 'queue.message-removed'
                  AND json_extract(removed.payload_json, '$.messageId') =
                    json_extract(later.payload_json, '$.messageId')
              )
              AND later.sequence > events.sequence
              -- Delivery receipts come from the activity projection, indexed by
              -- (thread, kind). The same test against the raw event stream walked
              -- every activity event of the thread — an 8-second scan on a
              -- 550k-event thread, paid on every queued delivery before the
              -- provider was even started (2026-09-01), long enough for the user
              -- to press Stop and cancel the message.
              AND NOT EXISTS (
                SELECT 1
                FROM projection_thread_activities AS absorbed
                WHERE absorbed.thread_id = later.stream_id
                  AND absorbed.kind = 'message.delivered'
                  AND json_extract(absorbed.payload_json, '$.messageId') =
                    json_extract(later.payload_json, '$.messageId')
                  AND (
                    (${targetTurnId ?? null} IS NULL AND absorbed.turn_id = source_turn.turn_id)
                    OR (
                      ${targetTurnId ?? null} IS NOT NULL
                      AND EXISTS (
                        SELECT 1
                        FROM projection_turns AS target_turn
                        INNER JOIN projection_turns AS prior_source_turn
                          ON prior_source_turn.row_id = (
                            SELECT candidate.row_id
                            FROM projection_turns AS candidate
                            WHERE candidate.thread_id = target_turn.thread_id
                              AND candidate.turn_id IS NOT NULL
                              AND candidate.pending_message_id =
                                json_extract(events.payload_json, '$.messageId')
                              AND candidate.row_id <= target_turn.row_id
                            ORDER BY candidate.row_id DESC
                            LIMIT 1
                          )
                        INNER JOIN projection_turns AS lineage_turn
                          ON lineage_turn.thread_id = target_turn.thread_id
                          AND lineage_turn.turn_id = absorbed.turn_id
                          AND lineage_turn.row_id >= prior_source_turn.row_id
                          AND lineage_turn.row_id <= target_turn.row_id
                          AND (
                            lineage_turn.row_id = prior_source_turn.row_id
                            OR lineage_turn.pending_message_id IS NULL
                          )
                        WHERE target_turn.thread_id = later.stream_id
                          AND target_turn.turn_id = ${targetTurnId ?? null}
                          AND NOT EXISTS (
                            SELECT 1
                            FROM projection_turns AS intervening
                            WHERE intervening.thread_id = target_turn.thread_id
                              AND intervening.turn_id IS NOT NULL
                              AND intervening.pending_message_id IS NOT NULL
                              AND intervening.row_id > prior_source_turn.row_id
                              AND intervening.row_id <= target_turn.row_id
                          )
                      )
                    )
                  )
              )
          ) AS "hasLaterRealUserTurn",
          source_turn.turn_id AS "providerTurnId",
          source_turn.state AS "providerTurnState"
        FROM orchestration_events AS events
        LEFT JOIN projection_turns AS source_turn
          -- One source message can have several native attempts after recovery.
          -- Match the latest attempt, as getThreadProviderTurnForMessage does,
          -- so its absorbed follow-ups cannot falsely supersede its own resume.
          ON source_turn.row_id = (
            SELECT candidate.row_id
            FROM projection_turns AS candidate
            WHERE candidate.thread_id = events.stream_id
              AND candidate.pending_message_id = json_extract(events.payload_json, '$.messageId')
              AND candidate.turn_id IS NOT NULL
            ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
            LIMIT 1
          )
        WHERE events.aggregate_kind = 'thread'
          AND events.stream_id = ${threadId}
          AND events.event_type = 'thread.turn-start-requested'
          AND json_extract(events.payload_json, '$.messageId') = ${messageId}
        ORDER BY events.sequence DESC
        LIMIT 1
      `,
  });

  const getThreadProviderTurnForMessageRow = SqlSchema.findOneOption({
    Request: ThreadMessageLookupInput,
    Result: ProjectionProviderTurnForMessageRowSchema,
    execute: ({ threadId, messageId }) =>
      sql`
        SELECT
          turn_id AS "turnId",
          state,
          pending_message_id AS "sourceMessageId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND pending_message_id = ${messageId}
          AND turn_id IS NOT NULL
        ORDER BY COALESCE(started_at, requested_at) DESC, row_id DESC
        LIMIT 1
      `,
  });

  const getThreadProviderTurnByIdRow = SqlSchema.findOneOption({
    Request: ThreadTurnLookupInput,
    Result: ProjectionProviderTurnByIdRowSchema,
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT
          current_turn.turn_id AS "turnId",
          current_turn.state,
          current_turn.pending_message_id AS "sourceMessageId",
          CASE
            WHEN current_turn.pending_message_id IS NULL THEN (
              SELECT prior_turn.pending_message_id
              FROM projection_turns AS prior_turn
              WHERE prior_turn.thread_id = current_turn.thread_id
                AND prior_turn.turn_id IS NOT NULL
                AND prior_turn.turn_id <> current_turn.turn_id
                AND prior_turn.pending_message_id IS NOT NULL
                AND prior_turn.row_id < current_turn.row_id
              ORDER BY prior_turn.row_id DESC
              LIMIT 1
            )
            ELSE NULL
          END AS "inheritedSourceMessageId"
        FROM projection_turns AS current_turn
        WHERE current_turn.thread_id = ${threadId}
          AND current_turn.turn_id = ${turnId}
        LIMIT 1
      `,
  });

  // The active turn, or the latest turn when none runs, with its input message's delegation.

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
    searchActiveThreadTitleRows,
    searchActiveThreadRows,
    getActiveProjectRowByWorkspaceRoot,
    getActiveProjectRowById,
    getFirstActiveThreadIdByProject,
    getThreadCheckpointContextThreadRow,
    getActiveThreadRowById,
    getLatestTurnStartContextRow,
    getDeliveredMessageRows,
    listHeldMessageReceiptRows,
    resolveHeldMessageQueueStates,
    getThreadTurnStartContextRow,
    getThreadProviderTurnForMessageRow,
    getThreadProviderTurnByIdRow,
  };
}

export type SnapshotPreparedQueries = ReturnType<typeof makeSnapshotPreparedQueries>;
