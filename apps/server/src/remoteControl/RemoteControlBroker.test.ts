import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  RemoteControlCapabilityDeniedError,
  RemoteControlNoHostError,
  RemoteControlSessionAccessDeniedError,
  RemoteControlSessionNotFoundError,
  type RemoteControlHost,
  type RemoteControlHostStreamEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as TestClock from "effect/testing/TestClock";
import * as Socket from "effect/unstable/socket/Socket";

import * as SessionStore from "../auth/SessionStore.ts";
import * as MediaRelay from "../media/MediaRelay.ts";
import * as RemoteControlBroker from "./RemoteControlBroker.ts";
import { makeSessionLifecycle } from "./broker/lifecycle.ts";
import type { RemoteControlBrokerState } from "./broker/types.ts";
import { RemoteControlSessionId } from "@t3tools/contracts";

const TestServices = Layer.provideMerge(MediaRelay.layer, NodeServices.layer);
const makeBroker = RemoteControlBroker.make.pipe(Effect.provide(TestServices));
const makeBrokerWithRelay = Effect.gen(function* () {
  const relay = yield* MediaRelay.MediaRelay;
  const broker = yield* RemoteControlBroker.make;
  return { broker, relay };
}).pipe(Effect.provide(TestServices));

const hostSessionId = AuthSessionId.make("host-session");
const controllerSessionId = AuthSessionId.make("controller-session");
const foreignSessionId = AuthSessionId.make("foreign-session");

const host: RemoteControlHost = {
  clientId: "host-client",
  environmentId: EnvironmentId.make("environment-1"),
  platform: "windows",
  capabilities: ["screen", "keyboard"],
};
const interactiveHost: RemoteControlHost = {
  ...host,
  capabilities: ["screen", "pointer", "keyboard"],
};

const requester: RemoteControlBroker.RemoteControlRequesterContext = {
  sessionId: controllerSessionId,
  subject: "controller@example.com",
  client: {
    label: "Studio MacBook",
    deviceType: "desktop",
    os: "macOS",
  },
};

it.effect("requires a connected host before creating an access request", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const error = yield* broker
      .requestAccess(
        {
          clientId: "controller-client",
          requestedCapabilities: ["screen"],
        },
        requester,
      )
      .pipe(Effect.flip);

    expect(error).toBeInstanceOf(RemoteControlNoHostError);
  }),
);

it.effect("routes approval through the host and grants only supported capabilities", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(host, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const waiting = yield* broker.requestAccess(
        {
          clientId: "controller-client",
          requestedCapabilities: ["screen", "pointer", "keyboard", "screen"],
        },
        requester,
      );
      yield* Effect.yieldNow;

      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find((event) => event.type === "access-requested");
      expect(connected?.type).toBe("connected");
      expect(requested?.type).toBe("access-requested");
      if (connected?.type !== "connected" || requested?.type !== "access-requested") {
        return;
      }

      const approved = yield* broker.respondToRequest(
        {
          clientId: host.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "approve",
          grantedCapabilities: ["screen", "pointer"],
        },
        hostSessionId,
      );

      expect(waiting.status).toBe("waiting-for-host-approval");
      expect(waiting.requester.deviceId).toBe(controllerSessionId);
      expect(waiting.requestedCapabilities).toEqual(["screen", "pointer", "keyboard"]);
      expect(approved.status).toBe("approved");
      expect(approved.grantedCapabilities).toEqual(["screen"]);

      const watched = yield* broker
        .watch({ sessionId: approved.sessionId }, controllerSessionId)
        .pipe(Effect.flatMap(Stream.runHead));
      expect(watched._tag).toBe("Some");
      if (watched._tag === "Some" && watched.value.type === "session-updated") {
        expect(watched.value.session.status).toBe("approved");
      }
    }),
  ),
);

it.effect("enforces controller ownership and notifies the host when a session is cancelled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(host, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const session = yield* broker.requestAccess(
        {
          clientId: "controller-client",
          requestedCapabilities: ["screen"],
        },
        requester,
      );
      yield* Effect.yieldNow;

      const denied = yield* broker
        .cancel({ sessionId: session.sessionId }, foreignSessionId)
        .pipe(Effect.flip);
      expect(denied).toBeInstanceOf(RemoteControlSessionAccessDeniedError);

      const cancelled = yield* broker.cancel({ sessionId: session.sessionId }, controllerSessionId);
      yield* Effect.yieldNow;

      expect(cancelled.status).toBe("cancelled");
      expect(
        hostEvents.some(
          (event) =>
            event.type === "session-ended" &&
            event.session.sessionId === session.sessionId &&
            event.session.status === "cancelled",
        ),
      ).toBe(true);
    }),
  ),
);

