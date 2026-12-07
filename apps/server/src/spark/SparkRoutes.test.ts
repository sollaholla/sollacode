import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthAdministrativeScopes, AuthSessionId, SPARK_API_PREFIX } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { HttpClient, HttpRouter } from "effect/unstable/http";
import { vi } from "vite-plus/test";

import { AgentModeAutoAnswers } from "../agentMode/AgentModeAnswerReactor.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { ServerConfig } from "../config.ts";
import { HEIC_FIXTURE_BASE64 } from "../modelImageCompatibility.test-fixture.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { RELAY_HOP_HEADER } from "../relay/relayHeaders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AgentCalls } from "../vm/AgentCalls.ts";
import { VmAgentWorkspace } from "../vm/VmAgentWorkspace.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { SparkInbox } from "./SparkInbox.ts";
import { SparkPush } from "./SparkPush.ts";
import { sparkRouteLayer, storeSparkPhotos } from "./SparkRoutes.ts";
import { SparkService } from "./SparkService.ts";
import { SparkSummaries } from "./SparkSummaries.ts";

describe("Spark photos", () => {
  it.effect("stores a phone's photo for the chat the way the composer's are stored", () => {
    const bytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
    const testLayer = Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-spark-photos-test-" }),
      WorkspacePaths.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer));
    return Effect.gen(function* () {
      const [stored, ...rest] = yield* storeSparkPhotos("thread-photo", [
        {
          type: "image",
          name: "photo-1.heic",
          mimeType: "image/heic",
          sizeBytes: bytes.byteLength,
          dataUrl: `data:image/heic;base64,${HEIC_FIXTURE_BASE64}`,
        },
      ]);
      expect(rest).toEqual([]);
      expect(stored?.type).toBe("image");
      if (stored?.type !== "image") throw new Error("Expected a stored image");
      expect(stored.mimeType).toBe("image/jpeg");
      const { attachmentsDir } = yield* ServerConfig;
      const path = resolveAttachmentPath({ attachmentsDir, attachment: stored });
      expect(path).not.toBeNull();
      const written = yield* (yield* FileSystem.FileSystem).readFile(path!);
      expect(written.byteLength).toBe(stored.sizeBytes);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("refuses something that is not an image", () => {
    const testLayer = Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-spark-photos-test-" }),
      WorkspacePaths.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer));
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        storeSparkPhotos("thread-photo", [
          {
            type: "image",
            name: "nope.png",
            mimeType: "image/png",
            sizeBytes: 5,
            dataUrl: "data:text/plain;base64,aGVsbG8=",
          },
        ]),
      );
      expect(error._tag).toBe("SparkError");
    }).pipe(Effect.provide(testLayer));
  });
});

