import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Spark, the iPhone app: the phones it was paired on (`spark_devices`, keyed
 * by a hash of the APNs token and removed with the pairing session), the push
 * notifications queued for each (`spark_push_deliveries`), and an index over
 * the messages `#team` lists: posts the person made there (their id starts
 * with `spark-team:`) and messages one chat sent another.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS spark_devices (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      token TEXT NOT NULL,
      apns_environment TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      label TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      push_state TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS spark_devices_session ON spark_devices(session_id)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS spark_push_deliveries (
      device_id TEXT NOT NULL REFERENCES spark_devices(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      settled_at TEXT,
      PRIMARY KEY (device_id, event_key)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS spark_push_deliveries_pending
    ON spark_push_deliveries(next_attempt_at) WHERE settled_at IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_team
    ON projection_thread_messages(created_at, message_id)
    WHERE sender_thread_id IS NOT NULL OR message_id LIKE 'spark-team:%'
  `;
});
