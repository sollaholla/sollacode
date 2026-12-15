import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds durable board-level steering state to `vibe_boards` so the active
 * Steering status and steering chat thread stay synced across clients and
 * survive reloads and server restarts.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const names = new Set(columns.map((column) => column.name));

  if (!names.has("steering_thread_id")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN steering_thread_id TEXT`;
  }
  if (!names.has("steering_started_at")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN steering_started_at TEXT`;
  }
  if (!names.has("steering_prompt_summary")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN steering_prompt_summary TEXT`;
  }
  if (!names.has("steering_active")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN steering_active INTEGER NOT NULL DEFAULT 0`;
  }
});
