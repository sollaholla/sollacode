import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationCommand,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { Effect, Layer, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { describe } from "vite-plus/test";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { replyToMessage } from "./handlers.ts";

const threadId = ThreadId.make("thread-reply");

const scenario = <A, E, R>(run: (commands: OrchestrationCommand[]) => Effect.Effect<A, E, R>) => {
  const commands: OrchestrationCommand[] = [];
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let clock = 0;
    const insert = (
      messageId: string,
      role: string,
      text: string,
      extra: { origin?: string; sender?: string } = {},
    ) => {
      const at = `2026-11-19T10:00:${String(++clock).padStart(2, "0")}.000Z`;
      return sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text,
          is_streaming, created_at, updated_at, input_origin, sender_thread_id, sender_thread_title)
        VALUES (${messageId}, ${threadId}, ${role}, ${text}, 0, ${at}, ${at},
          ${extra.origin ?? null}, ${extra.sender ?? null}, ${extra.sender ? "Ops" : null})`;
    };
    yield* insert("a1", "assistant", "Delete the old migrations?");
    yield* insert("p1", "user", "no");
    yield* insert("a2", "assistant", "Ship it now?");
    yield* insert("p2", "user", "no");
    yield* insert("p3", "user", "Can you check why the login button is grey");
    yield* insert("loop", "user", "Continue.", { origin: "agent-loop" });
    yield* insert("chat", "user", "check why the login button is grey", { sender: "thread-ops" });
    return yield* run(commands);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env"),
      threadId,
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      capabilities: new Set<McpInvocationContext.McpCapability>(["history"]),
      issuedAt: 0,
    }),
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: commands.length };
            }),
          readEvents: () => Stream.empty,
          streamDomainEvents: Stream.empty,
        }),
        SqlitePersistenceMemory,
        NodeServices.layer,
      ),
    ),
  );
};

describe("reply_to_message", () => {
  it.effect("posts a reply linked to the person's message a quote names", () =>
    scenario((commands) =>
      Effect.gen(function* () {
        const result = yield* replyToMessage({
          quote: "why the login button is grey",
          text: "A stale feature flag disabled it.",
        });
        assert.strictEqual(result.status, "posted");
        assert.deepStrictEqual(result.replyTo, {
          messageId: "p3",
          excerpt: "Can you check why the login button is grey",
        });
        assert.strictEqual(commands.length, 1);
        assert.deepInclude(commands[0], {
          type: "thread.message.reply.post",
          threadId,
          text: "A stale feature flag disabled it.",
        });
      }),
    ),
  );

  it.effect("posts nothing for an ambiguous quote and lists the person's matches", () =>
    scenario((commands) =>
      Effect.gen(function* () {
        const result = yield* replyToMessage({ quote: "no", text: "Understood." });
        assert.strictEqual(result.status, "ambiguous");
        assert.deepStrictEqual(
          result.candidates?.map((candidate) => [candidate.messageId, candidate.after]),
          [
            ["p2", "Ship it now?"],
            ["p1", "Delete the old migrations?"],
          ],
        );
        assert.strictEqual(commands.length, 0);
        const chosen = yield* replyToMessage({ messageId: "p1" as never, text: "Kept them." });
        assert.strictEqual(chosen.status, "posted");
      }),
    ),
  );

  it.effect("never replies to app prompts or other chats' messages", () =>
    scenario((commands) =>
      Effect.gen(function* () {
        for (const messageId of ["loop", "chat", "a1"]) {
          const result = yield* replyToMessage({ messageId: messageId as never, text: "Hi" });
          assert.strictEqual(result.status, "not-found");
        }
        assert.strictEqual(commands.length, 0);
      }),
    ),
  );
});
