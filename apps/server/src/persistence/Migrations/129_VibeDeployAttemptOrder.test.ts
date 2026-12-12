import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("129_VibeDeployAttemptOrder", (it) => {
  it.effect("recovers legacy attempt order without changing release outcomes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 128 });
      const first = "2026-12-01T10:00:00Z";
      const second = "2026-12-01T11:00:00Z";
      const third = "2026-12-01T12:00:00Z";
      yield* sql`
        INSERT INTO vibe_releases (
          release_id, project_id, status, created_at, deploy_status,
          deploy_started_at, deploy_completed_at, deploy_failure_acknowledged_at
        ) VALUES
          ('retry', 'project', 'shipped', ${first}, 'failed', ${third}, ${third}, NULL),
          ('later-release', 'project', 'shipped', ${second}, 'failed', ${second}, ${third}, ${third}),
          ('queued', 'project', 'shipped', ${first}, 'queued', NULL, NULL, NULL),
          ('manual', 'project', 'shipped', ${third}, NULL, NULL, NULL, NULL),
          ('other', 'other-project', 'shipped', ${third}, 'succeeded', NULL, ${third}, NULL)
      `;
      yield* runMigrations({ toMigrationInclusive: 129 });
      const rows = yield* sql<{
        release_id: string;
        deploy_attempt_order: number;
        deploy_status: string | null;
        deploy_failure_acknowledged_at: string | null;
      }>`
        SELECT release_id, deploy_attempt_order, deploy_status, deploy_failure_acknowledged_at
        FROM vibe_releases ORDER BY release_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [
          row.release_id,
          row.deploy_attempt_order,
          row.deploy_status,
          row.deploy_failure_acknowledged_at,
        ]),
        [
          ["later-release", 1, "failed", third],
          ["manual", 0, null, null],
          ["other", 1, "succeeded", null],
          ["queued", 3, "queued", null],
          ["retry", 2, "failed", null],
        ],
      );
    }),
  );
});