it.effect(
  "forwards ordered pointer and keyboard input only after explicit capability approval",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const hostEvents: RemoteControlHostStreamEvent[] = [];
        const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
        yield* Stream.runForEach(hostStream, (event) =>
          Effect.sync(() => {
            hostEvents.push(event);
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const waiting = yield* broker.requestAccess(
          {
            clientId: "controller-client",
            requestedCapabilities: ["screen", "pointer", "keyboard"],
          },
          requester,
        );
        yield* Effect.yieldNow;
        const connected = hostEvents.find((event) => event.type === "connected");
        const requested = hostEvents.find((event) => event.type === "access-requested");
        if (connected?.type !== "connected" || requested?.type !== "access-requested") return;

        const approved = yield* broker.respondToRequest(
          {
            clientId: interactiveHost.clientId,
            connectionId: connected.connectionId,
            requestId: requested.requestId,
            decision: "approve",
            grantedCapabilities: ["screen", "pointer", "keyboard"],
          },
          hostSessionId,
        );
        expect(approved.grantedCapabilities).toEqual(["screen", "pointer", "keyboard"]);

        yield* broker.sendInput(
          {
            sessionId: waiting.sessionId,
            sequence: 0,
            input: { type: "pointer", action: "move", x: 0.25, y: 0.75, button: "left" },
          },
          controllerSessionId,
        );
        // Replayed/out-of-order input is ignored rather than applied twice.
        yield* broker.sendInput(
          {
            sessionId: waiting.sessionId,
            sequence: 0,
            input: { type: "pointer", action: "move", x: 1, y: 1, button: "left" },
          },
          controllerSessionId,
        );
        yield* broker.sendInput(
          {
            sessionId: waiting.sessionId,
            sequence: 1,
            input: { type: "key", action: "down", code: "KeyA", key: "a", repeat: false },
          },
          controllerSessionId,
        );
        yield* Effect.yieldNow;

        const inputEvents = hostEvents.filter((event) => event.type === "input");
        expect(inputEvents).toHaveLength(2);
        expect(inputEvents.map((event) => event.sequence)).toEqual([0, 1]);
      }),
    ),
);

it.effect("rejects controller input that the host approved as view-only", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const waiting = yield* broker.requestAccess(
        {
          clientId: "controller-client",
          requestedCapabilities: ["screen", "pointer"],
        },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find((event) => event.type === "access-requested");
      if (connected?.type !== "connected" || requested?.type !== "access-requested") return;
      yield* broker.respondToRequest(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "approve",
          grantedCapabilities: ["screen"],
        },
        hostSessionId,
      );

      const denied = yield* broker
        .sendInput(
          {
            sessionId: waiting.sessionId,
            sequence: 0,
            input: { type: "pointer", action: "down", x: 0.5, y: 0.5, button: "left" },
          },
          controllerSessionId,
        )
        .pipe(Effect.flip);
      expect(denied).toBeInstanceOf(RemoteControlCapabilityDeniedError);

      // Switching monitors is a screen concern, so this same view-only grant
      // must allow it without conferring any pointer rights.
      yield* broker.sendInput(
        {
          sessionId: waiting.sessionId,
          sequence: 1,
          input: { type: "select-display", displayId: "display-2" },
        },
        controllerSessionId,
      );
      yield* Effect.yieldNow;
      const forwarded = hostEvents.filter((event) => event.type === "input");
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]).toMatchObject({
        input: { type: "select-display", displayId: "display-2" },
      });
    }),
  ),
);

it.effect("reports host input failures to the controlling client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const waiting = yield* broker.requestAccess(
        {
          clientId: "controller-client",
          requestedCapabilities: ["screen", "pointer", "keyboard"],
        },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find((event) => event.type === "access-requested");
      if (connected?.type !== "connected" || requested?.type !== "access-requested") return;

      yield* broker.respondToRequest(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "approve",
          grantedCapabilities: ["screen", "pointer", "keyboard"],
        },
        hostSessionId,
      );

      const failed = yield* broker.endByHost(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          sessionId: waiting.sessionId,
          failureReason: "Windows rejected remote pointer input.",
        },
        hostSessionId,
      );

      expect(failed.status).toBe("failed");
      expect(failed.failureReason).toBe("Windows rejected remote pointer input.");
    }),
  ),
);

it.effect("streams video chunks in order and replays the init segment to late watchers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const waiting = yield* broker.requestAccess(
        { clientId: "controller-client", requestedCapabilities: ["screen"] },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find((event) => event.type === "access-requested");
      if (connected?.type !== "connected" || requested?.type !== "access-requested") return;
      yield* broker.respondToRequest(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "approve",
          grantedCapabilities: ["screen"],
        },
        hostSessionId,
      );

      const chunk = (sequence: number, isInit: boolean, data: string) => ({
        clientId: interactiveHost.clientId,
        connectionId: connected.connectionId,
        chunk: {
          sessionId: waiting.sessionId,
          sequence,
          capturedAt: "2026-01-01T00:00:00.000Z",
          mimeType: "video/webm;codecs=vp8",
          isInit,
          data,
        },
      });

      // Publish the header before anyone is watching.
      yield* broker.publishVideoChunk(chunk(0, true, "aW5pdA=="), hostSessionId);

      const events: string[] = [];
      const stream = yield* broker.watch({ sessionId: waiting.sessionId }, controllerSessionId);
      yield* Stream.runForEach(stream, (event) =>
        Effect.sync(() => {
          if (event.type === "video-chunk") events.push(event.chunk.data);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      // A controller joining now cannot decode anything without the header, so
      // the broker must replay it before any media chunk.
      expect(events).toEqual(["aW5pdA=="]);

      // Back-to-back chunks must all survive: unlike JPEG frames there is no
      // time-based drop, because a missing chunk corrupts everything after it.
      yield* broker.publishVideoChunk(chunk(1, false, "b25l"), hostSessionId);
      yield* broker.publishVideoChunk(chunk(2, false, "dHdv"), hostSessionId);
      yield* Effect.yieldNow;
      expect(events).toEqual(["aW5pdA==", "b25l", "dHdv"]);

      // Out-of-order or replayed sequences are still rejected.
      yield* broker.publishVideoChunk(chunk(1, false, "c3RhbGU="), hostSessionId);
      yield* Effect.yieldNow;
      expect(events).toEqual(["aW5pdA==", "b25l", "dHdv"]);

      // Attaching a watcher to an already-encoding session asks the host to
      // cut a fresh container: a WebM stream cannot be decoded from the
      // middle, and the bytes between the retained header and "now" are gone.
      const restart = hostEvents.find((event) => event.type === "video-restart-requested");
      expect(restart).toMatchObject({
        type: "video-restart-requested",
        connectionId: connected.connectionId,
        sessionId: waiting.sessionId,
      });
    }),
  ),
);

