import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import {
  AuthAccessStreamError,
  type AuthAccessStreamEvent,
  RpcClientId,
  WS_METHODS,
} from "@t3tools/contracts";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { WebPush } from "../../notifications/WebPush.ts";
import { RelayedEnvironments } from "../../relay/RelayedEnvironments.ts";
import * as ServerLifecycleEvents from "../../serverLifecycleEvents.ts";
import { SparkPush } from "../../spark/SparkPush.ts";
import { toAuthAccessStreamEvent } from "../helpers.ts";
import { type ServerWsHandlers, type WsRpcSessionContext } from "../shared.ts";

type ActivityPushAndAuthServerHandlers = Pick<
  ServerWsHandlers,
  | typeof WS_METHODS.webPushStatus
  | typeof WS_METHODS.webPushSubscribe
  | typeof WS_METHODS.webPushUnsubscribe
  | typeof WS_METHODS.sparkStatus
  | typeof WS_METHODS.sparkDeviceRemove
  | typeof WS_METHODS.webPushTest
  | typeof WS_METHODS.serverReportClientActivity
  | typeof WS_METHODS.serverReportHostPowerState
  | typeof WS_METHODS.serverGetBackgroundPolicy
  | typeof WS_METHODS.subscribeServerLifecycle
  | typeof WS_METHODS.subscribeAuthAccess
  | typeof WS_METHODS.subscribeBackgroundPolicy
  | typeof WS_METHODS.relayedEnvironmentsPublish
  | typeof WS_METHODS.subscribeRelayedEnvironments
>;

export const makeActivityPushAndAuthServerHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly rpcClientIds: Ref.Ref<Set<RpcClientId>>;
  },
) =>
  Effect.gen(function* () {
    const { currentSessionId, observeRpcEffect, observeRpcStream } = ctx;
    const { rpcClientIds } = deps;
    const webPush = yield* WebPush;
    const sparkPush = yield* SparkPush;
    const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
    const sessions = yield* SessionStore.SessionStore;
    const relayedEnvironments = yield* RelayedEnvironments;

    const loadAuthAccessSnapshot = () =>
      Effect.all({
        pairingLinks: serverAuth.listPairingLinks(),
        clientSessions: serverAuth.listClientSessions(currentSessionId),
      }).pipe(
        Effect.mapError(
          (error) =>
            new AuthAccessStreamError({
              message: error.message,
            }),
        ),
      );

    const handlers: ActivityPushAndAuthServerHandlers = {
      [WS_METHODS.webPushStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.webPushStatus,
          webPush.status(currentSessionId, input.endpoint),
        ),
      [WS_METHODS.webPushSubscribe]: (input) =>
        observeRpcEffect(WS_METHODS.webPushSubscribe, webPush.subscribe(currentSessionId, input)),
      [WS_METHODS.webPushUnsubscribe]: (input) =>
        observeRpcEffect(
          WS_METHODS.webPushUnsubscribe,
          webPush.unsubscribe(currentSessionId, input.endpoint),
        ),
      [WS_METHODS.sparkStatus]: (_input) =>
        observeRpcEffect(WS_METHODS.sparkStatus, sparkPush.status),
      // Removing a phone also signs it out, so it can't keep reading chats.
      [WS_METHODS.sparkDeviceRemove]: (input) =>
        observeRpcEffect(
          WS_METHODS.sparkDeviceRemove,
          sparkPush.removeDevice(input.id).pipe(
            Effect.tap((sessionId) =>
              sessionId === null
                ? Effect.void
                : serverAuth.revokeSession(sessionId).pipe(Effect.ignoreCause({ log: true })),
            ),
            Effect.andThen(sparkPush.status),
          ),
        ),
      [WS_METHODS.webPushTest]: (input) =>
        observeRpcEffect(WS_METHODS.webPushTest, webPush.test(currentSessionId, input.endpoint)),
      [WS_METHODS.serverReportClientActivity]: (input, metadata) =>
        Ref.update(rpcClientIds, (clientIds) => {
          const next = new Set(clientIds);
          next.add(RpcClientId.make(metadata.client.id));
          return next;
        }).pipe(
          Effect.andThen(
            observeRpcEffect(
              WS_METHODS.serverReportClientActivity,
              backgroundPolicy.reportClientActivity(
                currentSessionId,
                RpcClientId.make(metadata.client.id),
                input,
              ),
              { "rpc.aggregate": "server" },
            ),
          ),
        ),
      [WS_METHODS.serverReportHostPowerState]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReportHostPowerState,
          backgroundPolicy.reportHostPowerState(input),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverGetBackgroundPolicy]: (_input) =>
        observeRpcEffect(WS_METHODS.serverGetBackgroundPolicy, backgroundPolicy.snapshot, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.subscribeServerLifecycle]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeServerLifecycle,
          Stream.unwrap(
            Effect.gen(function* () {
              // Subscribe before reading the snapshot so lifecycle events
              // published between snapshot read and stream pull are never lost.
              const subscription = yield* lifecycleEvents.subscribe;
              const snapshot = yield* lifecycleEvents.snapshot;
              const snapshotEvents = Array.from(snapshot.events).toSorted(
                (left, right) => left.sequence - right.sequence,
              );
              const liveEvents = Stream.fromSubscription(subscription).pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              );
              return Stream.concat(Stream.fromIterable(snapshotEvents), liveEvents);
            }),
          ),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.subscribeAuthAccess]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeAuthAccess,
          Stream.unwrap(
            Effect.gen(function* () {
              // Acquire both PubSub subscriptions before loading the SQLite
              // snapshot so revocations or new pairing links cannot slip
              // through the gap before the live stream starts.
              const pairingChanges = yield* bootstrapCredentials.subscribeChanges;
              const sessionChanges = yield* sessions.subscribeChanges;
              const initialSnapshot = yield* loadAuthAccessSnapshot();
              const revisionRef = yield* Ref.make(1);
              const accessChanges: Stream.Stream<
                PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange
              > = Stream.merge(
                Stream.fromSubscription(pairingChanges),
                Stream.fromSubscription(sessionChanges),
              );

              const liveEvents: Stream.Stream<AuthAccessStreamEvent> = accessChanges.pipe(
                Stream.mapEffect((change) =>
                  Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
                    Effect.map((revision) =>
                      toAuthAccessStreamEvent(change, revision, currentSessionId),
                    ),
                  ),
                ),
              );

              return Stream.concat(
                Stream.make({
                  version: 1 as const,
                  revision: 1,
                  type: "snapshot" as const,
                  payload: initialSnapshot,
                }),
                liveEvents,
              );
            }),
          ),
          { "rpc.aggregate": "auth" },
        ),
      [WS_METHODS.subscribeBackgroundPolicy]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeBackgroundPolicy,
          Stream.unwrap(
            Effect.map(backgroundPolicy.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.relayedEnvironmentsPublish]: (input) =>
        observeRpcEffect(
          WS_METHODS.relayedEnvironmentsPublish,
          relayedEnvironments.publish(input.environments),
          { "rpc.aggregate": "relay" },
        ),
      [WS_METHODS.subscribeRelayedEnvironments]: (_input) =>
        observeRpcStream(WS_METHODS.subscribeRelayedEnvironments, relayedEnvironments.list, {
          "rpc.aggregate": "relay",
        }),
    };
    return handlers;
  });
