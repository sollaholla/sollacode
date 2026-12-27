import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `vibe_items.line_numbered_criteria`, which keeps a ticket on the numbering from before
 * briefs could number their own criteria: one criterion per line, C1, C2 and so on by position.
 *
 * Inspection records, review checks, receipts, steering and open cards name a criterion by ID
 * alone, so every ticket that may already have one keeps it. Only a ticket that never ran and was
 * never steered gets the new rules.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_items)
  `;
  // A rerun must not pin the tickets added since, so the update belongs to the new column.
  if (!columns.some((column) => column.name === "line_numbered_criteria")) {
    yield* sql`
      ALTER TABLE vibe_items
      ADD COLUMN line_numbered_criteria INTEGER NOT NULL DEFAULT 0
    `;
    yield* sql`
      UPDATE vibe_items SET line_numbered_criteria = 1
      WHERE NOT (
        status = 'queued'
        AND prompt_seq = 0
        AND schedule_run_count = 0
        AND started_at IS NULL
        AND worker_thread_id IS NULL
        AND advisor_thread_id IS NULL
        AND inspection_json IS NULL
        AND reset_json IS NULL
        AND resume_note IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM vibe_reviews AS review WHERE review.item_id = vibe_items.item_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM vibe_item_decisions AS decision
          WHERE decision.item_id = vibe_items.item_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM vibe_item_notes AS note
          WHERE note.item_id = vibe_items.item_id
            AND note.kind = 'system'
            AND (note.text LIKE 'Queued steer: %' OR note.text LIKE 'Steered builder: %')
        )
      )
    `;
  }
});
