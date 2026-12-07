import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as SessionStore from "../auth/SessionStore.ts";
import * as MediaRelay from "../media/MediaRelay.ts";
import { makeControllerOperations } from "./broker/controllerOperations.ts";
import { makeHostConnectionOperations } from "./broker/hostConnection.ts";
import { makeHostMediaOperations } from "./broker/hostMedia.ts";
import { makeSessionLifecycle } from "./broker/lifecycle.ts";
import {
  remoteControlMediaTopic,
  type RemoteControlBrokerRuntime,
  type RemoteControlBrokerService,
  type RemoteControlBrokerState,
  type RemoteControlRequesterContext,
} from "./broker/types.ts";

export { remoteControlMediaTopic, type RemoteControlRequesterContext };

export class RemoteControlBroker extends Context.Service<
  RemoteControlBroker,
  RemoteControlBrokerService
>()("t3/remoteControl/RemoteControlBroker") {}

export const make = Effect.gen(function* RemoteControlBrokerMake() {
  const crypto = yield* Crypto.Crypto;
  const mediaRelay = yield* MediaRelay.MediaRelay;
  const state = yield* SynchronizedRef.make<RemoteControlBrokerState>({
    host: null,
    sessions: new Map(),
  });

  /**
   * Last pointer-lock state broadcast per session.
   *
   * The host stamps its current state on every frame it publishes, which is
   * tens of times a second. Only the transitions are interesting to the
   * controller, so this collapses that stream into edges — otherwise the
   * changes PubSub would carry a redundant event per frame and evict real
   * session updates out of its bounded buffer.
   */
  const pointerLockBySession = yield* Ref.make(new Map<string, boolean>());

  /**
   * Last host-status signature broadcast per session, for the same reason: the
   * host re-reports on every failed input, and only the edges are interesting.
   */
  const hostStatusBySession = yield* Ref.make(new Map<string, string>());

  /** Last cursor shape broadcast per session — same edge collapsing again. */
  const cursorShapeBySession = yield* Ref.make(new Map<string, string>());

  /**
   * Watchers per session that take the picture from the watch stream itself
   * (MediaRecorder chunks or JPEG frames) rather than the media channel. The
   * host runs its legacy encoder only while this is above zero, so a session
   * watched over the media channel never pays for a second encode.
   */
  const legacyWatchersBySession = yield* Ref.make(new Map<string, number>());

  const runtime: RemoteControlBrokerRuntime = {
    crypto,
    mediaRelay,
    state,
    pointerLockBySession,
    hostStatusBySession,
    cursorShapeBySession,
    legacyWatchersBySession,
  };

  const lifecycle = makeSessionLifecycle(runtime);
  const hostConnection = makeHostConnectionOperations(runtime, lifecycle);
  const hostMedia = makeHostMediaOperations(runtime, lifecycle);
  const controller = makeControllerOperations(runtime, lifecycle);

  const sessionsOption = yield* Effect.serviceOption(SessionStore.SessionStore);
  if (Option.isSome(sessionsOption)) {
    yield* Effect.forkScoped(
      sessionsOption.value.streamChanges.pipe(
        Stream.runForEach((change) =>
          change.type === "clientRemoved"
            ? lifecycle.revokeAuthSession(change.sessionId)
            : Effect.void,
        ),
      ),
      { startImmediately: true },
    );
  }

  return RemoteControlBroker.of({
    connectHost: hostConnection.connectHost,
    requestAccess: controller.requestAccess,
    respondToRequest: hostConnection.respondToRequest,
    publishFrame: hostMedia.publishFrame,
    publishVideoChunk: hostMedia.publishVideoChunk,
    endByHost: hostConnection.endByHost,
    reportHostStatus: hostMedia.reportHostStatus,
    acknowledgeInput: hostMedia.acknowledgeInput,
    watch: controller.watch,
    sendInput: controller.sendInput,
    cancel: controller.cancel,
    issueMediaTicket: controller.issueMediaTicket,
    issueHostMediaTicket: hostMedia.issueHostMediaTicket,
    reportPointer: hostMedia.reportPointer,
  });
}).pipe(Effect.withSpan("RemoteControlBroker.make"));

export const layer = Layer.effect(RemoteControlBroker, make);
