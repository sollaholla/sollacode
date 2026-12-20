import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { createAttachmentId } from "../../attachmentStore.ts";
import { VibeStore } from "../Services/VibeStore.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";
import { VibeStoreLive } from "./VibeStore.ts";

const encode = Schema.encodeSync(Schema.UnknownFromJsonString);
const at = "2026-12-10T10:02:00.000Z";
const reviewer = ThreadId.make("vibe-review:item-c");
const attachment = (id: string) =>
  encode([{ type: "image", id, name: "Preview.png", mimeType: "image/png", sizeBytes: 42 }]);

it.layer(VibeStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)))(
  "Vibe item images",
  (it) => {
    it.effect("filters invalid posts and deduplicates before taking the newest images", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* VibeStore;
        const first = createAttachmentId(reviewer)!;
        const last = createAttachmentId(reviewer)!;
        const other = createAttachmentId(reviewer)!;
        const foreign = createAttachmentId("vibe-item:item-d:12345678")!;
        for (const [key, role, data] of [
          ["first", "assistant", attachment(first)],
          ["last", "assistant", attachment(last)],
          ["replay", "assistant", attachment(last)],
          ["user", "user", attachment(other)],
          ["wrong-chat", "assistant", attachment(foreign)],
          ["broken", "assistant", "bad json"],
          ["large", "assistant", attachment(other) + " ".repeat(4096)],
        ] as const) {
          yield* sql`INSERT INTO projection_thread_messages
            (message_id,thread_id,role,text,is_streaming,created_at,updated_at,attachments_json)
            VALUES (${"agent-image:" + key},${reviewer},${role},'',0,${at},${at},${data})`;
        }
        const images = yield* store.listThreadImages({ threadIds: [reviewer, reviewer], limit: 2 });
        assert.deepEqual(
          images.map((image) => image.attachmentId),
          [last, first],
        );
        assert.equal(images[0]?.source, "display_image");
      }),
    );
    it.effect("keeps ordinary tool screenshots and suppresses tool echoes of posted media", () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("vibe-item:item-e:87654321");
        const sql = yield* SqlClient.SqlClient;
        const store = yield* VibeStore;
        const id = createAttachmentId(threadId)!;
        yield* sql`INSERT INTO projection_thread_messages
          (message_id,thread_id,role,text,is_streaming,created_at,updated_at,attachments_json)
          VALUES ('agent-image:worker',${threadId},'assistant','',0,${at},${at},${attachment(id)})`;
        const content = [id, "tool-shot"].map((attachmentId) => ({ type: "image", attachmentId }));
        const payload = encode({ data: { toolName: "View", result: { content } } });
        yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES ('tool',${threadId},'info','tool.completed','',${payload},1,${at})`;
        const images = yield* store.listThreadImages({ threadIds: [threadId], limit: 10 });
        assert.lengthOf(images, 2);
        assert.deepEqual(
          images.find((image) => image.attachmentId === id),
          {
            threadId,
            attachmentId: id,
            createdAt: at,
            title: "Preview.png",
            source: "display_image",
          },
        );
        assert.equal(images.find((image) => image.attachmentId === "tool-shot")?.title, "View");
      }),
    );
  },
);
