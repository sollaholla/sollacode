import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { briefNumbersCriteria } from "../../vibe/reviewCriteria.ts";

const criterionId = /\bC[1-9]\d{0,2}\b/iu;
/** Every form of a waiver line that `waiverApplies` can accept, and harmlessly a few more. */
const waiverLine =
  /^(?:[-*+] |\d+[.)] )?\s*(?:(?:owner(?: waiver)?|waiver)\s*:\s*)?(?:please )?(?:waive|skip|do not run|do not test)\s|\b(?:waived|out of scope|not required)\.?$/iu;

/**
 * Whether the brief itself holds a waiver or another reference that the current rules could move
 * to a different criterion. An ID is safe only in a brief that numbers every criterion itself,
 * where it means the brief's own number. A waiver by name can reach further once lines are joined.
 */
const refersToCriteria = (item: { readonly title: string; readonly description: string }) =>
  item.description
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .some((line) => waiverLine.test(line) && !criterionId.test(line)) ||
  (criterionId.test(item.description) && !briefNumbersCriteria(item));

/**
 * Adds `vibe_items.line_numbered_criteria`, which keeps a ticket on the numbering from before
 * briefs could number their own criteria: one criterion per line, C1, C2 and so on by position.
 *
 * Inspection records, review checks, receipts, steering and open cards name a criterion by ID
 * alone, so every ticket that may already have one keeps it. Only a ticket that never ran, was
 * never steered and holds no waiver in its brief gets the new rules.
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
    const unstarted = yield* sql<{
      readonly item_id: string;
      readonly title: string;
      readonly description: string;
    }>`SELECT item_id, title, description FROM vibe_items WHERE line_numbered_criteria = 0`;
    for (const { item_id } of unstarted.filter(refersToCriteria)) {
      yield* sql`UPDATE vibe_items SET line_numbered_criteria = 1 WHERE item_id = ${item_id}`;
    }
  }
});
