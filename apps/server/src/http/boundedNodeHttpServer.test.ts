// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import { NodeWS } from "@effect/platform-node/NodeSocket";
import { MEDIA_CHANNEL_PATH } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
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

describe("layerBoundedNodeHttpServer WebSocket limits", () => {
  it.effect(
    "caps inflated payloads on /ws and /ws/media with close code 1009, and compresses only /ws",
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

            // The client above offers compression, so the oversized frames also
            // prove the caps count inflated bytes: 2 KB of zeros is tiny on the wire.
            const negotiated = (path: string, perMessageDeflate: boolean) =>
              Effect.promise(
                () =>
                  new Promise<string>((resolve, reject) => {
                    const ws = new NodeWS.WebSocket(`${base}${path}`, { perMessageDeflate });
                    ws.once("error", reject);
                    ws.once("open", () => {
                      resolve(ws.extensions);
                      ws.close(1000);
                    });
                  }),
              );
            expect(yield* negotiated("/ws", true)).toContain("permessage-deflate");
            expect(yield* negotiated("/ws", false)).toBe("");
            expect(yield* negotiated(`${MEDIA_CHANNEL_PATH}?ticket=test`, true)).toBe("");
          }).pipe(Effect.provide(serverLayer));
        }),
      ),
  );

  it.effect("records how an RPC connection ended, and nothing for media", () =>
    Effect.gen(function* () {
      const records = yield* Queue.unbounded<unknown>();
      const logger = Logger.make<unknown, void>(({ message }) => {
        if (Array.isArray(message) && message[0] === "client.socket.closed") {
          Queue.offerUnsafe(records, message);
        }
      });
      const drain = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const socket = yield* request.upgrade;
        yield* socket.runRaw(() => Effect.void).pipe(Effect.ignore);
        return HttpServerResponse.empty();
      });
      const serverLayer = HttpRouter.serve(
        Layer.mergeAll(
          HttpRouter.add("GET", "/ws", drain),
          HttpRouter.add("GET", MEDIA_CHANNEL_PATH, drain),
        ),
        { disableLogger: true },
      ).pipe(
        Layer.provideMerge(
          layerBoundedNodeHttpServer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provideMerge(Logger.layer([logger])),
      );

      yield* Effect.gen(function* () {
        const { address } = yield* HttpServer.HttpServer;
        if (address._tag !== "TcpAddress") throw new Error("Expected TCP server address");
        const openThenDrop = (path: string) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${address.port}${path}`, {
                  headers: { "user-agent": "Test Phone" },
                });
                ws.once("open", () => ws.terminate());
                ws.once("close", () => resolve());
                ws.once("error", reject);
              }),
          );
        // Media goes first, so the record that arrives proves it left none.
        yield* openThenDrop(`${MEDIA_CHANNEL_PATH}?ticket=test`);
        yield* openThenDrop("/ws?ticket=secret");
        const record = yield* Queue.take(records);
        // Exact, so the URL and its ticket can't slip in.
        expect(record).toEqual([
          "client.socket.closed",
          {
            heldSeconds: expect.any(Number),
            sentBytes: expect.any(Number),
            receivedBytes: expect.any(Number),
            errorCode: null,
            loopback: true,
            relayed: false,
            userAgent: "Test Phone",
          },
        ]);
        expect(yield* Queue.size(records)).toBe(0);
      }).pipe(Effect.provide(serverLayer));
    }).pipe(Effect.scoped),
  );
});
