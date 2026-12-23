import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Resetting a queued item gives it a new branch, folder and chat.
 *
 * - `vibe_items.reset_json` counts an item's resets and lists old chats still to archive.
 * - `vibe_deleted_worktrees.reset` marks a checkout whose item still exists, so
 *   cleanup may remove it although the item is active.
 * - `vibe_item_saved_work` lists the hidden refs that hold work a reset removed. A row
 *   outlives its item, so the ref is dropped even if the app stops right after a delete.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const items = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  if (!items.some((column) => column.name === "reset_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN reset_json TEXT`;
  }
  const deleted = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_deleted_worktrees)`;
  if (!deleted.some((column) => column.name === "reset")) {
    yield* sql`ALTER TABLE vibe_deleted_worktrees ADD COLUMN reset INTEGER NOT NULL DEFAULT 0`;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_item_saved_work (
      ref TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      repository_root TEXT NOT NULL,
      commit_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_vibe_item_saved_work_item ON vibe_item_saved_work(item_id)`;
});
