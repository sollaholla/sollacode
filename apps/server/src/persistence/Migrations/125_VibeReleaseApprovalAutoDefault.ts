import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Switches `vibe_boards.release_approval` default from `'manual'` to `'auto'`
 * and updates existing boards to `'auto'` in-place without rebuilding or
 * dropping `vibe_boards` (preserving FK-linked `vibe_items` and staged items).
 * Runs once; projects explicitly switched back to `'manual'` afterward persist.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const columnNames = new Set(columns.map((column) => column.name));

  if (!columnNames.has("release_approval_next")) {
    yield* sql`
      ALTER TABLE vibe_boards
      ADD COLUMN release_approval_next TEXT NOT NULL DEFAULT 'auto'
    `;
  }
  if (columnNames.has("release_approval")) {
    yield* sql`ALTER TABLE vibe_boards DROP COLUMN release_approval`;
  }
  yield* sql`
    ALTER TABLE vibe_boards
    RENAME COLUMN release_approval_next TO release_approval
  `;
});
