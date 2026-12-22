import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Adds `vibe_boards.snoozed_until`, the time a snoozed project returns to the Vibe dashboard. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_boards)
  `;
  if (!columns.some((column) => column.name === "snoozed_until")) {
    yield* sql`
      ALTER TABLE vibe_boards
      ADD COLUMN snoozed_until TEXT
    `;
  }
});
