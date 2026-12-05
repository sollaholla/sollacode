import { describe, expect, it } from "vite-plus/test";

import { createDpopReplayCache } from "./dpop.ts";

describe("createDpopReplayCache", () => {
  it("rejects replays within the TTL window and evicts expired proofs without disk writes", () => {
    const cache = createDpopReplayCache({ ttlMs: 1_000, maxEntries: 4 });
    expect(cache.record("proof-a", 10_000)).toBe(true);
    expect(cache.record("proof-a", 10_500)).toBe(false);
    expect(cache.size()).toBe(1);

    // Once TTL expires, the key is pruned and no longer retained.
    expect(cache.record("proof-b", 11_001)).toBe(true);
    expect(cache.size()).toBe(1);
    expect(cache.record("proof-a", 11_001)).toBe(true);
    expect(cache.size()).toBe(2);
  });

  it("enforces a strict upper bound on stored replay entries", () => {
    const cache = createDpopReplayCache({ ttlMs: 60_000, maxEntries: 3 });
    expect(cache.record("k1", 1_000)).toBe(true);
    expect(cache.record("k2", 1_001)).toBe(true);
    expect(cache.record("k3", 1_002)).toBe(true);
    expect(cache.record("k4", 1_003)).toBe(true);

    expect(cache.size()).toBe(3);
    // Oldest entry ("k1") was evicted while newer keys remain protected.
    expect(cache.record("k2", 1_004)).toBe(false);
    expect(cache.record("k3", 1_004)).toBe(false);
    expect(cache.record("k4", 1_004)).toBe(false);
  });
});
