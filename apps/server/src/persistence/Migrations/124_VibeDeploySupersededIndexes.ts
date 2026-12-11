import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE vibe_releases ADD COLUMN ever_deployed INTEGER NOT NULL DEFAULT 0
  `;
  yield* sql`
    UPDATE vibe_releases
    SET ever_deployed = 1
    WHERE deploy_status = 'succeeded'
      OR EXISTS (
        SELECT 1 FROM vibe_deploy_attempts AS a
        WHERE a.release_id = vibe_releases.release_id
          AND a.deploy_status = 'succeeded'
      )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_project_ever_deployed
    ON vibe_releases (project_id, workspace_root, base_branch, shipped_at, created_at, release_id, release_version, deploy_status)
    WHERE status = 'shipped' AND ever_deployed = 1
  `;
});
