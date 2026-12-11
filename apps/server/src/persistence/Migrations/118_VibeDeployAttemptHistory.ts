import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_deploy_attempts (
      attempt_id INTEGER PRIMARY KEY,
      release_id TEXT NOT NULL REFERENCES vibe_releases(release_id) ON DELETE CASCADE,
      deploy_status TEXT NOT NULL CHECK (deploy_status IN ('succeeded', 'failed')),
      deploy_thread_id TEXT,
      deploy_summary TEXT,
      deploy_error TEXT,
      deploy_started_at TEXT,
      deploy_completed_at TEXT,
      deploy_failure_acknowledged_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_deploy_attempts_release
    ON vibe_deploy_attempts (release_id, attempt_id DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_project_history
    ON vibe_releases (project_id, created_at DESC, release_id DESC)
  `;
  yield* sql`DROP INDEX IF EXISTS idx_vibe_releases_project_created`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_unacknowledged_deploy_completed
    ON vibe_releases (deploy_status, COALESCE(deploy_completed_at, created_at) DESC)
    WHERE deploy_status = 'failed' AND deploy_failure_acknowledged_at IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_unacknowledged_deploy_project_created
    ON vibe_releases (project_id, created_at DESC, release_id DESC)
    WHERE deploy_status = 'failed' AND deploy_failure_acknowledged_at IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_active_deploy_project
    ON vibe_releases (project_id)
    WHERE deploy_status IN ('queued', 'running')
  `;
});
