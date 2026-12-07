import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeScopes,
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthVmOperateScope,
  EnvironmentId,
  ThreadId,
  VmAgentId,
  type AuthEnvironmentScope,
  type VmAgent,
} from "@t3tools/contracts";
import { DateTime, Effect, Layer, Option, PubSub, Queue } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { describe } from "vite-plus/test";

import * as SessionStore from "../auth/SessionStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AgentCalls } from "../vm/AgentCalls.ts";
import { makeSparkService } from "./SparkService.ts";

const agent = (name: string, handle: string): VmAgent =>
  ({
    vmAgentId: VmAgentId.make(`agent-${handle}`),
    name,
    handle,
    purpose: `${name} helps.`,
    icon: null,
    avatarColor: 1,
    voice: null,
    vmId: "vm",
    threadId: ThreadId.make(`thread-${handle}`),
    status: "running",
    controlMode: "agent",
    guestIp: null,
    lastError: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }) as unknown as VmAgent;
const ada = agent("Ada", "ada");
const max = agent("Max", "max");

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const dispatched: Array<Record<string, unknown>> = [];
  const changes = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
  const revoked = yield* Queue.unbounded<string>();
  const issuedScopes: Array<ReadonlyArray<AuthEnvironmentScope>> = [];
  let minted = 0;
  const thread = (id: string, title: string) =>
    sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, runtime_mode, interaction_mode)
      VALUES (${id}, 'p', ${title}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'full-access', 'agent')`;
  const message = (
    id: string,
    threadId: string,
    role: string,
    text: string,
    at: string,
    extra: { sender?: [string, string]; origin?: string; turn?: string } = {},
  ) =>
    sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, is_streaming,
        created_at, updated_at, input_origin, sender_thread_id, sender_thread_title)
      VALUES (${id}, ${threadId}, ${extra.turn ?? null}, ${role}, ${text}, 0, ${at}, ${at},
        ${extra.origin ?? null}, ${extra.sender?.[0] ?? null}, ${extra.sender?.[1] ?? null})`;
  const turn = (turnId: string, threadId: string, messageId: string, at: string) =>
    sql`INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, state, requested_at,
        checkpoint_files_json)
      VALUES (${threadId}, ${turnId}, ${messageId}, 'completed', ${at}, '[]')`;
  yield* thread("thread-ada", "Ada");
  yield* thread("thread-max", "Max");
  yield* thread("thread-garden", "Garden");

  const layers = Layer.mergeAll(
    Layer.mock(VmAgentStore)({ list: () => Effect.succeed([ada, max]) }),
    Layer.mock(OrchestrationEngineService)({
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command as never);
          return { sequence: dispatched.length };
        }) as never,
    }),
    Layer.mock(AgentCalls)({ snapshot: Effect.succeed({ type: "snapshot", calls: [] }) }),
    Layer.mock(ServerSettingsService)({
      getSettings: Effect.succeed({
        orchestrator: { enabled: true, openAiApiKeyConfigured: true, xaiApiKeyConfigured: false },
      } as never),
    }),
    Layer.mock(SessionStore.SessionStore)({
      cookieName: "t3_session",
      subscribeChanges: PubSub.subscribe(changes),
      issue: (input) =>
        Effect.sync(() => {
          minted += 1;
          const scopes = input?.scopes ?? [];
          issuedScopes.push(scopes);
          return {
            sessionId: AuthSessionId.make(`call-screen-${minted}`),
            token: `cookie-${minted}`,
            method: "browser-session-cookie" as const,
            client: input?.client ?? {},
            expiresAt: DateTime.makeUnsafe("2026-01-01T04:00:00.000Z"),
            scopes,
          };
        }) as never,
      revoke: (sessionId) =>
        Queue.offer(revoked, sessionId).pipe(
          Effect.andThen(PubSub.publish(changes, { type: "clientRemoved", sessionId })),
          Effect.as(true),
        ),
    }),
    Layer.mock(ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("studio-mac")),
      getDescriptor: Effect.succeed({ label: "Studio Mac" } as never),
    }),
  );
  const spark = yield* makeSparkService.pipe(Effect.provide(layers));
  return { spark, message, turn, dispatched, sql, changes, revoked, issuedScopes };
});

const scenario = <E, R>(
  run: (value: Effect.Success<typeof fixture>) => Effect.Effect<void, E, R>,
) => Effect.flatMap(fixture, run).pipe(Effect.provide(SqlitePersistenceMemory), Effect.scoped);

