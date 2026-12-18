import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds customizable tag labels and colors (`tag_styles_json`) to Vibe boards.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const boardColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const boardColumnNames = new Set(boardColumns.map((column) => column.name));
  if (!boardColumnNames.has("tag_styles_json")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN tag_styles_json TEXT NOT NULL DEFAULT '{}'`;
  }
});