describe("Spark session route hardening", () => {
  it.effect(
    "rejects relayed Spark session routes before touching SparkService or SparkPush",
    () => {
      const webSession = vi.fn(() =>
        Effect.succeed({
          cookieName: "t3_session",
          cookieValue: "should-never-issue",
          expiresAt: "2026-01-01T04:00:00.000Z",
        }),
      );
      const signOut = vi.fn(() => Effect.void);
      const register = vi.fn(() => Effect.succeed({ ok: true }));
      const unregister = vi.fn(() => Effect.void);

      const dependencies = Layer.mergeAll(
        Layer.mock(EnvironmentAuth)({
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("relay-host-session"),
              subject: "host",
              scopes: [...AuthAdministrativeScopes],
              method: "bearer-access-token" as const,
            }),
        }),
        Layer.mock(SparkService)({
          webSession,
          signOut,
        }),
        Layer.mock(SparkPush)({
          register: register as never,
          unregister,
        }),
        Layer.mock(SparkInbox)({}),
        Layer.effect(
          SparkSummaries,
          Effect.map(PubSub.unbounded(), (changes) => ({ changes }) as never),
        ),
        Layer.mock(AgentModeAutoAnswers)({}),
        Layer.mock(ServerSettingsService)({}),
        Layer.mock(SessionStore.SessionStore)({ cookieName: "t3_session" }),
        Layer.mock(AgentCalls)({}),
        Layer.mock(VmAgentStore)({}),
        Layer.mock(VmAgentWorkspace)({}),
        Layer.mock(OrchestrationEngineService)({}),
        Layer.mock(ProjectionSnapshotQuery)({}),
        SqlitePersistenceMemory,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unused")),
        ),
        WorkspacePaths.layer,
        NodeHttpPlatform.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-spark-routes-test-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const routeLayer = sparkRouteLayer.pipe(HttpRouter.provideRequest(dependencies));

      return Effect.gen(function* () {
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
        yield* Effect.ensuring(
          Effect.gen(function* () {
            for (const suffix of ["/web-session", "/sign-out", "/device", "/device/remove"]) {
              const response = yield* Effect.promise(() =>
                handler(
                  new Request(`http://127.0.0.1:13773${SPARK_API_PREFIX}${suffix}`, {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      [RELAY_HOP_HEADER]: "1",
                    },
                    body: "{}",
                  }),
                ),
              );
              expect(response.status).toBe(403);
            }

            // Direct non-JSON POSTs to mutating Spark session routes must also be rejected.
            for (const suffix of ["/web-session", "/sign-out", "/device/remove"]) {
              const response = yield* Effect.promise(() =>
                handler(
                  new Request(`http://127.0.0.1:13773${SPARK_API_PREFIX}${suffix}`, {
                    method: "POST",
                    headers: {
                      "content-type": "text/plain",
                    },
                    body: "plain",
                  }),
                ),
              );
              expect(response.status).toBe(415);
            }

            expect(webSession).not.toHaveBeenCalled();
            expect(signOut).not.toHaveBeenCalled();
            expect(register).not.toHaveBeenCalled();
            expect(unregister).not.toHaveBeenCalled();
          }),
          Effect.promise(() => dispose()),
        );
      });
    },
  );

  it.effect(
    "rejects simple text/plain cookie-authenticated POSTs to /threads/:threadId/stop while permitting empty-body POSTs",
    () => {
      const stop = vi.fn(() => Effect.void);

      const dependencies = Layer.mergeAll(
        Layer.mock(EnvironmentAuth)({
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("cookie-session"),
              subject: "browser",
              scopes: [...AuthAdministrativeScopes],
              method: "browser-session-cookie" as const,
            }),
        }),
        Layer.mock(SparkService)({
          stop,
        }),
        Layer.mock(SparkPush)({}),
        Layer.mock(SparkInbox)({}),
        Layer.effect(
          SparkSummaries,
          Effect.map(PubSub.unbounded(), (changes) => ({ changes }) as never),
        ),
        Layer.mock(AgentModeAutoAnswers)({}),
        Layer.mock(ServerSettingsService)({}),
        Layer.mock(SessionStore.SessionStore)({ cookieName: "t3_session" }),
        Layer.mock(AgentCalls)({}),
        Layer.mock(VmAgentStore)({}),
        Layer.mock(VmAgentWorkspace)({}),
        Layer.mock(OrchestrationEngineService)({}),
        Layer.mock(ProjectionSnapshotQuery)({}),
        SqlitePersistenceMemory,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unused")),
        ),
        WorkspacePaths.layer,
        NodeHttpPlatform.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-spark-stop-test-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const routeLayer = sparkRouteLayer.pipe(HttpRouter.provideRequest(dependencies));

      return Effect.gen(function* () {
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const rejected = yield* Effect.promise(() =>
              handler(
                new Request(`http://127.0.0.1:13773${SPARK_API_PREFIX}/threads/thread-1/stop`, {
                  method: "POST",
                  headers: {
                    origin: "http://127.0.0.1:13773",
                    "content-type": "text/plain",
                  },
                  body: "stop",
                }),
              ),
            );
            expect(rejected.status).toBe(415);
            expect(stop).not.toHaveBeenCalled();

            const allowed = yield* Effect.promise(() =>
              handler(
                new Request(`http://127.0.0.1:13773${SPARK_API_PREFIX}/threads/thread-1/stop`, {
                  method: "POST",
                  headers: {
                    origin: "http://127.0.0.1:13773",
                  },
                }),
              ),
            );
            expect(allowed.status).toBe(204);
            expect(stop).toHaveBeenCalledTimes(1);
          }),
          Effect.promise(() => dispose()),
        );
      });
    },
  );

  it.effect(
    "terminates GET /stream immediately when the session is revoked during authentication handshake",
    () =>
      Effect.gen(function* () {
        const changesPubSub = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
        const revokedSessionId = AuthSessionId.make("spark-handshake-revoked");

        const dependencies = Layer.mergeAll(
          Layer.mock(EnvironmentAuth)({
            authenticateHttpRequest: () =>
              PubSub.publish(changesPubSub, {
                type: "clientRemoved",
                sessionId: revokedSessionId,
              }).pipe(
                Effect.as({
                  sessionId: revokedSessionId,
                  subject: "phone",
                  scopes: [...AuthAdministrativeScopes],
                  method: "bearer-access-token" as const,
                }),
              ),
          }),
          Layer.mock(SparkService)({
            lookup: Effect.succeed({ agents: [], byThreadId: () => undefined } as never),
          }),
          Layer.mock(SparkPush)({}),
          Layer.mock(SparkInbox)({}),
          Layer.effect(
            SparkSummaries,
            Effect.map(PubSub.unbounded(), (changes) => ({ changes }) as never),
          ),
          Layer.mock(AgentModeAutoAnswers)({}),
          Layer.mock(ServerSettingsService)({}),
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "t3_session",
            subscribeChanges: PubSub.subscribe(changesPubSub),
            streamChanges: Stream.fromPubSub(changesPubSub),
          }),
          Layer.mock(AgentCalls)({
            changes: Stream.never,
            snapshot: Effect.succeed({ type: "snapshot", calls: [] }),
          }),
          Layer.mock(VmAgentStore)({}),
          Layer.mock(VmAgentWorkspace)({}),
          Layer.mock(OrchestrationEngineService)({
            streamDomainEvents: Stream.never,
          }),
          Layer.mock(ProjectionSnapshotQuery)({}),
          SqlitePersistenceMemory,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unused")),
          ),
          WorkspacePaths.layer,
          NodeHttpPlatform.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-spark-stream-revoke-test-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer));

        const routeLayer = sparkRouteLayer.pipe(HttpRouter.provideRequest(dependencies));
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const response = yield* Effect.promise(() =>
              handler(
                new Request(`http://127.0.0.1:13773${SPARK_API_PREFIX}/stream`, {
                  method: "GET",
                  headers: { authorization: "Bearer revoked-phone" },
                }),
              ),
            );
            expect(response.status).toBe(200);
            // Stream must end cleanly instead of hanging because subscribeChanges
            // captured the revocation published during authenticateHttpRequest.
            const bodyText = yield* Effect.promise(() => response.text());
            expect(typeof bodyText).toBe("string");

            // Oversized Spark JSON bodies (>16 MiB) return 413 instead of 400.
            const oversized = yield* Effect.promise(() =>
              handler(
                new Request(`http://127.0.0.1:13773${SPARK_API_PREFIX}/summary-settings`, {
                  method: "POST",
                  headers: {
                    authorization: "Bearer revoked-phone",
                    "content-type": "application/json",
                    "content-length": String(17 * 1024 * 1024),
                  },
                  body: "{}",
                }),
              ),
            );
            expect(oversized.status).toBe(413);
          }),
          Effect.promise(() => dispose()),
        );
      }),
  );
});
