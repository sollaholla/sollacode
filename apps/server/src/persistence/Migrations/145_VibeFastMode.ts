import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds fast (expedited) modes: board defaults for build/review and release
 * audits, a nullable per-item build/review override (`NULL` inherits the
 * board), and the mode each review round was started under. Fast deploys are
 * stored with the per-directory deploy settings JSON, which needs no column.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const names = (columns: ReadonlyArray<{ readonly name: string }>) =>
    new Set(columns.map((column) => column.name));

  const boardColumns = names(yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`);
  if (!boardColumns.has("fast_mode")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN fast_mode INTEGER NOT NULL DEFAULT 0`;
  }
  if (!boardColumns.has("fast_release")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN fast_release INTEGER NOT NULL DEFAULT 0`;
  }
  const itemColumns = names(yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`);
  if (!itemColumns.has("fast_mode")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN fast_mode INTEGER`;
  }
  const reviewColumns = names(
    yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_reviews)`,
  );
  if (!reviewColumns.has("fast_mode")) {
    yield* sql`ALTER TABLE vibe_reviews ADD COLUMN fast_mode INTEGER NOT NULL DEFAULT 0`;
  }
});
