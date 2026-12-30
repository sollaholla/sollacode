import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import Migration0189 from "./189_VibeBuilderNudges.ts";

it.layer(NodeSqliteClient.layerMemory())("189_VibeBuilderNudges", (it) => {
  it.effect("starts existing items without a nudge, and can run twice", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const nudgeColumns = sql<{ readonly found: number }>`
        SELECT COUNT(*) AS found FROM pragma_table_info('vibe_items') WHERE name = 'builder_nudges'
      `.pipe(Effect.map((rows) => rows[0]?.found));

      yield* runMigrations({ toMigrationInclusive: 188 });
      assert.strictEqual(yield* nudgeColumns, 0);
      yield* sql`
        INSERT INTO vibe_boards
          (project_id, status, max_concurrent_agents, target_grade, max_review_rounds,
           created_at, updated_at)
        VALUES ('project-1', 'running', 2, 'A', 6,
          '2026-12-29T09:00:00.000Z', '2026-12-29T09:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO vibe_items
          (item_id, project_id, title, description, status, position, review_round_limit,
           created_at, updated_at)
        VALUES ('item-1', 'project-1', 'Add a page', '', 'working', 1, 3,
          '2026-12-29T09:00:00.000Z', '2026-12-29T09:00:00.000Z')
      `;

      yield* runMigrations({ toMigrationInclusive: 189 });
      yield* Migration0189;
      assert.strictEqual(yield* nudgeColumns, 1);
      assert.deepStrictEqual(
        yield* sql`SELECT status, builder_nudges AS "builderNudges" FROM vibe_items`,
        [{ status: "working", builderNudges: 0 }],
      );
    }),
  );
});
