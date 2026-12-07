import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeKeyedSemaphore } from "./keyedSemaphore.ts";

describe("makeKeyedSemaphore", () => {
  it.effect(
    "serializes concurrent callers for the same key and evicts idle entries on release",
    () =>
      Effect.gen(function* () {
        const locks = yield* makeKeyedSemaphore<string>();
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const order: Array<string> = [];

        const first = yield* locks
          .withPermit(
            "thread-1",
            Effect.gen(function* () {
              order.push("first:start");
              yield* Deferred.succeed(firstStarted, undefined);
              yield* Deferred.await(releaseFirst);
              order.push("first:end");
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(firstStarted);
        assert.equal(yield* locks.size, 1);

        const second = yield* locks
          .withPermit(
            "thread-1",
            Effect.sync(() => {
              order.push("second");
            }),
          )
          .pipe(Effect.forkChild);

        yield* Effect.yieldNow;
        assert.deepEqual(order, ["first:start"]);

        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);

        assert.deepEqual(order, ["first:start", "first:end", "second"]);
        assert.equal(yield* locks.size, 0);
      }),
  );

  it.effect("evicts the entry even when the guarded effect fails", () =>
    Effect.gen(function* () {
      const locks = yield* makeKeyedSemaphore<string>();
      const exit = yield* locks.withPermit("thread-err", Effect.fail("boom")).pipe(Effect.exit);
      assert.equal(exit._tag, "Failure");
      assert.equal(yield* locks.size, 0);
    }),
  );
});
