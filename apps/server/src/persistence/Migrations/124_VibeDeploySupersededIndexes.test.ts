import { ProjectId, VibeReleaseId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { VibeStoreLive } from "../Layers/VibeStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { VibeStore } from "../Services/VibeStore.ts";

it.layer(NodeSqliteClient.layerMemory())("Vibe deploy superseded indexes migration (124)", (it) => {
  it.effect(
    "backfills ever_deployed from succeeded releases and archived attempts, and decodes approval-required rows safely",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-12-10T15:00:00.000Z";
        const earlier = "2026-12-10T14:00:00.000Z";
        yield* runMigrations({ toMigrationInclusive: 123 });

        // 1. Direct succeeded release on repo A
        yield* sql`
          INSERT INTO vibe_releases (
            release_id, project_id, workspace_root, base_branch, status, auto_approved,
            created_at, shipped_at, deploy_status
          ) VALUES (
            'rel-succeeded', 'project-1', '/Users/me/repo-a', 'main', 'shipped', 0,
            ${now}, ${now}, 'succeeded'
          )
        `;
        // 2. Release currently in 'approval-required' with a prior archived 'succeeded' attempt on repo B
        yield* sql`
          INSERT INTO vibe_releases (
            release_id, project_id, workspace_root, base_branch, status, auto_approved,
            created_at, shipped_at, deploy_status
          ) VALUES (
            'rel-approval-archived', 'project-1', '/Users/me/repo-b', 'main', 'shipped', 0,
            ${now}, ${now}, 'approval-required'
          )
        `;
        yield* sql`
          INSERT INTO vibe_deploy_attempts (release_id, deploy_status, deploy_completed_at)
          VALUES ('rel-approval-archived', 'succeeded', ${earlier})
        `;
        // 3. Failed release with no succeeded attempt
        yield* sql`
          INSERT INTO vibe_releases (
            release_id, project_id, workspace_root, base_branch, status, auto_approved,
            created_at, shipped_at, deploy_status
          ) VALUES (
            'rel-failed-only', 'project-1', '/Users/me/repo-a', 'main', 'shipped', 0,
            ${earlier}, ${earlier}, 'failed'
          )
        `;

        yield* runMigrations({ toMigrationInclusive: 124 });

        const rows = yield* sql<{ readonly release_id: string; readonly ever_deployed: number }>`
          SELECT release_id, ever_deployed FROM vibe_releases ORDER BY release_id
        `;
        assert.deepEqual(rows, [
          { release_id: "rel-approval-archived", ever_deployed: 1 },
          { release_id: "rel-failed-only", ever_deployed: 0 },
          { release_id: "rel-succeeded", ever_deployed: 1 },
        ]);

        // Verify VibeStore.listLatestDeployedReleases decodes approval-required without crashing
        // and partitions independently by (workspace_root, base_branch).
        const latest = yield* Effect.gen(function* () {
          const store = yield* VibeStore;
          return yield* store.listLatestDeployedReleases(ProjectId.make("project-1"));
        }).pipe(Effect.provide(VibeStoreLive));

        assert.strictEqual(latest.length, 2);
        const repoA = latest.find((r) => r.releaseId === VibeReleaseId.make("rel-succeeded"));
        const repoB = latest.find(
          (r) => r.releaseId === VibeReleaseId.make("rel-approval-archived"),
        );
        assert.strictEqual(repoA?.workspaceRoot, "/Users/me/repo-a");
        assert.strictEqual(repoA?.deployStatus, "succeeded");
        assert.strictEqual(repoB?.workspaceRoot, "/Users/me/repo-b");
        assert.strictEqual(repoB?.deployStatus, null);
        assert.strictEqual(repoB?.hasSucceededDeploy, true);
      }),
  );
});
