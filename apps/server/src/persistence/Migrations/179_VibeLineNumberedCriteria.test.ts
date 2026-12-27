import { ProjectId, VibeItemId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeVibeStoreLayer } from "../Layers/VibeStore.ts";
import { waiverApplies } from "../../vibe/inspection.ts";
import { reviewCriteria } from "../../vibe/reviewCriteria.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { VibeStore } from "../Services/VibeStore.ts";

it.layer(
  makeVibeStoreLayer({ runtimeEpoch: "epoch" }).pipe(
    Layer.provideMerge(NodeSqliteClient.layerMemory()),
  ),
)("179_VibeLineNumberedCriteria", (it) => {
  it.effect("pins every ticket that may have records, once, and for good", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 178 });
      const now = "2026-12-26T12:00:00.000Z";
      const projectId = ProjectId.make("project");
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES (${projectId},'running',1,'A',6,${now},${now})`;
      const add = (itemId: string, description = "") =>
        sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,created_at,updated_at)
          VALUES (${itemId},${projectId},'Drafts',${description},'queued',0,4,${now},${now})`;
      const note = (itemId: string, kind: string, text: string) =>
        sql`INSERT INTO vibe_item_notes (note_id,item_id,kind,text,created_at)
          VALUES (${`note-${itemId}`},${itemId},${kind},${text},${now})`;

      yield* add("new");
      yield* add("noted");
      yield* note("noted", "system", "Moved to the front");
      yield* add("quoted");
      yield* note("quoted", "progress", "Queued steer: is a prefix");

      const ran = {
        done: { status: "done" },
        waiting: { status: "needs-you" },
        prompted: { prompt_seq: 1 },
        recurring: { schedule_run_count: 1 },
        started: { started_at: now },
        worked: { worker_thread_id: "vibe-item:worked:worker" },
        advised: { advisor_thread_id: "vibe-item:advised:advisor" },
        inspected: { inspection_json: '{"round":0,"scope":"s","records":[],"retries":0}' },
        reset: { reset_json: '{"count":1,"promptSeq":0,"archiving":[]}' },
        resumed: { resume_note: "Skip C3" },
      };
      for (const [itemId, values] of Object.entries(ran)) {
        yield* add(itemId);
        yield* sql`UPDATE vibe_items SET ${sql.update(values)} WHERE item_id = ${itemId}`;
      }
      yield* add("steered");
      yield* note("steered", "system", "Queued steer: Skip C3");
      yield* add("steered-builder");
      yield* note("steered-builder", "system", "Steered builder: Skip C3");
      yield* add("reviewed");
      yield* sql`INSERT INTO vibe_reviews (review_id,item_id,round,status,target_grade,reviewer_thread_id,grades_json,prompt_message_id,created_at)
        VALUES ('review','reviewed',1,'failed','A','vibe-review:reviewed','[]','message',${now})`;
      yield* add("decided");
      yield* sql`INSERT INTO vibe_item_decisions
        (decision_id,item_id,thread_id,request_id,role,schedule_run,questions_json,criteria_json,asked_at)
        VALUES ('card','decided','vibe-item:decided:worker','r1','builder',0,'[]','{}',${now})`;

      // A brief can hold a waiver before the ticket ever starts.
      const lists = "## Acceptance\nFrom this ticket:\n- Saves\n- Loads\nFrom support:\n- Prints";
      const waiving = {
        "waives-id": `Skip C3\n${lists}`,
        "waives-passively": `- Owner: C3 verification is waived.\n${lists}`,
        "waives-by-name": "Skip the offline checks\n## Acceptance\n- Loads\n  even when offline",
        "mentions-id": `The owner has waived C3 for this ticket, see below.\n${lists}`,
        "numbers-some": "Skip C1\n## Acceptance\nPhone:\n- C2: Saves\n- C1: Loads\n- Prints",
      };
      for (const [itemId, description] of Object.entries(waiving)) yield* add(itemId, description);
      yield* add("unwaived", lists);
      yield* add(
        "numbers-all",
        "Skip C1\n## Acceptance\nPhone:\n- C2: Saves\n- C1: Loads\n- C3: Prints",
      );

      yield* runMigrations();
      // A ticket added since is not pinned by a rerun.
      yield* add("later");
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 179`;
      yield* runMigrations();

      const pinned = yield* sql<{ readonly item_id: string }>`
        SELECT item_id FROM vibe_items WHERE line_numbered_criteria = 1`;
      assert.sameMembers(
        pinned.map(({ item_id }) => item_id),
        [
          ...Object.keys(ran),
          ...Object.keys(waiving),
          "steered",
          "steered-builder",
          "reviewed",
          "decided",
        ],
      );

      const store = yield* VibeStore;
      const readItem = (itemId: string) =>
        Effect.map(store.getItem(VibeItemId.make(itemId)), Option.getOrThrow);
      /** What a waiver quoted from the brief covers, as `recordChecks` decides it. */
      const covers = (itemId: string, quote: string) =>
        Effect.map(readItem(itemId), (item) =>
          reviewCriteria(item)
            .filter((criterion) => waiverApplies(quote, item.description, criterion))
            .map(({ id, text }) => `${id} ${text}`),
        );
      assert.deepEqual(yield* covers("waives-id", "Skip C3"), ["C3 Loads"]);
      assert.deepEqual(yield* covers("waives-passively", "Owner: C3 verification is waived."), [
        "C3 Loads",
      ]);
      assert.deepEqual(yield* covers("waives-by-name", "Skip the offline checks"), [
        "C2 even when offline",
      ]);
      assert.deepEqual(yield* covers("numbers-some", "Skip C1"), ["C1 Phone:"]);
      // A brief that numbers every criterion means its own C1.
      assert.deepEqual(yield* covers("numbers-all", "Skip C1"), ["C1 Phone / Loads"]);

      const { lineNumberedCriteria, ...rebuilt } = yield* readItem("started");
      assert.isTrue(lineNumberedCriteria);
      // Deploy recovery saves a freshly built record over the ticket's row.
      yield* store.saveItem(rebuilt);
      assert.isTrue((yield* readItem("started")).lineNumberedCriteria);
      const fresh = yield* readItem("new");
      assert.notProperty(fresh, "lineNumberedCriteria");
      yield* store.saveItem({ ...fresh, status: "working", startedAt: now });
      assert.notProperty(yield* readItem("new"), "lineNumberedCriteria");
    }),
  );
});
