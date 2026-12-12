import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE vibe_releases ADD COLUMN deploy_attempt_order INTEGER NOT NULL DEFAULT 0
  `;
  // Older databases did not record queue time. Prefer the attempt's start over
  // its finish so a slow earlier deployment cannot displace a later one.
  yield* sql`
    WITH attempts AS (
      SELECT release_id, ROW_NUMBER() OVER (
        PARTITION BY project_id
        ORDER BY
          deploy_status IS 'queued',
          julianday(COALESCE(deploy_started_at, deploy_completed_at, shipped_at, created_at)),
          julianday(COALESCE(shipped_at, created_at)), julianday(created_at), release_id
      ) AS attempt_order
      FROM vibe_releases
      WHERE deploy_status IS NOT NULL OR ever_deployed = 1
        OR (status = 'shipping' AND deploy_execution_json IS NOT NULL)
    )
    UPDATE vibe_releases SET deploy_attempt_order = attempts.attempt_order
    FROM attempts WHERE attempts.release_id = vibe_releases.release_id
  `;
  yield* sql`
    CREATE INDEX idx_vibe_releases_project_attempt_order
    ON vibe_releases (project_id, deploy_attempt_order)
  `;
});
