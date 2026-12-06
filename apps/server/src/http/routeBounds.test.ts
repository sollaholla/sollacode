// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  ORCHESTRATOR_RUN_COMMAND_PATH,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpRouter, HttpServerRequest } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as BrowserTraceCollector from "../observability/BrowserTraceCollector.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { JSON_CONTROL_ROUTE_MAX_BODY_BYTES } from "./auth.ts";
import { otlpTracesProxyRouteLayer } from "./observabilityRoutes.ts";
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
});
