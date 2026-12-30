import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Adds the optional per-ticket Merge Agent model override column to `vibe_items`. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  if (!itemColumns.some((column) => column.name === "release_model_selection_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN release_model_selection_json TEXT`;
  }
});
