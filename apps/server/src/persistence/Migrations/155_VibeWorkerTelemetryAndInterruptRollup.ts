import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds lightweight live worker telemetry columns on `vibe_items` and
 * structured interrupt-rollup columns on `vibe_item_notes`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  if (!itemColumns.some((column) => column.name === "worker_activity_state")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN worker_activity_state TEXT`;
  }
  if (!itemColumns.some((column) => column.name === "last_worker_activity_at")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN last_worker_activity_at TEXT`;
  }
  if (!itemColumns.some((column) => column.name === "consecutive_interrupt_count")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN consecutive_interrupt_count INTEGER NOT NULL DEFAULT 0`;
  }
  const noteColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_item_notes)`;
  if (!noteColumns.some((column) => column.name === "repeat_count")) {
    yield* sql`ALTER TABLE vibe_item_notes ADD COLUMN repeat_count INTEGER`;
  }
  if (!noteColumns.some((column) => column.name === "first_created_at")) {
    yield* sql`ALTER TABLE vibe_item_notes ADD COLUMN first_created_at TEXT`;
  }
  if (!noteColumns.some((column) => column.name === "last_occurred_at")) {
    yield* sql`ALTER TABLE vibe_item_notes ADD COLUMN last_occurred_at TEXT`;
  }
  if (!noteColumns.some((column) => column.name === "recent_timestamps_json")) {
    yield* sql`ALTER TABLE vibe_item_notes ADD COLUMN recent_timestamps_json TEXT`;
  }
  if (!noteColumns.some((column) => column.name === "interrupt_key")) {
    yield* sql`ALTER TABLE vibe_item_notes ADD COLUMN interrupt_key TEXT`;
  }
  if (!noteColumns.some((column) => column.name === "last_token")) {
    yield* sql`ALTER TABLE vibe_item_notes ADD COLUMN last_token TEXT`;
  }
});
