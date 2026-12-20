import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(vibe_items)`;
  if (!columns.some((column) => column.name === "inspection_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN inspection_json TEXT`;
  }
});
