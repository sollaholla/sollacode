import {
  AuthSessionId,
  AuthStandardClientScopes,
  AuthVmOperateScope,
  type OrchestrationCommand,
  ThreadId,
  VmAgentId,
  VmId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";

import { EnvironmentAuth, ServerAuthMissingCredentialError } from "../auth/EnvironmentAuth.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { VmAgentStoreLive } from "../persistence/Layers/VmAgents.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { RemoteMessagesHistory, remoteMessagesHistoryLayer } from "./RemoteMessagesHistory.ts";
import {
  REMOTE_MESSAGES_LEASE_MS,
  REMOTE_MESSAGES_PATH,
  RemoteMessagesResponse,
} from "./remoteMessagesProtocol.ts";
import { handleRemoteMessages, remoteMessagesRouteLayer } from "./remoteMessagesRoute.ts";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);

it("requires agent and chat operation scopes before handling remote Messages requests", async () => {
  const services = Layer.mergeAll(
    remoteMessagesHistoryLayer,
    Layer.mock(EnvironmentAuth)({
      authenticateHttpRequest: (request) => {
        const token = request.headers.authorization;
        if (token !== "Bearer paired" && token !== "Bearer agents-only") {
          return Effect.fail(new ServerAuthMissingCredentialError());
        }
        return Effect.succeed({
          sessionId: AuthSessionId.make("mac-session"),
          subject: "mac",
          method: "bearer-access-token",
          scopes: token === "Bearer paired" ? [...AuthStandardClientScopes] : [AuthVmOperateScope],
        });
      },
    }),
    Layer.mock(VmAgentStore)({ list: () => Effect.succeed([]) }),
    Layer.mock(ProjectionSnapshotQuery)({}),
    Layer.mock(OrchestrationEngineService)({}),
    NodeSqliteClient.layerMemory(),
  );
  const app = HttpRouter.toWebHandler(
    remoteMessagesRouteLayer.pipe(HttpRouter.provideRequest(services)),
    { disableLogger: true },
  );
  const list = (authorization?: string, body = '{"action":"list"}') =>
    app.handler(
      new Request(`http://studio.test${REMOTE_MESSAGES_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization === undefined ? {} : { authorization }),
        },
        body,
      }),
    );
  try {
    expect((await list()).status).toBe(401);
    expect((await list("Bearer agents-only")).status).toBe(403);
    expect((await list("Bearer paired", "{}")).status).toBe(400);
    expect(
      (
        await app.handler(
          new Request(`http://studio.test${REMOTE_MESSAGES_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer paired",
              "content-length": String(25 * 1024 * 1024),
            },
            body: '{"action":"list"}',
          }),
        )
      ).status,
    ).toBe(413);
    const result = await list("Bearer paired");
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ kind: "agents", agents: [] });
  } finally {
    await app.dispose();
  }
});

