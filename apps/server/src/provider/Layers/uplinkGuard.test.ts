// @effect-diagnostics globalDate:off - Reads the fake clock.
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeUplinkGuard } from "./uplinkGuard.ts";

const TICK_MS = 2_000;
const MEGABYTE = 1024 * 1024;

beforeEach(() => void vi.useFakeTimers({ now: 0 }));
afterEach(() => void vi.useRealTimers());

function setup() {
  let delay: number | null = 30;
  const probe = vi.fn(async () => delay);
  const guard = makeUplinkGuard({ probe, now: () => Date.now() });
  return {
    guard,
    probe,
    /** Lets one check pass while uploads send `bytes`. */
    tick: async (nextDelay: number | null, bytes = 4 * MEGABYTE) => {
      delay = nextDelay;
      void guard.waitForRoom(bytes);
      await vi.advanceTimersByTimeAsync(TICK_MS);
    },
  };
}

it("never slows uploads while the connection stays quick, or can't be measured", async () => {
  const { guard, probe, tick } = setup();
  const end = guard.begin();
  for (const delay of [30, 90, 400, 35, null, 60]) await tick(delay);
  expect(guard.bytesPerSecond()).toBe(Number.POSITIVE_INFINITY);
  end();
  await tick(30);
  expect(probe).toHaveBeenCalledTimes(7);
  // Nothing is measured while nothing is sent.
  expect(vi.getTimerCount()).toBe(0);
});

it("slows uploads while a queue builds up and lifts the limit once it is gone", async () => {
  const { guard, tick } = setup();
  guard.begin();
  await tick(30);
  await tick(900);
  await tick(900);
  const slowed = guard.bytesPerSecond();
  expect(slowed).toBeCloseTo(2 * MEGABYTE * 0.6, -3);
  await tick(900, MEGABYTE);
  expect(guard.bytesPerSecond()).toBeLessThan(slowed);
  for (let index = 0; index < 12; index += 1) await tick(30, MEGABYTE);
  expect(guard.bytesPerSecond()).toBe(Number.POSITIVE_INFINITY);
});

it("accepts a slower network as the new normal instead of holding uploads back", async () => {
  const { guard, tick } = setup();
  guard.begin();
  await tick(30);
  for (let index = 0; index < 7; index += 1) await tick(300);
  expect(guard.bytesPerSecond()).toBe(Number.POSITIVE_INFINITY);
  for (let index = 0; index < 5; index += 1) await tick(300);
  expect(guard.bytesPerSecond()).toBe(Number.POSITIVE_INFINITY);
});
