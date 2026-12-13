import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN deploy_queue_policy TEXT NOT NULL DEFAULT 'every' CHECK (deploy_queue_policy IN ('every', 'newest'))`;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN auto_deploy_settle_minutes INTEGER NOT NULL DEFAULT 0 CHECK (typeof(auto_deploy_settle_minutes) = 'integer' AND auto_deploy_settle_minutes BETWEEN 0 AND 240)`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_not_before TEXT`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN deployed_commit TEXT`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN carried_by TEXT`;
  yield* sql`ALTER TABLE vibe_deploy_attempts ADD COLUMN deployed_commit TEXT`;
});
