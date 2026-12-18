import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds Vibe release approval settings (`manual` vs `auto`), per-item release
 * approval timestamps, and a `vibe_releases` table tracking shipped releases.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const boardColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const boardColumnNames = new Set(boardColumns.map((column) => column.name));
  if (!boardColumnNames.has("release_approval")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN release_approval TEXT NOT NULL DEFAULT 'manual'`;
  }

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  const itemColumnNames = new Set(itemColumns.map((column) => column.name));
  if (!itemColumnNames.has("release_approved_at")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN release_approved_at TEXT`;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_releases (
      release_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      base_branch TEXT,
      status TEXT NOT NULL,
      auto_approved INTEGER NOT NULL DEFAULT 0,
      item_ids_json TEXT NOT NULL DEFAULT '[]',
      item_titles_json TEXT NOT NULL DEFAULT '[]',
      landed_commits_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      shipped_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_releases_project_created
      ON vibe_releases (project_id, created_at DESC)
  `;
});
