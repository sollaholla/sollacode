import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("117_VibeReleaseApprovalAutoDefault", (it) => {
  it.effect(
    "updates vibe_boards.release_approval schema default and existing rows to auto while preserving staged items and manual opt-back",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations({ toMigrationInclusive: 116 });

        const beforeColumns = yield* sql<{
          readonly name: string;
          readonly dflt_value: string | null;
        }>`PRAGMA table_info(vibe_boards)`;
        assert.strictEqual(
          beforeColumns.find((column) => column.name === "release_approval")?.dflt_value,
          "'manual'",
        );

        const now = "2026-12-10T00:00:00.000Z";
        yield* sql`
          INSERT INTO vibe_boards (
            project_id, status, max_concurrent_agents, target_grade, max_review_rounds,
            release_approval, created_at, updated_at
          ) VALUES
            ('proj-manual', 'running', 1, 'A', 6, 'manual', ${now}, ${now}),
            ('proj-auto', 'running', 1, 'A', 6, 'auto', ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO vibe_items (
            item_id, project_id, title, description, status, position, review_round_limit,
            created_at, updated_at
          ) VALUES (
            'item-staged', 'proj-manual', 'Staged feature', 'Ready for release',
            'ready-to-release', 1, 6, ${now}, ${now}
          )
        `;

        yield* runMigrations();

        // Column schema default itself is now 'auto'.
        const afterColumns = yield* sql<{
          readonly name: string;
          readonly dflt_value: string | null;
        }>`PRAGMA table_info(vibe_boards)`;
        assert.strictEqual(
          afterColumns.find((column) => column.name === "release_approval")?.dflt_value,
          "'auto'",
        );
        assert.isUndefined(afterColumns.find((column) => column.name === "release_approval_next"));

        // Inserting a new board without specifying release_approval uses the 'auto' column default.
        yield* sql`
          INSERT INTO vibe_boards (
            project_id, status, max_concurrent_agents, target_grade, max_review_rounds,
            created_at, updated_at
          ) VALUES ('proj-default', 'running', 1, 'A', 6, ${now}, ${now})
        `;

        const migratedBoards = yield* sql<{
          readonly projectId: string;
          readonly releaseApproval: string;
        }>`
          SELECT project_id AS "projectId", release_approval AS "releaseApproval"
          FROM vibe_boards
          ORDER BY project_id ASC
        `;
        assert.deepEqual(migratedBoards, [
          { projectId: "proj-auto", releaseApproval: "auto" },
          { projectId: "proj-default", releaseApproval: "auto" },
          { projectId: "proj-manual", releaseApproval: "auto" },
        ]);

        // Pre-existing staged items stay intact and are not cascade-deleted or force-merged.
        const stagedItems = yield* sql<{ readonly itemId: string; readonly status: string }>`
          SELECT item_id AS "itemId", status
          FROM vibe_items
          WHERE item_id = 'item-staged'
        `;
        assert.deepEqual(stagedItems, [{ itemId: "item-staged", status: "ready-to-release" }]);

        // Explicitly switching back to manual afterward persists across subsequent migration runs.
        yield* sql`
          UPDATE vibe_boards
          SET release_approval = 'manual'
          WHERE project_id = 'proj-manual'
        `;
        yield* runMigrations();

        const afterManualOptBack = yield* sql<{
          readonly projectId: string;
          readonly releaseApproval: string;
        }>`
          SELECT project_id AS "projectId", release_approval AS "releaseApproval"
          FROM vibe_boards
          ORDER BY project_id ASC
        `;
        assert.deepEqual(afterManualOptBack, [
          { projectId: "proj-auto", releaseApproval: "auto" },
          { projectId: "proj-default", releaseApproval: "auto" },
          { projectId: "proj-manual", releaseApproval: "manual" },
        ]);
      }),
  );
});
