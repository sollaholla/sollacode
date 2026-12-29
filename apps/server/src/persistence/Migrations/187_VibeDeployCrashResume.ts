import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Counts how often Vibe resumed a deploy's chat after one of its turns crashed, and when it last
 * did. Kept on the deploy, so neither a restart nor a later reminder resets the budget.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const releaseColumns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`).map(
      (column) => column.name,
    ),
  );
  if (!releaseColumns.has("deploy_crash_resumes")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_crash_resumes INTEGER NOT NULL DEFAULT 0`;
  }
  if (!releaseColumns.has("deploy_crash_resumed_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_crash_resumed_at TEXT`;
  }
});
