import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("104_ProjectionTurnsAutomatedFlag", (it) => {
  it.effect(
    "backfills projection_turns.is_automated and keeps it synchronized via triggers on turns and messages",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Run migrations up to 103, seed pre-existing rows, then run 104 to verify backfill.
        yield* runMigrations({ toMigrationInclusive: 103 });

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
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, input_origin
          ) VALUES
            ('msg-human', 'thread-1', 'turn-human', 'user', 'Build the feature', 0, ${now}, ${now}, NULL),
            ('msg-loop', 'thread-1', 'turn-loop', 'user', 'Next step', 0, ${now}, ${now}, 'agent-loop'),
            ('msg-continue', 'thread-1', 'turn-continue', 'user', 'Continue', 0, ${now}, ${now}, NULL)
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
            checkpoint_status, checkpoint_files_json
          ) VALUES
            ('thread-1', 'turn-human', 'msg-human', NULL, 'completed', ${now}, ${now}, ${now}, 1, NULL, NULL, '[]'),
            ('thread-1', 'turn-loop', 'msg-loop', NULL, 'completed', ${now}, ${now}, ${now}, 2, NULL, NULL, '[]'),
            ('thread-1', 'turn-continue', 'msg-continue', NULL, 'completed', ${now}, ${now}, ${now}, 3, NULL, NULL, '[]'),
            ('thread-1', 'turn-vm', 'vm-task:123', NULL, 'completed', ${now}, ${now}, ${now}, 4, NULL, NULL, '[]')
        `;

        yield* runMigrations();

        const backfilled = yield* sql<{ readonly turnId: string; readonly isAutomated: number }>`
          SELECT turn_id AS "turnId", is_automated AS "isAutomated"
          FROM projection_turns
          ORDER BY checkpoint_turn_count ASC
        `;
        assert.deepEqual(backfilled, [
          { turnId: "turn-human", isAutomated: 0 },
          { turnId: "turn-loop", isAutomated: 1 },
          { turnId: "turn-continue", isAutomated: 1 },
          { turnId: "turn-vm", isAutomated: 1 },
        ]);

        // Verify trigger on AFTER INSERT projection_turns for automated pending_message_id.
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
            checkpoint_status, checkpoint_files_json
          ) VALUES
            ('thread-1', 'turn-check', 'project-check:nightly', NULL, 'completed', ${now}, ${now}, ${now}, 5, NULL, NULL, '[]'),
            ('thread-1', 'turn-late', 'msg-late', NULL, 'running', ${now}, ${now}, NULL, 6, NULL, NULL, '[]')
        `;

        // Late-arriving automated message updates the already-inserted turn via trigger.
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, input_origin
          ) VALUES (
            'msg-late', 'thread-1', 'turn-late', 'user',
            'Continue working until the task is complete and verified.', 0, ${now}, ${now}, NULL
          )
        `;

        const triggered = yield* sql<{ readonly turnId: string; readonly isAutomated: number }>`
          SELECT turn_id AS "turnId", is_automated AS "isAutomated"
          FROM projection_turns
          WHERE turn_id IN ('turn-check', 'turn-late')
          ORDER BY checkpoint_turn_count ASC
        `;
        assert.deepEqual(triggered, [
          { turnId: "turn-check", isAutomated: 1 },
          { turnId: "turn-late", isAutomated: 1 },
        ]);

        // Updating a message back to normal human text clears is_automated via update trigger.
        yield* sql`
          UPDATE projection_thread_messages
          SET text = 'Manual follow-up', input_origin = NULL
          WHERE message_id = 'msg-late'
        `;
        const afterUpdate = yield* sql<{ readonly isAutomated: number }>`
          SELECT is_automated AS "isAutomated"
          FROM projection_turns
          WHERE turn_id = 'turn-late'
        `;
        assert.strictEqual(afterUpdate[0]?.isAutomated, 0);
      }),
  );
});
