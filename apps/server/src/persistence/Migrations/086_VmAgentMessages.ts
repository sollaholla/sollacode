import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Per-agent Messages (iMessage/SMS) settings: whether the agent hears texts on
 * this Mac, whether the user's note-to-self chat talks to it, and the people
 * (`contacts_json`, a JSON array of `{ handle, name }`) it hears and may text.
 * `vm_agent_messages_state` keeps the bridge's place in the Messages history
 * across restarts, so a text that arrives during an update is still heard
 * and one heard before it is not heard twice.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS vm_agent_messages (
      vm_agent_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      note_to_self INTEGER NOT NULL DEFAULT 0,
      contacts_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS vm_agent_messages_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `;
});
