import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("128_VibeReviewAcceptCutoff", (it) => {
  it.effect(
    "adds review_invalidated_through_round and backfills deploy recovery, conflict notes, and active conflicts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations({ toMigrationInclusive: 127 });

        const now = "2026-12-10T10:00:00.000Z";
        yield* sql`
          INSERT INTO vibe_boards (
            project_id, status, max_concurrent_agents, target_grade, max_review_rounds,
            created_at, updated_at
          ) VALUES ('proj-1', 'running', 1, 'A', 6, ${now}, ${now})
        `;

        // Item 1: hit a merge conflict after Round 3, then ran Round 4.
        yield* sql`
          INSERT INTO vibe_items (
            item_id, project_id, title, description, status, position, review_round, review_round_limit,
            created_at, updated_at
          ) VALUES (
            'item-conflict', 'proj-1', 'Conflicted item', 'Desc', 'working', 1, 4, 6, ${now}, ${now}
          )
        `;
        yield* sql`
          INSERT INTO vibe_reviews (
            review_id, item_id, round, reviewer_thread_id, status, target_grade, grades_json,
            prompt_message_id, created_at, completed_at
          ) VALUES
            ('rev-c1', 'item-conflict', 1, 't-1', 'failed', 'A', '[]', 'm-1', '2026-12-10T10:01:00.000Z', '2026-12-10T10:01:30.000Z'),
            ('rev-c3', 'item-conflict', 3, 't-3', 'passed', 'A', '[]', 'm-3', '2026-12-10T10:03:00.000Z', '2026-12-10T10:03:30.000Z'),
            ('rev-c4', 'item-conflict', 4, 't-4', 'failed', 'A', '[]', 'm-4', '2026-12-10T10:06:00.000Z', '2026-12-10T10:06:30.000Z')
        `;
        yield* sql`
          INSERT INTO vibe_item_notes (note_id, item_id, kind, text, created_at)
          VALUES (
            'note-c1', 'item-conflict', 'system',
            'Merge conflict with main in 2 files; the Builder is automatically resolving it and re-verifying before finishing the release.',
            '2026-12-10T10:04:00.000Z'
          )
        `;

        // Item 2: reopened deploy recovery item with reviews before and after failedAt.
        const deployRecoveryJson =
          '{"releaseId":"rel-1","targetBranch":"main","deployThreadId":null,"failedAt":"2026-12-10T10:05:00.000Z","manual":false}';
        yield* sql`
          INSERT INTO vibe_items (
            item_id, project_id, title, description, deploy_recovery_json, status, position,
            review_round, review_round_limit, created_at, updated_at
          ) VALUES (
            'item-deploy', 'proj-1', 'Deploy fix', 'Desc', ${deployRecoveryJson}, 'working', 2,
            3, 6, ${now}, ${now}
          )
        `;
        yield* sql`
          INSERT INTO vibe_reviews (
            review_id, item_id, round, reviewer_thread_id, status, target_grade, grades_json,
            prompt_message_id, created_at, completed_at
          ) VALUES
            ('rev-d2', 'item-deploy', 2, 't-d2', 'passed', 'A', '[]', 'm-d2', '2026-12-10T10:04:00.000Z', '2026-12-10T10:04:30.000Z'),
            ('rev-d3', 'item-deploy', 3, 't-d3', 'failed', 'A', '[]', 'm-d3', '2026-12-10T10:06:00.000Z', '2026-12-10T10:06:30.000Z')
        `;

        // Item 3: currently auditing active conflict files.
        yield* sql`
          INSERT INTO vibe_items (
            item_id, project_id, title, description, status, position, review_round, review_round_limit,
            release_conflict_files_json, created_at, updated_at
          ) VALUES (
            'item-active-conflict', 'proj-1', 'Active conflict', 'Desc', 'merging', 3, 2, 6,
            '["src/app.ts"]', ${now}, ${now}
          )
        `;

        // Item 4: normal item with no conflict or deploy error.
        yield* sql`
          INSERT INTO vibe_items (
            item_id, project_id, title, description, status, position, review_round, review_round_limit,
            created_at, updated_at
          ) VALUES (
            'item-clean', 'proj-1', 'Clean item', 'Desc', 'working', 4, 2, 6, ${now}, ${now}
          )
        `;

        yield* runMigrations();

        const rows = yield* sql<{
          readonly itemId: string;
          readonly cutoff: number | null;
        }>`
          SELECT
            item_id AS "itemId",
            review_invalidated_through_round AS "cutoff"
          FROM vibe_items
          ORDER BY item_id ASC
        `;
        assert.deepStrictEqual(rows, [
          { itemId: "item-active-conflict", cutoff: 2 },
          { itemId: "item-clean", cutoff: null },
          { itemId: "item-conflict", cutoff: 3 },
          { itemId: "item-deploy", cutoff: 2 },
        ]);

        // Re-running migrations is idempotent.
        yield* runMigrations();
      }),
  );
});
