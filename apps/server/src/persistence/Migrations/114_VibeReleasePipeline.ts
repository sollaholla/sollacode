import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds Release Agent model selection, configurable target merge branch,
 * toggleable auto release review, and per-item Release Agent tracking & merge priority.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE vibe_boards ADD COLUMN release_model_selection_json TEXT`;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN target_branch TEXT`;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN auto_release_review INTEGER NOT NULL DEFAULT 1`;

  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_thread_id TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_decision TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_summary TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_version TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN merge_priority INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_prompt_message_id TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_prompt_dispatched_at TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_prompt_attempts INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_workspace_fingerprint TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_nudged_at TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_conflict_files_json TEXT NOT NULL DEFAULT '[]'`;

  yield* sql`ALTER TABLE vibe_releases ADD COLUMN release_version TEXT`;

  yield* sql`CREATE INDEX IF NOT EXISTS idx_vibe_items_release_thread ON vibe_items (release_thread_id)`;
});
