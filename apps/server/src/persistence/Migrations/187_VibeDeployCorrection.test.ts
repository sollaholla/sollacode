import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import Migration0187 from "./187_VibeDeployCorrection.ts";

const ADDED = [
  ["vibe_releases", "deploy_failure_source"],
  ["vibe_releases", "deploy_correction_json"],
  ["vibe_deploy_attempts", "deploy_correction_json"],
] as const;

it.layer(NodeSqliteClient.layerMemory())("187_VibeDeployCorrection", (it) => {
  it.effect("adds who recorded a failure and its correction, once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const present = Effect.forEach(ADDED, ([table, column]) =>
        sql<{ readonly found: number }>`
          SELECT COUNT(*) AS found FROM pragma_table_info(${table}) WHERE name = ${column}
        `.pipe(Effect.map((rows) => rows[0]?.found)),
      );
      yield* runMigrations({ toMigrationInclusive: 186 });
      assert.deepStrictEqual(yield* present, [0, 0, 0]);
      yield* runMigrations({ toMigrationInclusive: 187 });
      assert.deepStrictEqual(yield* present, [1, 1, 1]);
      yield* Migration0187;
      assert.deepStrictEqual(yield* present, [1, 1, 1]);
    }),
  );
});
