import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `reviewed_commit` to `vibe_reviews` so every review round records the
 * exact worktree commit SHA that was graded, allowing users to accept a prior
 * graded round and cleanly reset any subsequent in-progress edits.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const reviewColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_reviews)`;
  const reviewColumnNames = new Set(reviewColumns.map((column) => column.name));
  if (!reviewColumnNames.has("reviewed_commit")) {
    yield* sql`ALTER TABLE vibe_reviews ADD COLUMN reviewed_commit TEXT`;
  }
});
