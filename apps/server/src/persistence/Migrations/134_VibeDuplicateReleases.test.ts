import { assert, it } from "@effect/vitest";
import { ProjectId, VibeReleaseId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { toVibeReleaseHistoryEntry } from "../../vibe/VibeBoards.ts";
import { VibeStoreLive } from "../Layers/VibeStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { VibeStore } from "../Services/VibeStore.ts";

const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUnknownJson = Schema.encodeSync(Schema.UnknownFromJsonString);

it.layer(VibeStoreLive.pipe(Layer.provideMerge(NodeSqliteClient.layerMemory())))(
  "134_VibeDuplicateReleases",
  (it) => {
    it.effect("disarms only exact queued twins and preserves provenance and prior attempts", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* VibeStore;
        yield* runMigrations({ toMigrationInclusive: 133 });
        const now = "2026-12-01T00:00:00.000Z";
        const sha = "a".repeat(40);
        const other = "b".repeat(40);
        const ids = ["first", "second"];
        const commits = [sha, other];
        const insert = (
          id: string,
          status: string,
          items = ids,
          landed = commits,
          root = "/repo",
          branch = "main",
          project = "project",
        ) => {
          const outcomes = items.map((itemId, index) => ({
            itemId,
            status: "landed",
            commit: landed[index],
          }));
          return sql`INSERT INTO vibe_releases (release_id,project_id,workspace_root,base_branch,status,created_at,shipped_at,
          deploy_status,item_ids_json,landed_commits_json,member_outcomes_json,deploy_summary,deployed_commit)
          VALUES (${id},${project},${root},${branch},'shipped',${id === "twin" ? now : "2026-11-30T23:00:00.000Z"},${now},
          ${status},${encodeStrings(items)},${encodeStrings(landed)},${encodeUnknownJson(outcomes)},'Prior summary',${sha})`;
        };
        yield* insert("older", "queued");
        yield* insert("running", "running");
        yield* insert("failed", "failed");
        yield* insert("different-items", "queued", ["first", "third"]);
        yield* insert("different-pairs", "queued", ids, [other, sha]);
        yield* insert("different-branch", "queued", ids, commits, "/repo", "other");
        yield* insert("different-root", "queued", ids, commits, "/other");
        yield* insert("different-project", "queued", ids, commits, "/repo", "main", "other");
        yield* insert("different-sha", "queued", ids, [sha, other.slice(0, 39) + "c"]);
        yield* insert("malformed", "queued");
        // Both rows would otherwise match the valid twin. The padded array
        // remains valid JSON, so only the byte limit can exclude it.
        yield* sql`UPDATE vibe_releases SET landed_commits_json = '[bad]' WHERE release_id='malformed'`;
        yield* insert("oversize", "queued");
        yield* sql`UPDATE vibe_releases SET landed_commits_json = ${encodeStrings(commits).padEnd(65537)}
          WHERE release_id='oversize'`;
        const excluded = sql`SELECT * FROM vibe_releases WHERE release_id IN ('malformed','oversize') ORDER BY release_id`;
        const before = yield* excluded;
        yield* insert("twin", "failed", ["second", "first"], [other, sha]);
        yield* sql`INSERT INTO vibe_deploy_attempts (release_id,deploy_status,deployed_commit) VALUES ('older','failed',${other})`;
        // Spread a single-item twin across many pages, including legacy rows
        // with no member outcomes. Each unrelated release has the same SHA.
        yield* sql`WITH RECURSIVE numbers(n) AS (
            VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 4096
          )
          INSERT INTO vibe_releases (release_id,project_id,workspace_root,base_branch,status,created_at,shipped_at,
            deploy_status,item_ids_json,landed_commits_json)
          SELECT printf('batch-%05d',n),'large','/repo','main','shipped',${now},${now},
            CASE WHEN n=1 THEN 'queued' WHEN n=4096 THEN 'running' END,
            json_array(printf('work-%d',CASE WHEN n=4096 THEN 1 ELSE n END)),json_array(${sha})
          FROM numbers`;
        yield* sql`INSERT INTO vibe_deploy_attempts (release_id,deploy_status,deployed_commit)
          VALUES ('batch-00001','failed',${sha})`;
        const archived = sql`SELECT * FROM vibe_deploy_attempts WHERE release_id='batch-00001'`;
        const priorAttempts = yield* archived;
        assert.lengthOf(priorAttempts, 1);
        yield* runMigrations({ toMigrationInclusive: 134 });
        assert.lengthOf(before, 2);
        assert.deepStrictEqual(
          (yield* excluded).map((row) => ({ ...row })),
          before.map((row) => ({ ...row, duplicate_of: null })),
        );
        // The store reads columns from later migrations.
        yield* runMigrations();
        const older = Option.getOrThrow(yield* store.getRelease(VibeReleaseId.make("older")));
        assert.strictEqual(older.deployStatus, null);
        assert.strictEqual(older.duplicateOf, "twin");
        assert.strictEqual(older.deploySummary, "Prior summary");
        assert.strictEqual(older.deployedCommit, sha);
        assert.deepStrictEqual(older.landedCommits, commits);
        const history = toVibeReleaseHistoryEntry(older);
        assert.isTrue(history.supersededByDeploy);
        assert.isFalse(history.blockedByNewerDeploy);
        assert.include(history.deploySummary, "Superseded by merge twin");
        assert.isTrue(history.hasPreviousDeployAttempts);
        const large = yield* sql`SELECT count(*) AS total, count(duplicate_of) AS duplicates,
          max(duplicate_of) AS newest FROM vibe_releases WHERE project_id='large'`;
        assert.deepStrictEqual(
          { ...large[0] },
          { total: 4096, duplicates: 1, newest: "batch-04096" },
        );
        const first = Option.getOrThrow(yield* store.getRelease(VibeReleaseId.make("batch-00001")));
        assert.isNull(first.deployStatus);
        assert.strictEqual(first.duplicateOf, "batch-04096");
        const rows = yield* sql`SELECT * FROM vibe_releases WHERE project_id <> 'large'`;
        assert.lengthOf(rows, 12);
        assert.lengthOf(
          rows.filter((row) => row.deploy_status === "queued"),
          8,
        );
        assert.lengthOf(
          rows.filter((row) => row.deploy_status === "running"),
          1,
        );
        assert.lengthOf(
          rows.filter((row) => row.deploy_status === "failed"),
          2,
        );
        assert.isTrue(rows.every((row) => row.ever_deployed === 0));
        const attempts = yield* sql`SELECT * FROM vibe_deploy_attempts WHERE release_id='older'`;
        assert.lengthOf(attempts, 1);
        assert.strictEqual(attempts[0]?.deploy_status, "failed");
        assert.strictEqual(attempts[0]?.deployed_commit, other);

        // Remove the running protection and advance the retention window past
        // both twins. Only the supersession link should keep these rows alive.
        yield* sql`UPDATE vibe_releases SET deploy_status=NULL WHERE release_id='batch-04096'`;
        yield* sql`INSERT INTO vibe_releases (release_id,project_id,status,created_at,shipped_at)
          SELECT 'recent-' || release_id, project_id, status, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z'
          FROM vibe_releases WHERE project_id='large' ORDER BY release_id LIMIT 200`;
        const project = ProjectId.make("large");
        const pruned = yield* store.pruneOldReleases(project, 200);
        assert.deepStrictEqual(
          yield* archived,
          priorAttempts.map((row) => ({
            ...row,
            deploy_drain_json: null,
            deploy_abandoned_at: null,
            deploy_abandon_note: null,
            deploy_stop_intent: null,
            deploy_stop_recorded_at: null,
            deploy_correction_json: null,
          })),
        );
        assert.deepStrictEqual(Option.getOrThrow(yield* store.getRelease(first.releaseId)), first);
        const canonical = Option.getOrThrow(
          yield* store.getRelease(VibeReleaseId.make("batch-04096")),
        );
        assert.deepStrictEqual(canonical.landedCommits, [sha]);
        assert.strictEqual(first.duplicateOf, canonical.releaseId);
        assert.strictEqual(pruned, 4094);
        const retained = yield* sql`SELECT count(*) AS total, count(duplicate_of) AS duplicates,
          count(*) FILTER (WHERE release_id LIKE 'recent-%') AS recent FROM vibe_releases WHERE project_id='large'`;
        assert.deepStrictEqual({ ...retained[0] }, { total: 202, duplicates: 1, recent: 200 });
        assert.strictEqual(yield* store.pruneOldReleases(project, 200), 0);
      }),
    );
  },
);
