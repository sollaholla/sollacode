import { MessageId, ProjectId, ThreadId, VibeItemId } from "@t3tools/contracts";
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
)("180_VibeWaits", (it) => {
  it.effect("keeps existing merge waits, runs twice, and lets a chat wait survive the queue", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 179 });
      const now = "2026-12-26T12:00:00.000Z";
      const projectId = ProjectId.make("project");
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES (${projectId},'running',1,'A',6,${now},${now})`;
      for (const [index, itemId] of ["a", "b", "c"].entries()) {
        yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,created_at,updated_at)
          VALUES (${itemId},${projectId},'Icons','','waiting-merge',${index},4,${now},${now})`;
      }
      yield* sql`INSERT INTO vibe_merge_waits (item_id,project_id,target_item_id,target_item_title,reason,state,requested_at)
        VALUES ('a',${projectId},'c','Icons','needs the icons','waiting',${now})`;
      yield* runMigrations();
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 180`;
      yield* runMigrations();

      const store = yield* VibeStore;
      const [a, b] = [VibeItemId.make("a"), VibeItemId.make("b")];
      const read = (itemId: VibeItemId) => Effect.map(store.getItem(itemId), Option.getOrThrow);
      const wait = (itemId: VibeItemId) => Effect.map(store.getMergeWait(itemId), Option.getOrNull);

      const old = yield* wait(a);
      assert.deepInclude(old, {
        kind: "item",
        targetItemId: VibeItemId.make("c"),
        reason: "needs the icons",
        state: "waiting",
        chat: null,
        until: null,
        latestAt: null,
        setBy: null,
        criteria: [],
        outcome: null,
      });
      // A Builder's wait for a ticket still ends when its own ticket goes back to the queue.
      yield* store.saveItem({ ...(yield* read(a)), status: "queued" });
      assert.isNull(yield* wait(a));

      const chat = { threadId: ThreadId.make("results"), environmentId: null, computer: null };
      yield* store.upsertMergeWait({
        projectId,
        itemId: b,
        targetItemId: VibeItemId.make("wait:chat"),
        targetItemTitle: "Test results",
        reason: "Ten scans are still running",
        requestedAt: now,
        details: {
          kind: "chat",
          chat,
          until: null,
          latestAt: "2026-12-27T12:00:00.000Z",
          setBy: { kind: "builder" },
          criteria: [{ id: "C2", text: "All scans pass." }],
        },
      });
      yield* store.saveItem({ ...(yield* read(b)), status: "queued" });
      assert.deepInclude(yield* wait(b), {
        kind: "chat",
        chat,
        setBy: { kind: "builder" },
        criteria: [{ id: "C2", text: "All scans pass." }],
      });

      const held = {
        messageId: MessageId.make("message-1"),
        itemId: b,
        senderThreadId: ThreadId.make("results"),
        senderTitle: "Test results",
        text: "All ten passed.",
        waitedFor: "the chat",
        createdAt: now,
      };
      yield* store.holdMessage(held);
      yield* store.holdMessage(held);
      assert.lengthOf(yield* store.listHeldMessages(b), 1);

      // Anywhere else, the wait is over. Its kept messages go with the ticket.
      yield* store.saveItem({ ...(yield* read(b)), status: "working" });
      assert.isNull(yield* wait(b));
      assert.lengthOf(yield* store.listHeldMessages(b), 1);
      yield* store.deleteItem(b);
      assert.lengthOf(yield* store.listHeldMessages(b), 0);
    }),
  );
});
