import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

/**
 * Consolidated regression suite for historical index-only and simple schema
 * migrations (019, 029, 036, 037, 044, 050, 059, 060, 062, 071, 072, 073, 074,
 * 085, 086, 102). Running these checks in a single Vitest module avoids 15
 * redundant worker startups and full-graph imports while preserving every
 * index, query-plan, and pre-migration compatibility assertion.
 */
it.layer(NodeSqliteClient.layerMemory())("historical index migrations", (it) => {
  it.effect(
    "creates and uses historical projection, recovery, and search query indexes (019, 029, 036, 037, 050, 071, 072, 074, 102)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        const indexColumns = (name: string) =>
          sql
            .unsafe<{ readonly name: string }>(`PRAGMA index_info('${name}')`)
            .pipe(Effect.map((rows) => rows.map((row) => row.name)));

        // 019_ProjectionSnapshotLookupIndexes
        assert.deepStrictEqual(
          yield* indexColumns("idx_projection_projects_workspace_root_deleted_at"),
          ["workspace_root", "deleted_at"],
        );
        assert.deepStrictEqual(
          yield* indexColumns("idx_projection_threads_project_deleted_created"),
          ["project_id", "deleted_at", "created_at"],
        );

        // 029_ProjectionThreadDetailOrderingIndexes
        assert.deepStrictEqual(
          yield* indexColumns("idx_projection_thread_activities_thread_sequence_created_id"),
          ["thread_id", "sequence", "created_at", "activity_id"],
        );
        assert.deepStrictEqual(
          yield* indexColumns("idx_projection_thread_messages_thread_created_id"),
          ["thread_id", "created_at", "message_id"],
        );

        // 036_ProjectionThreadActivityKindIndex
        assert.deepStrictEqual(
          yield* indexColumns("idx_projection_thread_activities_thread_kind_created_id"),
          ["thread_id", "kind", "created_at", "activity_id"],
        );
        const activityKindPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT activity_id
          FROM projection_thread_activities
          WHERE thread_id = 'thread-index-test'
            AND kind IN ('task.started', 'task.progress')
          ORDER BY created_at DESC, activity_id DESC
          LIMIT 1
        `;
        assert.ok(
          activityKindPlan.some((entry) =>
            entry.detail.includes("idx_projection_thread_activities_thread_kind_created_id"),
          ),
        );

        // 037_ThreadHistoryQueryIndexes
        assert.deepStrictEqual(
          yield* indexColumns("idx_projection_thread_messages_thread_role_created_id"),
          ["thread_id", "role", "created_at", "message_id"],
        );
        assert.deepStrictEqual(yield* indexColumns("idx_projection_turns_thread_state_requested"), [
          "thread_id",
          "state",
          "requested_at",
        ]);
        const resumeMessagePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT message_id
          FROM projection_thread_messages
          WHERE thread_id = 'thread-history-test' AND role = 'assistant' AND is_streaming = 0
          ORDER BY created_at DESC, message_id DESC
          LIMIT 1
        `;
        assert.ok(
          resumeMessagePlan.some((entry) =>
            entry.detail.includes("idx_projection_thread_messages_thread_role_created_id"),
          ),
        );

        // 050_StartupRecoveryIndexes
        const streamingPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          UPDATE projection_thread_messages
          SET is_streaming = 0
          WHERE is_streaming = 1
        `;
        assert.ok(
          streamingPlan.some((entry) =>
            entry.detail.includes("idx_projection_thread_messages_streaming"),
          ),
        );
        const runningTurnPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          UPDATE projection_turns
          SET state = 'incomplete'
          WHERE state = 'running'
        `;
        assert.ok(
          runningTurnPlan.some((entry) => entry.detail.includes("idx_projection_turns_running")),
        );
        const pendingTurnPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT row_id
          FROM projection_turns
          WHERE row_id > 0
            AND turn_id IS NULL
            AND state = 'pending'
            AND pending_message_id IS NOT NULL
          ORDER BY row_id ASC
          LIMIT 128
        `;
        assert.ok(
          pendingTurnPlan.some((entry) =>
            entry.detail.includes("idx_projection_turns_pending_start"),
          ),
        );

        // 071_ProjectionActivityTurnIndex
        const perTurnPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT COUNT(*)
          FROM projection_thread_activities failure
          WHERE failure.turn_id = 'turn-1'
            AND failure.kind = 'runtime.error'
        `;
        const perTurnDetails = perTurnPlan.map((row) => row.detail).join("\n");
        assert.include(perTurnDetails, "idx_projection_thread_activities_turn_kind");
        assert.notInclude(perTurnDetails, "SCAN failure");

        const laterEventPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT 1
          FROM orchestration_events AS later INDEXED BY idx_orch_events_stream_type_sequence
          WHERE later.aggregate_kind = 'thread'
            AND later.stream_id = 'thread-1'
            AND later.event_type = 'thread.turn-start-requested'
            AND later.sequence > 5
        `;
        const laterDetails = laterEventPlan.map((row) => row.detail).join("\n");
        assert.include(laterDetails, "idx_orch_events_stream_type_sequence");
        assert.include(laterDetails, "event_type=?");

        // 072_TurnStartMessageIndex
        const turnStartPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT MAX(source_start.sequence)
          FROM orchestration_events AS source_start INDEXED BY idx_orch_events_turn_start_message
          WHERE source_start.aggregate_kind = 'thread'
            AND source_start.stream_id = 'thread-1'
            AND source_start.event_type = 'thread.turn-start-requested'
            AND json_extract(source_start.payload_json, '$.messageId') = 'message-1'
        `;
        const turnStartDetails = turnStartPlan.map((row) => row.detail).join("\n");
        assert.include(turnStartDetails, "idx_orch_events_turn_start_message");
        assert.include(turnStartDetails, "<expr>=?");

        // 074_TurnRecoveryLookupIndexes
        const deliveryPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT 1
          FROM orchestration_events AS absorbed INDEXED BY idx_orch_events_message_delivery
          WHERE absorbed.aggregate_kind = 'thread'
            AND absorbed.stream_id = 'thread-1'
            AND absorbed.event_type = 'thread.activity-appended'
            AND json_extract(absorbed.payload_json, '$.activity.kind') = 'message.delivered'
            AND json_extract(absorbed.payload_json, '$.activity.payload.messageId') = 'message-1'
            AND json_extract(absorbed.payload_json, '$.activity.turnId') = 'turn-1'
        `;
        const deliveryDetails = deliveryPlan.map((row) => row.detail).join("\n");
        assert.include(deliveryDetails, "idx_orch_events_message_delivery");
        assert.include(deliveryDetails, "stream_id=? AND <expr>=? AND <expr>=?");

        const assistantOutputPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT text, json_array_length(attachments_json)
          FROM projection_thread_messages
          WHERE thread_id = 'thread-1' AND turn_id = 'turn-1'
            AND role = 'assistant' AND is_streaming = 0
        `;
        const assistantDetails = assistantOutputPlan.map((row) => row.detail).join("\n");
        assert.include(assistantDetails, "idx_projection_thread_messages_turn_output");
        assert.include(assistantDetails, "thread_id=? AND turn_id=? AND role=? AND is_streaming=?");

        const activityOutputPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT 1
          FROM projection_thread_activities INDEXED BY idx_projection_thread_activities_turn_kind
          WHERE thread_id = 'thread-1' AND turn_id = 'turn-1'
            AND (
              kind GLOB 'tool.*' OR kind GLOB 'task.*' OR kind GLOB 'reasoning.*'
              OR kind GLOB 'turn.plan.*' OR kind GLOB 'approval.*' OR kind GLOB 'user-input.*'
            )
          LIMIT 1
        `;
        const activityOutputDetails = activityOutputPlan.map((row) => row.detail).join("\n");
        assert.include(
          activityOutputDetails,
          "idx_projection_thread_activities_turn_kind (turn_id=?)",
        );
        assert.notInclude(activityOutputDetails, "thread_sequence");

        // 102_ProjectionTurnsAssistantMessageIndex
        const turnIndexes = yield* sql<{ readonly name: string; readonly partial: number }>`
          PRAGMA index_list(projection_turns)
        `;
        const assistantIdx = turnIndexes.find(
          (index) => index.name === "idx_projection_turns_assistant_message_id",
        );
        assert.ok(assistantIdx !== undefined);
        assert.strictEqual(assistantIdx.partial, 1);
        const searchPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT assistant_message_id
          FROM projection_turns
          WHERE assistant_message_id IS NOT NULL
        `;
        assert.ok(
          searchPlan.some((row) =>
            row.detail.includes("idx_projection_turns_assistant_message_id"),
          ),
        );
      }),
  );
});