describe("Spark reads", () => {
  it.effect("carries an update's summary, without the Agent-mode signoff", () =>
    scenario(({ spark, message, sql }) =>
      Effect.gen(function* () {
        yield* message("m1", "thread-ada", "user", "Continue.", "2026-01-01T00:01:00.000Z", {
          origin: "agent-loop",
        });
        yield* message(
          "m2",
          "thread-ada",
          "assistant",
          "A long report.\n\nAGENT_STOP",
          "2026-01-01T00:02:00.000Z",
        );
        yield* message("m3", "thread-ada", "assistant", "Another one.", "2026-01-01T00:03:00.000Z");
        yield* sql`INSERT INTO spark_message_summaries (message_id, thread_id, summary, created_at)
          VALUES ('m2', 'thread-ada', '{"summary": "Report is \\"in\\"."}', '2026-01-01T00:02:30.000Z'),
            ('m3', 'thread-ada', '', '2026-01-01T00:03:30.000Z')`;
        const page = yield* spark.page("thread-ada");
        assert.deepStrictEqual(
          page.messages.map((entry) => [entry.text, entry.summary ?? null]),
          [
            ["A long report.", 'Report is "in".'],
            ["Another one.", null],
          ],
        );
      }),
    ),
  );

  it.effect("pages a chat's conversation oldest first, showing only what Spark sent", () =>
    scenario(({ spark, message }) =>
      Effect.gen(function* () {
        yield* message(
          "spark:m1",
          "thread-ada",
          "user",
          "Check the build",
          "2026-01-01T00:01:00.000Z",
        );
        yield* message("m2", "thread-ada", "user", "Continue.", "2026-01-01T00:02:00.000Z", {
          origin: "agent-loop",
        });
        yield* message("m2b", "thread-ada", "user", "Typed on the Mac", "2026-01-01T00:02:10.000Z");
        yield* message(
          "m2c",
          "thread-ada",
          "user",
          "Text to the user from a contact: yes",
          "2026-01-01T00:02:20.000Z",
          { sender: ["thread-ada", "Ada · Messages"] },
        );
        yield* message("m3", "thread-ada", "assistant", "It passes.", "2026-01-01T00:03:00.000Z");
        const page = yield* spark.page("thread-ada");
        assert.deepStrictEqual(
          page.messages.map((entry) => [entry.author.kind, entry.text]),
          [
            ["you", "Check the build"],
            ["agent", "It passes."],
          ],
        );
        assert.strictEqual(page.olderCursor, null);
        assert.strictEqual(page.status, "idle");
        const home = yield* spark.home;
        assert.deepStrictEqual(
          home.agents.map((entry) => [entry.name, entry.lastMessage?.text ?? null]),
          [
            ["Ada", "It passes."],
            ["Max", null],
          ],
        );
        // Only the agent's finished replies count toward the unread badge.
        assert.deepStrictEqual(
          home.agents.map((entry) => [entry.name, entry.recentReplyTimes]),
          [
            ["Ada", ["2026-01-01T00:03:00.000Z"]],
            ["Max", []],
          ],
        );
        assert.strictEqual(home.label, "Studio Mac");
      }),
    ),
  );

  it.effect("finds a reply's pictures again by message and position, never by path", () =>
    scenario(({ spark, message }) =>
      Effect.gen(function* () {
        yield* message(
          "spark:m1",
          "thread-ada",
          "user",
          "Look at /tmp/mine.png",
          "2026-01-01T00:01:00.000Z",
        );
        yield* message(
          "m2",
          "thread-ada",
          "assistant",
          "Before ![a](/tmp/before.png) and after `/tmp/after.jpg`.",
          "2026-01-01T00:02:00.000Z",
        );
        const page = yield* spark.page("thread-ada");
        assert.deepStrictEqual(
          page.messages.map((entry) => entry.images ?? null),
          [null, [{ name: "before.png" }, { name: "after.jpg" }]],
        );
        assert.deepStrictEqual(
          yield* spark.messageImagePath("thread-ada", "m2", 1),
          Option.some("/tmp/after.jpg"),
        );
        // Past the list, your own message, or the right message under another chat: nothing.
        assert.deepStrictEqual(yield* spark.messageImagePath("thread-ada", "m2", 2), Option.none());
        assert.deepStrictEqual(
          yield* spark.messageImagePath("thread-ada", "spark:m1", 0),
          Option.none(),
        );
        assert.deepStrictEqual(yield* spark.messageImagePath("thread-max", "m2", 0), Option.none());
      }),
    ),
  );

  it.effect(
    "gathers #team: one post to several agents with each reply, and chats messaging chats",
    () =>
      scenario(({ spark, message }) =>
        Effect.gen(function* () {
          yield* message(
            "spark-team:p1:agent-ada",
            "thread-ada",
            "user",
            "@Ada @Max standup?",
            "2026-01-01T00:01:00.000Z",
          );
          yield* message(
            "spark-team:p1:agent-max",
            "thread-max",
            "user",
            "@Ada @Max standup?",
            "2026-01-01T00:01:00.000Z",
          );
          yield* message(
            "a1",
            "thread-ada",
            "assistant",
            "Shipping the fix.",
            "2026-01-01T00:02:00.000Z",
          );
          yield* message(
            "c1",
            "thread-max",
            "user",
            "From the garden chat: can you review?",
            "2026-01-01T00:03:00.000Z",
            {
              sender: ["thread-garden", "Garden"],
            },
          );
          yield* message("a2", "thread-max", "assistant", "Reviewed.", "2026-01-01T00:04:00.000Z");
          const team = yield* spark.team();
          assert.strictEqual(team.entries.length, 2);
          const [post, chat] = team.entries;
          assert.strictEqual(post?.id, "p1");
          assert.strictEqual(post?.from.kind, "you");
          assert.deepStrictEqual(
            post?.recipients.map((recipient) => [recipient.to.name, recipient.reply?.text ?? null]),
            [
              ["Ada", "Shipping the fix."],
              ["Max", null],
            ],
          );
          assert.strictEqual(chat?.from.name, "Garden");
          assert.strictEqual(chat?.text, "Can you review?");
          assert.strictEqual(chat?.recipients[0]?.reply?.text, "Reviewed.");
          yield* message(
            "spark-team:p2:agent-ada",
            "thread-ada",
            "user",
            "@Ada thanks",
            "2026-01-01T00:05:00.000Z",
          );
          const home = yield* spark.home;
          assert.strictEqual(home.latestTeamEntryAt, "2026-01-01T00:05:00.000Z");
          // Your own posts don't make #team unread.
          assert.strictEqual(home.latestTeamChatterAt, "2026-01-01T00:03:00.000Z");
        }),
      ),
  );

  it.effect("matches a #team message with the answer of the turn that took it up", () =>
    scenario(({ spark, message, turn }) =>
      Effect.gen(function* () {
        const sender = { sender: ["thread-garden", "Garden"] as [string, string] };
        // A message that started its own turn, then later work the agent did on its own.
        yield* message(
          "c1",
          "thread-max",
          "user",
          "Can you review?",
          "2026-01-01T00:01:00.000Z",
          sender,
        );
        yield* turn("turn-1", "thread-max", "c1", "2026-01-01T00:01:00.000Z");
        yield* message("a1", "thread-max", "assistant", "Looking.", "2026-01-01T00:02:00.000Z", {
          turn: "turn-1",
        });
        yield* message("a2", "thread-max", "assistant", "Reviewed.", "2026-01-01T00:03:00.000Z", {
          turn: "turn-1",
        });
        yield* message("l1", "thread-max", "user", "Continue.", "2026-01-01T00:04:00.000Z", {
          origin: "agent-loop",
        });
        yield* message(
          "a3",
          "thread-max",
          "assistant",
          "Tidied the docs.",
          "2026-01-01T00:05:00.000Z",
          {
            turn: "turn-2",
          },
        );
        // A message steered into work already running answers with that turn's last word.
        yield* message("a4", "thread-ada", "assistant", "Starting.", "2026-01-01T00:06:00.000Z", {
          turn: "turn-3",
        });
        yield* message(
          "c2",
          "thread-ada",
          "user",
          "Also the logs?",
          "2026-01-01T00:07:00.000Z",
          sender,
        );
        yield* message(
          "a5",
          "thread-ada",
          "assistant",
          "Logs are clean.",
          "2026-01-01T00:08:00.000Z",
          {
            turn: "turn-3",
          },
        );
        yield* message("a6", "thread-ada", "assistant", "Next task.", "2026-01-01T00:09:00.000Z", {
          turn: "turn-4",
        });
        const team = yield* spark.team();
        assert.deepStrictEqual(
          team.entries.map((entry) => [entry.text, entry.recipients[0]?.reply?.text ?? null]),
          [
            ["Can you review?", "Reviewed."],
            ["Also the logs?", "Logs are clean."],
          ],
        );
      }),
    ),
  );
});

