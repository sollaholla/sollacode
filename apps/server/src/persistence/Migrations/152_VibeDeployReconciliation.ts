import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds durable stop-intent classification and atomic reconciliation bookkeeping
 * to `vibe_releases` (plus archived stop-intent metadata on
 * `vibe_deploy_attempts`). Existing failed and acknowledged historical rows are
 * left untouched.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const names = (columns: ReadonlyArray<{ readonly name: string }>) =>
    new Set(columns.map((column) => column.name));

  const releaseColumns = names(
    yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`,
  );
  if (!releaseColumns.has("deploy_stop_intent")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_stop_intent TEXT`;
  }
  if (!releaseColumns.has("deploy_stop_recorded_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_stop_recorded_at TEXT`;
  }
  if (!releaseColumns.has("deploy_reconcile_token")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_reconcile_token TEXT`;
  }
  if (!releaseColumns.has("deploy_reconciled_at")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_reconciled_at TEXT`;
  }

  const attemptColumns = names(
    yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_deploy_attempts)`,
  );
  if (!attemptColumns.has("deploy_stop_intent")) {
    yield* sql`ALTER TABLE vibe_deploy_attempts ADD COLUMN deploy_stop_intent TEXT`;
  }
  if (!attemptColumns.has("deploy_stop_recorded_at")) {
    yield* sql`ALTER TABLE vibe_deploy_attempts ADD COLUMN deploy_stop_recorded_at TEXT`;
  }
});
