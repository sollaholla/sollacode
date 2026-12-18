import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { MediaSubscriberMessage } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Socket from "effect/unstable/socket/Socket";
import {
  make,
  MEDIA_RELAY_MAX_INBOUND_FRAME_BYTES,
  MEDIA_RELAY_MAX_PENDING_TICKETS,
} from "./MediaRelay.ts";

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(MediaSubscriberMessage));
const relayEffect = make.pipe(Effect.provide(NodeServices.layer));

it.effect(
  "does not redeem tickets after their owning session ends, even if issuance races close",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* relayEffect;
        let active = true;
        const grant = { topic: "session", role: "subscribe" as const, isActive: () => active };
        const before = yield* relay.issueTicket(grant);
        active = false;
        yield* relay.closeTopic("session", "ended");
        const after = yield* relay.issueTicket(grant);
        expect(yield* relay.redeemTicket(before.ticket)).toBeNull();
        expect(yield* relay.redeemTicket(after.ticket)).toBeNull();
      }),
    ),
);

it.effect(
  "cannot resurrect a topic from a redeemed grant whose upgrade finishes after cancellation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* relayEffect;
        let active = true;
        const ticket = yield* relay.issueTicket({
          topic: "session",
          role: "subscribe",
          isActive: () => active,
        });
        const grant = yield* relay.redeemTicket(ticket.ticket);
        expect(grant).not.toBeNull();
        active = false;
        yield* relay.closeTopic("session", "ended");
        const socket = Socket.make({
          writer: Effect.succeed(() => Effect.void),
          runRaw: (_handler, options) =>
            Effect.andThen(options?.onOpen ?? Effect.void, Effect.never),
        });
        yield* relay.serve(grant!, socket);
        expect((yield* relay.stats).topics).toBe(0);
      }),
    ),
);

it.effect("disconnects a socket when its outbound writer fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const relay = yield* relayEffect;
      const socket = Socket.make({
        writer: Effect.succeed(() =>
          Effect.fail(
            new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause: "closed" }) }),
          ),
        ),
        runRaw: (_handler, options) => Effect.andThen(options?.onOpen ?? Effect.void, Effect.never),
      });
      yield* relay.serve({ topic: "session", role: "subscribe", isActive: () => true }, socket);
      expect((yield* relay.stats).subscribers).toBe(0);
    }),
  ),
);

it.effect("bounds outbound notices while a publisher cannot drain its socket", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const relay = yield* relayEffect;
      const opened = yield* Deferred.make<void>();
      const publisher = Socket.make({
        writer: Effect.succeed(() => Effect.never),
        runRaw: (_handler, options) =>
          Effect.gen(function* () {
            yield* options?.onOpen ?? Effect.void;
            yield* Deferred.succeed(opened, undefined);
            return yield* Effect.never;
          }),
      });
      const fiber = yield* Effect.forkScoped(
        relay.serve({ topic: "session", role: "publish", isActive: () => true }, publisher),
      );
      yield* Deferred.await(opened);
      // Every join produces a subscriber notice + keyframe request to publisher.
      const subscriber = Socket.make({
        writer: Effect.succeed(() => Effect.void),
        runRaw: (handler, options) =>
          Effect.gen(function* () {
            yield* options?.onOpen ?? Effect.void;
            const handled = handler(
              encodeMessage({
                type: "hello",
                codecs: ["vp8"],
                view: { width: 640, height: 480, zoom: 1, devicePixelRatio: 1 },
              }),
            );
            if (handled) yield* handled;
          }),
      });
      for (let i = 0; i < 100; i++)
        yield* relay.serve(
          { topic: "session", role: "subscribe", isActive: () => true },
          subscriber,
        );
      yield* Fiber.join(fiber);
      expect((yield* relay.stats).topics).toBe(0);
    }),
  ),
);

it.effect("terminates a connection that sends an inbound frame exceeding the media frame cap", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const relay = yield* relayEffect;
      const receivedBySubscriber: Array<string | Uint8Array | Socket.CloseEvent> = [];
      const subscriberOpened = yield* Deferred.make<void>();
      const subscriber = Socket.make({
        writer: Effect.succeed((chunk) => {
          receivedBySubscriber.push(chunk);
          return Effect.void;
        }),
        runRaw: (_handler, options) =>
          Effect.gen(function* () {
            yield* options?.onOpen ?? Effect.void;
            yield* Deferred.succeed(subscriberOpened, undefined);
            return yield* Effect.never;
          }),
      });
      const subFiber = yield* Effect.forkScoped(
        relay.serve({ topic: "session", role: "subscribe", isActive: () => true }, subscriber),
      );
      yield* Deferred.await(subscriberOpened);

      const oversized = new Uint8Array(MEDIA_RELAY_MAX_INBOUND_FRAME_BYTES + 1);
      const publisher = Socket.make({
        writer: Effect.succeed(() => Effect.void),
        runRaw: (handler, options) =>
          Effect.gen(function* () {
            yield* options?.onOpen ?? Effect.void;
            const handled = handler(oversized);
            if (handled) yield* handled;
            return yield* Effect.never;
          }),
      });
      // serve must terminate cleanly instead of hanging or forwarding the oversized frame.
      yield* relay.serve({ topic: "session", role: "publish", isActive: () => true }, publisher);
      expect(receivedBySubscriber.some((item) => item instanceof Uint8Array)).toBe(false);
      yield* Fiber.interrupt(subFiber);
    }),
  ),
);

it.effect(
  "disconnects a revoked subscriber on an idle shared topic during the periodic tick without dropping active peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* relayEffect;
        let viewerAActive = true;
        const openedA = yield* Deferred.make<void>();
        const openedB = yield* Deferred.make<void>();
        const makeIdleSocket = (opened: Deferred.Deferred<void>) =>
          Socket.make({
            writer: Effect.succeed(() => Effect.void),
            runRaw: (_handler, options) =>
              Effect.gen(function* () {
                yield* options?.onOpen ?? Effect.void;
                yield* Deferred.succeed(opened, undefined);
                return yield* Effect.never;
              }),
          });

        const fiberA = yield* Effect.forkScoped(
          relay.serve(
            { topic: "shared-tab", role: "subscribe", isActive: () => viewerAActive },
            makeIdleSocket(openedA),
          ),
        );
        const fiberB = yield* Effect.forkScoped(
          relay.serve(
            { topic: "shared-tab", role: "subscribe", isActive: () => true },
            makeIdleSocket(openedB),
          ),
        );
        yield* Deferred.await(openedA);
        yield* Deferred.await(openedB);
        expect((yield* relay.stats).subscribers).toBe(2);

        // Revoke Viewer A while the shared topic is completely idle (no frames, no closeTopic).
        viewerAActive = false;
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(fiberA);

        expect((yield* relay.stats).subscribers).toBe(1);
        yield* Fiber.interrupt(fiberB);
      }),
    ),
);

it.effect("caps retained unredeemed media tickets at MEDIA_RELAY_MAX_PENDING_TICKETS", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const relay = yield* relayEffect;
      const grant = { topic: "flood", role: "subscribe" as const, isActive: () => true };
      const first = yield* relay.issueTicket(grant);
      let lastTicket = first.ticket;
      for (let i = 0; i < MEDIA_RELAY_MAX_PENDING_TICKETS; i += 1) {
        lastTicket = (yield* relay.issueTicket(grant)).ticket;
      }
      // Oldest ticket must have been evicted once the cap was exceeded; newest remains valid.
      expect(yield* relay.redeemTicket(first.ticket)).toBeNull();
      expect(yield* relay.redeemTicket(lastTicket)).not.toBeNull();
    }),
  ),
);
