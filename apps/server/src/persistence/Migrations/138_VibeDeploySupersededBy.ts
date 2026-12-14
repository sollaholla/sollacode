import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Label of the newer release whose started or successful deploy already contains a
// queued release's commits. The scheduler fills it and never launches such a row.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN deploy_superseded_by TEXT`;
});