it.effect("does not commit a video sequence until bounded delivery succeeds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const waiting = yield* broker.requestAccess(
        { clientId: "controller-client", requestedCapabilities: ["screen"] },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find((event) => event.type === "access-requested");
      if (connected?.type !== "connected" || requested?.type !== "access-requested") return;
      yield* broker.respondToRequest(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "approve",
          grantedCapabilities: ["screen"],
        },
        hostSessionId,
      );

      const releaseConsumer = yield* Deferred.make<void>();
      const receivedSequences: number[] = [];
      const receivedFinal = yield* Deferred.make<void>();
      const stream = yield* broker.watch({ sessionId: waiting.sessionId }, controllerSessionId);
      yield* Stream.runForEach(stream, (event) =>
        event.type === "session-updated"
          ? Deferred.await(releaseConsumer)
          : event.type === "video-chunk"
            ? Effect.sync(() => {
                receivedSequences.push(event.chunk.sequence);
              }).pipe(
                Effect.andThen(
                  event.chunk.sequence === 8
                    ? Deferred.succeed(receivedFinal, undefined)
                    : Effect.void,
                ),
              )
            : Effect.void,
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const chunk = (sequence: number) => ({
        clientId: interactiveHost.clientId,
        connectionId: connected.connectionId,
        chunk: {
          sessionId: waiting.sessionId,
          sequence,
          capturedAt: "2026-01-01T00:00:00.000Z",
          mimeType: "video/webm;codecs=vp8",
          isInit: sequence === 0,
          data: `Y2h1bmst${sequence}`,
        },
      });

      // The controller subscription exists but its consumer is deliberately
      // stalled, so eight chunks fill the broker's bounded media queue.
      for (let sequence = 0; sequence < 8; sequence += 1) {
        yield* broker.publishVideoChunk(chunk(sequence), hostSessionId);
      }

      // The next delivery must wait without claiming its sequence. Interrupting
      // it simulates a disconnected host request while backpressure is active.
      const blocked = yield* broker
        .publishVideoChunk(chunk(8), hostSessionId)
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(blocked.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(blocked);

      // Once the controller catches up, retrying the exact same sequence must
      // succeed. Committing before the bounded publish would drop it as stale.
      yield* Deferred.succeed(releaseConsumer, undefined);
      yield* Effect.yieldNow;
      yield* broker.publishVideoChunk(chunk(8), hostSessionId);
      yield* Deferred.await(receivedFinal);
      expect(receivedSequences).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    }),
  ),
);

it.effect("prunes expired terminal sessions and their retained media state", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(host, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const session = yield* broker.requestAccess(
        { clientId: "controller-client", requestedCapabilities: ["screen"] },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find(
        (event) =>
          event.type === "access-requested" && event.session.sessionId === session.sessionId,
      );
      if (connected?.type !== "connected" || requested?.type !== "access-requested") return;

      yield* broker.respondToRequest(
        {
          clientId: host.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "decline",
        },
        hostSessionId,
      );
      yield* TestClock.adjust("10 minutes");

      // Any later lifecycle operation performs the bounded retention sweep.
      yield* broker.requestAccess(
        { clientId: "second-controller", requestedCapabilities: ["screen"] },
        requester,
      );
      const error = yield* broker
        .watch({ sessionId: session.sessionId }, controllerSessionId)
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(RemoteControlSessionNotFoundError);
    }),
  ),
);

