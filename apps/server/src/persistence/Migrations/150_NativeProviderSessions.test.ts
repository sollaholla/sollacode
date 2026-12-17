import { assert, it } from "@effect/vitest";
import { ProviderPendingContextRecovery } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import migrate from "./150_NativeProviderSessions.ts";

const decodeRecovery = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderPendingContextRecovery),
);

it.effect(
  "hands off cursorless virtual chats once and preserves native cursors and pending recoveries",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 149 });
      const now = "2026-01-02T03:04:05.000Z";
      const insert = (id: string, payload: string, cursor: string | null = null) => sql`
      INSERT INTO provider_session_runtime
        (thread_id, provider_name, provider_instance_id, adapter_key, status, last_seen_at, runtime_payload_json, resume_cursor_json)
      VALUES (${id}, 'codex', 'codex-work', 'codex', 'running', ${now}, ${payload}, ${cursor})
    `;
      yield* insert("a", '{"sharedBackend":true,"cwd":"project"}');
      yield* insert("b", '{"sharedBackend":false}', '{"threadId":"native-b"}');
      yield* insert("c", '{"sharedBackend":true,"pendingContextRecovery":{"reason":"previous"}}');
      yield* insert("d", '{"sharedBackend":true}', '{"threadId":"native-d"}');
      yield* insert("e", '{"cwd":"unchanged"}');
      yield* runMigrations({ toMigrationInclusive: 150 });
      yield* migrate;
      const rows = yield* sql<{ payload: string; cursor: string | null; recovery: string | null }>`
      SELECT runtime_payload_json AS payload, resume_cursor_json AS cursor,
        json_extract(runtime_payload_json,'$.pendingContextRecovery') AS recovery
      FROM provider_session_runtime ORDER BY thread_id
    `;
      const recovery = yield* decodeRecovery(rows[0]?.recovery);
      assert.equal(recovery.providerInstanceId, "codex-work");
      assert.equal(recovery.createdAt, now);
      assert.include(rows[0]?.payload ?? "", '"cwd":"project"');
      assert.isTrue(rows.every((row) => !row.payload.includes("sharedBackend")));
      assert.equal(rows[1]?.cursor, '{"threadId":"native-b"}');
      assert.equal(rows[1]?.recovery, null);
      assert.equal(rows[2]?.recovery, '{"reason":"previous"}');
      assert.equal(rows[3]?.cursor, '{"threadId":"native-d"}');
      assert.equal(rows[3]?.recovery, null);
      assert.equal(rows[4]?.payload, '{"cwd":"unchanged"}');
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
