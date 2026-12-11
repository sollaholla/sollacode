import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds reviewer-edit pause, release audit, and checkout acknowledgment metadata
 * to `vibe_items`, per-member release outcomes to `vibe_releases`, and a partial
 * queue-priority index on `vibe_items`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  const itemColumnNames = new Set(itemColumns.map((column) => column.name));
  if (!itemColumnNames.has("reviewer_edit_pause_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN reviewer_edit_pause_json TEXT`;
  }
  if (!itemColumnNames.has("release_audit_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN release_audit_json TEXT`;
  }
  if (!itemColumnNames.has("review_acknowledgment_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN review_acknowledgment_json TEXT`;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_items_queue_priority
    ON vibe_items (project_id, merge_priority DESC, position, created_at, item_id)
    WHERE status = 'queued'
  `;

  const releaseColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`;
  const releaseColumnNames = new Set(releaseColumns.map((column) => column.name));
  if (!releaseColumnNames.has("member_outcomes_json")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN member_outcomes_json TEXT NOT NULL DEFAULT '[]'`;
  }
});
