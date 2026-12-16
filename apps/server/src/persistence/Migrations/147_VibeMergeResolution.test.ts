import { VibeMergeResolution } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const decodeResolution = Schema.decodeUnknownSync(Schema.fromJsonString(VibeMergeResolution));

it.layer(NodeSqliteClient.layerMemory())("147_VibeMergeResolution", (it) => {
  it.effect("backfills every open merge priority, and only those", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 146 });
      const now = "2026-12-16T10:00:00.000Z";
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES ('proj-1','running',1,'A',6,${now},${now})`;
      const insert = (input: {
        readonly id: string;
        readonly status: string;
        readonly mergePriority: number;
        readonly decision: string | null;
        readonly deployRecovery?: string;
      }) => sql`
        INSERT INTO vibe_items (
          item_id, project_id, title, description, status, position, review_round,
          review_round_limit, merge_priority, release_decision, release_summary,
          release_target_branch, deploy_recovery_json, created_at, updated_at
        ) VALUES (
          ${input.id}, 'proj-1', ${input.id}, 'Desc', ${input.status}, 1, 2, 6,
          ${input.mergePriority}, ${input.decision}, 'Merging conflicts with main.', 'main',
          ${input.deployRecovery ?? null}, ${now}, ${now}
        )
      `;
      // Kicked back and still waiting; Builder already resumed (verdict cleared);
      // stopped in Needs you; an ordinary item; a deploy recovery; a landed one.
      yield* insert({
        id: "kicked",
        status: "working",
        mergePriority: 1,
        decision: "changes-requested",
      });
      yield* insert({ id: "resumed", status: "reviewing", mergePriority: 1, decision: null });
      yield* insert({ id: "stopped", status: "needs-you", mergePriority: 1, decision: null });
      yield* insert({ id: "ordinary", status: "working", mergePriority: 0, decision: null });
      yield* insert({
        id: "recovery",
        status: "queued",
        mergePriority: 1,
        decision: null,
        deployRecovery:
          '{"releaseId":"r","targetBranch":"main","deployThreadId":null,"failedAt":"2026-12-16T09:00:00.000Z","manual":false}',
      });
      yield* insert({ id: "landed", status: "done", mergePriority: 1, decision: null });
      yield* sql`
        INSERT INTO vibe_reviews (
          review_id, item_id, round, reviewer_thread_id, status, target_grade, grades_json,
          prompt_message_id, created_at, completed_at, reviewed_commit
        ) VALUES
          ('r1', 'kicked', 1, 't-1', 'failed', 'A', '[]', 'm-1', ${now}, ${now}, 'aaaa'),
          ('r2', 'kicked', 2, 't-1', 'passed', 'A', '[]', 'm-2', ${now}, ${now}, 'bbbb')
      `;

      yield* runMigrations({ toMigrationInclusive: 147 });
      const rows = yield* sql<{ readonly id: string; readonly json: string | null }>`
        SELECT item_id AS id, merge_resolution_json AS json FROM vibe_items ORDER BY item_id
      `;
      const byId = new Map(rows.map((row) => [row.id, row.json]));
      for (const id of ["landed", "ordinary", "recovery"]) {
        assert.isNull(byId.get(id), `${id} is not backfilled`);
      }
      const kicked = decodeResolution(byId.get("kicked"));
      assert.deepStrictEqual(kicked, {
        source: "release-kickback",
        targetBranch: "main",
        conflictFiles: [],
        reviewedCommit: "bbbb",
        detail: "Merging conflicts with main.",
        since: now,
      });
      for (const id of ["resumed", "stopped"]) {
        const backfilled = decodeResolution(byId.get(id));
        assert.strictEqual(backfilled.source, "release-kickback");
        assert.isNull(backfilled.reviewedCommit, `${id} has no passed review to build on`);
      }
    }),
  );
});
