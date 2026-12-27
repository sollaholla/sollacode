import { ProjectId, VibeReleaseId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeVibeStoreLayer } from "../Layers/VibeStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { VibeStore } from "../Services/VibeStore.ts";

it.layer(
  makeVibeStoreLayer({ runtimeEpoch: "epoch" }).pipe(
    Layer.provideMerge(NodeSqliteClient.layerMemory()),
  ),
)("181_VibeDeployFailureRepaired", (it) => {
  it.effect(
    "backfills stale failed deploy alerts whose repair already merged and leaves unresolved ones intact",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 180 });
        const projectId = ProjectId.make("project");
        const created = "2026-12-27T09:00:00.000Z";
        yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
          VALUES (${projectId},'running',1,'A',6,${created},${created})`;

        const insertRelease = (input: {
          readonly releaseId: string;
          readonly branch: string;
          readonly workspaceRoot?: string;
          readonly failedAt: string;
          readonly order: number;
          readonly acknowledgedAt?: string | null;
        }) =>
          sql`INSERT INTO vibe_releases (
            release_id, project_id, workspace_root, base_branch, release_version,
            status, auto_approved, item_ids_json, item_titles_json, landed_commits_json,
            created_at, shipped_at, deploy_status, deploy_error, deploy_completed_at,
            deploy_failure_acknowledged_at, deploy_attempt_order
          ) VALUES (
            ${input.releaseId}, ${projectId}, ${input.workspaceRoot ?? "/repo"}, ${input.branch},
            ${input.releaseId}, 'shipped', 1, '["i-1"]', '["Work"]', '["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]',
            ${created}, ${created}, 'failed', 'Deploy failed.', ${input.failedAt},
            ${input.acknowledgedAt ?? null}, ${input.order}
          )`;

        const encodeJson = Schema.encodeEffect(Schema.UnknownFromJsonString);

        // 1. Repaired before upgrade (two failed releases covered by one merged recovery item).
        yield* insertRelease({
          releaseId: "rel-repaired-old",
          branch: "main",
          failedAt: "2026-12-27T09:40:00.000Z",
          order: 1,
        });
        yield* insertRelease({
          releaseId: "rel-repaired-new",
          branch: "main",
          failedAt: "2026-12-27T09:53:00.000Z",
          order: 2,
        });
        const repairedRecovery = yield* encodeJson({
          releaseId: "rel-repaired-new",
          linkedReleaseIds: ["rel-repaired-old", "rel-repaired-new"],
          targetBranch: "main",
          deployThreadId: null,
          failedAt: "2026-12-27T09:53:00.000Z",
          reason: "Build failed",
        });
        yield* sql`INSERT INTO vibe_items (
          item_id, project_id, title, description, deploy_recovery_json, status, position,
          review_round_limit, merged_commit, created_at, updated_at, completed_at
        ) VALUES (
          'rec-done', ${projectId}, 'Resolve failed deploy', '', ${repairedRecovery}, 'done', 0,
          4, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '2026-12-27T09:53:00.000Z',
          '2026-12-27T10:14:00.000Z', '2026-12-27T10:14:00.000Z'
        )`;

        // 2. Failure on another branch with no merged repair -> must stay unacknowledged.
        yield* insertRelease({
          releaseId: "rel-other-branch",
          branch: "staging",
          failedAt: "2026-12-27T09:55:00.000Z",
          order: 3,
        });

        // 3. Refused auto-redeploy in Needs you (merged_commit present, but status='needs-you' + hold) -> must stay!
        yield* insertRelease({
          releaseId: "rel-refused",
          branch: "release",
          failedAt: "2026-12-27T09:56:00.000Z",
          order: 4,
        });
        const refusedRecovery = yield* encodeJson({
          releaseId: "rel-refused",
          targetBranch: "release",
          deployThreadId: null,
          failedAt: "2026-12-27T09:56:00.000Z",
          reason: "Deploy failed",
          manual: true,
        });
        yield* sql`INSERT INTO vibe_items (
          item_id, project_id, title, description, deploy_recovery_json, status, position,
          review_round_limit, merged_commit, created_at, updated_at, completed_at
        ) VALUES (
          'rec-refused', ${projectId}, 'Resolve refused deploy', '', ${refusedRecovery}, 'needs-you', 1,
          4, 'cccccccccccccccccccccccccccccccccccccccc', '2026-12-27T09:56:00.000Z',
          '2026-12-27T10:20:00.000Z', NULL
        )`;
        yield* sql`INSERT INTO vibe_deploy_holds (release_id, item_id) VALUES ('rel-refused', 'rec-refused')`;

        // 4. Same release failed AGAIN after an earlier recovery finished -> must stay!
        yield* insertRelease({
          releaseId: "rel-refailed",
          branch: "hotfix",
          failedAt: "2026-12-27T11:30:00.000Z",
          order: 5,
        });
        const staleRecovery = yield* encodeJson({
          releaseId: "rel-refailed",
          targetBranch: "hotfix",
          deployThreadId: null,
          failedAt: "2026-12-27T09:50:00.000Z",
          reason: "Older failure",
        });
        yield* sql`INSERT INTO vibe_items (
          item_id, project_id, title, description, deploy_recovery_json, status, position,
          review_round_limit, merged_commit, created_at, updated_at, completed_at
        ) VALUES (
          'rec-older', ${projectId}, 'Older repair', '', ${staleRecovery}, 'done', 2,
          4, 'dddddddddddddddddddddddddddddddddddddddd', '2026-12-27T09:50:00.000Z',
          '2026-12-27T10:00:00.000Z', '2026-12-27T10:00:00.000Z'
        )`;

        // 5. Capacity hold finished without repairing -> must stay!
        yield* insertRelease({
          releaseId: "rel-capacity",
          branch: "canary",
          failedAt: "2026-12-27T09:58:00.000Z",
          order: 6,
        });
        const capacityRecovery = yield* encodeJson({
          releaseId: "rel-capacity",
          targetBranch: "canary",
          deployThreadId: null,
          failedAt: "2026-12-27T09:58:00.000Z",
          reason: "Capacity hold",
          capacityHold: true,
        });
        yield* sql`INSERT INTO vibe_items (
          item_id, project_id, title, description, deploy_recovery_json, status, position,
          review_round_limit, merged_commit, created_at, updated_at, completed_at
        ) VALUES (
          'rec-capacity', ${projectId}, 'Capacity hold', '', ${capacityRecovery}, 'done', 3,
          4, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '2026-12-27T09:58:00.000Z',
          '2026-12-27T10:15:00.000Z', '2026-12-27T10:15:00.000Z'
        )`;

        // Run Migration 181, then verify idempotency by re-running it.
        yield* runMigrations();
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 181`;
        yield* runMigrations();

        const store = yield* VibeStore;
        const read = (id: string) =>
          Effect.map(store.getRelease(VibeReleaseId.make(id)), Option.getOrThrow);

        const repairedOld = yield* read("rel-repaired-old");
        const repairedNew = yield* read("rel-repaired-new");
        assert.strictEqual(repairedOld.deployFailureRepairedAt, "2026-12-27T10:14:00.000Z");
        assert.strictEqual(
          repairedOld.deployFailureRepairedCommit,
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        );
        assert.isNull(repairedOld.deployFailureAcknowledgedAt);
        assert.strictEqual(repairedNew.deployFailureRepairedAt, "2026-12-27T10:14:00.000Z");
        assert.strictEqual(
          repairedNew.deployFailureRepairedCommit,
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        );
        assert.isNull(repairedNew.deployFailureAcknowledgedAt);

        for (const id of ["rel-other-branch", "rel-refused", "rel-refailed", "rel-capacity"]) {
          const row = yield* read(id);
          assert.isUndefined(row.deployFailureRepairedAt, `${id} should not be marked repaired`);
        }

        const alerts = yield* store.deployAlertCandidates(projectId);
        assert.deepStrictEqual(
          alerts
            .filter((row) => row.unacknowledged)
            .map((row) => row.releaseId)
            .toSorted(),
          ["rel-capacity", "rel-other-branch", "rel-refailed", "rel-refused"],
        );
        const withRepaired = yield* store.deployAlertCandidates(projectId, {
          includeRepaired: true,
        });
        assert.deepStrictEqual(
          withRepaired.filter((row) => row.repaired).map((row) => row.releaseId),
          ["rel-repaired-new"],
        );
      }),
  );
});
