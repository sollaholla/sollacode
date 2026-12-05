import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import { describe, expect } from "vite-plus/test";

describe("NodeHttpServer WebSocket maxPayload cap", () => {
  it.effect("terminates frames exceeding 32 MiB with close code 1009 at the transport layer", () =>
    Effect.gen(function* () {
      const wsRoute = HttpRouter.add(
        "GET",
        "/ws-test",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const socket = yield* request.upgrade;
          yield* socket.run(() => Effect.void).pipe(Effect.ignore);
          return HttpServerResponse.empty();
        }),
      );

      yield* Layer.build(HttpRouter.serve(wsRoute, { disableLogger: true }));
      const server = yield* HttpServer.HttpServer;
      const address = server.address as HttpServer.TcpAddress;
      const url = `ws://127.0.0.1:${address.port}/ws-test`;

      const closeCode = yield* Effect.callback<number>((resume) => {
        const client = new WebSocket(url);
        client.addEventListener("open", () => {
          // 33 MiB compressible frame exceeds the patched 32 MiB `maxPayload`
          // cap (below ws's 100 MiB default) and must be closed with 1009.
          const oversized = new Uint8Array(33 * 1024 * 1024);
          oversized.fill(0x41);
          client.send(oversized);
        });
        client.addEventListener("close", (event) => {
          resume(Effect.succeed(event.code));
        });
        client.addEventListener("error", () => {
          // Close event follows with 1009 (or 1006 if transport aborts mid-frame).
        });
        return Effect.sync(() => {
          client.close();
        });
      }).pipe(Effect.timeout("10 seconds"));

      expect(closeCode).toBe(1009);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );
});
