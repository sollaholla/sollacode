import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Remembers which review was cancelled when a handed-in item left review, so the
 * item goes back to review instead of to its Builder, including after a restart.
 * Also remembers a brief that changed after the hand-in, which the Builder must see first.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  if (!columns.some((column) => column.name === "resume_review_id")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN resume_review_id TEXT`;
  }
  if (!columns.some((column) => column.name === "brief_changed_at")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN brief_changed_at TEXT`;
  }
});