it.effect("returns history requests and accepts results only on the agent's registered route", () =>
  Effect.gen(function* () {
    const vmAgentId = VmAgentId.make("studio-agent");
    const routeId = "16a6f713-ab76-451b-916f-2fad4d8e38d1";
    const otherRouteId = "d4b9f968-1a1a-491d-812b-2aaa9e2210dc";
    const contactId = "2cfaa9e8-eece-44bc-87b2-6b98f144282a";
    const services = Layer.mergeAll(
      remoteMessagesHistoryLayer,
      VmAgentStoreLive.pipe(Layer.provideMerge(NodeSqliteClient.layerMemory())),
      Layer.mock(EnvironmentAuth)({
        authenticateHttpRequest: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("paired-mac"),
            subject: "studio-mac",
            method: "bearer-access-token",
            scopes: [...AuthStandardClientScopes],
          }),
      }),
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () => Effect.succeed(Option.none()),
      }),
      Layer.mock(OrchestrationEngineService)({}),
    );
    const context = yield* Layer.build(services);
    yield* runMigrations().pipe(Effect.provide(context));
    const agents = yield* Effect.service(VmAgentStore).pipe(Effect.provide(context));
    yield* agents.insert({
      vmAgentId,
      threadId: ThreadId.make("studio-thread"),
      vmId: VmId.make("studio-vm"),
      name: "Studio agent",
      handle: "studio",
      purpose: "Test the Messages bridge.",
      icon: null,
      status: "running",
      controlMode: "agent",
      guestIp: null,
      lastError: null,
      createdAt: "2026-11-01T12:00:00.000Z",
      updatedAt: "2026-11-01T12:00:00.000Z",
    });
    const app = HttpRouter.toWebHandler(
      remoteMessagesRouteLayer.pipe(HttpRouter.provideRequest(Layer.succeedContext(context))),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const decodeResponse = Schema.decodeUnknownEffect(RemoteMessagesResponse);
    const exchange = (body: object) =>
      Effect.promise(async () => {
        const response = await app.handler(
          new Request(`http://studio.test${REMOTE_MESSAGES_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer paired" },
            body: encodeJson(body),
          }),
        );
        expect(response.status).toBe(200);
        return response.json();
      }).pipe(Effect.flatMap(decodeResponse));
    const sync = {
      action: "sync",
      vmAgentId,
      routeId,
      afterText: 0,
      contacts: [{ id: contactId, label: "Alex Rivera", mode: "listen" }],
      afterNotification: { id: "", createdAt: "" },
    };
    const original = yield* exchange(sync);
    expect(original.kind).toBe("updates");
    expect(original).not.toHaveProperty("history");

    const history = yield* Effect.service(RemoteMessagesHistory).pipe(Effect.provide(context));
    const query = { kind: "read" as const, contactId, limit: 1 };
    const result = yield* history
      .request(routeId, vmAgentId, query)
      .pipe(Effect.forkChild({ startImmediately: true }));
    expect(yield* exchange({ ...sync, routeId: otherRouteId, historyBridge: true })).toMatchObject({
      kind: "error",
    });
    const updates = yield* exchange({ ...sync, historyBridge: true });
    expect(updates).toMatchObject({ kind: "updates", history: [{ query }] });
    const answer = {
      kind: "read",
      texts: [{ from: "Alex Rivera", sentAt: "2026-11-01T12:00:00.000Z", text: "Received." }],
    };
    const request = updates.kind === "updates" ? updates.history?.[0] : undefined;
    if (request === undefined) throw new Error("Expected a pending history request.");
    const complete = { action: "history-result", vmAgentId, id: request.id, answer };
    expect(yield* exchange({ ...complete, routeId: otherRouteId })).toMatchObject({
      kind: "error",
    });
    expect(yield* exchange({ ...complete, routeId })).toEqual({ kind: "ok" });
    expect(yield* Fiber.join(result)).toEqual(answer);
  }),
);

/** An agent's computer whose engine writes through the same database, as the real one does. */
const makeAgentHost = Effect.fn("makeAgentHost")(function* (status: "running" | "stopped") {
  const vmAgentId = VmAgentId.make("studio-agent");
  const threadId = ThreadId.make("studio-thread");
  const nudges: Array<Extract<OrchestrationCommand, { type: "thread.turn.start" }>> = [];
  const database = yield* Layer.build(Layer.fresh(NodeSqliteClient.layerMemory()));
  const services = yield* Layer.build(
    Layer.mergeAll(
      remoteMessagesHistoryLayer,
      VmAgentStoreLive,
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () =>
          Effect.succeed(
            Option.some({ runtimeMode: "full-access", interactionMode: "default" } as never),
          ),
      }),
      Layer.unwrap(
        Effect.map(Effect.service(SqlClient.SqlClient), (sql) =>
          Layer.mock(OrchestrationEngineService)({
            // One connection: this never returns while a caller still holds a transaction.
            dispatch: (command) =>
              sql.withTransaction(sql`SELECT 1`).pipe(
                Effect.orDie,
                Effect.map(() => {
                  if (command.type === "thread.turn.start") nudges.push(command);
                  return { sequence: nudges.length };
                }),
              ),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(Layer.succeedContext(database))),
  );
  yield* runMigrations().pipe(Effect.provide(services));
  const agents = yield* Effect.service(VmAgentStore).pipe(Effect.provide(services));
  yield* agents.insert({
    vmAgentId,
    threadId,
    vmId: VmId.make("studio-vm"),
    name: "Studio agent",
    handle: "studio",
    purpose: "Test the texting nudges.",
    icon: null,
    status,
    controlMode: "agent",
    guestIp: null,
    lastError: null,
    createdAt: "2026-11-01T12:00:00.000Z",
    updatedAt: "2026-11-01T12:00:00.000Z",
  });
  return {
    threadId,
    nudges,
    sync: (routeId: string) =>
      handleRemoteMessages({
        action: "sync",
        vmAgentId,
        routeId,
        afterText: 0,
        afterNotification: { id: "", createdAt: "" },
      }).pipe(Effect.provide(services)),
    revoke: (routeId: string) =>
      handleRemoteMessages({ action: "revoke", vmAgentId, routeId }).pipe(Effect.provide(services)),
  };
});

const ROUTE = "16a6f713-ab76-451b-916f-2fad4d8e38d1";
const OTHER_ROUTE = "d4b9f968-1a1a-491d-812b-2aaa9e2210dc";

it.effect(
  "nudges the agent once when a Mac turns its texting on, and once when it turns it off",
  () =>
    Effect.gen(function* () {
      const { nudges, threadId, sync, revoke } = yield* makeAgentHost("running");
      const ids = () => nudges.map(({ message }) => message.messageId);

      // Nothing to turn off yet.
      expect(yield* revoke(ROUTE)).toEqual({ kind: "ok" });
      expect(ids()).toEqual([]);

      expect(yield* sync(ROUTE)).toMatchObject({ kind: "updates" });
      expect(ids()).toEqual([`texting-enabled:${ROUTE}`]);
      expect(nudges[0]).toMatchObject({ threadId, message: { inputOrigin: "agent-loop" } });
      expect(nudges[0]?.message.senderThreadId).toBeUndefined();
      expect(nudges[0]?.message.text).toContain("through a connected Mac");
      // Only Agent mode has a loop to sign off from.
      expect(nudges[0]?.message.text).not.toContain("AGENT_STOP");

      // Polls, including one that renews the lease, and a second Mac that is turned away.
      yield* sync(ROUTE);
      yield* TestClock.adjust(REMOTE_MESSAGES_LEASE_MS - 60_000);
      yield* sync(ROUTE);
      expect(yield* sync(OTHER_ROUTE)).toMatchObject({ kind: "error" });
      yield* revoke(OTHER_ROUTE);
      expect(ids()).toHaveLength(1);

      // Back after its lease ran out: the same command, which the engine runs only once
      // ("replays the accepted receipt" in OrchestrationEngine.test.ts).
      yield* TestClock.adjust(REMOTE_MESSAGES_LEASE_MS + 1);
      yield* sync(ROUTE);
      expect(new Set(nudges.map(({ commandId }) => commandId)).size).toBe(1);
      nudges.length = 0;

      yield* revoke(ROUTE);
      yield* revoke(ROUTE);
      expect(ids()).toEqual([`texting-disabled:${ROUTE}`]);
      expect(nudges[0]?.message.text).toContain("turned off texting");

      // Turned on again, the Mac makes a new route, and that is news.
      yield* sync(OTHER_ROUTE);
      expect(ids().at(-1)).toBe(`texting-enabled:${OTHER_ROUTE}`);
    }),
);

it.effect("leaves a stopped agent alone when a Mac turns its texting on or off", () =>
  Effect.gen(function* () {
    const { nudges, sync, revoke } = yield* makeAgentHost("stopped");
    expect(yield* sync(ROUTE)).toMatchObject({ kind: "updates" });
    expect(yield* revoke(ROUTE)).toEqual({ kind: "ok" });
    expect(nudges).toEqual([]);
  }),
);
