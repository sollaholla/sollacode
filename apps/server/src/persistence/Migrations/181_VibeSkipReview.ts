import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Adds `vibe_items.skip_review`, the owner's switch that moves a ticket straight to Staged without review. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_items)
  `;
  if (!columns.some((column) => column.name === "skip_review")) {
    yield* sql`
      ALTER TABLE vibe_items
      ADD COLUMN skip_review INTEGER NOT NULL DEFAULT 0
    `;
  }
});
