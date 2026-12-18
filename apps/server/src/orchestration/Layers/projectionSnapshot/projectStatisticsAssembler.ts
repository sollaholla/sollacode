import { TURN_USAGE_ACTIVITY_KIND } from "@t3tools/shared/turnUsage";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { toPersistenceSqlError } from "../../../persistence/Errors.ts";
import type {
  ProjectStatisticsRows,
  ProjectStatisticsThreadRow,
  ProjectStatisticsUnmeasuredTurnRow,
  ProjectStatisticsUsageRow,
} from "../../projectStatistics.ts";
import type { ProjectionSnapshotQueryShape } from "../../Services/ProjectionSnapshotQuery.ts";

export function makeProjectStatisticsAssembler(sql: SqlClient.SqlClient) {
  const getProjectStatisticsRows: NonNullable<
    ProjectionSnapshotQueryShape["getProjectStatisticsRows"]
  > = () =>
    Effect.gen(function* () {
      const projects = yield* sql<{
        readonly projectId: string;
        readonly workspaceRoot: string;
      }>`
        SELECT project_id AS "projectId", workspace_root AS "workspaceRoot"
        FROM projection_projects
        WHERE deleted_at IS NULL
        ORDER BY created_at, project_id
      `;
      const threads = yield* sql<ProjectStatisticsThreadRow>`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          threads.title AS "title",
          threads.archived_at AS "archivedAt",
          threads.updated_at AS "updatedAt",
          threads.worktree_path AS "worktreePath",
          threads.side_chat_parent_thread_id AS "sideChatParentThreadId",
          COALESCE(storage.activity_bytes, 0) + COALESCE(storage.message_bytes, 0)
            AS "historyBytes",
          COALESCE(storage.message_count, 0) AS "messages",
          (
            SELECT COUNT(*) FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id AND turns.turn_id IS NOT NULL
          ) AS "turns",
          COALESCE((
            SELECT SUM(revisions.byte_length)
            FROM thread_artifacts AS artifacts
            JOIN thread_artifact_revisions AS revisions
              ON revisions.artifact_id = artifacts.artifact_id
            WHERE artifacts.thread_id = threads.thread_id
          ), 0) AS "artifactBytes"
        FROM projection_threads AS threads
        LEFT JOIN projection_thread_storage AS storage ON storage.thread_id = threads.thread_id
        WHERE threads.deleted_at IS NULL
      `;
      // Driven from the thread list so each lookup seeks the
      // (thread_id, kind) index: one row per turn that reported usage.
      const usage = yield* sql<ProjectStatisticsUsageRow>`
        WITH classified_usage AS (
          SELECT
            activities.thread_id AS thread_id,
            COALESCE(
              json_extract(activities.payload_json, '$.providerInstanceId'),
              json_extract(activities.payload_json, '$.provider')
            ) AS provider_instance_id,
            json_extract(activities.payload_json, '$.provider') AS provider,
            substr(activities.created_at, 1, 10) AS day,
            CASE
              WHEN json_type(activities.payload_json, '$.automatedKind') = 'text'
                OR COALESCE(turns.is_automated, 0) = 1
              THEN 1
              ELSE 0
            END AS is_automated,
            activities.payload_json AS payload_json,
            user_msg.text AS user_msg_text
          FROM projection_threads AS threads
          JOIN projection_thread_activities AS activities
            ON activities.thread_id = threads.thread_id
            AND activities.kind = ${TURN_USAGE_ACTIVITY_KIND}
          LEFT JOIN projection_turns AS turns
            ON turns.thread_id = activities.thread_id
            AND turns.turn_id = activities.turn_id
          LEFT JOIN projection_thread_messages AS user_msg
            ON user_msg.message_id = turns.pending_message_id
          WHERE threads.deleted_at IS NULL
            AND json_valid(activities.payload_json)
            AND json_type(activities.payload_json, '$.provider') = 'text'
        )
        SELECT
          thread_id AS "threadId",
          provider_instance_id AS "providerInstanceId",
          provider AS "provider",
          day AS "day",
          is_automated AS "isAutomated",
          COUNT(*) AS "turns",
          SUM(COALESCE(json_extract(payload_json, '$.inputTokens'), 0)) AS "inputTokens",
          SUM(COALESCE(json_extract(payload_json, '$.cachedInputTokens'), 0)) AS "cachedInputTokens",
          SUM(COALESCE(json_extract(payload_json, '$.cacheWriteTokens'), 0)) AS "cacheWriteTokens",
          SUM(COALESCE(json_extract(payload_json, '$.outputTokens'), 0)) AS "outputTokens",
          SUM(COALESCE(json_extract(payload_json, '$.reasoningTokens'), 0)) AS "reasoningTokens",
          SUM(COALESCE(json_extract(payload_json, '$.costUsd'), 0)) AS "costUsd",
          SUM(CASE
            WHEN json_type(payload_json, '$.adeInjection.totalTokens') IN ('integer', 'real')
            THEN 1 ELSE 0
          END) AS "adeMeasuredTurns",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.sessionPolicies'), 0))
            AS "adeSessionPolicies",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.agentAndSideChatContext'), 0))
            AS "adeAgentContext",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.hostToolsHints'), 0))
            AS "adeHostTools",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.automatedPrompts'), 0))
            AS "adeAutomatedPrompts",
          SUM(CASE
            WHEN json_type(payload_json, '$.adeInjection.totalTokens') IS NULL
              AND is_automated = 1
            THEN COALESCE(length(user_msg_text), 0)
            ELSE 0
          END) AS "unmeasuredAutomatedChars"
        FROM classified_usage
        GROUP BY thread_id, provider_instance_id, provider, day, is_automated
      `;
      const unmeasuredTurns = yield* sql<ProjectStatisticsUnmeasuredTurnRow>`
        SELECT
          turns.thread_id AS "threadId",
          substr(COALESCE(turns.completed_at, turns.requested_at), 1, 10) AS "day",
          CASE
            WHEN json_valid(threads.model_selection_json) THEN COALESCE(
              json_extract(threads.model_selection_json, '$.provider'),
              json_extract(threads.model_selection_json, '$.instanceId')
            )
            ELSE NULL
          END AS "providerHint",
          COALESCE(turns.is_automated, 0) AS "isAutomated",
          COUNT(*) AS "turns",
          SUM(COALESCE(length(user_msg.text), 0)) AS "userChars",
          SUM(COALESCE(length(asst_msg.text), 0)) AS "assistantChars"
        FROM projection_threads AS threads
        JOIN projection_turns AS turns
          ON turns.thread_id = threads.thread_id
        LEFT JOIN projection_thread_messages AS user_msg
          ON user_msg.message_id = turns.pending_message_id
        LEFT JOIN projection_thread_messages AS asst_msg
          ON asst_msg.message_id = turns.assistant_message_id
        WHERE threads.deleted_at IS NULL
          AND turns.turn_id IS NOT NULL
          AND turns.state IN ('completed', 'interrupted', 'error')
          AND NOT EXISTS (
            SELECT 1 FROM projection_thread_activities AS a
            WHERE a.thread_id = turns.thread_id
              AND a.kind = ${TURN_USAGE_ACTIVITY_KIND}
              AND a.turn_id = turns.turn_id
          )
        GROUP BY turns.thread_id, "day", "providerHint", "isAutomated"
      `;
      const agents = yield* sql<{ readonly threadId: string; readonly name: string }>`
        SELECT agents.thread_id AS "threadId", agents.name AS "name"
        FROM vm_agents AS agents
        JOIN projection_threads AS threads ON threads.thread_id = agents.thread_id
        WHERE threads.deleted_at IS NULL
      `;
      const projectWorkspaceRoots: Record<string, string> = {};
      for (const project of projects) {
        projectWorkspaceRoots[project.projectId] = project.workspaceRoot;
      }
      return {
        projectIds: projects.map((project) => project.projectId),
        projectWorkspaceRoots,
        threads,
        usage,
        unmeasuredTurns,
        agents,
      } satisfies ProjectStatisticsRows;
    }).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.getProjectStatisticsRows:query"),
      ),
    );

  return {
    getProjectStatisticsRows,
  };
}