it.effect("reports pointer-lock transitions to the controller without repeating them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const waiting = yield* broker.requestAccess(
        { clientId: "controller-client", requestedCapabilities: ["screen"] },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find((event) => event.type === "access-requested");
      if (connected?.type !== "connected" || requested?.type !== "access-requested") return;
      yield* broker.respondToRequest(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "approve",
          grantedCapabilities: ["screen"],
        },
        hostSessionId,
      );

      const locks: boolean[] = [];
      const stream = yield* broker.watch({ sessionId: waiting.sessionId }, controllerSessionId);
      yield* Stream.runForEach(stream, (event) =>
        Effect.sync(() => {
          if (event.type === "pointer-lock-changed") locks.push(event.locked);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const chunkAt = (sequence: number, pointerLocked?: boolean) => ({
        clientId: interactiveHost.clientId,
        connectionId: connected.connectionId,
        ...(pointerLocked === undefined ? {} : { pointerLocked }),
        chunk: {
          sessionId: waiting.sessionId,
          sequence,
          capturedAt: "2026-01-01T00:00:00.000Z",
          mimeType: "video/webm;codecs=vp8",
          isInit: sequence === 0,
          data: "aW5pdA==",
        },
      });

      // A host that never reports says nothing about lock state; treating that
      // as "unlocked" would fight an older host.
      yield* broker.publishVideoChunk(chunkAt(0), hostSessionId);
      yield* Effect.yieldNow;
      expect(locks).toEqual([]);

      // The transition is what the controller needs.
      yield* broker.publishVideoChunk(chunkAt(1, true), hostSessionId);
      yield* Effect.yieldNow;
      expect(locks).toEqual([true]);

      // The host stamps every chunk, tens per second. Only edges may escape, or
      // the bounded changes buffer would evict real session updates.
      yield* broker.publishVideoChunk(chunkAt(2, true), hostSessionId);
      yield* broker.publishVideoChunk(chunkAt(3, true), hostSessionId);
      yield* Effect.yieldNow;
      expect(locks).toEqual([true]);

      yield* broker.publishVideoChunk(chunkAt(4, false), hostSessionId);
      yield* Effect.yieldNow;
      expect(locks).toEqual([true, false]);
    }),
  ),
);

/**
 * The watch stream concatenates a preamble ahead of three merged
 * subscriptions, so a freshly published change takes more than one scheduler
 * turn to surface. Yielding a few times is what makes the assertion about
 * delivery rather than about timing.
 */
const drainWatch = Effect.gen(function* () {
  for (let turn = 0; turn < 4; turn += 1) yield* Effect.yieldNow;
});

it.effect("relays a transient host condition without ending the session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // The UAC case: while a Windows security prompt is up the host cannot
      // capture or inject anything, and it used to report that by ending the
      // stream. It must now be a notice the controller can render over a live,
      // still-approved session.
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const waiting = yield* broker.requestAccess(
        {
          clientId: "controller-client",
          requestedCapabilities: ["screen", "pointer", "keyboard"],
        },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      const requested = hostEvents.find((event) => event.type === "access-requested");
      if (connected?.type !== "connected" || requested?.type !== "access-requested") return;

      yield* broker.respondToRequest(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          requestId: requested.requestId,
          decision: "approve",
          grantedCapabilities: ["screen", "pointer", "keyboard"],
        },
        hostSessionId,
      );

      const watched: Array<{ readonly type: string }> = [];
      const watchStream = yield* broker.watch(
        { sessionId: waiting.sessionId },
        controllerSessionId,
      );
      yield* Stream.runForEach(watchStream, (event) =>
        Effect.sync(() => {
          watched.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const report = (state: "ok" | "interrupted", reason?: "secure-desktop") =>
        broker.reportHostStatus(
          {
            clientId: interactiveHost.clientId,
            connectionId: connected.connectionId,
            sessionId: waiting.sessionId,
            status: { state, ...(reason ? { reason } : {}) },
          },
          hostSessionId,
        );

      yield* report("interrupted", "secure-desktop");
      // A held prompt makes the host re-report on every dropped event; only the
      // edges may reach the controller or the change feed fills with duplicates.
      yield* report("interrupted", "secure-desktop");
      yield* report("interrupted", "secure-desktop");
      yield* drainWatch;

      const interrupted = watched.filter((event) => event.type === "host-status");
      expect(interrupted).toHaveLength(1);
      expect(interrupted[0]).toMatchObject({
        status: { state: "interrupted", reason: "secure-desktop" },
      });

      yield* report("ok");
      yield* drainWatch;
      const statuses = watched.filter((event) => event.type === "host-status");
      expect(statuses).toHaveLength(2);
      expect(statuses[1]).toMatchObject({ status: { state: "ok" } });

      // The session itself was never touched.
      const sessionUpdates = watched.filter((event) => event.type === "session-updated");
      for (const update of sessionUpdates) {
        expect(update).toMatchObject({ session: { status: "approved" } });
      }
    }),
  ),
);

it.effect("refuses a host status report from a session that does not own the host", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const waiting = yield* broker.requestAccess(
        {
          clientId: "controller-client",
          requestedCapabilities: ["screen"],
        },
        requester,
      );
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      if (connected?.type !== "connected") return;

      const error = yield* broker
        .reportHostStatus(
          {
            clientId: interactiveHost.clientId,
            connectionId: connected.connectionId,
            sessionId: waiting.sessionId,
            status: { state: "interrupted", reason: "secure-desktop" },
          },
          foreignSessionId,
        )
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(RemoteControlSessionAccessDeniedError);
    }),
  ),
);

it.effect("ignores a status report for a session it no longer knows about", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // A report racing session teardown is normal. Failing it would turn a
      // best-effort notice into an error the host has to handle mid-shutdown.
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const connected = hostEvents.find((event) => event.type === "connected");
      if (connected?.type !== "connected") return;

      yield* broker.reportHostStatus(
        {
          clientId: interactiveHost.clientId,
          connectionId: connected.connectionId,
          sessionId: "session-that-never-existed",
          status: { state: "interrupted", reason: "secure-desktop" },
        },
        hostSessionId,
      );
    }),
  ),
);

