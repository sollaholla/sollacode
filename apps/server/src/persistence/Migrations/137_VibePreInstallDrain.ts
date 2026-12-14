import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // How a deploy's pre-install drain ended: what the restart was going to hit.
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_drain_json TEXT CHECK (deploy_drain_json IS NULL OR length(deploy_drain_json) <= 65536)`;
  yield* sql`ALTER TABLE vibe_deploy_attempts ADD COLUMN deploy_drain_json TEXT CHECK (deploy_drain_json IS NULL OR length(deploy_drain_json) <= 65536)`;
  // One open drain per project anchors the bound. A newer release that
  // replaces the held one inherits `started_at`, so queueing cannot extend it.
  yield* sql`
    CREATE TABLE vibe_deploy_drains (
      project_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      release_id TEXT,
      drain_json TEXT CHECK (drain_json IS NULL OR length(drain_json) <= 65536)
    )
  `;
});
