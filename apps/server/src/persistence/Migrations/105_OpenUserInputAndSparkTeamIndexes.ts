import { STALE_USER_INPUT_FAILURE_DETAILS } from "@t3tools/shared/pendingRequests";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Persists `user_input_request_id` on `projection_thread_activities` for
 * actionable/settling user-input activities and adds partial covering indexes
 * for open user-input queries and Spark `#team` chatter lookups, eliminating
 * read-time `json_extract` and leading-wildcard `LIKE` scans.
 */
const STALE_FAILURE_DETAIL_MATCH_SQL = (payloadColumn: string) =>
  STALE_USER_INPUT_FAILURE_DETAILS.map(
    (phrase) =>
      `instr(lower(COALESCE(json_extract(${payloadColumn}, '$.detail'), '')), '${phrase.replaceAll("'", "''")}') > 0`,
  ).join(" OR ");

const COMPUTE_USER_INPUT_REQUEST_ID_SQL = (prefix: string) => `
  CASE
    WHEN ${prefix}kind IN ('user-input.requested', 'user-input.resolved')
      AND json_valid(${prefix}payload_json)
      AND json_type(${prefix}payload_json, '$.requestId') = 'text'
    THEN json_extract(${prefix}payload_json, '$.requestId')
    WHEN ${prefix}kind = 'provider.user-input.respond.failed'
      AND json_valid(${prefix}payload_json)
      AND json_type(${prefix}payload_json, '$.requestId') = 'text'
      AND (${STALE_FAILURE_DETAIL_MATCH_SQL(`${prefix}payload_json`)})
    THEN json_extract(${prefix}payload_json, '$.requestId')
    ELSE NULL
  END
`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_thread_activities)
  `;

  if (!columns.some((column) => column.name === "user_input_request_id")) {
    yield* sql`
      ALTER TABLE projection_thread_activities
      ADD COLUMN user_input_request_id TEXT
    `;
  }

  yield* sql.unsafe(`
    UPDATE projection_thread_activities
    SET user_input_request_id = ${COMPUTE_USER_INPUT_REQUEST_ID_SQL("projection_thread_activities.")}
    WHERE kind IN (
      'user-input.requested',
      'user-input.resolved',
      'provider.user-input.respond.failed'
    )
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_activities_user_input_req_ai
    AFTER INSERT ON projection_thread_activities
    WHEN new.kind IN (
      'user-input.requested',
      'user-input.resolved',
      'provider.user-input.respond.failed'
    )
    BEGIN
      UPDATE projection_thread_activities
      SET user_input_request_id = ${COMPUTE_USER_INPUT_REQUEST_ID_SQL("new.")}
      WHERE activity_id = new.activity_id
        AND user_input_request_id IS NOT (${COMPUTE_USER_INPUT_REQUEST_ID_SQL("new.")});
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_activities_user_input_req_au
    AFTER UPDATE OF kind, payload_json ON projection_thread_activities
    WHEN new.kind IN (
      'user-input.requested',
      'user-input.resolved',
      'provider.user-input.respond.failed'
    ) OR old.user_input_request_id IS NOT NULL
    BEGIN
      UPDATE projection_thread_activities
      SET user_input_request_id = ${COMPUTE_USER_INPUT_REQUEST_ID_SQL("new.")}
      WHERE activity_id = new.activity_id
        AND user_input_request_id IS NOT (${COMPUTE_USER_INPUT_REQUEST_ID_SQL("new.")});
    END
  `);

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_user_input_req
    ON projection_thread_activities(thread_id, user_input_request_id, created_at DESC, activity_id DESC)
    WHERE user_input_request_id IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_team_chatter
    ON projection_thread_messages(created_at, message_id)
    WHERE sender_thread_id IS NOT NULL
      AND (sender_thread_title IS NULL OR substr(sender_thread_title, -11) <> ' · Messages')
  `;
});
