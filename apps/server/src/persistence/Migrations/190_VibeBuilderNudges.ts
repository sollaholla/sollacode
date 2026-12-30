import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Counts how often in a row Vibe told an item's Builder to carry on after it stopped without
 * handing in. Kept on the item, so a restart neither repeats a nudge nor resets the limit.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  if (!itemColumns.some((column) => column.name === "builder_nudges")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN builder_nudges INTEGER NOT NULL DEFAULT 0`;
  }
});
