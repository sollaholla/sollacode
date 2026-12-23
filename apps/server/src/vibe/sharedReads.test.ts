import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { FRESH_READ_GRACE, makeBackgroundCounts, makeSharedReads } from "./sharedReads.ts";

/** Reads that finish only when told to, in the order they started. */
const makeControlledReads = Effect.gen(function* () {
  const started = yield* Queue.unbounded<Deferred.Deferred<string, string>>();
  const reads = makeSharedReads(
    (_: string) =>
      Effect.gen(function* () {
        const result = yield* Deferred.make<string, string>();
        yield* Queue.offer(started, result);
        return yield* Deferred.await(result);
      }),
    yield* Effect.scope,
  );
  return { reads, started };
});

const collect = <A, E>(stream: Stream.Stream<A, E>) =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<A>();
    yield* stream.pipe(
      Stream.runForEach((value) => Queue.offer(received, value)),
      Effect.forkScoped,
    );
    return received;
  });

describe("makeSharedReads", () => {
  it.effect("serves everyone who asks during a read from one follow-up", () =>
    Effect.gen(function* () {
      const { reads, started } = yield* makeControlledReads;
      const first = yield* Effect.forkChild(reads.read("board"));
      const running = yield* Queue.take(started);
      const later = yield* Effect.forEach([1, 2, 3, 4, 5], () =>
        Effect.forkChild(reads.read("board"), { startImmediately: true }),
      );
      yield* Deferred.succeed(running, "before the change");
      assert.strictEqual(yield* Fiber.join(first), "before the change");
      yield* Deferred.succeed(yield* Queue.take(started), "after the change");
      for (const fiber of later) {
        assert.strictEqual(yield* Fiber.join(fiber), "after the change");
      }
      assert.strictEqual(yield* Queue.size(started), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("reads different keys side by side", () =>
    Effect.gen(function* () {
      const { reads, started } = yield* makeControlledReads;
      yield* Effect.forkChild(reads.read("one"));
      const two = yield* Effect.forkChild(reads.read("two"));
      yield* Queue.take(started);
      yield* Deferred.succeed(yield* Queue.take(started), "two");
      assert.strictEqual(yield* Fiber.join(two), "two");
    }).pipe(Effect.scoped),
  );

  it.effect("fails only the read that failed", () =>
    Effect.gen(function* () {
      const { reads, started } = yield* makeControlledReads;
      const first = yield* Effect.forkChild(Effect.flip(reads.read("board")));
      yield* Deferred.fail(yield* Queue.take(started), "broken");
      assert.strictEqual(yield* Fiber.join(first), "broken");
      const second = yield* Effect.forkChild(reads.read("board"));
      yield* Deferred.succeed(yield* Queue.take(started), "fine");
      assert.strictEqual(yield* Fiber.join(second), "fine");
    }).pipe(Effect.scoped),
  );

  it.effect("shows a new subscriber the last result while a slow read runs", () =>
    Effect.gen(function* () {
      const { reads, started } = yield* makeControlledReads;
      const first = yield* Effect.forkChild(reads.read("board"));
      yield* Deferred.succeed(yield* Queue.take(started), "old");
      yield* Fiber.join(first);

      const received = yield* collect(reads.initial("board"));
      const slow = yield* Queue.take(started);
      yield* TestClock.adjust(FRESH_READ_GRACE);
      assert.strictEqual(yield* Queue.take(received), "old");
      yield* Deferred.succeed(slow, "new");
      assert.strictEqual(yield* Queue.take(received), "new");
    }).pipe(Effect.scoped),
  );

  it.effect("sends only the fresh result when the read is quick", () =>
    Effect.gen(function* () {
      const { reads, started } = yield* makeControlledReads;
      const first = yield* Effect.forkChild(reads.read("board"));
      yield* Deferred.succeed(yield* Queue.take(started), "old");
      yield* Fiber.join(first);

      const all = yield* Effect.forkChild(Stream.runCollect(reads.initial("board")));
      yield* Deferred.succeed(yield* Queue.take(started), "new");
      assert.deepStrictEqual([...(yield* Fiber.join(all))], ["new"]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps reading for a client that dropped its connection and came back", () =>
    Effect.gen(function* () {
      const { reads, started } = yield* makeControlledReads;
      const dropped = yield* Effect.forkChild(Stream.runDrain(reads.initial("board")));
      const running = yield* Queue.take(started);
      yield* Fiber.interrupt(dropped);

      const received = yield* collect(reads.initial("board"));
      yield* TestClock.adjust(FRESH_READ_GRACE);
      yield* Deferred.succeed(running, "first");
      assert.strictEqual(yield* Queue.take(received), "first");
      yield* Deferred.succeed(yield* Queue.take(started), "second");
      assert.strictEqual(yield* Queue.take(received), "second");
    }).pipe(Effect.scoped),
  );
});

describe("makeBackgroundCounts", () => {
  it.effect("answers at once, reports only changes and never runs two counts together", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<string>();
      const started = yield* Queue.unbounded<Deferred.Deferred<number>>();
      const lastCount = makeBackgroundCounts<string>(
        (key) => Queue.offer(changes, key),
        yield* Effect.scope,
      );
      const count = Effect.gen(function* () {
        const result = yield* Deferred.make<number>();
        yield* Queue.offer(started, result);
        return yield* Deferred.await(result);
      });

      assert.strictEqual(yield* lastCount("board", count), 0);
      const first = yield* Queue.take(started);
      assert.strictEqual(yield* lastCount("board", count), 0);
      assert.strictEqual(yield* lastCount("board", count), 0);
      assert.strictEqual(yield* Queue.size(started), 0);

      yield* Deferred.succeed(first, 3);
      assert.strictEqual(yield* Queue.take(changes), "board");
      const second = yield* Queue.take(started);
      assert.strictEqual(yield* lastCount("board", count), 3);
      yield* Deferred.succeed(second, 3);
      yield* Queue.take(started);
      assert.strictEqual(yield* Queue.size(changes), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("counts again after a count that crashed", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<string>();
      const lastCount = makeBackgroundCounts<string>(
        (key) => Queue.offer(changes, key),
        yield* Effect.scope,
      );
      const crashed = yield* Deferred.make<void>();
      yield* lastCount(
        "board",
        Effect.die("disk went away").pipe(Effect.ensuring(Deferred.succeed(crashed, undefined))),
      );
      yield* Deferred.await(crashed);
      yield* Effect.yieldNow;
      yield* lastCount("board", Effect.succeed(2));
      yield* Queue.take(changes);
      assert.strictEqual(yield* lastCount("board", Effect.succeed(2)), 2);
    }).pipe(Effect.scoped),
  );
});
