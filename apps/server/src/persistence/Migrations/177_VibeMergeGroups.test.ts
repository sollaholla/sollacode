import { ProjectId, VibeItemId, VibeMergeGroupId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeVibeStoreLayer } from "../Layers/VibeStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { VibeStore } from "../Services/VibeStore.ts";

it.layer(
  makeVibeStoreLayer({ runtimeEpoch: "epoch" }).pipe(
    Layer.provideMerge(NodeSqliteClient.layerMemory()),
  ),
)("177_VibeMergeGroups", (it) => {
  it.effect("keeps existing tickets, runs twice, and only its own setter changes a group", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 176 });
      const now = "2026-12-25T00:00:00.000Z";
      const projectId = ProjectId.make("project");
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES (${projectId},'running',1,'A',6,${now},${now})`;
      for (const itemId of ["a", "b"]) {
        yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,created_at,updated_at)
          VALUES (${itemId},${projectId},'Icons','','ready-to-release',1,4,${now},${now})`;
      }
      yield* runMigrations();
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 177`;
      yield* runMigrations();

      const store = yield* VibeStore;
      const [a, b] = [VibeItemId.make("a"), VibeItemId.make("b")];
      const read = (itemId: VibeItemId) => Effect.map(store.getItem(itemId), Option.getOrThrow);
      assert.lengthOf(yield* store.listMergeGroupItems(), 0);
      const groupId = VibeMergeGroupId.make("group");
      const group = {
        groupId,
        projectId,
        reason: "Only good together",
        setBy: { kind: "owner" as const },
        setAt: now,
        candidate: null,
      };
      yield* store.saveMergeGroup(group);
      const before = yield* read(a);
      yield* store.setMergeGroup(a, groupId);
      yield* store.setMergeGroup(b, groupId);
      const work = [{ itemId: b, title: "Icons", commit: "abc", state: "offered" as const }];
      yield* store.setMergedWork(a, work);
      yield* store.saveItem({ ...before, title: "Shared icons" });
      assert.deepStrictEqual((yield* read(a)).mergedWork, work);
      assert.strictEqual((yield* read(a)).mergeGroupId, groupId);
      assert.deepStrictEqual(yield* store.listMergeGroups(projectId), [group]);

      // Landing takes the ticket out of its group; an unreadable candidate is built again.
      yield* store.saveItem({ ...(yield* read(b)), status: "done", completedAt: now });
      assert.isUndefined((yield* read(b)).mergeGroupId);
      yield* sql`UPDATE vibe_merge_groups SET state_json = '{"checkout":'`;
      assert.isNull((yield* store.listMergeGroups())[0]?.candidate);
      yield* store.deleteMergeGroup(groupId);
      assert.isUndefined((yield* read(a)).mergeGroupId);
      assert.lengthOf(yield* store.listMergeGroups(), 0);
    }),
  );
});
