import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Persists compact per-chat shared-conversation checkpoints across full server
 * restarts so restarted hosts restore pendingWork, receipts, steering, and
 * parked wait summaries without repeating recorded actions or losing state.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS shared_conversation_checkpoints (
      instance_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      working_directory TEXT NOT NULL,
      mode TEXT NOT NULL,
      is_review INTEGER NOT NULL DEFAULT 0,
      seq INTEGER NOT NULL,
      original_intent TEXT NOT NULL,
      latest_steering_json TEXT NOT NULL,
      constraints_json TEXT NOT NULL,
      decisions_json TEXT NOT NULL,
      pending_work TEXT,
      receipts_json TEXT NOT NULL,
      parked INTEGER NOT NULL DEFAULT 0,
      wait_summary TEXT,
      unknown_outcome INTEGER NOT NULL DEFAULT 0,
      unknown_outcome_reason TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (instance_id, chat_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_shared_conversation_checkpoints_instance_updated
    ON shared_conversation_checkpoints (instance_id, updated_at DESC)
  `;
});
