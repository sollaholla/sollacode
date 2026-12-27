import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Records when a merged deploy-recovery repair cleared a failed deploy alert without
 * marking it acknowledged by a person, and backfills already-stale failed alerts whose
 * recovery item merged before this version was installed.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`).map(
      ({ name }) => name,
    ),
  );
  if (!columns.has("deploy_failure_repaired_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_failure_repaired_at TEXT`;
  }
  if (!columns.has("deploy_failure_repaired_commit")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_failure_repaired_commit TEXT`;
  }

  yield* sql`
    UPDATE vibe_releases AS r
    SET
      deploy_failure_repaired_at = repaired.repaired_at,
      deploy_failure_repaired_commit = repaired.merged_commit
    FROM (
      SELECT
        rel.release_id,
        COALESCE(item.completed_at, item.updated_at) AS repaired_at,
        TRIM(item.merged_commit) AS merged_commit,
        ROW_NUMBER() OVER (
          PARTITION BY rel.release_id
          ORDER BY
            julianday(COALESCE(item.completed_at, item.updated_at)) DESC,
            COALESCE(item.completed_at, item.updated_at) DESC,
            item.item_id DESC
        ) AS rn
      FROM vibe_releases AS rel
      JOIN vibe_items AS item ON item.project_id = rel.project_id
      WHERE rel.status = 'shipped'
        AND rel.deploy_status = 'failed'
        AND rel.deploy_failure_acknowledged_at IS NULL
        AND rel.deploy_failure_repaired_at IS NULL
        AND rel.deploy_abandoned_at IS NULL
        AND rel.duplicate_of IS NULL
        AND rel.deploy_superseded_by IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM vibe_deploy_holds AS hold
          WHERE hold.release_id = rel.release_id
        )
        AND item.status = 'done'
        AND item.merged_commit IS NOT NULL
        AND TRIM(item.merged_commit) != ''
        AND item.deploy_recovery_json IS NOT NULL
        AND json_valid(item.deploy_recovery_json) = 1
        AND COALESCE(json_extract(item.deploy_recovery_json, '$.capacityHold'), 0) != 1
        AND (
          json_extract(item.deploy_recovery_json, '$.releaseId') = rel.release_id
          OR (
            json_type(item.deploy_recovery_json, '$.linkedReleaseIds') = 'array'
            AND EXISTS (
              SELECT 1
              FROM json_each(item.deploy_recovery_json, '$.linkedReleaseIds') AS linked
              WHERE linked.value = rel.release_id
            )
          )
        )
        AND (
          julianday(COALESCE(item.completed_at, item.updated_at))
            >= julianday(COALESCE(rel.deploy_completed_at, rel.deploy_started_at, rel.created_at))
          OR (
            (
              julianday(COALESCE(item.completed_at, item.updated_at)) IS NULL
              OR julianday(COALESCE(rel.deploy_completed_at, rel.deploy_started_at, rel.created_at)) IS NULL
            )
            AND COALESCE(item.completed_at, item.updated_at)
              >= COALESCE(rel.deploy_completed_at, rel.deploy_started_at, rel.created_at)
          )
        )
    ) AS repaired
    WHERE r.release_id = repaired.release_id
      AND repaired.rn = 1
  `;
});
