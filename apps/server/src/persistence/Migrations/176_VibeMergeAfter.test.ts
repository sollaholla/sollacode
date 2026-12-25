import { ProjectId, VibeItemId } from "@t3tools/contracts";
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
)("176_VibeMergeAfter", (it) => {
  it.effect("keeps existing tickets, runs twice, and never loses a hold it cannot read", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 175 });
      const now = "2026-12-24T00:00:00.500Z";
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES ('project','running',1,'A',6,${now},${now})`;
      yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,attention_kind,attention_message,attention_at,created_at,updated_at)
        VALUES ('a','project','Icons','','needs-you',1,4,'merge-blocked','You cancelled the merge into main. Nothing landed.',${now},${now},${now})`;
      yield* runMigrations();
      // A database that a newer build already changed keeps its columns.
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 176`;
      yield* runMigrations();

      const store = yield* VibeStore;
      const itemId = VibeItemId.make("a");
      const cancelled = Option.getOrThrow(yield* store.getItem(itemId));
      assert.isNull(cancelled.mergeAfter ?? null);
      assert.isUndefined(cancelled.attention?.stoppedBy);
      assert.include(cancelled.attention?.message ?? "", "You cancelled the merge");
      assert.lengthOf(yield* store.listMergeAfterItems(ProjectId.make("project")), 0);

      yield* sql`UPDATE vibe_items SET merge_after_json='{"broken":', status='ready-to-release'`;
      const [held] = yield* store.listMergeAfterItems();
      assert.strictEqual(held?.mergeAfter?.condition.kind, "release");
      assert.isUndefined(held?.mergeAfter?.metAt);
    }),
  );
});
