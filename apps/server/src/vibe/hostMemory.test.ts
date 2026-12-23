import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { describe } from "vite-plus/test";

import {
  HOST_MEMORY_CACHE_MS,
  type HostMemoryReading,
  makeHostMemoryShort,
  parseDarwinFreePercent,
} from "./hostMemory.ts";

describe("host memory", () => {
  it("reads only a plain percentage", () => {
    assert.strictEqual(parseDarwinFreePercent("46\n"), 46);
    assert.strictEqual(parseDarwinFreePercent("0"), 0);
    for (const text of ["", "101", "-1", "4.5", "sysctl: unknown oid"])
      assert.isNull(parseDarwinFreePercent(text));
  });

  it.effect("holds below the low mark, releases well above it, and reuses recent readings", () =>
    Effect.gen(function* () {
      let reading: HostMemoryReading | null = null;
      let probes = 0;
      const short = makeHostMemoryShort(
        Effect.sync(() => {
          probes += 1;
          return reading;
        }),
      );
      const next = (freePercent: number | null) =>
        Effect.gen(function* () {
          reading = freePercent === null ? null : { freePercent, lowPercent: 25 };
          yield* TestClock.adjust(HOST_MEMORY_CACHE_MS);
          return yield* short;
        });

      assert.isFalse(yield* next(null));
      assert.isFalse(yield* next(25));
      assert.isTrue(yield* next(24));
      // Hovering around the mark, or a reading that fails, changes nothing.
      assert.isTrue(yield* next(34));
      assert.isTrue(yield* next(null));
      assert.isFalse(yield* next(35));
      assert.isFalse(yield* next(30));

      const before = probes;
      yield* short;
      assert.strictEqual(probes, before);
    }),
  );
});
