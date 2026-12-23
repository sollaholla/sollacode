import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("a database from when Spark was in use", (it) => {
  it.effect("migrates to the latest version with every Spark row intact", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* runMigrations({ toMigrationInclusive: 105 });
      const at = "2026-12-01T00:00:00.000Z";
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('session-1', 'phone', '[]', 'bearer-access-token', ${at}, '2027-12-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO spark_devices (
          id, session_id, token, apns_environment, bundle_id, label, preferences_json,
          created_at, last_seen_at
        ) VALUES (
          'device-1', 'session-1', 'abc123', 'production', 'com.example.spark', 'Test iPhone', '{}',
          ${at}, ${at}
        )
      `;
      yield* sql`
        INSERT INTO spark_push_deliveries (
          device_id, event_key, payload_json, created_at, next_attempt_at
        ) VALUES ('device-1', 'reply:m1', '{}', ${at}, ${at})
      `;
      yield* sql`
        INSERT INTO spark_call_sessions (parent_session_id, session_id, created_at)
        VALUES ('session-1', 'session-2', ${at})
      `;
      yield* sql`
        INSERT INTO spark_message_summaries (message_id, thread_id, summary, created_at)
        VALUES ('m1', 'thread-1', 'Tests pass.', ${at})
      `;
      const readAll = Effect.all([
        sql`SELECT * FROM spark_devices`,
        sql`SELECT * FROM spark_push_deliveries`,
        sql`SELECT * FROM spark_call_sessions`,
        sql`SELECT * FROM spark_message_summaries`,
      ]);
      const before = yield* readAll;
      assert.deepStrictEqual(
        before.map((rows) => rows.length),
        [1, 1, 1, 1],
      );

      const ran = yield* runMigrations();

      assert.isAbove(ran.length, 0);
      assert.deepStrictEqual(yield* readAll, before);
    }),
  );
});
