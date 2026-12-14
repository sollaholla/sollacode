import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { openUserInputActivityIds } from "../OpenUserInputActivities.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("105_OpenUserInputAndSparkTeamIndexes", (it) => {
  it.effect(
    "backfills and trigger-maintains user_input_request_id and indexes open user-input + team chatter queries",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 104 });

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          ) VALUES (
            'project-1', 'Project 1', '/tmp/project-1', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
            branch, worktree_path, latest_turn_id, created_at, updated_at
          ) VALUES (
            'thread-1', 'project-1', 'Thread 1', '{"provider":"codex","model":"gpt-5"}', 'full-access', 'default',
            NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
          )
        `;

        // Pre-migration activities: one open, one resolved, one settled by stale failure, one non-stale failure.
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          ) VALUES
            ('act-req-1', 'thread-1', NULL, 'info', 'user-input.requested', 'Ask 1', '{"requestId":"req-1"}', '2026-01-01T00:00:01.000Z'),
            ('act-req-2', 'thread-1', NULL, 'info', 'user-input.requested', 'Ask 2', '{"requestId":"req-2"}', '2026-01-01T00:00:02.000Z'),
            ('act-res-2', 'thread-1', NULL, 'info', 'user-input.resolved', 'Answered 2', '{"requestId":"req-2"}', '2026-01-01T00:00:03.000Z'),
            ('act-req-3', 'thread-1', NULL, 'info', 'user-input.requested', 'Ask 3', '{"requestId":"req-3"}', '2026-01-01T00:00:04.000Z'),
            ('act-fail-3', 'thread-1', NULL, 'error', 'provider.user-input.respond.failed', 'Stale', '{"requestId":"req-3","detail":"Unknown pending user-input request"}', '2026-01-01T00:00:05.000Z'),
            ('act-req-4', 'thread-1', NULL, 'info', 'user-input.requested', 'Ask 4', '{"requestId":"req-4"}', '2026-01-01T00:00:06.000Z'),
            ('act-fail-4', 'thread-1', NULL, 'error', 'provider.user-input.respond.failed', 'Transient', '{"requestId":"req-4","detail":"network hiccup"}', '2026-01-01T00:00:07.000Z')
        `;

        yield* runMigrations({ toMigrationInclusive: 105 });

        const openBefore = yield* openUserInputActivityIds(sql, "thread-1");
        assert.deepEqual(openBefore.map((row) => row.activity_id).toSorted(), [
          "act-req-1",
          "act-req-4",
        ]);

        // Post-migration insert triggers settle req-1 and open req-5 automatically.
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          ) VALUES
            ('act-res-1', 'thread-1', NULL, 'info', 'user-input.resolved', 'Answered 1', '{"requestId":"req-1"}', '2026-01-01T00:00:08.000Z'),
            ('act-req-5', 'thread-1', NULL, 'info', 'user-input.requested', 'Ask 5', '{"requestId":"req-5"}', '2026-01-01T00:00:09.000Z')
        `;
        const openAfter = yield* openUserInputActivityIds(sql, "thread-1");
        assert.deepEqual(openAfter.map((row) => row.activity_id).toSorted(), [
          "act-req-4",
          "act-req-5",
        ]);

        // Once a newer turn starts on the thread after a previous turn's question,
        // those older un-answered requests are superseded and no longer reported open.
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json
          ) VALUES (
            'thread-1', 'turn-newer', 'msg-newer', 'running', '2026-01-01T00:00:10.000Z', '[]'
          )
        `;
        const openAfterNewerTurn = yield* openUserInputActivityIds(sql, "thread-1");
        assert.deepEqual(openAfterNewerTurn, []);

        const openPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN ${openUserInputActivityIds(sql, "thread-1")}
        `;
        assert.isTrue(
          openPlan.some((row) =>
            row.detail.includes("idx_projection_thread_activities_user_input_req"),
          ),
          `Expected openUserInputActivityIds to use idx_projection_thread_activities_user_input_req, got: ${openPlan.map((row) => row.detail).join("; ")}`,
        );

        const chatterPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT created_at AS "createdAt" FROM projection_thread_messages
          WHERE sender_thread_id IS NOT NULL
            AND (sender_thread_title IS NULL OR substr(sender_thread_title, -11) <> ' · Messages')
          ORDER BY created_at DESC LIMIT 1
        `;
        assert.isTrue(
          chatterPlan.some((row) =>
            row.detail.includes("idx_projection_thread_messages_team_chatter"),
          ),
          `Expected team chatter query to use idx_projection_thread_messages_team_chatter, got: ${chatterPlan.map((row) => row.detail).join("; ")}`,
        );
      }).pipe(Effect.provide(Layer.empty)),
  );
});
