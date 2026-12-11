import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN review_acknowledgment_json TEXT`;
  yield* sql`CREATE INDEX idx_vibe_items_queue_priority ON vibe_items
    (project_id, merge_priority DESC, position, created_at, item_id) WHERE status = 'queued'`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN member_outcomes_json TEXT NOT NULL DEFAULT '[]'`;
});
