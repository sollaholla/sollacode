import {
  AuthAdministrativeScopes,
  AuthSessionId,
  type AuthAccessStreamEvent,
  EnvironmentId,
  type RpcClientId,
  type ServerLifecycleStreamEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { WebPush } from "../../notifications/WebPush.ts";
import { RelayedEnvironments } from "../../relay/RelayedEnvironments.ts";
import * as ServerLifecycleEvents from "../../serverLifecycleEvents.ts";
import { SparkPush } from "../../spark/SparkPush.ts";
import type { WsRpcSessionContext } from "../shared.ts";
import { makeActivityPushAndAuthServerHandlers } from "./activityPushAndAuthHandlers.ts";

function makeTestCtx(): WsRpcSessionContext {
  const sessionId = AuthSessionId.make("session-1");
  return {
    currentSessionId: sessionId,
    currentSession: {
      sessionId,
      subject: "studio-mac",
      method: "bearer-access-token",
      scopes: [...AuthAdministrativeScopes],
    },
    isLocalDesktopSession: false,
    authorizeEffect: (_scope, effect) => effect,
    authorizeStream: (_scope, stream) => stream,
    authorizeDesktopHostEffect: (effect) => effect,
    observeRpcEffect: (_method, effect) => effect,
    observeRpcStream: (_method, stream) => stream,
    observeRpcStreamEffect: (_method, effect) => Stream.unwrap(effect),
    toDispatchCommandError: (_cause, msg) => msg as never,
    randomUUID: Effect.succeed("uuid-1"),
    serverEventId: Effect.succeed("event-1" as never),
    serverCommandId: () => Effect.succeed("cmd-1" as never),
  };
}

describe("activityPushAndAuthHandlers subscribe-before-snapshot guarantees", () => {
  it.effect(
    "captures lifecycle events published during snapshot read in subscribeServerLifecycle",
    () =>
      Effect.gen(function* () {
        const pubsub = yield* PubSub.unbounded<ServerLifecycleStreamEvent>();
        const environment = {
          environmentId: EnvironmentId.make("env-1"),
          label: "Studio Mac",
          platform: { os: "darwin" as const, arch: "arm64" as const },
          serverVersion: "0.1.0",
          capabilities: { repositoryIdentity: true },
        };
        const initialWelcome: ServerLifecycleStreamEvent = {
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: {
            environment,
            cwd: "/Users/me/acme",
            projectName: "Acme",
          },
        };
        const concurrentReady: ServerLifecycleStreamEvent = {
          version: 1,
          sequence: 2,
          type: "ready",
          payload: {
            at: "2026-12-07T00:00:00.000Z",
            environment,
          },
        };

        const depsLayer = Layer.mergeAll(
          Layer.mock(WebPush)({}),
          Layer.mock(SparkPush)({}),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
          Layer.mock(PairingGrantStore.PairingGrantStore)({}),
          Layer.mock(SessionStore.SessionStore)({ cookieName: "t3_session" }),
          Layer.mock(RelayedEnvironments)({}),
          Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
            subscribe: PubSub.subscribe(pubsub),
            // Publish a newer lifecycle event right as snapshot is read.
            snapshot: PubSub.publish(pubsub, concurrentReady).pipe(
              Effect.as({ sequence: 1, events: [initialWelcome] }),
            ),
            stream: Stream.fromPubSub(pubsub),
          }),
        );

        const rpcClientIds = yield* Ref.make(new Set<RpcClientId>());
        const handlers = yield* makeActivityPushAndAuthServerHandlers(makeTestCtx(), {
          rpcClientIds,
        }).pipe(Effect.provide(depsLayer));

        const lifecycleStream = handlers[WS_METHODS.subscribeServerLifecycle](
          {},
          {} as never,
        ) as unknown as Stream.Stream<ServerLifecycleStreamEvent>;
        const emitted = yield* lifecycleStream.pipe(Stream.take(2), Stream.runCollect);
        expect(emitted.map((event) => event.type)).toEqual(["welcome", "ready"]);
      }),
  );

  it.effect(
    "captures pairing and session changes published during snapshot load in subscribeAuthAccess",
    () =>
      Effect.gen(function* () {
        const pairingPubSub =
          yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
        const sessionPubSub = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
        const revokedId = AuthSessionId.make("session-revoked");

        const depsLayer = Layer.mergeAll(
          Layer.mock(WebPush)({}),
          Layer.mock(SparkPush)({}),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.mock(RelayedEnvironments)({}),
          Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
          Layer.mock(PairingGrantStore.PairingGrantStore)({
            subscribeChanges: PubSub.subscribe(pairingPubSub),
            streamChanges: Stream.fromPubSub(pairingPubSub),
          }),
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "t3_session",
            subscribeChanges: PubSub.subscribe(sessionPubSub),
            streamChanges: Stream.fromPubSub(sessionPubSub),
          }),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            listPairingLinks: () => Effect.succeed([]),
            // Emit a session removal while the initial snapshot is being loaded.
            listClientSessions: () =>
              PubSub.publish(sessionPubSub, {
                type: "clientRemoved",
                sessionId: revokedId,
              }).pipe(Effect.as([])),
          }),
        );

        const rpcClientIds = yield* Ref.make(new Set<RpcClientId>());
        const handlers = yield* makeActivityPushAndAuthServerHandlers(makeTestCtx(), {
          rpcClientIds,
        }).pipe(Effect.provide(depsLayer));

        const accessStream = handlers[WS_METHODS.subscribeAuthAccess](
          {},
          {} as never,
        ) as unknown as Stream.Stream<AuthAccessStreamEvent>;
        const emitted = yield* accessStream.pipe(Stream.take(2), Stream.runCollect);
        expect(emitted[0]?.type).toBe("snapshot");
        expect(emitted[1]).toMatchObject({
          type: "clientRemoved",
          payload: { sessionId: revokedId },
        });
      }),
  );
});
