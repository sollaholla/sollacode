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
)("178_VibePriorityResourceAllocation", (it) => {
  it.effect("leaves existing tickets off, runs twice, and orders the queue by it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 177 });
      const now = "2026-12-25T12:00:00.000Z";
      const projectId = ProjectId.make("project");
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES (${projectId},'running',1,'A',6,${now},${now})`;
      for (const [index, itemId] of ["a", "b", "c", "d"].entries()) {
        yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,created_at,updated_at)
          VALUES (${itemId},${projectId},'Icons','','queued',${index},4,${now},${now})`;
      }
      yield* runMigrations();
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 178`;
      yield* runMigrations();

      const store = yield* VibeStore;
      const ids = ["a", "b", "c", "d"].map((id) => VibeItemId.make(id));
      const [a, b, c, d] = ids as [VibeItemId, VibeItemId, VibeItemId, VibeItemId];
      const read = (itemId: VibeItemId) => Effect.map(store.getItem(itemId), Option.getOrThrow);
      const waiting = store.listProjectsWithWaitingItems();
      assert.notProperty(yield* read(a), "priorityResourceAllocation");
      assert.deepStrictEqual(yield* waiting, [{ projectId, allocated: false }]);

      // An ordinary blocker waits behind every allocated ticket, which sort by ticket priority.
      yield* store.saveItem({ ...(yield* read(a)), priority: "blocker" });
      yield* store.saveItem({ ...(yield* read(b)), priorityResourceAllocation: true });
      yield* store.saveItem({
        ...(yield* read(c)),
        priority: "high",
        priorityResourceAllocation: true,
      });
      // A priority schedule grants it too, but only once the run is due.
      yield* store.saveItem({
        ...(yield* read(d)),
        priority: "blocker",
        schedule: { kind: "interval", everyMinutes: 60, priority: true },
        nextRunAt: "2026-12-25T13:00:00.000Z",
      });
      assert.isTrue((yield* read(b)).priorityResourceAllocation);
      assert.deepStrictEqual(yield* waiting, [{ projectId, allocated: true }]);

      const order = (at: string) =>
        Effect.gen(function* () {
          const taken = new Set<VibeItemId>();
          for (;;) {
            const next = yield* store.nextQueuedItemId(projectId, at, taken);
            if (next === null) return [...taken];
            taken.add(next);
          }
        });
      assert.deepStrictEqual(yield* order(now), [c, b, a]);
      assert.deepStrictEqual(yield* order("2026-12-25T13:00:00.000Z"), [d, c, b, a]);

      // Among allocated tickets, one without a priority comes after a low one.
      yield* store.saveItem({ ...(yield* read(c)), priority: "low" });
      assert.deepStrictEqual(yield* order(now), [c, b, a]);
      yield* store.saveItem({ ...(yield* read(c)), priority: "high" });

      // Turned off, it is an ordinary ticket again.
      yield* store.saveItem({ ...(yield* read(c)), priorityResourceAllocation: false });
      assert.notProperty(yield* read(c), "priorityResourceAllocation");
      assert.deepStrictEqual(yield* order(now), [b, a, c]);
    }),
  );
});
