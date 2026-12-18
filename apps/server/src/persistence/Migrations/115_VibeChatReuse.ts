import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds board-level `reuse_chats` (default 1 = reuse chats for prompt-cache
 * efficiency) and drops the legacy UNIQUE constraint on
 * `vibe_reviews.reviewer_thread_id` so multiple review rounds of an item can
 * reuse the same Reviewer side chat.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const boardColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const boardColumnNames = new Set(boardColumns.map((column) => column.name));
  if (!boardColumnNames.has("reuse_chats")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN reuse_chats INTEGER NOT NULL DEFAULT 1`;
  }

  const reviewTableRows = yield* sql<{ readonly sql: string | null }>`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vibe_reviews'
  `;
  const reviewTableSql = reviewTableRows[0]?.sql ?? "";
  if (/\bUNIQUE\b/iu.test(reviewTableSql)) {
    yield* sql`
      CREATE TABLE vibe_reviews_next (
        review_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        reviewer_thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        target_grade TEXT NOT NULL,
        grades_json TEXT NOT NULL,
        summary TEXT,
        reviewed_commit TEXT,
        workspace_fingerprint TEXT,
        prompt_message_id TEXT NOT NULL,
        prompt_dispatched_at TEXT,
        prompt_attempts INTEGER NOT NULL DEFAULT 0,
        nudged_at TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (item_id) REFERENCES vibe_items(item_id) ON DELETE CASCADE
      )
    `;
    yield* sql`
      INSERT INTO vibe_reviews_next (
        review_id, item_id, round, reviewer_thread_id, status, target_grade,
        grades_json, summary, reviewed_commit, workspace_fingerprint,
        prompt_message_id, prompt_dispatched_at, prompt_attempts, nudged_at,
        created_at, completed_at
      )
      SELECT
        review_id, item_id, round, reviewer_thread_id, status, target_grade,
        grades_json, summary, reviewed_commit, workspace_fingerprint,
        prompt_message_id, prompt_dispatched_at, prompt_attempts, nudged_at,
        created_at, completed_at
      FROM vibe_reviews
    `;
    yield* sql`DROP TABLE vibe_reviews`;
    yield* sql`ALTER TABLE vibe_reviews_next RENAME TO vibe_reviews`;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_vibe_reviews_item_round
      ON vibe_reviews(item_id, round)
    `;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_reviews_reviewer_thread
    ON vibe_reviews(reviewer_thread_id)
  `;
});
