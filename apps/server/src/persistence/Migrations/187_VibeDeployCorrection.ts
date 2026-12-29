import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * `deploy_failure_source` says who marked an attempt failed. It stays NULL for failures
 * recorded before this migration, whose source is unknown. `deploy_correction_json` keeps
 * the original failure of an attempt that was later recorded as deployed, on the release
 * and on its archived attempts.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const releaseColumns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`).map(
      (column) => column.name,
    ),
  );
  if (!releaseColumns.has("deploy_failure_source")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_failure_source TEXT`;
  }
  if (!releaseColumns.has("deploy_correction_json")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_correction_json TEXT`;
  }
  const attemptColumns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_deploy_attempts)`).map(
      (column) => column.name,
    ),
  );
  if (!attemptColumns.has("deploy_correction_json")) {
    yield* sql`ALTER TABLE vibe_deploy_attempts ADD COLUMN deploy_correction_json TEXT`;
  }
});
