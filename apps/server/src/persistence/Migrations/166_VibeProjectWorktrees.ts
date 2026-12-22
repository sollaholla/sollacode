import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds each board's own worktree folder and free-space reserve, plus the
 * folders it used before, which still hold worktrees that need cleaning up.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_boards)
  `;
  const existing = new Set(columns.map((column) => column.name));
  if (!existing.has("worktrees_dir")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN worktrees_dir TEXT`;
  }
  if (!existing.has("worktree_reserve_bytes")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN worktree_reserve_bytes INTEGER`;
  }
  if (!existing.has("former_worktrees_dirs_json")) {
    yield* sql`
      ALTER TABLE vibe_boards
      ADD COLUMN former_worktrees_dirs_json TEXT NOT NULL DEFAULT '[]'
    `;
  }
});
