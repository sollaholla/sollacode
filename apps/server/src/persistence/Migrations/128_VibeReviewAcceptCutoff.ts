import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `review_invalidated_through_round` to `vibe_items` so reviews from before
 * or at a merge conflict or deployment error cannot be accepted, and backfills
 * existing in-flight items from persisted deploy recovery metadata, conflict
 * state, and system conflict notes.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  const itemColumnNames = new Set(itemColumns.map((column) => column.name));
  if (!itemColumnNames.has("review_invalidated_through_round")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN review_invalidated_through_round INTEGER`;
  }

  // Backfill from persisted deploy recovery failure timestamps.
  yield* sql`
    UPDATE vibe_items
    SET review_invalidated_through_round = MAX(
      COALESCE(review_invalidated_through_round, 0),
      COALESCE(
        (
          SELECT MAX(r.round)
          FROM vibe_reviews r
          WHERE r.item_id = vibe_items.item_id
            AND r.created_at < json_extract(vibe_items.deploy_recovery_json, '$.failedAt')
        ),
        0
      )
    )
    WHERE deploy_recovery_json IS NOT NULL
      AND json_valid(deploy_recovery_json)
      AND json_extract(deploy_recovery_json, '$.failedAt') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM vibe_reviews r
        WHERE r.item_id = vibe_items.item_id
          AND r.created_at < json_extract(vibe_items.deploy_recovery_json, '$.failedAt')
      )
  `;

  // Backfill from recorded merge conflict / merge blocker system notes.
  yield* sql`
    UPDATE vibe_items
    SET review_invalidated_through_round = MAX(
      COALESCE(review_invalidated_through_round, 0),
      COALESCE(
        (
          SELECT MAX(r.round)
          FROM vibe_reviews r
          WHERE r.item_id = vibe_items.item_id
            AND r.created_at <= (
              SELECT MAX(n.created_at)
              FROM vibe_item_notes n
              WHERE n.item_id = vibe_items.item_id
                AND n.kind = 'system'
                AND (
                  n.text LIKE 'Merge conflict with %'
                  OR n.text LIKE '% moved and introduced conflicts in %'
                  OR n.text LIKE 'Release Agent auditing % conflict%'
                  OR n.text LIKE 'Needs you: Conflicts remain in %'
                  OR n.text LIKE 'Release Agent found a merge blocker %'
                )
            )
        ),
        0
      )
    )
    WHERE EXISTS (
      SELECT 1
      FROM vibe_item_notes n
      WHERE n.item_id = vibe_items.item_id
        AND n.kind = 'system'
        AND (
          n.text LIKE 'Merge conflict with %'
          OR n.text LIKE '% moved and introduced conflicts in %'
          OR n.text LIKE 'Release Agent auditing % conflict%'
          OR n.text LIKE 'Needs you: Conflicts remain in %'
          OR n.text LIKE 'Release Agent found a merge blocker %'
        )
    )
    AND EXISTS (
      SELECT 1
      FROM vibe_reviews r
      WHERE r.item_id = vibe_items.item_id
        AND r.created_at <= (
          SELECT MAX(n.created_at)
          FROM vibe_item_notes n
          WHERE n.item_id = vibe_items.item_id
            AND n.kind = 'system'
            AND (
              n.text LIKE 'Merge conflict with %'
              OR n.text LIKE '% moved and introduced conflicts in %'
              OR n.text LIKE 'Release Agent auditing % conflict%'
              OR n.text LIKE 'Needs you: Conflicts remain in %'
              OR n.text LIKE 'Release Agent found a merge blocker %'
            )
        )
    )
  `;

  // Backfill items currently holding active merge conflict files or conflict-blocked attention.
  yield* sql`
    UPDATE vibe_items
    SET review_invalidated_through_round = MAX(
      COALESCE(review_invalidated_through_round, 0),
      review_round
    )
    WHERE review_round > 0
      AND (
        (release_conflict_files_json IS NOT NULL AND release_conflict_files_json != '[]')
        OR (attention_kind = 'merge-blocked' AND attention_message LIKE 'Conflicts remain in %')
      )
  `;
});
