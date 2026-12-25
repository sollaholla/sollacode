import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Adds `vibe_items.restart_cut_at`, when a restart cut an item's work short and it could not resume. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_items)
  `;
  if (!columns.some((column) => column.name === "restart_cut_at")) {
    yield* sql`
      ALTER TABLE vibe_items
      ADD COLUMN restart_cut_at TEXT
    `;
  }
});
