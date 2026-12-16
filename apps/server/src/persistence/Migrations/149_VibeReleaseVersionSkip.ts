import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Records why a landed release deliberately has no version label (for example
 * a docs-only landing), so Release History can say so instead of showing
 * nothing. Older releases keep NULL.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`;
  if (!columns.some((column) => column.name === "release_version_skip")) {
    yield* sql`ALTER TABLE vibe_releases ADD COLUMN release_version_skip TEXT`;
  }
});
