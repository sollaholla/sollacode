import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Guards `projection_thread_messages` FTS5, automated-turn, and storage
 * triggers against firing on in-progress streaming deltas (`is_streaming = 1`),
 * eliminating O(N^2) synchronous FTS5 trigram churn on every streamed chunk.
 * Also adds partial expression indexes for `tool.updated` cleanup and
 * `approval.requested` lookups.
 */
const AUTOMATED_PENDING_MESSAGE_ID_SQL = (col: string) => `(
  ${col} LIKE 'vm-task:%'
  OR ${col} LIKE 'project-check:%'
  OR ${col} LIKE 'browser-tab-cleanup:%'
  OR ${col} LIKE 'blocker-resolved:%'
  OR ${col} LIKE 'action-approval-response:%'
  OR ${col} LIKE 'tab-control-taken:%'
  OR ${col} LIKE 'tab-control-returned:%'
  OR ${col} LIKE 'spawned-chat-%'
)`;

const AUTOMATED_USER_MESSAGE_SQL = (prefix: string) => `(
  ${prefix}input_origin = 'agent-loop'
  OR ${prefix}text LIKE 'Continue working until the task is complete%'
  OR ${prefix}text LIKE 'Your last turn was interrupted%'
  OR ${prefix}text = 'Continue'
)`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // 1. Replace FTS5 triggers so streaming messages (`is_streaming = 1`) are only
  //    indexed once finalized (`is_streaming = 0`), turning O(N^2) per-delta
  //    trigram re-indexing into a single O(N) index write per completed message.
  yield* sql`DROP TRIGGER IF EXISTS trg_projection_thread_messages_fts_ai`;
  yield* sql`DROP TRIGGER IF EXISTS trg_projection_thread_messages_fts_ad`;
  yield* sql`DROP TRIGGER IF EXISTS trg_projection_thread_messages_fts_au`;
  yield* sql`DROP TRIGGER IF EXISTS trg_projection_thread_messages_fts_au_del`;
  yield* sql`DROP TRIGGER IF EXISTS trg_projection_thread_messages_fts_au_ins`;

  // Remove any currently-streaming rows from FTS5 so they will be inserted
  // cleanly once `is_streaming` transitions from 1 to 0.
  yield* sql`
    INSERT INTO projection_thread_messages_fts(projection_thread_messages_fts, rowid, text)
    SELECT 'delete', rowid, text
    FROM projection_thread_messages
    WHERE is_streaming = 1
  `;

  yield* sql`
    CREATE TRIGGER trg_projection_thread_messages_fts_ai
    AFTER INSERT ON projection_thread_messages
    WHEN new.is_streaming = 0
    BEGIN
      INSERT INTO projection_thread_messages_fts(rowid, text)
      VALUES (new.rowid, new.text);
    END
  `;

  yield* sql`
    CREATE TRIGGER trg_projection_thread_messages_fts_ad
    AFTER DELETE ON projection_thread_messages
    WHEN old.is_streaming = 0
    BEGIN
      INSERT INTO projection_thread_messages_fts(projection_thread_messages_fts, rowid, text)
      VALUES ('delete', old.rowid, old.text);
    END
  `;

  yield* sql`
    CREATE TRIGGER trg_projection_thread_messages_fts_au_del
    AFTER UPDATE OF text, is_streaming ON projection_thread_messages
    WHEN old.is_streaming = 0
    BEGIN
      INSERT INTO projection_thread_messages_fts(projection_thread_messages_fts, rowid, text)
      VALUES ('delete', old.rowid, old.text);
    END
  `;

  yield* sql`
    CREATE TRIGGER trg_projection_thread_messages_fts_au_ins
    AFTER UPDATE OF text, is_streaming ON projection_thread_messages
    WHEN new.is_streaming = 0
    BEGIN
      INSERT INTO projection_thread_messages_fts(rowid, text)
      VALUES (new.rowid, new.text);
    END
  `;

  // 2. Restrict the automated-turn message-update trigger to user messages only
  //    so assistant streaming deltas never probe `projection_turns`.
  yield* sql`DROP TRIGGER IF EXISTS trg_projection_messages_turn_automated_au`;
  yield* sql.unsafe(`
    CREATE TRIGGER trg_projection_messages_turn_automated_au
    AFTER UPDATE OF input_origin, text ON projection_thread_messages
    WHEN new.role = 'user'
    BEGIN
      UPDATE projection_turns
      SET is_automated = CASE
        WHEN ${AUTOMATED_PENDING_MESSAGE_ID_SQL("projection_turns.pending_message_id")}
          OR ${AUTOMATED_USER_MESSAGE_SQL("new.")}
        THEN 1
        ELSE 0
      END
      WHERE thread_id = new.thread_id
        AND pending_message_id = new.message_id
        AND is_automated <> (
          CASE
            WHEN ${AUTOMATED_PENDING_MESSAGE_ID_SQL("projection_turns.pending_message_id")}
              OR ${AUTOMATED_USER_MESSAGE_SQL("new.")}
            THEN 1
            ELSE 0
          END
        );
    END
  `);

  // 3. Guard thread storage accounting triggers so in-progress streaming chunks
  //    do not issue two DML writes per delta.
  yield* sql`DROP TRIGGER IF EXISTS projection_thread_storage_message_insert`;
  yield* sql`DROP TRIGGER IF EXISTS projection_thread_storage_message_update`;
  yield* sql`DROP TRIGGER IF EXISTS projection_thread_storage_message_update_del`;
  yield* sql`DROP TRIGGER IF EXISTS projection_thread_storage_message_update_ins`;
  yield* sql`DROP TRIGGER IF EXISTS projection_thread_storage_message_delete`;

  yield* sql`
    UPDATE projection_thread_storage
    SET
      message_count = COALESCE((
        SELECT COUNT(*)
        FROM projection_thread_messages m
        WHERE m.thread_id = projection_thread_storage.thread_id
          AND m.is_streaming = 0
      ), 0),
      message_bytes = COALESCE((
        SELECT SUM(octet_length(m.text) + COALESCE(octet_length(m.attachments_json), 0))
        FROM projection_thread_messages m
        WHERE m.thread_id = projection_thread_storage.thread_id
          AND m.is_streaming = 0
      ), 0)
  `;

  yield* sql`
    CREATE TRIGGER projection_thread_storage_message_insert
    AFTER INSERT ON projection_thread_messages
    WHEN NEW.is_streaming = 0
    BEGIN
      INSERT INTO projection_thread_storage (thread_id, message_count, message_bytes)
      VALUES (
        NEW.thread_id,
        1,
        octet_length(NEW.text) + COALESCE(octet_length(NEW.attachments_json), 0)
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        message_count = message_count + 1,
        message_bytes = message_bytes + excluded.message_bytes;
    END
  `;

  yield* sql`
    CREATE TRIGGER projection_thread_storage_message_update_del
    AFTER UPDATE OF thread_id, text, attachments_json, is_streaming ON projection_thread_messages
    WHEN OLD.is_streaming = 0
    BEGIN
      UPDATE projection_thread_storage
      SET
        message_count = message_count - 1,
        message_bytes = message_bytes
          - (octet_length(OLD.text) + COALESCE(octet_length(OLD.attachments_json), 0))
      WHERE thread_id = OLD.thread_id;
    END
  `;

  yield* sql`
    CREATE TRIGGER projection_thread_storage_message_update_ins
    AFTER UPDATE OF thread_id, text, attachments_json, is_streaming ON projection_thread_messages
    WHEN NEW.is_streaming = 0
    BEGIN
      INSERT INTO projection_thread_storage (thread_id, message_count, message_bytes)
      VALUES (
        NEW.thread_id,
        1,
        octet_length(NEW.text) + COALESCE(octet_length(NEW.attachments_json), 0)
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        message_count = message_count + 1,
        message_bytes = message_bytes + excluded.message_bytes;
    END
  `;

  yield* sql`
    CREATE TRIGGER projection_thread_storage_message_delete
    AFTER DELETE ON projection_thread_messages
    WHEN OLD.is_streaming = 0
    BEGIN
      UPDATE projection_thread_storage
      SET
        message_count = message_count - 1,
        message_bytes = message_bytes
          - (octet_length(OLD.text) + COALESCE(octet_length(OLD.attachments_json), 0))
      WHERE thread_id = OLD.thread_id;
    END
  `;

  // 4. Partial expression indexes for superseded `tool.updated` deletion and
  //    `approval.requested` activity lookups.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_tool_call
    ON projection_thread_activities(
      thread_id,
      json_extract(payload_json, '$.data.toolCallId'),
      created_at
    )
    WHERE kind = 'tool.updated'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_approval_req
    ON projection_thread_activities(
      thread_id,
      json_extract(payload_json, '$.requestId'),
      created_at DESC,
      activity_id DESC
    )
    WHERE kind = 'approval.requested'
  `;
});
