import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * `shared_conversation_checkpoints.images_json` lists the images an unfinished shared request came
 * with, so a chat that carries on after a restart can still open them.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{
    readonly name: string;
  }>`PRAGMA table_info(shared_conversation_checkpoints)`;
  if (!columns.some((column) => column.name === "images_json")) {
    yield* sql`
      ALTER TABLE shared_conversation_checkpoints ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'
    `;
  }
});
