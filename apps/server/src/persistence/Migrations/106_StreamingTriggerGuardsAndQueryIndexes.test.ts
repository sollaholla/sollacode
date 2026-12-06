import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("106_StreamingTriggerGuardsAndQueryIndexes", (it) => {
  it.effect(
    "skips FTS5 and storage churn during streaming deltas, indexes cleanly on finalization, and indexes tool/approval queries",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 106 });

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

        // Insert a streaming assistant message and stream 200 chunks into it.
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          ) VALUES ('msg-stream', 'thread-1', 'turn-1', 'assistant', 'alpha ', 1, ${now}, ${now})
        `;
        let accumulated = "alpha ";
        for (let i = 0; i < 200; i += 1) {
          accumulated += `chunk_${i}_sentinel `;
          yield* sql`
            UPDATE projection_thread_messages
            SET text = ${accumulated}, updated_at = ${now}
            WHERE message_id = 'msg-stream'
          `;
        }

        // While streaming, FTS5 and storage accounting must remain untouched.
        const ftsWhileStreaming = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM projection_thread_messages_fts
          WHERE projection_thread_messages_fts MATCH '"chunk_199_sentinel"'
        `;
        assert.equal(ftsWhileStreaming[0]?.count, 0);

        const storageWhileStreaming = yield* sql<{ readonly messageCount: number }>`
          SELECT message_count AS "messageCount"
          FROM projection_thread_storage
          WHERE thread_id = 'thread-1'
        `;
        assert.equal(storageWhileStreaming[0]?.messageCount ?? 0, 0);

        // Finalize `is_streaming = 0`: FTS5 and storage update once cleanly.
        yield* sql`
          UPDATE projection_thread_messages
          SET is_streaming = 0, updated_at = ${now}
          WHERE message_id = 'msg-stream'
        `;
        const ftsAfterFinalize = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM projection_thread_messages_fts
          WHERE projection_thread_messages_fts MATCH '"chunk_199_sentinel"'
        `;
        assert.equal(ftsAfterFinalize[0]?.count, 1);

        const storageAfterFinalize = yield* sql<{
          readonly messageCount: number;
          readonly messageBytes: number;
        }>`
          SELECT message_count AS "messageCount", message_bytes AS "messageBytes"
          FROM projection_thread_storage
          WHERE thread_id = 'thread-1'
        `;
        assert.equal(storageAfterFinalize[0]?.messageCount, 1);
        assert.equal(storageAfterFinalize[0]?.messageBytes, Buffer.byteLength(accumulated));

        // Subsequent edit on finalized message updates FTS5 cleanly.
        yield* sql`
          UPDATE projection_thread_messages
          SET text = 'edited_final_token'
          WHERE message_id = 'msg-stream'
        `;
        const oldGone = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM projection_thread_messages_fts
          WHERE projection_thread_messages_fts MATCH '"chunk_199_sentinel"'
        `;
        const newFound = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM projection_thread_messages_fts
          WHERE projection_thread_messages_fts MATCH '"edited_final_token"'
        `;
        assert.equal(oldGone[0]?.count, 0);
        assert.equal(newFound[0]?.count, 1);

        // Verify EXPLAIN QUERY PLAN uses the new partial expression indexes.
        const toolPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          DELETE FROM projection_thread_activities
          WHERE thread_id = 'thread-1'
            AND kind = 'tool.updated'
            AND created_at >= ${now}
            AND json_extract(payload_json, '$.data.toolCallId') = 'call-1'
        `;
        assert.isTrue(
          toolPlan.some((row) => row.detail.includes("idx_projection_thread_activities_tool_call")),
          `Expected tool.updated delete to use idx_projection_thread_activities_tool_call, got: ${toolPlan.map((r) => r.detail).join("; ")}`,
        );

        const approvalPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT a.activity_id
          FROM projection_thread_activities a
          WHERE a.thread_id = 'thread-1'
            AND a.kind = 'approval.requested'
            AND json_extract(a.payload_json, '$.requestId') = 'req-1'
          ORDER BY a.created_at DESC, a.activity_id DESC
          LIMIT 1
        `;
        assert.isTrue(
          approvalPlan.some((row) =>
            row.detail.includes("idx_projection_thread_activities_approval_req"),
          ),
          `Expected approval lookup to use idx_projection_thread_activities_approval_req, got: ${approvalPlan.map((r) => r.detail).join("; ")}`,
        );
      }).pipe(Effect.provide(Layer.empty)),
  );
});
