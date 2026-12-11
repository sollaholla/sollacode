import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN reviewer_edit_pause_json TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_audit_json TEXT`;
});
