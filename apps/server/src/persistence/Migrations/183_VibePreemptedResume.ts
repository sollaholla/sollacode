import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds `vibe_items.preempted_at`, recorded when priority resource allocation pauses an
 * active item back into the queue so it resumes automatically once capacity is free.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_items)
  `;
  if (!columns.some((column) => column.name === "preempted_at")) {
    yield* sql`
      ALTER TABLE vibe_items
      ADD COLUMN preempted_at TEXT
    `;
  }
});
