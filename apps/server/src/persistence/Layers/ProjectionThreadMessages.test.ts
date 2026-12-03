import { MessageId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectionThreadMessageRepository } from "../Services/ProjectionThreadMessages.ts";
import { ProjectionThreadMessageRepositoryLive } from "./ProjectionThreadMessages.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";

const layer = it.layer(
  ProjectionThreadMessageRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);

layer("ProjectionThreadMessageRepository", (it) => {
  it.effect("preserves cross-thread sender identity through updates and reads", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const row = {
        messageId: MessageId.make("sender-message"),
        threadId: ThreadId.make("recipient"),
        turnId: null,
        role: "user" as const,
        text: "Progress from another agent",
        isStreaming: false,
        createdAt: "2026-09-14T00:00:00.000Z",
        updatedAt: "2026-09-14T00:00:00.000Z",
      };
      yield* repository.upsert({
        ...row,
        senderThreadId: ThreadId.make("sender"),
        senderThreadTitle: "Engineer",
      });
      yield* repository.upsert({ ...row, text: "Updated progress" });
      const result = yield* repository.listByThreadId({ threadId: row.threadId });
      assert.equal(result[0]?.senderThreadId, "sender");
      assert.equal(result[0]?.senderThreadTitle, "Engineer");
    }),
  );

  it.effect("persists transcribed message provenance across later upserts", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const threadId = ThreadId.make("thread-transcribed-origin");
      const messageId = MessageId.make("message-transcribed-origin");
      const createdAt = "2026-07-29T17:00:00.000Z";

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "user",
        text: "transcribed prompt",
        inputOrigin: "transcription",
        isStreaming: false,
        createdAt,
        updatedAt: createdAt,
      });
      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "user",
        text: "transcribed prompt",
        isStreaming: false,
        createdAt,
        updatedAt: "2026-07-29T17:00:01.000Z",
      });

      const row = yield* repository.getByMessageId({ messageId });
      assert.equal(row._tag, "Some");
      if (row._tag === "Some") {
        assert.equal(row.value.inputOrigin, "transcription");
      }
    }),
  );

  it.effect("round-trips the voice-transcript marker and keeps it sticky", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const threadId = ThreadId.make("thread-voice-transcript");
      const messageId = MessageId.make("message-voice-transcript");
      const createdAt = "2026-08-16T17:00:00.000Z";

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "Rover is still building.",
        voiceTranscript: true,
        isStreaming: false,
        createdAt,
        updatedAt: createdAt,
      });
      // A later upsert without the flag (any generic rewrite of the row) must
      // not silently strip the provenance — the reactor's digest query keys
      // on it.
      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "Rover is still building.",
        isStreaming: false,
        createdAt,
        updatedAt: "2026-08-16T17:00:01.000Z",
      });

      const row = yield* repository.getByMessageId({ messageId });
      assert.equal(row._tag, "Some");
      if (row._tag === "Some") {
        assert.equal(row.value.voiceTranscript, true);
      }

      const plain = MessageId.make("message-typed");
      yield* repository.upsert({
        messageId: plain,
        threadId,
        turnId: null,
        role: "user",
        text: "typed",
        isStreaming: false,
        createdAt,
        updatedAt: createdAt,
      });
      const plainRow = yield* repository.getByMessageId({ messageId: plain });
      assert.equal(plainRow._tag, "Some");
      if (plainRow._tag === "Some") {
        assert.equal(plainRow.value.voiceTranscript, undefined);
      }
    }),
  );

  it.effect("round-trips the message a reply answers and keeps it through rewrites", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const threadId = ThreadId.make("thread-reply");
      const messageId = MessageId.make("agent-reply:1");
      const replyTo = {
        messageId: MessageId.make("person-1"),
        excerpt: "Can you check the login?",
      };
      const createdAt = "2026-11-19T10:00:00.000Z";
      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "The button was disabled by a stale flag.",
        replyTo,
        isStreaming: false,
        createdAt,
        updatedAt: createdAt,
      });
      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "The button was disabled by a stale flag.",
        isStreaming: false,
        createdAt,
        updatedAt: "2026-11-19T10:00:01.000Z",
      });
      const row = yield* repository.getByMessageId({ messageId });
      assert.deepEqual(row._tag === "Some" ? row.value.replyTo : null, replyTo);
      const listed = yield* repository.listByThreadId({ threadId });
      assert.deepEqual(listed[0]?.replyTo, replyTo);
    }),
  );

  it.effect("preserves existing attachments when upsert omits attachments", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const threadId = ThreadId.make("thread-preserve-attachments");
      const messageId = MessageId.make("message-preserve-attachments");
      const createdAt = "2026-02-28T19:00:00.000Z";
      const updatedAt = "2026-02-28T19:00:01.000Z";
      const persistedAttachments = [
        {
          type: "image" as const,
          id: "thread-preserve-attachments-att-1",
          name: "example.png",
          mimeType: "image/png",
          sizeBytes: 5,
        },
      ];

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "user",
        text: "initial",
        attachments: persistedAttachments,
        isStreaming: false,
        createdAt,
        updatedAt,
      });

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "user",
        text: "updated",
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T19:00:02.000Z",
      });

      const rows = yield* repository.listByThreadId({ threadId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.text, "updated");
      assert.deepEqual(rows[0]?.attachments, persistedAttachments);

      const rowById = yield* repository.getByMessageId({ messageId });
      assert.equal(rowById._tag, "Some");
      if (rowById._tag === "Some") {
        assert.equal(rowById.value.text, "updated");
        assert.deepEqual(rowById.value.attachments, persistedAttachments);
      }
    }),
  );

  it.effect("allows explicit attachment clearing with an empty array", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const threadId = ThreadId.make("thread-clear-attachments");
      const messageId = MessageId.make("message-clear-attachments");
      const createdAt = "2026-02-28T19:10:00.000Z";

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "with attachment",
        attachments: [
          {
            type: "image",
            id: "thread-clear-attachments-att-1",
            name: "example.png",
            mimeType: "image/png",
            sizeBytes: 5,
          },
        ],
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T19:10:01.000Z",
      });

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "cleared",
        attachments: [],
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T19:10:02.000Z",
      });

      const rows = yield* repository.listByThreadId({ threadId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.text, "cleared");
      assert.deepEqual(rows[0]?.attachments, []);
    }),
  );
});
