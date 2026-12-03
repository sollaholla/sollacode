import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * The browser session behind Spark's call screen, one per paired phone. It is
 * minted per call from the phone's own session and revoked with it, so
 * removing the phone also signs its call screen out.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS spark_call_sessions (
      parent_session_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS spark_call_sessions_session ON spark_call_sessions(session_id)`;
});
