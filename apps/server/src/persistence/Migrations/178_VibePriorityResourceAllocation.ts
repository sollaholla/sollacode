import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Adds `vibe_items.priority_resource_allocation`, the owner's switch that puts a ticket first in line. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_items)
  `;
  if (!columns.some((column) => column.name === "priority_resource_allocation")) {
    yield* sql`
      ALTER TABLE vibe_items
      ADD COLUMN priority_resource_allocation INTEGER NOT NULL DEFAULT 0
    `;
  }
});
