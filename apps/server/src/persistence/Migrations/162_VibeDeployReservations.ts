import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// The approved execution owns the whole reservation. Its status transition grants
// or releases every resource in one write, including direct cancellation SQL.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN resource_project_name TEXT`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN resource_requested_at TEXT`;
  yield* sql`CREATE INDEX vibe_deploy_reservations ON vibe_releases(deploy_status)
    WHERE resource_project_name IS NOT NULL`;
  yield* sql`CREATE TRIGGER vibe_release_deploy_reservation AFTER UPDATE OF deploy_status ON vibe_releases
    WHEN NEW.resource_project_name IS NOT NULL AND
      (NEW.deploy_status IS NULL OR NEW.deploy_status NOT IN ('queued', 'running'))
    BEGIN
      UPDATE vibe_releases SET resource_project_name = NULL, resource_requested_at = NULL
      WHERE release_id = NEW.release_id;
    END`;
});
