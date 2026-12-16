import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Persists an item's merge resolution: a reviewed item whose remaining work is
 * only to land. Requeue and Retry resume the narrow merge brief from it instead
 * of starting a fresh build round, and it carries the owner's veto of the
 * merge-priority board hold.
 *
 * Every open merge priority without a deploy recovery is one the Release Agent
 * sent back (its verdict is cleared once the Builder resumes), so it is
 * backfilled: it keeps its hold controls and resumes the narrow brief too.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`).map(
      (column) => column.name,
    ),
  );
  if (!columns.has("merge_resolution_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN merge_resolution_json TEXT`;
  }
  yield* sql`
    UPDATE vibe_items
    SET merge_resolution_json = json_object(
      'source', 'release-kickback',
      'targetBranch', COALESCE(release_target_branch, base_branch, ''),
      'conflictFiles', json('[]'),
      'reviewedCommit', (
        SELECT review.reviewed_commit FROM vibe_reviews AS review
        WHERE review.item_id = vibe_items.item_id AND review.status = 'passed'
        ORDER BY review.round DESC LIMIT 1
      ),
      'detail', CASE WHEN release_summary IS NULL THEN NULL ELSE substr(release_summary, 1, 4000) END,
      'since', updated_at
    )
    WHERE merge_resolution_json IS NULL
      AND merge_priority = 1
      AND deploy_recovery_json IS NULL
      AND status NOT IN ('done', 'ready-to-release')
  `;
});
