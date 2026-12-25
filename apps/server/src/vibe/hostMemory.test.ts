import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { describe } from "vite-plus/test";

import {
  commitMarks,
  HOST_MEMORY_CACHE_MS,
  type HostMemoryReading,
  makeHostMemoryShort,
  parseDarwinFreePercent,
  selectHostMemoryProbe,
} from "./hostMemory.ts";

const GIB = 1024 ** 3;

/** The check, with a function that sets the next reading and asks once it is due. */
const watchMemory = () => {
  let reading: HostMemoryReading | null = null;
  const short = makeHostMemoryShort(Effect.sync(() => reading)).any;
  return (next: HostMemoryReading | null) =>
    Effect.gen(function* () {
      reading = next;
      yield* TestClock.adjust(HOST_MEMORY_CACHE_MS);
      return yield* short;
    });
};
/** Plenty of physical memory free, and `available` of `limit` GiB still promisable. */
const windows = (available: number, limit: number, freePercent = 60): HostMemoryReading => ({
  freePercent,
  lowPercent: 10,
  commit: { availableBytes: available * GIB, limitBytes: limit * GIB },
});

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
      const { any: short } = makeHostMemoryShort(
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

  it("scales the promisable limit down on smaller computers", () => {
    for (const [limit, low, resume] of [
      [10, 1.25, 1.875],
      [18, 2.25, 3.375],
      [80, 10, 15],
      [256, 10, 15],
    ] as const)
      assert.deepStrictEqual(commitMarks({ availableBytes: GIB, limitBytes: limit * GIB }), {
        lowBytes: low * GIB,
        resumeBytes: resume * GIB,
      });
  });

  it.effect("holds when Windows can promise little, though physical memory looks free", () =>
    Effect.gen(function* () {
      const next = watchMemory();
      // The reported computer: 64 GB of memory, a 16 GB page file and 4.4 GB left to promise.
      assert.isFalse(yield* next(windows(10, 80)));
      assert.isTrue(yield* next(windows(4.4, 80)));
      // It hovers between the two marks without flipping, in both directions.
      for (const available of [9.9, 10.1, 14.9]) assert.isTrue(yield* next(windows(available, 80)));
      assert.isFalse(yield* next(windows(15, 80)));
      for (const available of [14.9, 10.1]) assert.isFalse(yield* next(windows(available, 80)));
    }),
  );

  it.effect("does not hold an 8 or 16 GB computer in normal use", () =>
    Effect.gen(function* () {
      const next = watchMemory();
      assert.isFalse(yield* next(windows(3, 10, 30)));
      assert.isFalse(yield* next(windows(8, 18, 40)));
      // Without a page file, too.
      assert.isFalse(yield* next(windows(2, 8, 25)));
      assert.isFalse(yield* next(windows(5, 16, 30)));
    }),
  );

  it.effect("keeps the last answer when the promisable reading is missing or makes no sense", () =>
    Effect.gen(function* () {
      const bad = [
        { freePercent: 60, lowPercent: 10 },
        null,
        windows(Number.NaN, 80),
        windows(-1, 80),
        windows(81, 80),
        windows(0, 0),
        windows(4, Number.NaN),
      ];
      const next = watchMemory();
      for (const reading of bad) assert.isFalse(yield* next(reading));
      assert.isTrue(yield* next(windows(4, 80)));
      for (const reading of bad) assert.isTrue(yield* next(reading));
      assert.isFalse(yield* next(windows(40, 80)));
    }),
  );

  it.effect("lets physical and promisable memory recover past their own marks", () =>
    Effect.gen(function* () {
      const next = watchMemory();
      // 15% physical is normal, so a promisable dip alone must not wait for the physical margin.
      assert.isTrue(yield* next(windows(4, 80, 15)));
      assert.isFalse(yield* next(windows(40, 80, 15)));
      // And the other way round.
      assert.isTrue(yield* next(windows(12, 80, 9)));
      assert.isTrue(yield* next(windows(12, 80, 19)));
      assert.isFalse(yield* next(windows(12, 80, 20)));
    }),
  );

  it.effect("uses the desktop app's reading on Windows only", () =>
    Effect.gen(function* () {
      const physical = { freePercent: 60, lowPercent: 10 };
      const darwin = { freePercent: 50, lowPercent: 25 };
      const commit = { availableBytes: 4 * GIB, limitBytes: 80 * GIB };
      const read = (platform: NodeJS.Platform, desktop: Option.Option<typeof commit>) =>
        selectHostMemoryProbe(platform, {
          darwin: Effect.succeed(darwin),
          os: Effect.succeed(physical),
          commit: Effect.succeed(desktop),
        });
      assert.deepStrictEqual(yield* read("darwin", Option.some(commit)), darwin);
      assert.deepStrictEqual(yield* read("linux", Option.some(commit)), physical);
      assert.deepStrictEqual(yield* read("win32", Option.some(commit)), { ...physical, commit });
      // A server without the desktop app keeps the physical check.
      assert.deepStrictEqual(yield* read("win32", Option.none()), physical);
    }),
  );
});
