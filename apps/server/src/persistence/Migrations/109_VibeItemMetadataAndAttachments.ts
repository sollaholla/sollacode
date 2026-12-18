import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds item type, priority, freeform tags, and persisted image attachments
 * to Vibe board items.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  const itemColumnNames = new Set(itemColumns.map((column) => column.name));
  if (!itemColumnNames.has("item_type")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN item_type TEXT`;
  }
  if (!itemColumnNames.has("priority")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN priority TEXT`;
  }
  if (!itemColumnNames.has("tags_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'`;
  }
  if (!itemColumnNames.has("attachments_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`;
  }
});
