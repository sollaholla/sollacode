import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Persists `attention.resumeStatus` on `vibe_items` so stage-preserving
 * low-disk pauses (`reviewing`, `merging`, `queued`) survive SQLite round-trips
 * and server restarts before automatically resuming.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  if (!columns.some((column) => column.name === "attention_resume_status")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN attention_resume_status TEXT`;
  }
});
