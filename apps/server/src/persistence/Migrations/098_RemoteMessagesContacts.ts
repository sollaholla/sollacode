import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vm_agent_messages_remote_sender ADD COLUMN contacts_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE vm_agent_messages_remote_queue ADD COLUMN target_id TEXT`;
});
