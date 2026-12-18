import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds indexed full-text substring search (FTS5 trigram) for thread messages
 * and partial expression indexes for hot `json_extract(payload_json, '$.messageId')`
 * predicates on `orchestration_events` and `projection_thread_activities`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS projection_thread_messages_fts
    USING fts5(
      text,
      content='projection_thread_messages',
      content_rowid='rowid',
      tokenize='trigram'
    )
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_messages_fts_ai
    AFTER INSERT ON projection_thread_messages
    BEGIN
      INSERT INTO projection_thread_messages_fts(rowid, text)
      VALUES (new.rowid, new.text);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_messages_fts_ad
    AFTER DELETE ON projection_thread_messages
    BEGIN
      INSERT INTO projection_thread_messages_fts(projection_thread_messages_fts, rowid, text)
      VALUES ('delete', old.rowid, old.text);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_messages_fts_au
    AFTER UPDATE OF text ON projection_thread_messages
    BEGIN
      INSERT INTO projection_thread_messages_fts(projection_thread_messages_fts, rowid, text)
      VALUES ('delete', old.rowid, old.text);
      INSERT INTO projection_thread_messages_fts(rowid, text)
      VALUES (new.rowid, new.text);
    END
  `;

  yield* sql`
    INSERT INTO projection_thread_messages_fts(projection_thread_messages_fts)
    VALUES ('rebuild')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_events_turn_start_message_seq
    ON orchestration_events (
      aggregate_kind,
      stream_id,
      event_type,
      sequence,
      json_extract(payload_json, '$.messageId')
    )
    WHERE event_type = 'thread.turn-start-requested'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_activities_queue_removed_message
    ON projection_thread_activities (
      thread_id,
      kind,
      json_extract(payload_json, '$.messageId')
    )
    WHERE kind = 'queue.message-removed'
  `;
});