/**
 * The lockout: a controller that vanishes without ending its session used to
 * leave the request alive forever, and with it the host's approval dialog -
 * which had no close button. Nothing retired it, because a waiting session is
 * not terminal and only terminal sessions were pruned. The owner was locked out
 * of their own app by a device that was no longer there.
 *
 * Asserts on the HOST stream specifically: that is where the stuck dialog
 * lives, and an expiry that told only the controller would leave it up.
 */
it.effect("tells the host when a request expires so its dialog can never stick", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const hostEvents: RemoteControlHostStreamEvent[] = [];
      const hostStream = yield* broker.connectHost(host, hostSessionId);
      yield* Stream.runForEach(hostStream, (event) =>
        Effect.sync(() => {
          hostEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const waiting = yield* broker.requestAccess(
        { clientId: "controller-client", requestedCapabilities: ["screen"] },
        requester,
      );
      expect(waiting.status).toBe("waiting-for-host-approval");
      yield* Effect.yieldNow;
      expect(hostEvents.some((event) => event.type === "session-ended")).toBe(false);

      // Nobody answers; the asking device is gone. Any later broker call runs
      // the sweep, so drive one rather than relying on a background timer.
      yield* TestClock.adjust("6 minutes");
      // A second request from any device sweeps the abandoned one: two live
      // prompts for the same machine is the state to avoid.
      yield* broker
        .requestAccess(
          { clientId: "controller-client", requestedCapabilities: ["screen"] },
          requester,
        )
        .pipe(Effect.orElseSucceed(() => waiting));
      yield* Effect.yieldNow;

      const ended = hostEvents.find((event) => event.type === "session-ended");
      expect(ended?.type, "the host must be told the request is over").toBe("session-ended");
      if (ended?.type === "session-ended") {
        expect(ended.session.status).toBe("cancelled");
      }
    }),
  ),
);

it.effect(
  "relays native input receipts only from the owning host, after delivery, once per requested click",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const connected =
          yield* Deferred.make<Extract<RemoteControlHostStreamEvent, { type: "connected" }>>();
        const requested =
          yield* Deferred.make<
            Extract<RemoteControlHostStreamEvent, { type: "access-requested" }>
          >();
        const delivered =
          yield* Deferred.make<Extract<RemoteControlHostStreamEvent, { type: "input" }>>();
        const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
        yield* Stream.runForEach(hostStream, (event) => {
          if (event.type === "connected") return Deferred.succeed(connected, event);
          if (event.type === "access-requested") return Deferred.succeed(requested, event);
          if (event.type === "input") return Deferred.succeed(delivered, event);
          return Effect.void;
        }).pipe(Effect.forkScoped);
        const connection = yield* Deferred.await(connected);
        const waiting = yield* broker.requestAccess(
          { clientId: "controller", requestedCapabilities: ["screen", "pointer"] },
          requester,
        );
        const request = yield* Deferred.await(requested);
        yield* broker.respondToRequest(
          {
            clientId: interactiveHost.clientId,
            connectionId: connection.connectionId,
            requestId: request.requestId,
            decision: "approve",
            grantedCapabilities: ["screen", "pointer"],
          },
          hostSessionId,
        );
        const subscribed = yield* Deferred.make<void>();
        const receivedFirst = yield* Deferred.make<void>();
        const receivedSecond = yield* Deferred.make<void>();
        const receipts: { sequence: number; applied: boolean }[] = [];
        const stream = yield* broker.watch({ sessionId: waiting.sessionId }, controllerSessionId);
        yield* Stream.runForEach(stream, (event) => {
          if (event.type === "session-updated") return Deferred.succeed(subscribed, undefined);
          if (event.type !== "input-acknowledged") return Effect.void;
          receipts.push({ sequence: event.sequence, applied: event.applied });
          return Deferred.succeed(event.sequence === 0 ? receivedFirst : receivedSecond, undefined);
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);
        const receipt = {
          clientId: interactiveHost.clientId,
          connectionId: connection.connectionId,
          sessionId: waiting.sessionId,
          sequence: 0,
          applied: false,
        };
        yield* broker.sendInput(
          {
            sessionId: waiting.sessionId,
            sequence: 0,
            acknowledge: true,
            input: { type: "pointer", action: "down", x: 0.25, y: 0.5, button: "left" },
          },
          controllerSessionId,
        );
        expect((yield* Deferred.await(delivered)).acknowledge).toBe(true);
        expect(receipts).toEqual([]);
        const denied = yield* broker.acknowledgeInput(receipt, foreignSessionId).pipe(Effect.flip);
        expect(denied).toBeInstanceOf(RemoteControlSessionAccessDeniedError);
        yield* broker.acknowledgeInput({ ...receipt, sequence: 99 }, hostSessionId);
        expect(receipts).toEqual([]);
        yield* broker.acknowledgeInput(receipt, hostSessionId);
        yield* Deferred.await(receivedFirst);
        yield* broker.acknowledgeInput({ ...receipt, applied: true }, hostSessionId);
        yield* broker.sendInput(
          {
            sessionId: waiting.sessionId,
            sequence: 1,
            acknowledge: true,
            input: { type: "pointer", action: "down", x: 0.75, y: 0.5, button: "left" },
          },
          controllerSessionId,
        );
        yield* broker.acknowledgeInput({ ...receipt, sequence: 1, applied: true }, hostSessionId);
        yield* Deferred.await(receivedSecond);
        expect(receipts).toEqual([
          { sequence: 0, applied: false },
          { sequence: 1, applied: true },
        ]);
      }),
    ),
);

