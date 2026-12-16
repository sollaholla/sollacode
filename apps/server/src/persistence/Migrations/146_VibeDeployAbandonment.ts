import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Records when the owner abandoned a failed deploy, and why, on the release and
 * on each archived attempt. Abandoning releases the recovery item's deploy hold
 * without redeploying, so Release History keeps the reason.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const names = (columns: ReadonlyArray<{ readonly name: string }>) =>
    new Set(columns.map((column) => column.name));

  const releaseColumns = names(
    yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`,
  );
  if (!releaseColumns.has("deploy_abandoned_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_abandoned_at TEXT`;
  }
  if (!releaseColumns.has("deploy_abandon_note")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_abandon_note TEXT`;
  }
  const attemptColumns = names(
    yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_deploy_attempts)`,
  );
  if (!attemptColumns.has("deploy_abandoned_at")) {
    yield* sql`ALTER TABLE vibe_deploy_attempts ADD COLUMN deploy_abandoned_at TEXT`;
  }
  if (!attemptColumns.has("deploy_abandon_note")) {
    yield* sql`ALTER TABLE vibe_deploy_attempts ADD COLUMN deploy_abandon_note TEXT`;
  }
});
