import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `vibe_merge_groups`, tickets that merge together, and `vibe_items.merge_group_id`, the
 * group a ticket is in. `state_json` holds the group's combined candidate while it merges.
 * `vibe_items.merged_work_json` lists other tickets' commits that a ticket's branch may contain.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_merge_groups (
      group_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      reason TEXT,
      set_by_json TEXT,
      set_at TEXT NOT NULL,
      state_json TEXT
    )
  `;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`).map(({ name }) => name),
  );
  if (!columns.has("merge_group_id")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN merge_group_id TEXT`;
  }
  if (!columns.has("merged_work_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN merged_work_json TEXT`;
  }
  // Read on every scheduler pass, and almost always empty.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_items_merge_group
    ON vibe_items (merge_group_id) WHERE merge_group_id IS NOT NULL
  `;
});
