import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("Vibe deploy history migration", (it) => {
  it.effect("preserves releases from before acknowledgment and before attempt history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-01-01T00:00:00.000Z";
      yield* runMigrations({ toMigrationInclusive: 116 });
      yield* sql`
        INSERT INTO vibe_releases (
          release_id, project_id, status, auto_approved, created_at, shipped_at,
          deploy_status, deploy_thread_id, deploy_error, deploy_summary, deploy_started_at,
          deploy_completed_at
        ) VALUES ('release-1', 'project-1', 'shipped', 0, ${now}, ${now},
          'failed', 'deploy-thread-1', 'Timed out', 'Smoke check failed', ${now}, ${now})
      `;
      yield* runMigrations({ toMigrationInclusive: 117 });
      yield* sql`
        INSERT INTO vibe_releases (
          release_id, project_id, status, auto_approved, created_at, shipped_at,
          deploy_status, deploy_failure_acknowledged_at
        ) VALUES ('release-2', 'project-1', 'shipped', 0, ${now}, ${now}, 'failed', ${now})
      `;
      yield* runMigrations({ toMigrationInclusive: 118 });
      const releases = yield* sql`
        SELECT release_id, deploy_status, deploy_thread_id, deploy_error, deploy_summary,
          deploy_started_at, deploy_completed_at, deploy_failure_acknowledged_at
        FROM vibe_releases ORDER BY release_id
      `;
      assert.deepEqual(releases, [
        {
          release_id: "release-1",
          deploy_status: "failed",
          deploy_thread_id: "deploy-thread-1",
          deploy_error: "Timed out",
          deploy_summary: "Smoke check failed",
          deploy_started_at: now,
          deploy_completed_at: now,
          deploy_failure_acknowledged_at: null,
        },
        {
          release_id: "release-2",
          deploy_status: "failed",
          deploy_thread_id: null,
          deploy_error: null,
          deploy_summary: null,
          deploy_started_at: null,
          deploy_completed_at: null,
          deploy_failure_acknowledged_at: now,
        },
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM vibe_deploy_attempts`, []);
    }),
  );
});
