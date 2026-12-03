import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("agent messages migration", (it) => {
  it.effect("adds an empty settings table with Messages off by default", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 85 });
      yield* runMigrations();
      yield* sql`INSERT INTO vm_agent_messages (vm_agent_id, updated_at) VALUES ('a', '2026-11-16T00:00:00.000Z')`;
      const rows =
        yield* sql`SELECT vm_agent_id, enabled, note_to_self, contacts_json FROM vm_agent_messages`;
      assert.deepStrictEqual(rows, [
        { vm_agent_id: "a", enabled: 0, note_to_self: 0, contacts_json: "[]" },
      ]);
    }),
  );
});
