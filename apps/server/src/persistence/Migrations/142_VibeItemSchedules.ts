import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds one-time and recurring schedule columns to `vibe_items` so scheduled
 * tickets persist across restarts and run in place without duplicating items.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  const names = new Set(columns.map((column) => column.name));

  if (!names.has("schedule_json")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN schedule_json TEXT`;
  }
  if (!names.has("schedule_paused")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN schedule_paused INTEGER NOT NULL DEFAULT 0`;
  }
  if (!names.has("next_run_at")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN next_run_at TEXT`;
  }
  if (!names.has("last_triggered_at")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN last_triggered_at TEXT`;
  }
  if (!names.has("schedule_run_count")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN schedule_run_count INTEGER NOT NULL DEFAULT 0`;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_items_next_run_at
    ON vibe_items(next_run_at)
    WHERE next_run_at IS NOT NULL
  `;
});