/** Lets forked stream consumers and queue hand-offs run to quiescence. */
const settle = Effect.repeat(Effect.yieldNow, { times: 8 });

/**
 * Connects the interactive host, files a request, and approves it, returning
 * what the media-channel tests need. Host events are collected as they come.
 */
const approvedSession = Effect.fn("test.approvedSession")(function* (
  broker: RemoteControlBroker.RemoteControlBroker["Service"],
  grantedCapabilities: ReadonlyArray<"screen" | "pointer" | "keyboard"> = ["screen"],
) {
  const hostEvents: RemoteControlHostStreamEvent[] = [];
  const hostStream = yield* broker.connectHost(interactiveHost, hostSessionId);
  yield* Stream.runForEach(hostStream, (event) =>
    Effect.sync(() => {
      hostEvents.push(event);
    }),
  ).pipe(Effect.forkScoped);
  yield* settle;
  const waiting = yield* broker.requestAccess(
    { clientId: "controller-client", requestedCapabilities: ["screen", "pointer", "keyboard"] },
    requester,
  );
  yield* settle;
  const connected = hostEvents.find((event) => event.type === "connected");
  const requested = hostEvents.find((event) => event.type === "access-requested");
  if (connected?.type !== "connected" || requested?.type !== "access-requested") {
    return yield* Effect.die("host did not see the request");
  }
  yield* broker.respondToRequest(
    {
      clientId: interactiveHost.clientId,
      connectionId: connected.connectionId,
      requestId: requested.requestId,
      decision: "approve",
      grantedCapabilities: [...grantedCapabilities],
    },
    hostSessionId,
  );
  yield* settle;
  return { hostEvents, connectionId: connected.connectionId, sessionId: waiting.sessionId };
});

const demandCounts = (events: ReadonlyArray<RemoteControlHostStreamEvent>) =>
  events.flatMap((event) => (event.type === "video-demand" ? [event.legacyWatchers] : []));

it.effect("tells the host how many watchers still need the legacy picture", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const { hostEvents, sessionId } = yield* approvedSession(broker);
      // Approval announces the count, so a host never encodes on a guess.
      expect(demandCounts(hostEvents)).toEqual([0]);

      const media = yield* Stream.runDrain(
        yield* broker.watch({ sessionId, mediaChannel: true }, controllerSessionId),
      ).pipe(Effect.forkScoped);
      yield* settle;
      // A media-channel watcher changes nothing and needs no restart.
      expect(demandCounts(hostEvents)).toEqual([0]);
      expect(hostEvents.some((event) => event.type === "video-restart-requested")).toBe(false);

      const legacy = yield* Stream.runDrain(
        yield* broker.watch({ sessionId }, controllerSessionId),
      ).pipe(Effect.forkScoped);
      yield* settle;
      expect(demandCounts(hostEvents)).toEqual([0, 1]);
      expect(hostEvents.some((event) => event.type === "video-restart-requested")).toBe(true);

      yield* Fiber.interrupt(legacy);
      yield* settle;
      expect(demandCounts(hostEvents)).toEqual([0, 1, 0]);
      yield* Fiber.interrupt(media);
    }),
  ),
);

it.effect("keeps legacy video off a media-channel watcher's stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const { connectionId, sessionId } = yield* approvedSession(broker);
      const mediaEvents: string[] = [];
      const legacyEvents: string[] = [];
      yield* Stream.runForEach(
        yield* broker.watch({ sessionId, mediaChannel: true }, controllerSessionId),
        (event) => Effect.sync(() => mediaEvents.push(event.type)),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(yield* broker.watch({ sessionId }, controllerSessionId), (event) =>
        Effect.sync(() => legacyEvents.push(event.type)),
      ).pipe(Effect.forkScoped);
      yield* settle;
      yield* broker.publishVideoChunk(
        {
          clientId: interactiveHost.clientId,
          connectionId,
          cursorShape: "text",
          chunk: {
            sessionId,
            sequence: 0,
            capturedAt: "2026-01-01T00:00:00.000Z",
            mimeType: "video/webm;codecs=vp8",
            isInit: true,
            data: "aW5pdA==",
          },
        },
        hostSessionId,
      );
      yield* settle;
      expect(legacyEvents).toContain("video-chunk");
      expect(mediaEvents).not.toContain("video-chunk");
      // Control events still reach both.
      expect(mediaEvents).toContain("cursor-changed");
      expect(legacyEvents).toContain("cursor-changed");
    }),
  ),
);

it.effect("issues media tickets only to the session's controller and host", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, relay } = yield* makeBrokerWithRelay;
      const { connectionId, sessionId } = yield* approvedSession(broker);

      const subscribe = yield* broker.issueMediaTicket({ sessionId }, controllerSessionId);
      expect(yield* relay.redeemTicket(subscribe.ticket)).toMatchObject({
        topic: RemoteControlBroker.remoteControlMediaTopic(sessionId),
        role: "subscribe",
      });
      // Single use.
      expect(yield* relay.redeemTicket(subscribe.ticket)).toBeNull();

      const publish = yield* broker.issueHostMediaTicket(
        { clientId: interactiveHost.clientId, connectionId, sessionId },
        hostSessionId,
      );
      expect((yield* relay.redeemTicket(publish.ticket))?.role).toBe("publish");

      const stranger = yield* broker
        .issueMediaTicket({ sessionId }, foreignSessionId)
        .pipe(Effect.flip);
      expect(stranger).toBeInstanceOf(RemoteControlSessionAccessDeniedError);
      const wrongHost = yield* broker
        .issueHostMediaTicket(
          { clientId: interactiveHost.clientId, connectionId: "another-connection", sessionId },
          hostSessionId,
        )
        .pipe(Effect.flip);
      expect(wrongHost).toBeInstanceOf(RemoteControlSessionAccessDeniedError);
    }),
  ),
);

