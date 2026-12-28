import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import Migration0185 from "./185_VibeDeployPaused.ts";

it.layer(NodeSqliteClient.layerMemory())("185_VibeDeployPaused", (it) => {
  it.effect("idempotently adds deploy_paused_json to vibe_releases", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 184 });

      const columnsBefore = new Set(
        (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`).map(
          (column) => column.name,
        ),
      );
      assert.isFalse(columnsBefore.has("deploy_paused_json"));

      yield* runMigrations({ toMigrationInclusive: 185 });
      const columnsAfter = new Set(
        (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`).map(
          (column) => column.name,
        ),
      );
      assert.isTrue(columnsAfter.has("deploy_paused_json"));

      // Re-running migration effect directly is idempotent when the column already exists.
      yield* Migration0185;
      const columnsAgain = new Set(
        (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_releases)`).map(
          (column) => column.name,
        ),
      );
      assert.isTrue(columnsAgain.has("deploy_paused_json"));
    }),
  );
});
