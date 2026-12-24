import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * - `vibe_reviews.graded_at` is when the round's grades were saved, so a question
 *   asked before them can be told from one asked after.
 * - `vibe_reviews.question_left_open_at` is when the item moved on while the
 *   Reviewer's later question stayed open. That chat is no longer part of the
 *   item's work; it only finishes its conversation with the person.
 * - `vibe_process_pause` leaves such a chat's reply alone when the item changes
 *   lanes. Sessions from before the item moved on still stop with it.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_reviews)`;
  for (const name of ["graded_at", "question_left_open_at"]) {
    if (!columns.some((column) => column.name === name))
      yield* sql`ALTER TABLE vibe_reviews ADD COLUMN ${sql(name)} TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS vibe_reviews_question_left_open
    ON vibe_reviews(reviewer_thread_id) WHERE question_left_open_at IS NOT NULL
  `;

  yield* sql`DROP TRIGGER IF EXISTS vibe_process_pause`;
  yield* sql`
    CREATE TRIGGER vibe_process_pause AFTER UPDATE ON vibe_items
    WHEN (NEW.status NOT IN ('working','reviewing','waiting-resource','waiting-merge') AND NEW.status IS NOT OLD.status
          AND NOT (NEW.status='needs-you' AND NEW.attention_kind IN ('dispatch-failed','owner-question')))
      OR OLD.worker_thread_id IS NOT NEW.worker_thread_id
    BEGIN
      UPDATE vibe_process_sessions SET stopping=1,
        retiring=CASE WHEN NEW.status IN ('ready-to-release','merging','done') AND stopping=0
          THEN 1 ELSE retiring END
      WHERE item_id=OLD.item_id AND settled=0
        AND (NEW.status NOT IN ('working','reviewing','waiting-resource','waiting-merge') OR thread_id=OLD.worker_thread_id)
        AND NOT EXISTS (
          SELECT 1 FROM vibe_reviews r
          WHERE r.reviewer_thread_id=vibe_process_sessions.thread_id
            AND r.question_left_open_at IS NOT NULL
            AND vibe_process_sessions.started >= CAST(strftime('%s', r.question_left_open_at) AS INTEGER) * 1000
              + CAST(substr(strftime('%f', r.question_left_open_at), 4) AS INTEGER)
        );
    END
  `;
});
