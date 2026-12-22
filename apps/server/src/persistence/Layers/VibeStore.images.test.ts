import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { createAttachmentId, createContentAttachmentId } from "../../attachmentStore.ts";
import { VibeStore } from "../Services/VibeStore.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";
import { extractToolResultImages, VibeStoreLive } from "./VibeStore.ts";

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
    it.effect(
      "extracts titles from savedPath/path/imageGeneration and deduplicates generated then displayed images",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("vibe-item:item-f:11223344");
          const sql = yield* SqlClient.SqlClient;
          const store = yield* VibeStore;
          const generatedBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
          const existingBytes = new Uint8Array([9, 8, 7, 6, 5, 4]);
          const generatedId = createContentAttachmentId(threadId, generatedBytes)!;
          const existingId = createContentAttachmentId(threadId, existingBytes)!;

          // Verify extractToolResultImages titles for savedPath and base64-only imageGeneration.
          assert.deepEqual(
            extractToolResultImages(
              encode({
                itemType: "image_view",
                title: "Image view",
                data: {
                  item: {
                    type: "imageGeneration",
                    savedPath: "/Users/me/.codex/generated_images/hero-banner.png",
                  },
                  result: { content: [{ type: "image", attachmentId: generatedId }] },
                },
              }),
            ),
            [{ attachmentId: generatedId, title: "hero-banner.png" }],
          );
          assert.deepEqual(
            extractToolResultImages(
              encode({
                itemType: "image_view",
                title: "Image view",
                data: {
                  item: { type: "imageGeneration" },
                  result: { content: [{ type: "image", attachmentId: generatedId }] },
                },
              }),
            ),
            [{ attachmentId: generatedId, title: "Generated image" }],
          );

          // A generated file named only by an ID reads as "Generated image".
          assert.deepEqual(
            extractToolResultImages(
              encode({
                itemType: "image_view",
                title: "Image view",
                data: {
                  item: {
                    type: "imageGeneration",
                    savedPath:
                      "/Users/me/.codex/generated_images/exec-0a1b2c3d-0000-4000-8000-000000000001.png",
                  },
                  result: { content: [{ type: "image", attachmentId: generatedId }] },
                },
              }),
            ),
            [{ attachmentId: generatedId, title: "Generated image" }],
          );

          // Persist generated image activity, then display_image for the same bytes AND a distinct existing image.
          const genPayload = encode({
            itemType: "image_view",
            title: "Image view",
            data: {
              item: {
                type: "imageGeneration",
                savedPath: "/Users/me/.codex/generated_images/hero-banner.png",
              },
              result: { content: [{ type: "image", attachmentId: generatedId }] },
            },
          });
          yield* sql`INSERT INTO projection_thread_activities
            (activity_id,thread_id,tone,kind,summary,payload_json,sequence,created_at)
            VALUES ('gen-1',${threadId},'tool','tool.completed','Image view',${genPayload},1,'2026-12-10T10:01:00.000Z')`;
          yield* sql`INSERT INTO projection_thread_messages
            (message_id,thread_id,role,text,is_streaming,created_at,updated_at,attachments_json)
            VALUES ('agent-image:gen-shown',${threadId},'assistant','',0,'2026-12-10T10:02:00.000Z','2026-12-10T10:02:00.000Z',${encode(
              [
                {
                  type: "image",
                  id: generatedId,
                  name: "Generated hero banner",
                  mimeType: "image/png",
                  sizeBytes: 64,
                },
              ],
            )})`;
          yield* sql`INSERT INTO projection_thread_messages
            (message_id,thread_id,role,text,is_streaming,created_at,updated_at,attachments_json)
            VALUES ('agent-image:existing-shown',${threadId},'assistant','',0,'2026-12-10T10:03:00.000Z','2026-12-10T10:03:00.000Z',${encode(
              [
                {
                  type: "image",
                  id: existingId,
                  name: "Existing fixture screenshot",
                  mimeType: "image/png",
                  sizeBytes: 64,
                },
              ],
            )})`;

          const images = yield* store.listThreadImages({ threadIds: [threadId], limit: 10 });
          assert.deepEqual(
            images.map((image) => ({
              attachmentId: image.attachmentId,
              title: image.title,
              source: image.source,
            })),
            [
              {
                attachmentId: existingId,
                title: "Existing fixture screenshot",
                source: "display_image",
              },
              {
                attachmentId: generatedId,
                title: "Generated hero banner",
                source: "display_image",
              },
            ],
          );
        }),
    );
  },
);
