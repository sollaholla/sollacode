import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  VibeHostResourceName,
  VibeItemId,
  VibeResourceLeaseId,
  VibeReviewId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeVibeStoreLayer } from "../Layers/VibeStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { VibeStore } from "../Services/VibeStore.ts";

it.layer(
  makeVibeStoreLayer({ runtimeEpoch: "epoch" }).pipe(
    Layer.provideMerge(NodeSqliteClient.layerMemory()),
  ),
)("184_VibeReviewerResourceLeases", (it) => {
  it.effect(
    "preserves Reviewer leases across waiting-resource <-> reviewing and cleans up stale leases on review close or item leave while respecting unsettled processes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 183 });
        const now = IsoDateTime.make("2026-12-28T12:00:00.000Z");
        const projectId = ProjectId.make("project");
        const itemId = VibeItemId.make("item-1");
        const reviewId = VibeReviewId.make("rev-1");
        const workerThreadId = ThreadId.make("vibe-item:item-1");
        const reviewerThreadId = ThreadId.make("vibe-review:item-1");
        yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES (${projectId},'running',2,'A',6,${now},${now})`;
        yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,worker_thread_id,active_review_id,review_round_limit,created_at,updated_at)
        VALUES (${itemId},${projectId},'Ticket','','working',1,${workerThreadId},NULL,4,${now},${now})`;

        yield* runMigrations();
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 184`;
        yield* runMigrations();

        const store = yield* VibeStore;
        const insertLease = (
          leaseId: string,
          threadId: ThreadId,
          state: "waiting" | "granted" | "held",
          processToken: string | null = null,
        ) =>
          store.insertResourceLease({
            leaseId: VibeResourceLeaseId.make(leaseId),
            resourceKey: "gpu",
            resourceName: VibeHostResourceName.make("GPU"),
            projectId,
            itemId,
            threadId,
            state,
            origin: "on-demand",
            amount: 50,
            unit: "percent",
            processToken,
            holderEpoch: state === "waiting" ? null : "epoch",
            processObserved: false,
            requestedAt: now,
            grantedAt: state === "waiting" ? null : now,
          });

        // 1. Entering review deletes stale Builder leases while preserving the Reviewer's leases.
        yield* insertLease("lease-builder", workerThreadId, "held");
        yield* sql`INSERT INTO vibe_reviews (review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,prompt_attempts,created_at)
        VALUES (${reviewId},${itemId},1,${reviewerThreadId},'running','A','[]','msg-1',0,${now})`;
        yield* sql`UPDATE vibe_items SET status='reviewing', active_review_id=${reviewId} WHERE item_id=${itemId}`;
        assert.deepStrictEqual(
          (yield* store.listItemResourceLeases(itemId)).map((l) => l.leaseId),
          [],
        );

        // 2. Reviewer waiting-resource -> reviewing preserves the Reviewer's granted/held lease.
        yield* sql`UPDATE vibe_items SET status='waiting-resource' WHERE item_id=${itemId}`;
        yield* insertLease("lease-reviewer", reviewerThreadId, "granted");
        yield* sql`UPDATE vibe_items SET status='reviewing' WHERE item_id=${itemId}`;
        assert.deepStrictEqual(
          (yield* store.listItemResourceLeases(itemId)).map((l) => l.leaseId),
          [VibeResourceLeaseId.make("lease-reviewer")],
        );

        // 3. updateResourceLease supports updating thread_id when rebinding a review thread.
        const freshThread = ThreadId.make("vibe-review:item-1:1:fresh");
        yield* store.updateResourceLease({
          leaseId: VibeResourceLeaseId.make("lease-reviewer"),
          threadId: freshThread,
          state: "held",
          processToken: null,
          holderEpoch: "epoch",
          processObserved: false,
          grantedAt: now,
        });
        assert.strictEqual((yield* store.listItemResourceLeases(itemId))[0]?.threadId, freshThread);
        yield* sql`UPDATE vibe_reviews SET reviewer_thread_id=${freshThread} WHERE review_id=${reviewId}`;

        // 4. Closing a review deletes settled Reviewer leases automatically.
        yield* sql`UPDATE vibe_reviews SET status='passed', completed_at=${now} WHERE review_id=${reviewId}`;
        assert.deepStrictEqual(yield* store.listItemResourceLeases(itemId), []);

        // 5. Leaving reviewing with an unsettled tracked process preserves the held lease until settled.
        const review2 = VibeReviewId.make("rev-2");
        yield* sql`INSERT INTO vibe_reviews (review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,prompt_attempts,created_at)
        VALUES (${review2},${itemId},2,${reviewerThreadId},'running','A','[]','msg-2',0,${now})`;
        yield* sql`UPDATE vibe_items SET status='reviewing', active_review_id=${review2} WHERE item_id=${itemId}`;
        yield* sql`INSERT INTO vibe_process_sessions (token,epoch,thread_id,item_id,worktree,started,settled,stopping,retiring,snapshot)
        VALUES ('tok-live','epoch',${reviewerThreadId},${itemId},'/tmp/wt',1000,0,0,0,'[{"pid":999}]')`;
        yield* insertLease("lease-live-proc", reviewerThreadId, "held", "tok-live");
        yield* sql`UPDATE vibe_reviews SET status='invalid', completed_at=${now} WHERE review_id=${review2}`;
        yield* sql`UPDATE vibe_items SET status='needs-you', active_review_id=NULL WHERE item_id=${itemId}`;
        assert.deepStrictEqual(
          (yield* store.listItemResourceLeases(itemId)).map((l) => l.leaseId),
          [VibeResourceLeaseId.make("lease-live-proc")],
        );
      }),
  );
});
