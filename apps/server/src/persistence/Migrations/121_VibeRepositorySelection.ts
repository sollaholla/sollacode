import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN git_repo_path TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN repository_root TEXT`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN release_target_branch TEXT`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN workspace_root TEXT`;
});
