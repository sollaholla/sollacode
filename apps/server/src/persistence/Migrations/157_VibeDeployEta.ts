import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds optional active-deployment ETA columns (`deploy_estimated_completion_at`
 * and `deploy_eta_updated_at`) to `vibe_releases`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const releaseColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`;
  if (!releaseColumns.some((column) => column.name === "deploy_estimated_completion_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_estimated_completion_at TEXT`;
  }
  if (!releaseColumns.some((column) => column.name === "deploy_eta_updated_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_eta_updated_at TEXT`;
  }
});
