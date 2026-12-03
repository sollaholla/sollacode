import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE vm_agent_messages_remote_sender (
      vm_agent_id TEXT PRIMARY KEY REFERENCES vm_agents(vm_agent_id) ON DELETE CASCADE,
      route_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE vm_agent_messages_remote_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('to-agent', 'to-mac')),
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (route_id, direction, message_id)
    )
  `;
  yield* sql`
    CREATE INDEX idx_vm_agent_messages_remote_queue_delivery
    ON vm_agent_messages_remote_queue (route_id, direction, sequence)
  `;
  yield* sql`
    CREATE INDEX idx_vm_agent_messages_remote_queue_expiry
    ON vm_agent_messages_remote_queue (created_at)
  `;
});
