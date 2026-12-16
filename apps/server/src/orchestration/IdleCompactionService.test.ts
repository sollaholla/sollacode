import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ProviderService } from "../provider/Services/ProviderService.ts";
import { SharedBackendPoolManager } from "../provider/sharedBackend/SharedBackendPoolManager.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  idleCompactionReadingOf,
  isThreadIdleForCompaction,
  makeIdleCompactionService,
} from "./IdleCompactionService.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const THREAD = ThreadId.make("thread-idle");
const idleShell = {
  archivedAt: null,
  pendingWork: null,
  backgroundTasks: null,
  session: { status: "ready", activeTurnId: null },
};
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

let sequence = 0;
const event = (
  type: ProviderRuntimeEvent["type"],
  atMs: number,
  payload: unknown = {},
  provider = "claudeAgent",
) =>
  ({
    type,
    eventId: EventId.make(`event-${(sequence += 1)}`),
    provider: ProviderDriverKind.make(provider),
    threadId: THREAD,
    createdAt: iso(atMs),
    payload,
  }) as unknown as ProviderRuntimeEvent;
/** A reading at `atMs` of a request that began there, with an hour-long cache. */
const reading = (atMs: number, usedTokens = 512_000, ttlMs = HOUR) =>
  event("thread.token-usage.updated", atMs, {
    usage: { usedTokens, promptCacheExpiresAt: iso(atMs + ttlMs) },
  });

/** Lets the background fibers reach their next step. */
const settle = Effect.gen(function* () {
  for (let tick = 0; tick < 40; tick += 1) yield* Effect.yieldNow;
});

const harness = (options?: {
  readonly settings?: Partial<ServerSettings>;
  readonly shell?: () => unknown;
  readonly pooled?: boolean;
}) => {
  const compacted: Array<string> = [];
  return Effect.gen(function* () {
    const events = yield* PubSub.unbounded<ProviderRuntimeEvent>();
    const layer = Layer.mergeAll(
      Layer.mock(ProviderService)({
        streamEvents: Stream.fromPubSub(events),
        compactIdleSession: ({ threadId }) =>
          Effect.sync(() => {
            compacted.push(threadId);
            return true;
          }),
      }),
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () =>
          Effect.succeed(Option.fromUndefinedOr(options?.shell?.() ?? idleShell) as never),
      }),
      ServerSettingsService.layerTest({
        claudeIdleCompaction: "beforeCacheExpires",
        ...options?.settings,
      }),
      Layer.mock(SharedBackendPoolManager)({
        hasThread: () => Effect.succeed(options?.pooled === true),
      }),
    );
    const service = yield* makeIdleCompactionService.pipe(Effect.provide(layer));
    yield* service.start();
    yield* settle;
    const publish = (...published: ReadonlyArray<ProviderRuntimeEvent>) =>
      Effect.gen(function* () {
        for (const next of published) yield* PubSub.publish(events, next);
        yield* settle;
      });
    return { publish, compacted };
  });
};

