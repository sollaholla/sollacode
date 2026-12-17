import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds durable tracking for Vibe Auto intake runs so startup failures,
 * asynchronous provider/turn failures, and runs ending without a valid
 * routing result surface on the board with preserved request/attachments
 * and idempotent retry/reconciliation across reloads.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_auto_intake_runs (
      intake_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      keep_worktree INTEGER,
      model_selection_json TEXT,
      thread_id TEXT,
      status TEXT NOT NULL,
      failure_kind TEXT,
      failure_message TEXT,
      routed_outcome TEXT,
      routed_item_id TEXT,
      routed_thread_id TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      failed_at TEXT,
      dismissed_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_auto_intake_runs_project_status
      ON vibe_auto_intake_runs (project_id, status, updated_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_auto_intake_runs_thread_id
      ON vibe_auto_intake_runs (thread_id)
  `;
});
