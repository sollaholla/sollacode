import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Tracks user-requested artifacts that are currently work-in-progress (either
 * waiting for an initial publish or waiting for a requested revision of an
 * existing artifact). Fulfilled rows are deleted atomically when the matching
 * artifact revision is published.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_artifact_requests (
      artifact_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      artifact_key TEXT NOT NULL,
      request_kind TEXT NOT NULL CHECK (request_kind IN ('create', 'revise')),
      title TEXT NOT NULL,
      requested_title TEXT,
      prompt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_artifact_requests_thread_updated
    ON thread_artifact_requests(thread_id, updated_at DESC, artifact_id)
  `;
});
