import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN deploy_workspace_path TEXT`;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN scoped_settings INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_execution_json TEXT`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN workspace_identity TEXT`;
  yield* sql`
    CREATE TABLE vibe_workspace_settings (
      project_id TEXT NOT NULL,
      root TEXT NOT NULL,
      settings_json TEXT NOT NULL,
      PRIMARY KEY (project_id, root)
    )
  `;
});
