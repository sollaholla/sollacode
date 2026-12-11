import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN deploy_recovery_json TEXT`;
  yield* sql`
    CREATE INDEX idx_vibe_items_priority_activation
    ON vibe_items(project_id, status, position, created_at)
    WHERE merge_priority = 1
  `;
  yield* sql`
    CREATE TABLE vibe_pending_interrupts (
      project_id TEXT NOT NULL REFERENCES vibe_boards(project_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      requested_at TEXT,
      PRIMARY KEY (project_id, thread_id)
    )
  `;
});