it.effect("voids outstanding media tickets when the session ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, relay } = yield* makeBrokerWithRelay;
      const { sessionId } = yield* approvedSession(broker);
      const ticket = yield* broker.issueMediaTicket({ sessionId }, controllerSessionId);
      yield* broker.cancel({ sessionId }, controllerSessionId);
      expect(yield* relay.redeemTicket(ticket.ticket)).toBeNull();
      const late = yield* broker
        .issueMediaTicket({ sessionId }, controllerSessionId)
        .pipe(Effect.flip);
      expect(late._tag).toBe("RemoteControlInvalidTransitionError");
    }),
  ),
);

it.effect("refuses a media ticket for a pending request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      yield* Stream.runDrain(yield* broker.connectHost(interactiveHost, hostSessionId)).pipe(
        Effect.forkScoped,
      );
      yield* settle;
      const waiting = yield* broker.requestAccess(
        { clientId: "controller-client", requestedCapabilities: ["screen"] },
        requester,
      );
      const refused = yield* broker
        .issueMediaTicket({ sessionId: waiting.sessionId }, controllerSessionId)
        .pipe(Effect.flip);
      expect(refused._tag).toBe("RemoteControlInvalidTransitionError");
    }),
  ),
);

it.effect("relays pointer state reported for a media-channel session as edges", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const { connectionId, sessionId } = yield* approvedSession(broker, ["screen", "pointer"]);
      const events: string[] = [];
      yield* Stream.runForEach(
        yield* broker.watch({ sessionId, mediaChannel: true }, controllerSessionId),
        (event) =>
          Effect.sync(() => {
            if (event.type === "pointer-lock-changed") events.push(`lock:${event.locked}`);
            if (event.type === "cursor-changed") events.push(`cursor:${event.shape}`);
          }),
      ).pipe(Effect.forkScoped);
      yield* settle;
      const report = { clientId: interactiveHost.clientId, connectionId, sessionId };
      yield* broker.reportPointer(
        { ...report, pointerLocked: true, cursorShape: "text" },
        hostSessionId,
      );
      yield* broker.reportPointer(
        { ...report, pointerLocked: true, cursorShape: "text" },
        hostSessionId,
      );
      yield* broker.reportPointer({ ...report, pointerLocked: false }, hostSessionId);
      yield* settle;
      expect(events).toEqual(["lock:true", "cursor:text", "lock:false"]);
      const denied = yield* broker
        .reportPointer({ ...report, pointerLocked: true }, foreignSessionId)
        .pipe(Effect.flip);
      expect(denied).toBeInstanceOf(RemoteControlSessionAccessDeniedError);
    }),
  ),
);

it.effect("carries a copy's text back on its receipt, and needs keyboard access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const { hostEvents, connectionId, sessionId } = yield* approvedSession(broker, [
        "screen",
        "keyboard",
      ]);
      const receipts: Array<{ sequence: number; applied: boolean; clipboardText?: string }> = [];
      yield* Stream.runForEach(yield* broker.watch({ sessionId }, controllerSessionId), (event) =>
        Effect.sync(() => {
          if (event.type !== "input-acknowledged") return;
          receipts.push({
            sequence: event.sequence,
            applied: event.applied,
            ...(event.clipboardText === undefined ? {} : { clipboardText: event.clipboardText }),
          });
        }),
      ).pipe(Effect.forkScoped);
      yield* settle;

      yield* broker.sendInput(
        { sessionId, sequence: 0, acknowledge: true, input: { type: "copy-selection" } },
        controllerSessionId,
      );
      yield* settle;
      const delivered = hostEvents.find((event) => event.type === "input");
      expect(delivered).toMatchObject({ input: { type: "copy-selection" }, acknowledge: true });
      yield* broker.acknowledgeInput(
        {
          clientId: interactiveHost.clientId,
          connectionId,
          sessionId,
          sequence: 0,
          applied: true,
          clipboardText: "copied on the host",
        },
        hostSessionId,
      );
      yield* settle;
      expect(receipts).toEqual([
        { sequence: 0, applied: true, clipboardText: "copied on the host" },
      ]);
    }),
  ),
);

it.effect("refuses a copy to a session without keyboard access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const { sessionId } = yield* approvedSession(broker, ["screen", "pointer"]);
      const denied = yield* broker
        .sendInput(
          { sessionId, sequence: 0, acknowledge: true, input: { type: "copy-selection" } },
          controllerSessionId,
        )
        .pipe(Effect.flip);
      expect(denied).toBeInstanceOf(RemoteControlCapabilityDeniedError);
    }),
  ),
);

