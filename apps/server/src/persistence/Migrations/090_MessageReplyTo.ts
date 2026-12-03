import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** An agent message posted with reply_to_message: the person's message it answers. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN reply_to_message_id TEXT`;
  yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN reply_to_excerpt TEXT`;
});
