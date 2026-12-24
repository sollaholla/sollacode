import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * - `vibe_boards.use_backup_worktrees` lets a board stay off the app-wide backup folder.
 * - `vibe_backup_worktree_folders` lists every folder used as the backup, so
 *   worktrees in one the setting no longer names are still found and cleaned up.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  if (!columns.some((column) => column.name === "use_backup_worktrees")) {
    yield* sql`
      ALTER TABLE vibe_boards ADD COLUMN use_backup_worktrees INTEGER NOT NULL DEFAULT 1
    `;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_backup_worktree_folders (
      path TEXT PRIMARY KEY,
      added_at TEXT NOT NULL
    )
  `;
});
