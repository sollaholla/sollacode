import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Persists `is_automated` on `projection_turns` and maintains it via SQLite
 * triggers so project statistics queries no longer run an 11-branch `LIKE`
 * classification over every turn and message on read.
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

const COMPUTE_TURN_IS_AUTOMATED_SQL = (turnPrefix: string) => `
  CASE
    WHEN ${AUTOMATED_PENDING_MESSAGE_ID_SQL(`${turnPrefix}pending_message_id`)}
      OR EXISTS (
        SELECT 1
        FROM projection_thread_messages AS msg
        WHERE msg.message_id = ${turnPrefix}pending_message_id
          AND ${AUTOMATED_USER_MESSAGE_SQL("msg.")}
      )
    THEN 1
    ELSE 0
  END
`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_turns)
  `;

  if (!columns.some((column) => column.name === "is_automated")) {
    yield* sql`
      ALTER TABLE projection_turns
      ADD COLUMN is_automated INTEGER NOT NULL DEFAULT 0
    `;
  }

  yield* sql.unsafe(`
    UPDATE projection_turns
    SET is_automated = ${COMPUTE_TURN_IS_AUTOMATED_SQL("projection_turns.")}
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_turns_is_automated_ai
    AFTER INSERT ON projection_turns
    BEGIN
      UPDATE projection_turns
      SET is_automated = ${COMPUTE_TURN_IS_AUTOMATED_SQL("new.")}
      WHERE row_id = new.row_id
        AND is_automated <> (${COMPUTE_TURN_IS_AUTOMATED_SQL("new.")});
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_turns_is_automated_au
    AFTER UPDATE OF pending_message_id ON projection_turns
    BEGIN
      UPDATE projection_turns
      SET is_automated = ${COMPUTE_TURN_IS_AUTOMATED_SQL("new.")}
      WHERE row_id = new.row_id
        AND is_automated <> (${COMPUTE_TURN_IS_AUTOMATED_SQL("new.")});
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_messages_turn_automated_ai
    AFTER INSERT ON projection_thread_messages
    WHEN ${AUTOMATED_USER_MESSAGE_SQL("new.")}
    BEGIN
      UPDATE projection_turns
      SET is_automated = 1
      WHERE thread_id = new.thread_id
        AND pending_message_id = new.message_id
        AND is_automated <> 1;
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_messages_turn_automated_au
    AFTER UPDATE OF input_origin, text ON projection_thread_messages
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
});
