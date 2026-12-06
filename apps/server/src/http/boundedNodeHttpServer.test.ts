// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import { NodeWS } from "@effect/platform-node/NodeSocket";
import { MEDIA_CHANNEL_PATH } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import { describe, expect, it } from "@effect/vitest";

import { layerBoundedNodeHttpServer } from "./boundedNodeHttpServer.ts";

function sendFrameAndAwaitOutcome(
  url: string,
  payload: Uint8Array,
): Promise<{ readonly closedCode: number | null; readonly echoedBytes: number | null }> {
  return new Promise((resolve, reject) => {
    const ws = new NodeWS.WebSocket(url);
    let settled = false;
    const finish = (result: {
      readonly closedCode: number | null;
      readonly echoedBytes: number | null;
    }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    ws.once("open", () => {
      ws.send(payload);
    });
    ws.once("message", (data) => {
      const bytes = Buffer.isBuffer(data) ? data.byteLength : Buffer.byteLength(String(data));
      ws.close(1000);
      finish({ closedCode: null, echoedBytes: bytes });
    });
    ws.once("close", (code) => {
      finish({ closedCode: code, echoedBytes: null });
    });
    ws.once("error", (error) => {
      if (!settled) {
        // Oversized frames trigger a close(1009) followed by socket teardown; wait for close if still closing.
        if (ws.readyState === NodeWS.WebSocket.CLOSING) return;
        settled = true;
        reject(error);
      }
    });
  });
}

describe("layerBoundedNodeHttpServer WebSocket maxPayload enforcement", () => {
  it.effect(
    "enforces separate transport-level maxPayload caps on /ws and /ws/media with close code 1009",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const rpcReceived: Array<number> = [];
          const mediaReceived: Array<number> = [];

          const echoUpgradeHandler = (recorded: Array<number>) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const socket = yield* request.upgrade;
              const write = yield* socket.writer;
              yield* socket
                .runRaw((data) => {
                  const bytes =
                    typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
                  recorded.push(bytes);
                  return write(data);
                })
                .pipe(Effect.ignore);
              return HttpServerResponse.empty();
            });

          const routes = Layer.mergeAll(
            HttpRouter.add("GET", "/ws", echoUpgradeHandler(rpcReceived)),
            HttpRouter.add("GET", MEDIA_CHANNEL_PATH, echoUpgradeHandler(mediaReceived)),
          );

          const serverLayer = HttpRouter.serve(routes, { disableLogger: true }).pipe(
            Layer.provideMerge(
              layerBoundedNodeHttpServer(() => NodeHttp.createServer(), {
                host: "127.0.0.1",
                port: 0,
                maxPayloadBytes: 1024,
                mediaMaxPayloadBytes: 256,
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const server = yield* HttpServer.HttpServer;
            const address = server.address;
            if (address._tag !== "TcpAddress") {
              throw new Error("Expected TCP server address");
            }
            const base = `ws://127.0.0.1:${address.port}`;

            const rpcWithinLimit = yield* Effect.promise(() =>
              sendFrameAndAwaitOutcome(`${base}/ws`, new Uint8Array(512)),
            );
            expect(rpcWithinLimit.echoedBytes).toBe(512);
            expect(rpcReceived).toEqual([512]);

            const rpcOversized = yield* Effect.promise(() =>
              sendFrameAndAwaitOutcome(`${base}/ws`, new Uint8Array(2048)),
            );
            expect(rpcOversized.closedCode).toBe(1009);
            expect(rpcReceived).toEqual([512]);

            const mediaWithinLimit = yield* Effect.promise(() =>
              sendFrameAndAwaitOutcome(
                `${base}${MEDIA_CHANNEL_PATH}?ticket=test`,
                new Uint8Array(128),
              ),
            );
            expect(mediaWithinLimit.echoedBytes).toBe(128);
            expect(mediaReceived).toEqual([128]);

            const mediaOversized = yield* Effect.promise(() =>
              sendFrameAndAwaitOutcome(
                `${base}${MEDIA_CHANNEL_PATH}?ticket=test`,
                new Uint8Array(512),
              ),
            );
            expect(mediaOversized.closedCode).toBe(1009);
            expect(mediaReceived).toEqual([128]);
          }).pipe(Effect.provide(serverLayer));
        }),
      ),
  );
});
