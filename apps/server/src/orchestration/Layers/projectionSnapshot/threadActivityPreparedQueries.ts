import { IsoDateTime, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { openUserInputActivityIds } from "../../../persistence/OpenUserInputActivities.ts";
import {
  ProjectionLatestToolDbRowSchema,
  ProjectionTaskTitleRowSchema,
  ProjectionThreadActivityDbRowSchema,
  ThreadActivityHistoryLookupInput,
  ThreadActivityLookupInput,
  ThreadActivityWindowLookupInput,
  ThreadIdLookupInput,
  ThreadTaskLookupInput,
} from "./rowSchemas.ts";

export function makeThreadActivityPreparedQueries(sql: SqlClient.SqlClient) {
  const listThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) =>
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
        WHERE thread_id = ${threadId}
        ORDER BY
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listRecentThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadActivityWindowLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, limit }) =>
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
        FROM (
          SELECT
            activity_id,
            thread_id,
            turn_id,
            tone,
            kind,
            summary,
            payload_json,
            sequence,
            created_at
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY created_at DESC, activity_id DESC
          LIMIT ${limit}
        ) AS recent_thread_activities
        ORDER BY created_at ASC, activity_id ASC
      `,
  });

  const listOpenUserInputRows = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) => sql`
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
      WHERE activity_id IN (${openUserInputActivityIds(sql, threadId)})
      ORDER BY created_at ASC, activity_id ASC
    `,
  });

  const listOlderThreadActivityRows = SqlSchema.findAll({
    Request: ThreadActivityHistoryLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, beforeCreatedAt, beforeId, limit }) =>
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
        WHERE thread_id = ${threadId}
          AND (
            created_at < ${beforeCreatedAt}
            OR (created_at = ${beforeCreatedAt} AND activity_id < ${beforeId})
          )
        ORDER BY created_at DESC, activity_id DESC
        LIMIT ${limit}
      `,
  });

  // Task status must survive a busy transcript's 200-activity window. Keep
  // one row per lifecycle kind, not every progress update, with a bounded
  // task roster. Prioritize still-open tasks first and fall back to created_at
  // when sequence is NULL (Claude/Antigravity task rows), while preserving
  // terminal rows for recent tasks so reload cannot revive finished work.
  const listThreadTaskLifecycleRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, since: IsoDateTime }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, since }) => sql`
      WITH task_events AS (
        SELECT *, json_extract(payload_json, '$.taskId') AS task_id
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND kind IN ('task.started', 'task.progress', 'task.completed')
          AND created_at >= ${since}
          AND json_type(payload_json, '$.taskId') = 'text'
      ), recent_tasks AS (
        SELECT task_id FROM task_events
        GROUP BY task_id
        ORDER BY
          CASE
            WHEN MAX(CASE WHEN kind = 'task.completed' THEN created_at END) IS NULL
              OR MAX(CASE WHEN kind = 'task.started' THEN created_at END)
                > MAX(CASE WHEN kind = 'task.completed' THEN created_at END)
            THEN 1 ELSE 0
          END DESC,
          MAX(sequence) DESC,
          MAX(created_at) DESC,
          task_id DESC
        LIMIT 200
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY task_id, kind ORDER BY sequence DESC, created_at DESC, activity_id DESC
        ) AS lifecycle_rank
        FROM task_events WHERE task_id IN (SELECT task_id FROM recent_tasks)
      )
      SELECT activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
      FROM ranked WHERE lifecycle_rank = 1
      ORDER BY sequence ASC, created_at ASC, activity_id ASC
    `,
  });

  // The task checklist the plan panel shows is pinned like the task lifecycle
  // rows above: on a tool-heavy thread the 200-row window is minutes long, and
  // a list still in force used to vanish from the panel on the next reload.
  const listLatestThreadTaskListRows = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) => sql`
      SELECT activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId}
        AND kind = 'turn.plan.updated'
      ORDER BY created_at DESC, activity_id DESC
      LIMIT 1
    `,
  });

  const getThreadActivityRowById = SqlSchema.findOneOption({
    Request: ThreadActivityLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, activityId }) =>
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
        WHERE thread_id = ${threadId}
          AND activity_id = ${activityId}
        LIMIT 1
      `,
  });

  const listAnyFileToolActivityRowsMentioning = SqlSchema.findAll({
    Request: Schema.Struct({
      terms: Schema.Array(Schema.String),
      ftsQuery: Schema.NullOr(Schema.String),
    }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ terms, ftsQuery }) =>
      ftsQuery !== null
        ? sql`
            SELECT
              a.activity_id AS "activityId",
              a.thread_id AS "threadId",
              a.turn_id AS "turnId",
              a.tone,
              a.kind,
              a.summary,
              a.payload_json AS "payload",
              a.sequence,
              a.created_at AS "createdAt"
            FROM projection_thread_activities AS a
            INNER JOIN projection_threads AS t ON t.thread_id = a.thread_id
            WHERE a.rowid IN (
              SELECT rowid
              FROM projection_thread_file_tool_fts
              WHERE projection_thread_file_tool_fts MATCH ${ftsQuery}
            )
              AND t.deleted_at IS NULL
              AND a.kind IN ('tool.started', 'tool.updated', 'tool.completed')
              AND (${sql.or(terms.map((term) => sql`instr(lower(a.payload_json), ${term}) > 0`))})
            ORDER BY a.created_at DESC
            LIMIT 200
          `
        : sql`
            SELECT
              a.activity_id AS "activityId",
              a.thread_id AS "threadId",
              a.turn_id AS "turnId",
              a.tone,
              a.kind,
              a.summary,
              a.payload_json AS "payload",
              a.sequence,
              a.created_at AS "createdAt"
            FROM projection_thread_activities AS a
            INNER JOIN projection_threads AS t ON t.thread_id = a.thread_id
            WHERE t.deleted_at IS NULL
              AND a.kind IN ('tool.started', 'tool.updated', 'tool.completed')
              AND (${sql.or(terms.map((term) => sql`instr(lower(a.payload_json), ${term}) > 0`))})
            ORDER BY a.created_at DESC
            LIMIT 200
          `,
  });

  const getLatestTaskTitleRow = SqlSchema.findOneOption({
    Request: ThreadTaskLookupInput,
    Result: ProjectionTaskTitleRowSchema,
    execute: ({ threadId, taskId }) =>
      // Pinned: for `kind IN (...)` ordered by created_at the planner picks the
      // (thread_id, created_at) index and reads every activity the thread has.
      // node:sqlite is synchronous, so on a 320k-activity thread that froze the
      // whole server for 13 s per task an orphan sweep looked up (2026-10-14).
      sql`
        SELECT
          kind,
          payload_json AS "payload"
        FROM projection_thread_activities
          INDEXED BY idx_projection_thread_activities_thread_kind_created_id
        WHERE thread_id = ${threadId}
          AND kind IN ('task.started', 'task.progress')
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.taskId') = ${taskId}
        ORDER BY created_at DESC, activity_id DESC
        LIMIT 1
      `,
  });

  const listLatestToolRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestToolDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          latest.thread_id AS "threadId",
          latest.summary AS "summary",
          latest.payload_json AS "payloadJson",
          latest.created_at AS "createdAt",
          latest.activity_id AS "activityId"
        FROM projection_thread_activities latest
        WHERE latest.thread_id = ${threadId}
          AND latest.activity_id IN (
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = ${threadId} AND a.kind = 'tool.completed' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = ${threadId} AND a.kind = 'tool.updated' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = ${threadId} AND a.kind = 'tool.started' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1)
          )
      `,
  });

  return {
    listThreadActivityRowsByThread,
    listRecentThreadActivityRowsByThread,
    listOpenUserInputRows,
    listOlderThreadActivityRows,
    listThreadTaskLifecycleRows,
    listLatestThreadTaskListRows,
    getThreadActivityRowById,
    listAnyFileToolActivityRowsMentioning,
    getLatestTaskTitleRow,
    listLatestToolRowsByThread,
  };
}
