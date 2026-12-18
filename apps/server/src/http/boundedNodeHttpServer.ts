// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { NodeWS } from "@effect/platform-node/NodeSocket";
import { MEDIA_CHANNEL_PATH } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { LazyArg } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as HttpServer from "effect/unstable/http/HttpServer";
import { ServeError } from "effect/unstable/http/HttpServerError";
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { normalizeSecurityRoutePath } from "../httpSecurity.ts";
import { MEDIA_RELAY_MAX_INBOUND_FRAME_BYTES } from "../media/MediaRelay.ts";
import { parseRelayPath } from "../relay/relayRoute.ts";

/** Maximum single inbound WebSocket message allowed on `/ws` (32 MiB). */
export const WS_RPC_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

export type BoundedNodeHttpServerOptions = NodeNet.ListenOptions & {
  readonly disablePreemptiveShutdown?: boolean | undefined;
  readonly gracefulShutdownTimeout?: Duration.Input | undefined;
  readonly maxPayloadBytes?: number | undefined;
  readonly mediaMaxPayloadBytes?: number | undefined;
};

export function isMediaChannelUpgradeUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const queryIndex = rawUrl.indexOf("?");
  const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  const normalizedPath = normalizeSecurityRoutePath(pathname);
  if (normalizedPath === MEDIA_CHANNEL_PATH) return true;
  const relayed = parseRelayPath(pathname);
  return relayed !== null && normalizeSecurityRoutePath(relayed.path) === MEDIA_CHANNEL_PATH;
}

const makeBoundedWebSocketServer = (
  scope: Scope.Scope,
  maxPayload: number,
): Effect.Effect<Effect.Effect<NodeWS.WebSocketServer>> =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocketServer({ noServer: true, maxPayload })),
    (wss) =>
      Effect.callback<void>((resume) => {
        wss.close(() => resume(Effect.void));
      }),
  ).pipe(Scope.provide(scope), Effect.cached);

/**
 * Node `HttpServer` constructor matching `@effect/platform-node/NodeHttpServer`
 * while enforcing explicit transport-level `ws` `maxPayload` caps (`32 MiB` on
 * `/ws` and `4 MiB` on `/ws/media`) instead of `ws`'s 100 MiB default.
 */
export const makeBoundedNodeHttpServer = Effect.fnUntraced(function* (
  evaluate: LazyArg<NodeHttp.Server>,
  options: BoundedNodeHttpServerOptions,
) {
  const scope = yield* Effect.scope;
  const server = evaluate();

  const shutdown = yield* Effect.callback<void>((resume) => {
    if (!server.listening) {
      return resume(Effect.void);
    }
    server.close((error) => {
      if (error) {
        resume(Effect.die(error));
      } else {
        resume(Effect.void);
      }
    });
  }).pipe(Effect.cached);

  const preemptiveShutdown = options.disablePreemptiveShutdown
    ? Effect.void
    : Effect.timeoutOrElse(shutdown, {
        duration: options.gracefulShutdownTimeout ?? Duration.seconds(20),
        orElse: () => Effect.void,
      });

  yield* Scope.addFinalizer(scope, shutdown);

  yield* Effect.callback<void, ServeError>((resume) => {
    function onError(cause: Error) {
      resume(Effect.fail(new ServeError({ cause })));
    }
    server.on("error", onError);
    server.listen(options, () => {
      server.off("error", onError);
      resume(Effect.void);
    });
  });

  const address = server.address();
  if (address === null) {
    return yield* new ServeError({ cause: new Error("HTTP server failed to bind.") });
  }

  const rpcMaxPayload = options.maxPayloadBytes ?? WS_RPC_MAX_PAYLOAD_BYTES;
  const mediaMaxPayload = options.mediaMaxPayloadBytes ?? MEDIA_RELAY_MAX_INBOUND_FRAME_BYTES;
  const rpcWss = yield* makeBoundedWebSocketServer(scope, rpcMaxPayload);
  const mediaWss = yield* makeBoundedWebSocketServer(scope, mediaMaxPayload);

  return HttpServer.make({
    address:
      typeof address === "string"
        ? {
            _tag: "UnixAddress",
            path: address,
          }
        : {
            _tag: "TcpAddress",
            hostname: address.address === "::" ? "0.0.0.0" : address.address,
            port: address.port,
          },
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off
    serve: Effect.fnUntraced(function* (httpApp, middleware) {
      const serveScope = yield* Effect.scope;
      const requestScope = Scope.forkUnsafe(serveScope, "parallel");
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off
      const handler = yield* NodeHttpServer.makeHandler(httpApp, {
        middleware,
        scope: requestScope,
      });
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off
      const rpcUpgradeHandler = yield* NodeHttpServer.makeUpgradeHandler(rpcWss, httpApp, {
        middleware,
        scope: requestScope,
      });
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off
      const mediaUpgradeHandler = yield* NodeHttpServer.makeUpgradeHandler(mediaWss, httpApp, {
        middleware,
        scope: requestScope,
      });
      const upgradeDispatcher = (
        nodeRequest: NodeHttp.IncomingMessage,
        socket: NodeStream.Duplex,
        head: Buffer,
      ) => {
        if (isMediaChannelUpgradeUrl(nodeRequest.url)) {
          mediaUpgradeHandler(nodeRequest, socket, head);
        } else {
          rpcUpgradeHandler(nodeRequest, socket, head);
        }
      };

      yield* Scope.addFinalizerExit(serveScope, () => {
        server.off("request", handler);
        server.off("upgrade", upgradeDispatcher);
        return preemptiveShutdown;
      });
      server.on("request", handler);
      server.on("upgrade", upgradeDispatcher);
    }),
  });
});

export const layerBoundedNodeHttpServer = (
  evaluate: LazyArg<NodeHttp.Server>,
  options: BoundedNodeHttpServerOptions,
) =>
  Layer.mergeAll(
    Layer.effect(HttpServer.HttpServer, makeBoundedNodeHttpServer(evaluate, options)),
    NodeHttpServer.layerHttpServices,
  );
