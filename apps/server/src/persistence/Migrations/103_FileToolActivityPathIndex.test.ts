import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("103_FileToolActivityPathIndex", (it) => {
  it.effect(
    "indexes file-tool activity paths in projection_thread_file_tool_fts and serves /api/view mention lookups via FTS5 without scanning activities",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        const now = "2026-12-06T00:00:00.000Z";
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          ) VALUES ('proj-1', 'Acme', '/Users/me/acme', '[]', ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
            branch, worktree_path, latest_turn_id, created_at, updated_at
          ) VALUES (
            'thread-1', 'proj-1', 'Main', '{"provider":"codex","model":"gpt-5"}', 'full-access',
            'default', NULL, NULL, NULL, ${now}, ${now}
          )
        `;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            'act-file', 'thread-1', NULL, 'tool', 'tool.completed', 'Read file',
            '{"itemType":"file_read","input":{"file_path":"/tmp/export-report.pdf"}}',
            1, ${now}
          )
        `;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            'act-cmd', 'thread-1', NULL, 'tool', 'tool.completed', 'Ran command',
            '{"itemType":"command_execution","detail":"cat /tmp/export-report.pdf"}',
            2, ${now}
          )
        `;

        // Only the file_read tool activity is indexed; command_execution is skipped.
        const indexed = yield* sql<{ readonly activityId: string }>`
          SELECT a.activity_id AS "activityId"
          FROM projection_thread_activities AS a
          WHERE a.rowid IN (
            SELECT rowid FROM projection_thread_file_tool_fts
            WHERE projection_thread_file_tool_fts MATCH '"export-report.pdf"'
          )
        `;
        assert.deepEqual(
          indexed.map((row) => row.activityId),
          ["act-file"],
        );

        // Verify EXPLAIN QUERY PLAN for both /api/view mention queries uses FTS5.
        const activityPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT a.activity_id
          FROM projection_thread_activities AS a
          INNER JOIN projection_threads AS t ON t.thread_id = a.thread_id
          WHERE a.rowid IN (
            SELECT rowid FROM projection_thread_file_tool_fts
            WHERE projection_thread_file_tool_fts MATCH '"export-report.pdf"'
          )
            AND t.deleted_at IS NULL
            AND a.kind IN ('tool.started', 'tool.updated', 'tool.completed')
          ORDER BY a.created_at DESC
          LIMIT 200
        `;
        assert.ok(
          activityPlan.some((row) => row.detail.includes("projection_thread_file_tool_fts")),
        );
        assert.ok(
          activityPlan.every(
            (row) => !row.detail.includes("idx_projection_thread_activities_thread_created"),
          ),
        );

        const messagePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT m.message_id
          FROM projection_thread_messages AS m
          INNER JOIN projection_threads AS t ON t.thread_id = m.thread_id
          WHERE m.rowid IN (
            SELECT rowid FROM projection_thread_messages_fts
            WHERE projection_thread_messages_fts MATCH '"export-report.pdf"'
          )
            AND t.deleted_at IS NULL
            AND m.role = 'assistant'
          ORDER BY m.created_at DESC
          LIMIT 200
        `;
        assert.ok(messagePlan.some((row) => row.detail.includes("projection_thread_messages_fts")));

        // Deleting the activity removes it from FTS via the delete trigger.
        yield* sql`DELETE FROM projection_thread_activities WHERE activity_id = 'act-file'`;
        const afterDelete = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM projection_thread_file_tool_fts
        `;
        assert.strictEqual(afterDelete[0]?.count, 0);
      }),
  );
});
