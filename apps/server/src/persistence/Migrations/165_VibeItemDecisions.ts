import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `vibe_item_decisions`: each question card a Vibe role asked and the
 * owner's answer to it. A row without `answers_json` is a card saved before its
 * brief was edited, so a later answer stays tied to the wording it was asked about.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_item_decisions (
      decision_id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      role TEXT NOT NULL,
      schedule_run INTEGER NOT NULL,
      questions_json TEXT NOT NULL,
      criteria_json TEXT NOT NULL,
      asked_at TEXT NOT NULL,
      answers_json TEXT,
      answered_at TEXT,
      answered_sequence INTEGER,
      delivered_at TEXT,
      message_id TEXT,
      reversed_json TEXT NOT NULL DEFAULT '{}',
      FOREIGN KEY (item_id) REFERENCES vibe_items(item_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_item_decisions_item
    ON vibe_item_decisions(item_id, answered_sequence)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_item_decisions_thread
    ON vibe_item_decisions(thread_id)
  `;
});
