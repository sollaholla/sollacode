import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Chats started with `project_chat`, and the last state the chat that started
 * each one was told about. The row is what makes a notice survive a restart
 * without being sent twice.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS spawned_chat_watches (
      child_thread_id TEXT PRIMARY KEY,
      spawner_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_notice_key TEXT,
      last_notice_at TEXT,
      waiting_episodes INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_spawned_chat_watches_spawner
    ON spawned_chat_watches (spawner_thread_id)
  `;
});
