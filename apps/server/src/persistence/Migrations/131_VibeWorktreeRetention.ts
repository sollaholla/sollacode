import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Cleanup history must never displace a release or recovery note in the compact board feed.
  yield* sql`ALTER TABLE vibe_item_notes ADD COLUMN detail_only INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE vibe_boards ADD COLUMN keep_worktree_default INTEGER`;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN keep_worktree INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE vibe_deleted_worktrees ADD COLUMN keep_worktree INTEGER NOT NULL DEFAULT 0`;
});