it.layer(NodeSqliteClient.layerMemory())("historical additive schema migrations", (it) => {
  it.effect(
    "preserves existing rows across additive column and table migrations (044, 059, 060, 062, 073, 085, 086)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;

        // 044_ProjectionThreadSessionFailureKind
        yield* runMigrations({ toMigrationInclusive: 43 });
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          ) VALUES (
            'project-schema', 'Project', '/tmp/project', '{}',
            '2026-08-04T12:00:00.000Z', '2026-08-04T12:00:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, created_at, updated_at
          ) VALUES (
            'thread-failure-kind', 'project-schema', 'Failure kind',
            '{"instanceId":"codex","model":"test"}', 'full-access', 'default',
            '2026-08-04T12:00:00.000Z', '2026-08-04T12:00:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO projection_thread_sessions (thread_id, status, runtime_mode, updated_at)
          VALUES ('thread-failure-kind', 'error', 'full-access', '2026-08-04T12:00:00.000Z')
        `;
        yield* runMigrations({ toMigrationInclusive: 44 });
        yield* runMigrations({ toMigrationInclusive: 44 });
        assert.deepEqual(
          yield* sql<{ readonly failureKind: string | null }>`
            SELECT failure_kind AS "failureKind"
            FROM projection_thread_sessions
            WHERE thread_id = 'thread-failure-kind'
          `,
          [{ failureKind: null }],
        );

        // 059_VmAgentNotificationArchive & 060_ThreadAgentProvenance
        yield* runMigrations({ toMigrationInclusive: 58 });
        const createdAt = "2026-08-23T12:00:00.000Z";
        yield* sql`
          INSERT INTO vm_agents (
            vm_agent_id, name, name_lower, handle, purpose, vm_id, thread_id,
            status, control_mode, guest_ip, last_error, created_at, updated_at
          ) VALUES (
            'agent-inbox', 'Inbox', 'inbox', 'inbox', 'Check migration safety',
            'vm-inbox', 'thread-failure-kind', 'running', 'agent', NULL, NULL,
            ${createdAt}, ${createdAt}
          )
        `;
        yield* sql`
          INSERT INTO vm_agent_notifications (
            notification_id, vm_agent_id, task_id, run_id, kind, title, body,
            deep_link, dedupe_key, read_at, created_at
          ) VALUES (
            'notification-before-archive', 'agent-inbox', NULL, NULL,
            'agent-message', 'Existing message', 'Still here', '/agents/agent-inbox',
            'existing-message', NULL, ${createdAt}
          )
        `;
        yield* runMigrations({ toMigrationInclusive: 60 });
        assert.deepStrictEqual(
          yield* sql<{ readonly notificationId: string; readonly archivedAt: string | null }>`
            SELECT notification_id AS "notificationId", archived_at AS "archivedAt"
            FROM vm_agent_notifications
          `,
          [{ notificationId: "notification-before-archive", archivedAt: null }],
        );
        const notifIndexes = yield* sql<{ readonly name: string }>`
          PRAGMA index_list(vm_agent_notifications)
        `;
        assert.ok(
          notifIndexes.some((index) => index.name === "idx_vm_agent_notifications_attention"),
        );
        assert.deepStrictEqual(
          yield* sql<{
            readonly createdByThreadId: string | null;
            readonly browserProfileThreadId: string | null;
          }>`
            SELECT
              created_by_thread_id AS "createdByThreadId",
              browser_profile_thread_id AS "browserProfileThreadId"
            FROM projection_threads
            WHERE thread_id = 'thread-failure-kind'
          `,
          [{ createdByThreadId: null, browserProfileThreadId: null }],
        );

        // 062_BrowserTabCleanupState (with cascade delete)
        yield* runMigrations({ toMigrationInclusive: 62 });
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, created_at, updated_at
          ) VALUES (
            'thread-cleanup', 'project-schema', 'Thread',
            '2026-08-25T11:59:00.000Z', '2026-08-25T11:59:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO browser_tab_cleanup_state (
            thread_id, tab_set_json, last_processed_turn_id,
            last_processed_start_sequence, updated_at
          ) VALUES (
            'thread-cleanup', '["tab-a"]', 'turn-one', 1, '2026-08-25T12:00:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO browser_tab_cleanup_turn_receipts (
            thread_id, turn_id, created_at, processed_at
          ) VALUES (
            'thread-cleanup', 'turn-one',
            '2026-08-25T11:59:00.000Z', '2026-08-25T12:00:00.000Z'
          )
        `;
        yield* sql`DELETE FROM projection_threads WHERE thread_id = 'thread-cleanup'`;
        assert.deepEqual(
          yield* sql<{ readonly count: number }>`
            SELECT
              (SELECT COUNT(*) FROM browser_tab_cleanup_state)
                + (SELECT COUNT(*) FROM browser_tab_cleanup_turn_receipts) AS count
          `,
          [{ count: 0 }],
        );

        // 073_VmAgentIcon, 085_VmAgentVoice, 086_VmAgentMessages
        yield* runMigrations({ toMigrationInclusive: 86 });
        assert.deepStrictEqual(
          yield* sql<{
            readonly icon: string | null;
            readonly voice: string | null;
          }>`
            SELECT icon, voice FROM vm_agents WHERE vm_agent_id = 'agent-inbox'
          `,
          [{ icon: null, voice: null }],
        );
        yield* sql`
          INSERT INTO vm_agent_messages (vm_agent_id, updated_at)
          VALUES ('agent-inbox', '2026-11-16T00:00:00.000Z')
        `;
        assert.deepStrictEqual(
          yield* sql`
            SELECT vm_agent_id, enabled, note_to_self, contacts_json
            FROM vm_agent_messages
            WHERE vm_agent_id = 'agent-inbox'
          `,
          [{ vm_agent_id: "agent-inbox", enabled: 0, note_to_self: 0, contacts_json: "[]" }],
        );
      }),
  );
});