describe("Spark call screen", () => {
  const phone = { sessionId: AuthSessionId.make("phone"), subject: "me", scopes: [] };

  it.effect("mints a call screen session per call and ends it with the phone's session", () =>
    scenario(({ spark, sql, changes, revoked }) =>
      Effect.gen(function* () {
        const first = yield* spark.webSession(phone);
        const second = yield* spark.webSession(phone);
        assert.strictEqual(first.cookieValue, "cookie-1");
        assert.strictEqual(second.cookieValue, "cookie-2");
        // The second call replaced the first call's session.
        assert.strictEqual(yield* Queue.take(revoked), "call-screen-1");
        // Revoking the phone anywhere (here, Settings → Connections) ends its call screen.
        yield* PubSub.publish(changes, { type: "clientRemoved", sessionId: phone.sessionId });
        assert.strictEqual(yield* Queue.take(revoked), "call-screen-2");
        const left = yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM spark_call_sessions`;
        assert.strictEqual(left[0]?.count, 0);
      }),
    ),
  );

  it.effect("signing out revokes the phone's call screen and the phone", () =>
    scenario(({ spark, revoked }) =>
      Effect.gen(function* () {
        yield* spark.webSession(phone);
        yield* spark.signOut(phone.sessionId);
        assert.strictEqual(yield* Queue.take(revoked), "call-screen-1");
        assert.strictEqual(yield* Queue.take(revoked), "phone");
      }),
    ),
  );

  it.effect(
    "attenuates call-screen browser cookie scopes to orchestration:read and vm:operate",
    () =>
      scenario(({ spark, issuedScopes }) =>
        Effect.gen(function* () {
          yield* spark.webSession({
            sessionId: AuthSessionId.make("admin-phone"),
            subject: "me",
            scopes: [...AuthAdministrativeScopes],
          });
          assert.deepStrictEqual(issuedScopes, [[AuthOrchestrationReadScope, AuthVmOperateScope]]);
        }),
      ),
  );
});

describe("Spark sends", () => {
  it.effect("sends to the chat and pings each mentioned agent as a #team post", () =>
    scenario(({ spark, dispatched }) =>
      Effect.gen(function* () {
        const result = yield* spark.send("thread-ada", "@Max can you help Ada?", [
          "agent-max",
          "agent-ada",
        ]);
        assert.deepStrictEqual(
          result.delivered.map((entry) => entry.threadId),
          ["thread-ada", "thread-max"],
        );
        assert.match(result.delivered[1]!.messageId, /^spark-team:[^:]+:agent-max$/);
        assert.strictEqual(dispatched[0]?.type, "thread.turn.start");
        assert.strictEqual(dispatched[0]?.interactionMode, "agent");
      }),
    ),
  );

  it.effect("delivers a message sent again with the same client id once", () =>
    scenario(({ spark, dispatched, message }) =>
      Effect.gen(function* () {
        const clientId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
        const first = yield* spark.send("thread-ada", "Status?", [], clientId);
        assert.strictEqual(first.delivered[0]?.messageId, `spark:${clientId}`);
        // The chat now holds it, as it would once the turn started.
        yield* message(
          `spark:${clientId}`,
          "thread-ada",
          "user",
          "Status?",
          "2026-01-01T00:01:00.000Z",
        );
        const again = yield* spark.send("thread-ada", "Status?", [], clientId);
        assert.deepStrictEqual(again.delivered, first.delivered);
        assert.strictEqual(dispatched.length, 1);
        const elsewhere = yield* Effect.flip(spark.send("thread-max", "Status?", [], clientId));
        assert.match(elsewhere.message, /another chat/);
      }),
    ),
  );

  it.effect("carries photos to the chat only, and knows a resend by its client id", () =>
    scenario(({ spark, dispatched, message }) =>
      Effect.gen(function* () {
        const clientId = "7a1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
        const photo = {
          type: "image" as const,
          id: "thread-ada-photo-1",
          name: "photo.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 1234,
        };
        assert.isFalse(yield* spark.delivered("thread-ada", clientId));
        yield* spark.send("thread-ada", "Look @Max", ["agent-max"], clientId, [photo]);
        const attachmentsSent = dispatched.flatMap((command) =>
          command.type === "thread.turn.start"
            ? [(command.message as { readonly attachments: unknown }).attachments]
            : [],
        );
        assert.deepStrictEqual(attachmentsSent, [[photo], []]);
        yield* message(
          `spark:${clientId}`,
          "thread-ada",
          "user",
          "Look",
          "2026-01-01T00:01:00.000Z",
        );
        assert.isTrue(yield* spark.delivered("thread-ada", clientId));
        assert.isFalse(yield* spark.delivered("thread-max", clientId));
        // A photo alone pings nobody: there are no words to pass on.
        yield* spark.send("thread-ada", "", ["agent-max"], undefined, [photo]);
        assert.strictEqual(dispatched.length, 3);
      }),
    ),
  );

  it.effect("refuses a #team post that mentions nobody it knows", () =>
    scenario(({ spark }) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(spark.postToTeam("hello", ["agent-unknown"]));
        assert.match(failure.message, /Mention at least one agent/);
        assert.isTrue(Option.isNone(yield* spark.agent("thread-garden")));
      }),
    ),
  );
});
