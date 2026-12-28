import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Records persisted pause state on an active (`deploy_status = 'running'`)
 * Deploy Agent run (for example when it hits a provider usage limit) so the
 * deploy pauses in place without failing or releasing its queue claim.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const releaseColumns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`).map(
      (column) => column.name,
    ),
  );
  if (!releaseColumns.has("deploy_paused_json")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_paused_json TEXT`;
  }
});
