import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only explicit card deletion creates evidence. A directory name alone
  // cannot backfill ownership of checkouts left by earlier versions.
  yield* sql`
    CREATE TABLE vibe_deleted_worktrees (
      item_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      repository_root TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      checkout_id TEXT NOT NULL,
      helper_ids TEXT NOT NULL,
      PRIMARY KEY (item_id, checkout_id)
    )
  `;
  yield* sql`CREATE INDEX idx_vibe_deleted_path ON vibe_deleted_worktrees(worktree_path)`;
  yield* sql`CREATE INDEX idx_vibe_deleted_project ON vibe_deleted_worktrees(project_id)`;
});
