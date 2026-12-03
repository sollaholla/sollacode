import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import { DateTime, Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { describe } from "vite-plus/test";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  makeSparkPush,
  sparkPayload,
  sparkTakesOverNoteToSelf,
  sparkWants,
  type SparkAttention,
} from "./SparkPush.ts";

const phone = AuthSessionId.make("spark-phone");
const preferences = { replies: true, requests: true, calls: true, mutedAgents: [] };
const registration = {
  token: "ab".repeat(32),
  apnsEnvironment: "sandbox" as const,
  bundleId: "com.example.spark",
  label: "Test iPhone",
  preferences,
};

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
    VALUES (${phone}, 'test', '["orchestration:read","orchestration:operate","vm:operate"]',
      'bearer-access-token', '1970-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`;
  const push = yield* makeSparkPush;
  const attention = (
    key: string,
    kind: SparkAttention["kind"],
    extra: Partial<SparkAttention> = {},
  ) =>
    Effect.map(
      DateTime.now,
      (now): SparkAttention => ({
        key,
        kind,
        title: "Ada",
        body: "Done: the tiling fix is in.",
        path: "/studio-mac/thread-ada",
        createdAt: DateTime.formatIso(now),
        ...extra,
      }),
    );
  return { push, sql, attention };
});

const scenario = <E, R>(
  run: (value: Effect.Success<typeof fixture>) => Effect.Effect<void, E, R>,
) => Effect.flatMap(fixture, run).pipe(Effect.provide(SqlitePersistenceMemory), Effect.scoped);

describe("Spark device status and notifications", () => {
  it.effect(
    "registers paired phones as unconfigured without taking over note-to-self or queueing dead deliveries",
    () =>
      scenario(({ push, sql, attention }) =>
        Effect.gen(function* () {
          const registered = yield* push.register(phone, registration);
          assert.strictEqual(registered.pushConfigured, false);
          assert.strictEqual(registered.device.pushState, "unconfigured");

          yield* push.publish(yield* attention("reply:1", "reply"));
          yield* push.drain;
          const queued = yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM spark_push_deliveries`;
          assert.strictEqual(queued[0]?.count, 0);

          // Even if a pre-existing database row was marked ready before push
          // key configuration was removed, Spark must not suppress note-to-self.
          yield* sql`UPDATE spark_devices SET push_state = 'ready' WHERE id = ${registered.device.id}`;
          assert.strictEqual(yield* sparkTakesOverNoteToSelf(sql), false);

          const status = yield* push.status;
          assert.strictEqual(status.apns, null);
          assert.strictEqual(status.takesOverNoteToSelf, false);
          assert.strictEqual(status.devices.length, 1);
          assert.strictEqual(status.devices[0]?.pushState, "unconfigured");
        }),
      ),
  );

  it.effect("revoking the phone's pairing removes it", () =>
    scenario(({ push, sql }) =>
      Effect.gen(function* () {
        yield* push.register(phone, registration);
        yield* sql`UPDATE auth_sessions SET revoked_at = '1970-01-01T00:00:00.000Z' WHERE session_id = ${phone}`;
        assert.strictEqual((yield* push.status).devices.length, 0);
      }),
    ),
  );

  it.effect("removes a registered phone and returns its pairing session", () =>
    scenario(({ push }) =>
      Effect.gen(function* () {
        const registered = yield* push.register(phone, registration);
        const removedSession = yield* push.removeDevice(registered.device.id);
        assert.strictEqual(removedSession, phone);
        assert.strictEqual((yield* push.status).devices.length, 0);
      }),
    ),
  );
});

describe("Spark notification payloads", () => {
  const base = {
    key: "k",
    title: "Ada is calling",
    body: "About the release",
    createdAt: "2026-01-01T00:00:00.000Z",
    environmentId: "studio-mac",
  };

  it("rings calls as time-sensitive with the answer category, and links the call", () => {
    const payload = JSON.parse(
      sparkPayload({ ...base, kind: "call", path: "/call/studio-mac/call-7" }),
    );
    assert.strictEqual(payload.aps.category, "SPARK_CALL");
    assert.strictEqual(payload.aps["interruption-level"], "time-sensitive");
    assert.strictEqual(payload.aps.sound, "spark-ring.caf");
    assert.deepStrictEqual(payload.spark, {
      kind: "call",
      environmentId: "studio-mac",
      callId: "call-7",
    });
  });

  it("opens the agent or chat a notification is about, and replaces a ring quietly", () => {
    const agent = JSON.parse(
      sparkPayload({ ...base, kind: "missed-call", path: "/agents/studio-mac/agent-1" }),
    );
    assert.strictEqual(agent.spark.vmAgentId, "agent-1");
    const request = JSON.parse(
      sparkPayload({ ...base, kind: "request", path: "/studio-mac/thread-9" }),
    );
    assert.strictEqual(request.spark.threadId, "thread-9");
    assert.strictEqual(request.aps["interruption-level"], "time-sensitive");
    const ended = JSON.parse(
      sparkPayload({ ...base, kind: "call-ended", path: "/call/studio-mac/c" }),
    );
    assert.strictEqual(ended.aps.sound, undefined);
    assert.strictEqual(ended.aps["interruption-level"], "passive");
  });

  it("lets each kind and each muted agent through only when the phone wants it", () => {
    assert.isTrue(sparkWants(preferences, { kind: "reply", vmAgentId: "a" }));
    assert.isFalse(
      sparkWants(
        { ...preferences, mutedAgents: ["a" as never] },
        { kind: "reply", vmAgentId: "a" },
      ),
    );
    assert.isFalse(sparkWants({ ...preferences, calls: false }, { kind: "call" }));
    assert.isFalse(sparkWants({ ...preferences, requests: false }, { kind: "agent" }));
    assert.isTrue(sparkWants({ ...preferences, replies: false }, { kind: "request" }));
  });
});
