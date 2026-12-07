// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeScopes,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentHttpApi,
  ORCHESTRATOR_RUN_COMMAND_PATH,
  WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
  WEB_PAGE_LIFECYCLE_PATH,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { Etag, HttpClient, HttpRouter, HttpServer, HttpServerRequest } from "effect/unstable/http";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { authHttpApiLayer, environmentAuthenticatedAuthLayer } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as HostApprovalBroker from "../hostApproval/HostApprovalBroker.ts";
import {
  HOST_APPROVAL_ASKPASS_ROUTE_PATH,
  HostApprovalAskpass,
  hostApprovalAskpassRouteLayer,
} from "../hostApproval/sudoAskpass.ts";
import * as BrowserTraceCollector from "../observability/BrowserTraceCollector.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import {
  USAGE_RESET_NOTICE_PATH,
  usageResetNoticeRouteLayer,
} from "../provider/usageResetNotice.ts";
import * as ServerSettings from "../serverSettings.ts";
import { JSON_CONTROL_ROUTE_MAX_BODY_BYTES, readBoundedText } from "./auth.ts";
import { AUTH_ROUTE_MAX_BODY_BYTES, httpRequestBodyLimitLayer } from "./corsAndCompression.ts";
import { otlpTracesProxyRouteLayer, webPageLifecycleRouteLayer } from "./observabilityRoutes.ts";
import { orchestratorRunCommandRouteLayer } from "./voiceRoutes.ts";

const authenticatedAuthLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: () =>
    Effect.succeed({
      sessionId: AuthSessionId.make("test-session"),
      subject: "studio-mac",
      method: "bearer-access-token",
      scopes: [...AuthStandardClientScopes],
    }),
});