it.effect(
  "terminates approved remote-control sessions, active /ws/media streams, and unredeemed tickets when the controller auth session is revoked",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const changesPubSub = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
        const sessionStoreLayer = Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          subscribeChanges: PubSub.subscribe(changesPubSub),
          streamChanges: Stream.fromPubSub(changesPubSub),
        });
        const { broker, relay } = yield* Effect.gen(function* () {
          const mediaRelay = yield* MediaRelay.MediaRelay;
          const remoteBroker = yield* RemoteControlBroker.make;
          return { broker: remoteBroker, relay: mediaRelay };
        }).pipe(Effect.provide(Layer.mergeAll(TestServices, sessionStoreLayer)));

        const { hostEvents, sessionId } = yield* approvedSession(broker, ["screen"]);
        const liveTicket = yield* broker.issueMediaTicket({ sessionId }, controllerSessionId);
        const pendingTicket = yield* broker.issueMediaTicket({ sessionId }, controllerSessionId);

        const grant = yield* relay.redeemTicket(liveTicket.ticket);
        expect(grant).not.toBeNull();

        const opened = yield* Deferred.make<void>();
        const subscriberSocket = Socket.make({
          writer: Effect.succeed(() => Effect.void),
          runRaw: (_handler, options) =>
            Effect.gen(function* () {
              yield* options?.onOpen ?? Effect.void;
              yield* Deferred.succeed(opened, undefined);
              return yield* Effect.never;
            }),
        });
        const serveFiber = yield* Effect.forkScoped(relay.serve(grant!, subscriberSocket));
        yield* Deferred.await(opened);
        expect((yield* relay.stats).subscribers).toBe(1);

        // Revoking the controller's auth session must end the remote-control session,
        // close the active /ws/media socket, notify the host, and void pending tickets.
        yield* PubSub.publish(changesPubSub, {
          type: "clientRemoved",
          sessionId: controllerSessionId,
        });
        yield* Fiber.join(serveFiber);

        expect((yield* relay.stats).subscribers).toBe(0);
        expect(yield* relay.redeemTicket(pendingTicket.ticket)).toBeNull();
        expect(
          hostEvents.some(
            (event) =>
              event.type === "session-ended" &&
              event.session.sessionId === sessionId &&
              event.session.status === "cancelled",
          ),
        ).toBe(true);
      }),
    ),
);

it.effect(
  "evicts per-session pointer-lock, cursor-shape, host-status, and watcher maps on session end and prune",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* MediaRelay.MediaRelay;
        const pointerLockBySession = yield* Ref.make(new Map<string, boolean>());
        const hostStatusBySession = yield* Ref.make(new Map<string, string>());
        const cursorShapeBySession = yield* Ref.make(new Map<string, string>());
        const legacyWatchersBySession = yield* Ref.make(new Map<string, number>());
        const state = yield* SynchronizedRef.make<RemoteControlBrokerState>({
          host: null,
          sessions: new Map(),
        });
        const lifecycle = makeSessionLifecycle({
          crypto: { randomUUID: () => "uuid-1" } as never,
          mediaRelay: relay,
          state,
          pointerLockBySession,
          hostStatusBySession,
          cursorShapeBySession,
          legacyWatchersBySession,
        });

        const sessionId = RemoteControlSessionId.make("rc-session-leak-check");
        const sessionKey = String(sessionId);
        const record = {
          session: {
            sessionId,
            requestId: "req-1" as never,
            environmentId: host.environmentId,
            hostClientId: host.clientId,
            requesterClientId: "controller-client",
            requestedCapabilities: ["screen", "pointer"],
            grantedCapabilities: ["screen", "pointer"],
            status: "approved" as const,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          hostConnectionId: "conn-1",
          hostQueue: yield* Queue.unbounded(),
          hostSessionId,
          controllerSessionId,
          changes: yield* PubSub.unbounded(),
          frames: yield* PubSub.unbounded(),
          videoChunks: yield* PubSub.unbounded(),
        } as never;

        yield* lifecycle.publishPointerLockIfChanged(record, true);
        yield* lifecycle.publishCursorShapeIfChanged(record, "pointer");
        yield* Ref.update(hostStatusBySession, (m) => new Map(m).set(sessionKey, "ok"));
        yield* Ref.update(legacyWatchersBySession, (m) => new Map(m).set(sessionKey, 1));

        expect((yield* Ref.get(pointerLockBySession)).size).toBe(1);
        expect((yield* Ref.get(cursorShapeBySession)).size).toBe(1);
        expect((yield* Ref.get(hostStatusBySession)).size).toBe(1);
        expect((yield* Ref.get(legacyWatchersBySession)).size).toBe(1);

        // Terminal transition through publishSession must evict all four per-session Maps.
        const endedRecord = {
          ...(record as Record<string, unknown>),
          session: {
            ...(record as { session: Record<string, unknown> }).session,
            status: "ended",
          },
        } as never;
        yield* lifecycle.publishSession(endedRecord);

        expect((yield* Ref.get(pointerLockBySession)).size).toBe(0);
        expect((yield* Ref.get(cursorShapeBySession)).size).toBe(0);
        expect((yield* Ref.get(hostStatusBySession)).size).toBe(0);
        expect((yield* Ref.get(legacyWatchersBySession)).size).toBe(0);
      }),
    ).pipe(Effect.provide(TestServices)),
);
