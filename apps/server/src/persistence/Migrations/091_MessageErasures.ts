import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Messages the person erased, until every stored copy is scrubbed. The
 * projection writes a row with the erase event; MessageEraseReactor marks it
 * done, and on start finishes any a restart cut short.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS message_erasures (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_message_erasures_unfinished
      ON message_erasures(requested_at)
      WHERE completed_at IS NULL
  `;
});
