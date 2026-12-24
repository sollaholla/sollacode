import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Adds `vibe_boards.auto_dequeue_resumes_at`, when a board on Manual dequeue returns to Auto. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vibe_boards)
  `;
  if (!columns.some((column) => column.name === "auto_dequeue_resumes_at")) {
    yield* sql`
      ALTER TABLE vibe_boards
      ADD COLUMN auto_dequeue_resumes_at TEXT
    `;
  }
});
