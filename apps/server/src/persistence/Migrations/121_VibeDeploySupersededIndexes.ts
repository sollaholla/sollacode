import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_project_deployed
    ON vibe_releases (project_id, base_branch, shipped_at, created_at, release_id, release_version)
    WHERE status = 'shipped' AND deploy_status = 'succeeded'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_deploy_attempts_succeeded_release
    ON vibe_deploy_attempts (release_id)
    WHERE deploy_status = 'succeeded'
  `;
});
