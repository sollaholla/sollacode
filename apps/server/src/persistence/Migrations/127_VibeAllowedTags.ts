import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds a board-level curated allowed tags list (`allowed_tags_json`) to Vibe boards.
 * `NULL` falls back to `VIBE_DEFAULT_TAGS`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const boardColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const boardColumnNames = new Set(boardColumns.map((column) => column.name));
  if (!boardColumnNames.has("allowed_tags_json")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN allowed_tags_json TEXT`;
  }
});
