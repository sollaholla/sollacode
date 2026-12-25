import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `vibe_items.merge_after_json`, a merge held on purpose, and
 * `vibe_items.merge_stopped_by_json`, who stopped a cancelled merge.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`).map(({ name }) => name),
  );
  if (!columns.has("merge_after_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN merge_after_json TEXT`;
  }
  if (!columns.has("merge_stopped_by_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN merge_stopped_by_json TEXT`;
  }
  // Read on every scheduler pass, and almost always empty.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_items_merge_after
    ON vibe_items (project_id) WHERE merge_after_json IS NOT NULL
  `;
});
