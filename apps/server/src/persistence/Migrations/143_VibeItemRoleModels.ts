import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds optional per-ticket Builder, Advisor, and Reviewer model selection
 * override columns to `vibe_items`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  const itemColumnNames = new Set(itemColumns.map((column) => column.name));
  if (!itemColumnNames.has("builder_model_selection_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN builder_model_selection_json TEXT`;
  }
  if (!itemColumnNames.has("advisor_model_selection_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN advisor_model_selection_json TEXT`;
  }
  if (!itemColumnNames.has("reviewer_model_selection_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN reviewer_model_selection_json TEXT`;
  }
});
