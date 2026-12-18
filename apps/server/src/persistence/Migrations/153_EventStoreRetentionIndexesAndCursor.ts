import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds durable cursor state and targeted partial indexes for bounded event-store,
 * activity-projection, and command-receipt retention compaction.
 *
 * Every expression index referencing `json_extract(payload_json, ...)` guards
 * with `json_valid(payload_json)` first so malformed historical/test rows never
 * fail INSERT/UPDATE or index maintenance.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_store_retention_compaction_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ephemeral_event_sequence INTEGER NOT NULL DEFAULT 0,
      ephemeral_projection_rowid INTEGER NOT NULL DEFAULT 0,
      tool_update_event_sequence INTEGER NOT NULL DEFAULT 0,
      tool_update_projection_rowid INTEGER NOT NULL DEFAULT 0,
      message_coalesce_sequence INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_command_receipts_status_accepted_at
    ON orchestration_command_receipts(status, accepted_at)
    WHERE status IN ('accepted', 'rejected')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_ephemeral_telemetry
    ON orchestration_events(
      aggregate_kind,
      stream_id,
      json_extract(payload_json, '$.activity.kind'),
      sequence
    )
    WHERE aggregate_kind = 'thread'
      AND event_type = 'thread.activity-appended'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.activity.kind') IN (
        'context-window.updated',
        'provider.usage.updated'
      )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_tool_updated
    ON orchestration_events(
      aggregate_kind,
      stream_id,
      json_extract(payload_json, '$.activity.payload.data.toolCallId'),
      sequence
    )
    WHERE aggregate_kind = 'thread'
      AND event_type = 'thread.activity-appended'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.activity.kind') = 'tool.updated'
      AND json_extract(payload_json, '$.activity.payload.data.toolCallId') IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_tool_completed
    ON orchestration_events(
      aggregate_kind,
      stream_id,
      json_extract(payload_json, '$.activity.payload.data.toolCallId'),
      sequence
    )
    WHERE aggregate_kind = 'thread'
      AND event_type = 'thread.activity-appended'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.activity.kind') = 'tool.completed'
      AND json_extract(payload_json, '$.activity.payload.data.toolCallId') IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_message_sent_id
    ON orchestration_events(
      aggregate_kind,
      stream_id,
      json_extract(payload_json, '$.messageId'),
      sequence
    )
    WHERE aggregate_kind = 'thread'
      AND event_type = 'thread.message-sent'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.messageId') IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_tool_completed_call
    ON projection_thread_activities(
      thread_id,
      json_extract(payload_json, '$.data.toolCallId'),
      created_at
    )
    WHERE kind = 'tool.completed'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.data.toolCallId') IS NOT NULL
  `;
});
