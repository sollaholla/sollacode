import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Off-band full output storage for thread activities (subagent replies,
 * background task logs, and long tool outputs).
 *
 * Keeps `projection_thread_activities`, `orchestration_events`, WebSocket
 * streams, and client memory lean with short previews while allowing clients
 * to pull the full content on demand. Rows are written uncompressed while
 * fresh and transparently gzip-compressed once old by the background
 * compression sweep.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS activity_full_outputs (
      thread_id TEXT NOT NULL,
      activity_id TEXT NOT NULL,
      content_format TEXT NOT NULL DEFAULT 'plain',
      encoding TEXT NOT NULL DEFAULT 'utf8',
      content_blob BLOB NOT NULL,
      uncompressed_bytes INTEGER NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      compressed_at TEXT,
      PRIMARY KEY (thread_id, activity_id)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_activity_full_outputs_uncompressed_age
      ON activity_full_outputs (updated_at)
      WHERE compressed_at IS NULL
  `;
});
