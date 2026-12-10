import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds configurable Deploy stage settings to `vibe_boards` (`deploy_mode`,
 * `deploy_workflow_files_json`, `deploy_prompt`, `deploy_model_selection_json`)
 * and Deploy Agent execution metadata to `vibe_releases`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const boardColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const boardColumnNames = new Set(boardColumns.map((column) => column.name));
  if (!boardColumnNames.has("deploy_mode")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN deploy_mode TEXT NOT NULL DEFAULT 'manual'`;
  }
  if (!boardColumnNames.has("deploy_workflow_files_json")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN deploy_workflow_files_json TEXT NOT NULL DEFAULT '[]'`;
  }
  if (!boardColumnNames.has("deploy_prompt")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN deploy_prompt TEXT`;
  }
  if (!boardColumnNames.has("deploy_model_selection_json")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN deploy_model_selection_json TEXT`;
  }

  const releaseColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`;
  const releaseColumnNames = new Set(releaseColumns.map((column) => column.name));
  if (!releaseColumnNames.has("deploy_status")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_status TEXT`;
  }
  if (!releaseColumnNames.has("deploy_thread_id")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_thread_id TEXT`;
  }
  if (!releaseColumnNames.has("deploy_summary")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_summary TEXT`;
  }
  if (!releaseColumnNames.has("deploy_error")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_error TEXT`;
  }
  if (!releaseColumnNames.has("deploy_started_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_started_at TEXT`;
  }
  if (!releaseColumnNames.has("deploy_completed_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_completed_at TEXT`;
  }
  if (!releaseColumnNames.has("deploy_prompt_message_id")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_prompt_message_id TEXT`;
  }
  if (!releaseColumnNames.has("deploy_prompt_dispatched_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_prompt_dispatched_at TEXT`;
  }
  if (!releaseColumnNames.has("deploy_prompt_attempts")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_prompt_attempts INTEGER NOT NULL DEFAULT 0`;
  }
  if (!releaseColumnNames.has("deploy_nudged_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_nudged_at TEXT`;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_deploy_thread
    ON vibe_releases (deploy_thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_deploy_status
    ON vibe_releases (deploy_status)
  `;
});