describe("IdleCompactionService", () => {
  it.effect("compacts a large idle thread a few minutes before its cache lapses", () =>
    Effect.gen(function* () {
      const { publish, compacted } = yield* harness();
      yield* publish(reading(0), event("turn.completed", 1_000));

      yield* TestClock.adjust(56 * MINUTE);
      yield* settle;
      assert.deepEqual(compacted, []);

      yield* TestClock.adjust(2 * MINUTE);
      yield* settle;
      assert.deepEqual(compacted, [THREAD]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a thread on a Shared Backend pool alone", () =>
    Effect.gen(function* () {
      const { publish, compacted } = yield* harness({ pooled: true });
      yield* publish(reading(0), event("turn.completed", 1_000));
      yield* TestClock.adjust(2 * HOUR);
      yield* settle;
      assert.deepEqual(compacted, []);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a thread that started working again alone", () =>
    Effect.gen(function* () {
      const { publish, compacted } = yield* harness();
      yield* publish(reading(0), event("turn.completed", 1_000));
      yield* TestClock.adjust(30 * MINUTE);
      yield* publish(event("turn.started", 30 * MINUTE));
      yield* TestClock.adjust(2 * HOUR);
      yield* settle;
      assert.deepEqual(compacted, []);
    }).pipe(Effect.scoped),
  );

  it.effect("goes by the newest turn's reading", () =>
    Effect.gen(function* () {
      const { publish, compacted } = yield* harness();
      yield* publish(reading(0), event("turn.completed", 1_000));
      yield* TestClock.adjust(40 * MINUTE);
      yield* publish(
        event("turn.started", 40 * MINUTE),
        reading(40 * MINUTE),
        event("turn.completed", 40 * MINUTE + 1_000),
      );

      // The first turn's cache would have lapsed by now; the second's has not.
      yield* TestClock.adjust(50 * MINUTE);
      yield* settle;
      assert.deepEqual(compacted, []);
      yield* TestClock.adjust(8 * MINUTE);
      yield* settle;
      assert.deepEqual(compacted, [THREAD]);
    }).pipe(Effect.scoped),
  );

  it.effect("does nothing for small threads, short caches, other providers or other modes", () =>
    Effect.gen(function* () {
      const small = yield* harness();
      yield* small.publish(reading(0, 120_000), event("turn.completed", 1_000));
      const shortCache = yield* harness();
      yield* shortCache.publish(reading(0, 512_000, 5 * MINUTE), event("turn.completed", 1_000));
      const otherProvider = yield* harness();
      yield* otherProvider.publish(
        event(
          "thread.token-usage.updated",
          0,
          { usage: { usedTokens: 512_000, promptCacheExpiresAt: iso(HOUR) } },
          "codex",
        ),
        event("turn.completed", 1_000, {}, "codex"),
      );
      const onReturn = yield* harness({ settings: { claudeIdleCompaction: "onReturn" } });
      yield* onReturn.publish(reading(0), event("turn.completed", 1_000));
      const kept = yield* harness({
        settings: { claudeIdleCompactionKeptThreadIds: [String(THREAD)] },
      });
      yield* kept.publish(reading(0), event("turn.completed", 1_000));

      yield* TestClock.adjust(3 * HOUR);
      yield* settle;
      for (const { compacted } of [small, shortCache, otherProvider, onReturn, kept]) {
        assert.deepEqual(compacted, []);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("checks the thread is still idle when the time comes", () =>
    Effect.gen(function* () {
      let shell: unknown = idleShell;
      const { publish, compacted } = yield* harness({ shell: () => shell });
      yield* publish(reading(0), event("turn.completed", 1_000));
      // A message was queued for it in the meantime.
      shell = { ...idleShell, pendingWork: { kind: "queued-message" } };
      yield* TestClock.adjust(58 * MINUTE);
      yield* settle;
      assert.deepEqual(compacted, []);
    }).pipe(Effect.scoped),
  );

  it("knows an idle thread from a busy, archived or waiting one", () => {
    assert.equal(isThreadIdleForCompaction(idleShell as never), true);
    for (const busy of [
      { ...idleShell, archivedAt: "2026-11-10T00:00:00.000Z" },
      { ...idleShell, pendingWork: { kind: "queued-message" } },
      { ...idleShell, backgroundTasks: { count: 1 } },
      { ...idleShell, session: null },
      { ...idleShell, session: { status: "running", activeTurnId: "turn-1" } },
      { ...idleShell, session: { status: "starting", activeTurnId: null } },
    ]) {
      assert.equal(isThreadIdleForCompaction(busy as never), false);
    }
  });

  it("reads a context reading and its cache expiry from a usage event", () => {
    assert.deepEqual(idleCompactionReadingOf(reading(5_000)), {
      usedTokens: 512_000,
      atMs: 5_000,
      cacheExpiresAtMs: 5_000 + HOUR,
    });
    assert.deepEqual(
      idleCompactionReadingOf(
        event("thread.token-usage.updated", 5_000, { usage: { usedTokens: 9_000 } }),
      ),
      { usedTokens: 9_000, atMs: 5_000 },
    );
    assert.isUndefined(idleCompactionReadingOf(event("turn.completed", 5_000)));
  });
});