describe("HTTP route body-size, JSON discrimination, and OTLP timeout bounds", () => {
  it("distinguishes 400 malformed JSON from 413 oversized bodies on OTLP trace proxy", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-route-bounds-otlp-"));
    const services = Layer.mergeAll(
      authenticatedAuthLayer,
      ServerConfig.layerTest(dir, dir).pipe(Layer.provide(NodeServices.layer)),
      Layer.mock(BrowserTraceCollector.BrowserTraceCollector)({
        record: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.never),
      ),
    );
    const app = HttpRouter.toWebHandler(
      otlpTracesProxyRouteLayer.pipe(HttpRouter.provideRequest(services)),
      { disableLogger: true },
    );
    try {
      const malformed = await app.handler(
        new Request("http://studio.test/api/observability/v1/traces", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: "{not-json",
        }),
      );
      expect(malformed.status).toBe(400);

      const invalidShape = await app.handler(
        new Request("http://studio.test/api/observability/v1/traces", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: '{"wrong":true}',
        }),
      );
      expect(invalidShape.status).toBe(400);

      const oversized = await app.handler(
        new Request("http://studio.test/api/observability/v1/traces", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: `{"resourceSpans":["${"a".repeat(4 * 1024 * 1024 + 64)}"]}`,
        }),
      );
      expect(oversized.status).toBe(413);
    } finally {
      await app.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it.effect("returns 504 when upstream OTLP trace collector stalls beyond 5 seconds", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-route-bounds-otlp-timeout-")),
      );
      const baseConfig = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(dir, dir).pipe(Layer.provide(NodeServices.layer))),
      );
      const services = Layer.mergeAll(
        authenticatedAuthLayer,
        Layer.succeed(ServerConfig.ServerConfig, {
          ...baseConfig,
          otlpTracesUrl: "http://127.0.0.1:4318/v1/traces",
        }),
        Layer.mock(BrowserTraceCollector.BrowserTraceCollector)({
          record: () => Effect.void,
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.never),
        ),
      );
      const httpApp = yield* HttpRouter.toHttpEffect(otlpTracesProxyRouteLayer);
      const req = HttpServerRequest.fromWeb(
        new Request("http://studio.test/api/observability/v1/traces", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: '{"resourceSpans":[]}',
        }),
      );
      try {
        const fiber = yield* httpApp.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, req),
          Effect.provide(services),
          Effect.forkChild,
        );
        yield* TestClock.adjust("6 seconds");
        const response = yield* Fiber.join(fiber);
        expect(response.status).toBe(504);
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("distinguishes 400 malformed JSON from 413 oversized bodies on orchestrator run-command", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-route-bounds-voice-"));
    const services = Layer.mergeAll(
      authenticatedAuthLayer,
      ServerConfig.layerTest(dir, dir).pipe(Layer.provide(NodeServices.layer)),
      ServerSettings.ServerSettingsService.layerTest({ orchestrator: { enabled: true } }),
      Layer.mock(ProcessRunner.ProcessRunner)({}),
      NodeServices.layer,
    );
    const app = HttpRouter.toWebHandler(
      orchestratorRunCommandRouteLayer.pipe(HttpRouter.provideRequest(services)),
      { disableLogger: true },
    );
    try {
      const malformed = await app.handler(
        new Request(`http://studio.test${ORCHESTRATOR_RUN_COMMAND_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: "{broken",
        }),
      );
      expect(malformed.status).toBe(400);

      const nonObject = await app.handler(
        new Request(`http://studio.test${ORCHESTRATOR_RUN_COMMAND_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: "[]",
        }),
      );
      expect(nonObject.status).toBe(400);

      const oversized = await app.handler(
        new Request(`http://studio.test${ORCHESTRATOR_RUN_COMMAND_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: `{"command":"${"x".repeat(JSON_CONTROL_ROUTE_MAX_BODY_BYTES + 64)}"}`,
        }),
      );
      expect(oversized.status).toBe(413);
    } finally {
      await app.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects oversized unauthenticated /api/auth/* and /oauth/token payloads with 413 and sets no-store headers on credential routes", async () => {
    const createBrowserSession = vi.fn(() => Effect.die("should not run"));
    const exchangeBootstrap = vi.fn(() => Effect.die("should not run"));
    const expiresAt = DateTime.makeUnsafe("2026-12-31T00:00:00.000Z");
    const renewCredential = vi.fn(() =>
      Effect.succeed({
        credential: "renewed-token",
        expiresAt,
      }),
    );
    const issuePairingCredential = vi.fn(() =>
      Effect.succeed({
        id: "pair-1",
        credential: "pair-secret",
        expiresAt,
      }),
    );

    const authMock = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      authenticateHttpRequest: () =>
        Effect.succeed({
          sessionId: AuthSessionId.make("admin-session"),
          subject: "studio-mac",
          method: "bearer-access-token" as const,
          scopes: [...AuthAdministrativeScopes],
        }),
      createBrowserSession,
      exchangeBootstrapCredentialForAccessToken: exchangeBootstrap,
      renewCredential,
      issuePairingCredential,
    });

    const apiLayer = HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
      Layer.provide(authHttpApiLayer),
      Layer.provide(
        HttpApiBuilder.group(EnvironmentHttpApi, "orchestration", (handlers) =>
          handlers
            .handle("snapshot", () => Effect.die("unused"))
            .handle("shellSnapshot", () => Effect.die("unused"))
            .handle("threadSnapshot", () => Effect.die("unused"))
            .handle("threadHistory", () => Effect.die("unused"))
            .handle("threadActivityContent", () => Effect.die("unused"))
            .handle("dispatch", () => Effect.die("unused")),
        ),
      ),
      Layer.provide(
        HttpApiBuilder.group(EnvironmentHttpApi, "metadata", (handlers) =>
          handlers.handle("descriptor", () => Effect.die("unused")),
        ),
      ),
      Layer.provide(environmentAuthenticatedAuthLayer),
      Layer.provide(authMock),
      Layer.provide(Layer.mock(SessionStore.SessionStore)({ cookieName: "t3_session" })),
      Layer.provide(httpRequestBodyLimitLayer),
      HttpRouter.provideRequest(NodeServices.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeHttpPlatform.layer),
      Layer.provide(NodeServices.layer),
    );

    const app = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
    try {
      const oversizedPayload = JSON.stringify({
        credential: "a".repeat(AUTH_ROUTE_MAX_BODY_BYTES + 128),
      });
      for (const path of [
        "/api/auth/browser-session",
        "/API/AUTH/browser-session",
        "/api/%61uth/browser-session",
        "/oauth/token",
        "/OAUTH/token",
        "/%6fauth/token",
        "/api/auth/renew",
        "/api/AUTH/renew",
        "/api/%61uth/renew",
      ]) {
        const response = await app.handler(
          new Request(`http://studio.test${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: oversizedPayload,
          }),
        );
        expect(response.status, path).toBe(413);
      }
      expect(createBrowserSession).not.toHaveBeenCalled();
      expect(exchangeBootstrap).not.toHaveBeenCalled();
      expect(renewCredential).not.toHaveBeenCalled();

      const renewed = await app.handler(
        new Request("http://studio.test/api/auth/renew", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ credential: "small-token" }),
        }),
      );
      expect(renewed.status).toBe(200);
      expect(renewed.headers.get("cache-control")).toBe("no-store");
      expect(renewed.headers.get("pragma")).toBe("no-cache");

      const pairing = await app.handler(
        new Request("http://studio.test/api/auth/pairing-token", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer admin",
          },
          body: JSON.stringify({}),
        }),
      );
      expect(pairing.status).toBe(200);
      expect(pairing.headers.get("cache-control")).toBe("no-store");
      expect(pairing.headers.get("pragma")).toBe("no-cache");

      // Absolute-form /oauth/token with DPoP header must still emit WWW-Authenticate: DPoP on 401.
      const dpopFailureAuthMock = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: () => Effect.die("unused"),
        exchangeBootstrapCredentialForAccessToken: () =>
          Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError()),
      });
      const dpopApiLayer = HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
        Layer.provide(authHttpApiLayer),
        Layer.provide(
          HttpApiBuilder.group(EnvironmentHttpApi, "orchestration", (handlers) =>
            handlers
              .handle("snapshot", () => Effect.die("unused"))
              .handle("shellSnapshot", () => Effect.die("unused"))
              .handle("threadSnapshot", () => Effect.die("unused"))
              .handle("threadHistory", () => Effect.die("unused"))
              .handle("threadActivityContent", () => Effect.die("unused"))
              .handle("dispatch", () => Effect.die("unused")),
          ),
        ),
        Layer.provide(
          HttpApiBuilder.group(EnvironmentHttpApi, "metadata", (handlers) =>
            handlers.handle("descriptor", () => Effect.die("unused")),
          ),
        ),
        Layer.provide(environmentAuthenticatedAuthLayer),
        Layer.provide(dpopFailureAuthMock),
        Layer.provide(Layer.mock(SessionStore.SessionStore)({ cookieName: "t3_session" })),
        Layer.provide(httpRequestBodyLimitLayer),
        HttpRouter.provideRequest(NodeServices.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeHttpPlatform.layer),
        Layer.provide(NodeServices.layer),
      );
      const dpopApp = HttpRouter.toWebHandler(dpopApiLayer, { disableLogger: true });
      try {
        const dpopUnauthorized = await dpopApp.handler(
          new Request("https://studio.example.ts.net/oauth/token", {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              dpop: "invalid-proof",
            },
            body: new URLSearchParams({
              grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
              subject_token: "bad-token",
              subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
              requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            }).toString(),
          }),
        );
        expect(dpopUnauthorized.status).toBe(401);
        expect(dpopUnauthorized.headers.get("www-authenticate")).toBe("DPoP");
      } finally {
        await dpopApp.dispose();
      }
    } finally {
      await app.dispose();
    }
  });

  it.effect(
    "returns 413 (not 400 or defect) for chunked >64KiB auth payloads without Content-Length on NodeHttpServer",
    () =>
      Effect.gen(function* () {
        const createBrowserSession = vi.fn(() => Effect.die("should not run"));
        const exchangeBootstrap = vi.fn(() => Effect.die("should not run"));
        const authMock = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateHttpRequest: () => Effect.die("unused"),
          createBrowserSession,
          exchangeBootstrapCredentialForAccessToken: exchangeBootstrap,
        });

        const routesLayer = HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
          Layer.provide(authHttpApiLayer),
          Layer.provide(
            HttpApiBuilder.group(EnvironmentHttpApi, "orchestration", (handlers) =>
              handlers
                .handle("snapshot", () => Effect.die("unused"))
                .handle("shellSnapshot", () => Effect.die("unused"))
                .handle("threadSnapshot", () => Effect.die("unused"))
                .handle("threadHistory", () => Effect.die("unused"))
                .handle("threadActivityContent", () => Effect.die("unused"))
                .handle("dispatch", () => Effect.die("unused")),
            ),
          ),
          Layer.provide(
            HttpApiBuilder.group(EnvironmentHttpApi, "metadata", (handlers) =>
              handlers.handle("descriptor", () => Effect.die("unused")),
            ),
          ),
          Layer.provide(environmentAuthenticatedAuthLayer),
          Layer.provide(authMock),
          Layer.provide(Layer.mock(SessionStore.SessionStore)({ cookieName: "t3_session" })),
          Layer.provide(httpRequestBodyLimitLayer),
          Layer.provide(Etag.layerWeak),
        );

        const serverLayer = HttpRouter.serve(routesLayer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* HttpServer.HttpServer;
            const address = server.address;
            if (typeof address === "string" || !("port" in address)) {
              throw new Error("Expected TCP server address");
            }

            const sendChunked = (
              path: string,
              contentType: string,
              prefix: string,
              suffix: string,
            ) =>
              new Promise<number>((resolve, reject) => {
                const req = NodeHttp.request(
                  {
                    host: "127.0.0.1",
                    port: address.port,
                    method: "POST",
                    path,
                    headers: {
                      "content-type": contentType,
                      "transfer-encoding": "chunked",
                    },
                  },
                  (res) => {
                    res.resume();
                    resolve(res.statusCode ?? 0);
                  },
                );
                req.on("error", reject);
                req.write(prefix);
                req.write("x".repeat(AUTH_ROUTE_MAX_BODY_BYTES + 256));
                req.end(suffix);
              });

            const jsonStatus = yield* Effect.promise(() =>
              sendChunked("/api/auth/browser-session", "application/json", '{"credential":"', '"}'),
            );
            expect(jsonStatus).toBe(413);

            const formStatus = yield* Effect.promise(() =>
              sendChunked(
                "/oauth/token",
                "application/x-www-form-urlencoded",
                "grant_type=urn:ietf:params:oauth:grant-type:token-exchange&subject_token=",
                "",
              ),
            );
            expect(formStatus).toBe(413);
            expect(createBrowserSession).not.toHaveBeenCalled();
            expect(exchangeBootstrap).not.toHaveBeenCalled();
          }),
        ).pipe(Effect.provide(serverLayer));
      }),
  );

  it("distinguishes 413 oversized bodies from 400 malformed JSON on usage-reset-notice, web-page-lifecycle, and sudo askpass routes", async () => {
    const noticeServices = Layer.mergeAll(
      authenticatedAuthLayer,
      Layer.mock(ProviderRegistry)({
        applyUsageResetNotice: () => Effect.succeed([]),
      }),
    );
    const noticeApp = HttpRouter.toWebHandler(
      usageResetNoticeRouteLayer.pipe(HttpRouter.provideRequest(noticeServices)),
      { disableLogger: true },
    );

    const lifecycleApp = HttpRouter.toWebHandler(
      webPageLifecycleRouteLayer.pipe(HttpRouter.provideRequest(authenticatedAuthLayer)),
      { disableLogger: true },
    );

    const askpassServices = Layer.mergeAll(
      Layer.succeed(HostApprovalAskpass, {
        token: "askpass-secret",
        scriptPath: null,
        buildTerminalEnv: () => ({}),
      }),
      Layer.mock(HostApprovalBroker.HostApprovalBroker)({
        request: () => Effect.succeed({ requestId: "req-1", decision: "cancelled" as const }),
      }),
    );
    const askpassApp = HttpRouter.toWebHandler(
      hostApprovalAskpassRouteLayer.pipe(
        Layer.provide(askpassServices),
        HttpRouter.provideRequest(askpassServices),
      ),
      { disableLogger: true },
    );

    try {
      const noticeMalformed = await noticeApp.handler(
        new Request(`http://studio.test${USAGE_RESET_NOTICE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: '{"driver":123}',
        }),
      );
      expect(noticeMalformed.status).toBe(400);

      const noticeOversized = await noticeApp.handler(
        new Request(`http://studio.test${USAGE_RESET_NOTICE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: `{"driver":"claudeAgent","email":"${"a".repeat(70 * 1024)}"}`,
        }),
      );
      expect(noticeOversized.status).toBe(413);

      const lifecycleMalformed = await lifecycleApp.handler(
        new Request(`http://studio.test${WEB_PAGE_LIFECYCLE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: "{broken",
        }),
      );
      expect(lifecycleMalformed.status).toBe(400);

      const lifecycleOversized = await lifecycleApp.handler(
        new Request(`http://studio.test${WEB_PAGE_LIFECYCLE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: `{"pad":"${"b".repeat(WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES + 128)}"}`,
        }),
      );
      expect(lifecycleOversized.status).toBe(413);

      const askpassMalformed = await askpassApp.handler(
        new Request(`http://127.0.0.1:3773${HOST_APPROVAL_ASKPASS_ROUTE_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer askpass-secret",
          },
          body: "{broken",
        }),
      );
      // Without a loopback socket remoteAddress, the Web handler refuses with 403.
      expect(askpassMalformed.status).toBe(403);
    } finally {
      await Promise.all([noticeApp.dispose(), lifecycleApp.dispose(), askpassApp.dispose()]);
    }
  });

  it.effect(
    "distinguishes 413 oversized bodies from 400 malformed JSON on sudo askpass route from loopback",
    () =>
      Effect.gen(function* () {
        const askpassServices = Layer.mergeAll(
          Layer.succeed(HostApprovalAskpass, {
            token: "askpass-secret",
            scriptPath: null,
            buildTerminalEnv: () => ({}),
          }),
          Layer.mock(HostApprovalBroker.HostApprovalBroker)({
            request: () => Effect.succeed({ requestId: "req-1", decision: "cancelled" as const }),
          }),
        );
        const httpEffect = yield* HttpRouter.toHttpEffect(
          hostApprovalAskpassRouteLayer.pipe(Layer.provide(askpassServices)),
        );
        const makeLoopbackReq = (body: string) => {
          const base = HttpServerRequest.fromWeb(
            new Request(`http://127.0.0.1:3773${HOST_APPROVAL_ASKPASS_ROUTE_PATH}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer askpass-secret",
              },
              body,
            }),
          );
          return Object.create(base, {
            headers: { value: base.headers, enumerable: true },
            method: { value: "POST", enumerable: true },
            originalUrl: { value: HOST_APPROVAL_ASKPASS_ROUTE_PATH, enumerable: true },
            remoteAddress: { value: Option.some("127.0.0.1"), enumerable: true },
          }) as HttpServerRequest.HttpServerRequest;
        };

        const malformed = yield* httpEffect.pipe(
          Effect.provide(askpassServices),
          Effect.provideService(HttpServerRequest.HttpServerRequest, makeLoopbackReq("{broken")),
        );
        expect(malformed.status).toBe(400);

        const oversized = yield* httpEffect.pipe(
          Effect.provide(askpassServices),
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            makeLoopbackReq(`{"prompt":"${"c".repeat(20 * 1024)}"}`),
          ),
        );
        expect(oversized.status).toBe(413);
      }),
  );

  it.effect(
    "aborts readBoundedText immediately on oversized Content-Length or Web stream chunks without reading remaining chunks",
    () =>
      Effect.gen(function* () {
        let chunksPulled = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            controller.enqueue(new Uint8Array(1_024).fill(65));
          },
        });
        const reqWithDeclaredLength = HttpServerRequest.fromWeb(
          new Request("http://studio.test/bounded", {
            method: "POST",
            headers: { "content-length": "4096" },
            body: stream,
            duplex: "half",
          }),
        );
        const declaredErr = yield* Effect.flip(readBoundedText(reqWithDeclaredLength, 2_048));
        expect(declaredErr).toBe("too_large");
        expect(chunksPulled).toBe(0);

        let streamChunksPulled = 0;
        const chunkedStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            streamChunksPulled += 1;
            if (streamChunksPulled > 100) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(1_024).fill(66));
          },
        });
        const chunkedReq = HttpServerRequest.fromWeb(
          new Request("http://studio.test/bounded", {
            method: "POST",
            body: chunkedStream,
            duplex: "half",
          }),
        );
        const streamErr = yield* Effect.flip(readBoundedText(chunkedReq, 2_048));
        expect(streamErr).toBe("too_large");
        // Must abort as soon as cumulative bytes cross 2 KiB (~3-4 chunks), not read all 100 chunks.
        expect(streamChunksPulled).toBeLessThanOrEqual(5);

        const brokenStream = new ReadableStream<Uint8Array>({
          pull() {
            return Promise.reject(new Error("connection reset"));
          },
        });
        const brokenReq = HttpServerRequest.fromWeb(
          new Request("http://studio.test/bounded", {
            method: "POST",
            body: brokenStream,
            duplex: "half",
          }),
        );
        const brokenErr = yield* Effect.flip(readBoundedText(brokenReq, 2_048));
        expect(brokenErr).toBe("invalid");
      }),
  );
});
