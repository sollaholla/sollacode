import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `vibe_items.owner_accepted_fingerprint`: the checkout the owner shipped
 * with Accept as Staged, which the release gate accepts in place of the last
 * passing review's checkout.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  if (!itemColumns.some((column) => column.name === "owner_accepted_fingerprint")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN owner_accepted_fingerprint TEXT`;
  }
});
