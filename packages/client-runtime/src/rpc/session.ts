import { type ServerConfig, WS_METHODS } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as RpcClient from "effect/unstable/rpc/RpcClient";
import { RpcClientError } from "effect/unstable/rpc";
import * as RpcSerialization from "effect/unstable/rpc/RpcSerialization";
import * as Socket from "effect/unstable/socket/Socket";

import { isLoopbackHost } from "@t3tools/shared/preview";

import { makeWsRpcProtocolClient, type WsRpcProtocolClient } from "./protocol.ts";
import type {
  ConnectionAttemptError,
  ConnectionTransientError,
  PreparedConnection,
} from "../connection/model.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError as ConnectionTransientErrorClass,
} from "../connection/model.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";

export interface RpcSession {
  readonly client: WsRpcProtocolClient;
  readonly initialConfig: Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly ready: Effect.Effect<void, ConnectionAttemptError>;
  readonly probe: Effect.Effect<void, ConnectionAttemptError>;
  readonly closed: Effect.Effect<never, ConnectionTransientError>;
}

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
    ) => Effect.Effect<RpcSession, ConnectionAttemptError, Scope.Scope>;
  }
>()("@t3tools/client-runtime/rpc/session/RpcSessionFactory") {}

type InitialConfigError = Effect.Error<
  ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverGetConfig]>
>;
type ProbeError = Effect.Error<ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverProbe]>>;

function mapSessionRpcError(error: InitialConfigError | ProbeError): ConnectionAttemptError {
  switch (error._tag) {
    case "EnvironmentAuthorizationError":
      return new ConnectionBlockedError({
        reason: "permission",
        detail: error.message,
      });
    case "KeybindingsConfigParseError":
    case "ServerSettingsError":
      return new ConnectionTransientErrorClass({
        reason: "remote-unavailable",
        detail: error.message,
      });
    case "RpcClientError":
      return new ConnectionTransientErrorClass({
        reason: "transport",
        detail: error.message,
      });
  }
}

const REMOTE_PING_MISSES_BEFORE_TIMEOUT = 3;

/** The primary environment on this machine: its socket cannot be half-open. */
export function isLocalPrimarySocket(
  connection: Pick<PreparedConnection, "socketUrl" | "target">,
): boolean {
  if (connection.target._tag !== "PrimaryConnectionTarget") return false;
  try {
    return isLoopbackHost(new URL(connection.socketUrl).hostname);
  } catch {
    return false;
  }
}

export const make = Effect.gen(function* () {
  const webSocketConstructor = yield* Socket.WebSocketConstructor;

  const connect = Effect.fnUntraced(function* (connection: PreparedConnection) {
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": connection.environmentId,
    });

    const connected = yield* Deferred.make<void>();
    const disconnected = yield* Deferred.make<never, ConnectionTransientError>();
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
      onDisconnect: Deferred.isDone(connected).pipe(
        Effect.flatMap((wasConnected) =>
          Deferred.fail(
            disconnected,
            new ConnectionTransientErrorClass({
              reason: "transport",
              detail: wasConnected
                ? `${connection.label} disconnected.`
                : `${connection.label} could not establish a WebSocket connection.`,
            }),
          ),
        ),
        Effect.asVoid,
      ),
      // A local desktop renderer and its bundled server share one machine.
      // macOS can pause the renderer's JS timers for longer than Effect RPC's
      // five-second heartbeat while the machine is in Low Power Mode, even
      // though the WebSocket and server are both healthy. Keep the local
      // protocol alive through that scheduling stall; an actual socket close
      // still runs `onDisconnect`, and the supervisor's foreground probe is
      // the authoritative local liveness check. Everything else keeps the
      // heartbeat timeout because a half-open network socket must be
      // detected — including the primary environment when it is reached over
      // the network (a phone opening the host's Tailscale URL), where a
      // socket that stopped delivering left threads "Catching up" forever.
      // A network socket is dropped only after three heartbeats (15-20 s)
      // with no frame at all. One missed pong dropped phones talking to a
      // host that was busy for a few seconds, and every reconnect made it
      // busier with the work of a fresh connection.
      ...(isLocalPrimarySocket(connection)
        ? { onPingTimeout: Effect.never }
        : { pingMissesBeforeTimeout: REMOTE_PING_MISSES_BEFORE_TIMEOUT }),
    });
    const socketLayer = Socket.layerWebSocket(connection.socketUrl, {
      openTimeout: SOCKET_OPEN_TIMEOUT,
    }).pipe(Layer.provide(Layer.succeed(Socket.WebSocketConstructor, webSocketConstructor)));
    const disconnectedProtocolError = new RpcClientError.RpcClientError({
      reason: new Socket.SocketCloseError({
        code: 1006,
        closeReason: `${connection.label} disconnected.`,
      }),
    });
    const protocolLayer = Layer.effect(
      RpcClient.Protocol,
      Effect.gen(function* () {
        const protocol = yield* RpcClient.makeProtocolSocket({
          retryTransientErrors: false,
          retryPolicy: Schedule.recurs(0),
        });
        // `RpcClient.makeProtocolSocket` invokes `onDisconnect` after the
        // underlying socket closes its write latch and before `currentError`
        // is populated. Guard `send` against `disconnected` so interrupting an
        // in-flight RPC (such as a foreground liveness probe) on disconnect
        // cannot block forever waiting for the closed socket latch to reopen.
        return RpcClient.Protocol.of({
          ...protocol,
          send: (clientId, request, transferables) =>
            Deferred.isDone(disconnected).pipe(
              Effect.flatMap((isClosed) =>
                isClosed
                  ? Effect.fail(disconnectedProtocolError)
                  : protocol
                      .send(clientId, request, transferables)
                      .pipe(
                        Effect.raceFirst(
                          Deferred.await(disconnected).pipe(
                            Effect.mapError(() => disconnectedProtocolError),
                          ),
                        ),
                      ),
              ),
            ),
        });
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          socketLayer,
          RpcSerialization.layerJson,
          Layer.succeed(RpcClient.ConnectionHooks, hooks),
        ),
      ),
    );
    const protocolContext = yield* Layer.build(protocolLayer).pipe(
      Effect.withSpan("environment.websocket.connect"),
    );
    const client = yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocolContext));
    const initialConfig = yield* Effect.cached(
      client[WS_METHODS.serverGetConfig]({}).pipe(
        Effect.mapError(mapSessionRpcError),
        Effect.withSpan("environment.initialSync"),
      ),
    );
    const probe = initialConfig.pipe(
      Effect.flatMap((config) =>
        (config.environment.capabilities.connectionProbe === true
          ? client[WS_METHODS.serverProbe]({})
          : client[WS_METHODS.serverGetConfig]({})
        ).pipe(Effect.mapError(mapSessionRpcError)),
      ),
      Effect.asVoid,
      Effect.raceFirst(Deferred.await(disconnected)),
      Effect.withSpan("clientRuntime.connection.rpcSession.probe"),
    );

    return {
      client,
      initialConfig,
      ready: Deferred.await(connected).pipe(
        Effect.andThen(initialConfig),
        Effect.asVoid,
        Effect.raceFirst(Deferred.await(disconnected)),
      ),
      probe,
      closed: Deferred.await(disconnected),
    } satisfies RpcSession;
  });

  return RpcSessionFactory.of({ connect });
});

export const layer = Layer.effect(RpcSessionFactory, make);
