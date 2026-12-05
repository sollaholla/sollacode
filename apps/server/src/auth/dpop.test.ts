import { describe, expect, it } from "vite-plus/test";
import * as PlatformError from "effect/PlatformError";

import { SecretStorePersistError } from "./ServerSecretStore.ts";
import { createDpopReplayCache, mapDpopReplayStoreError } from "./dpop.ts";

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new SecretStorePersistError({
    resource: "DPoP proof",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "dpop-proof.bin",
    }),
  });

describe("mapDpopReplayStoreError", () => {
  it("reports replay conflicts as invalid credentials", () => {
    const cause = storeFailure("AlreadyExists");
    const error = mapDpopReplayStoreError(cause);

    expect(error._tag).toBe("ServerAuthInvalidCredentialError");
    if (error._tag === "ServerAuthInvalidCredentialError") {
      expect(error.cause).toBe(cause);
    }
  });

  it("reports replay-store availability failures as internal errors", () => {
    const error = mapDpopReplayStoreError(storeFailure("PermissionDenied"));

    expect(error._tag).toBe("ServerAuthDpopReplayStateRecordError");
    if (error._tag === "ServerAuthDpopReplayStateRecordError") {
      expect(error.message).toBe("Failed to record DPoP proof replay state.");
    }
  });
});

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
