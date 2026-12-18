import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import {
  createChunkedMobileSecureStorage,
  SECURE_STORE_CHUNK_MAX_BYTES,
  type RawSecureStoreBackend,
} from "./mobile-secure-storage";

function createStrict2048ByteBackend(options?: {
  readonly failOnWriteKey?: (key: string) => boolean;
}) {
  const store = new Map<string, string>();
  const backend: RawSecureStoreBackend = {
    getItemAsync: async (key) => store.get(key) ?? null,
    setItemAsync: async (key, value) => {
      if (!/^[A-Za-z0-9._-]+$/u.test(key)) {
        throw new Error(`Invalid SecureStore key characters: ${key}`);
      }
      const byteLength = new TextEncoder().encode(value).byteLength;
      if (byteLength > 2048) {
        throw new Error(`Value exceeded 2048-byte SecureStore limit (${byteLength} bytes).`);
      }
      if (options?.failOnWriteKey?.(key)) {
        throw new Error(`Simulated write failure for ${key}`);
      }
      store.set(key, value);
    },
    deleteItemAsync: async (key) => {
      store.delete(key);
    },
  };
  return { backend, store };
}

describe("chunked mobile SecureStore persistence", () => {
  it.effect(
    "round-trips multi-environment payloads larger than 2048 bytes including UTF-8 emoji",
    () =>
      Effect.gen(function* () {
        const { backend, store } = createStrict2048ByteBackend();
        const storage = createChunkedMobileSecureStorage(backend, SECURE_STORE_CHUNK_MAX_BYTES);

        const largeCatalog = JSON.stringify({
          version: 1,
          targets: Array.from({ length: 6 }, (_, index) => ({
            environmentId: `env-${index}`,
            label: `Studio Mac 🚀✨ #${index}`,
            bearerToken: "t".repeat(256),
            dpopPrivateJwk: {
              kty: "EC",
              crv: "P-256",
              x: "x".repeat(120),
              y: "y".repeat(120),
              d: "d".repeat(120),
            },
          })),
        });
        expect(new TextEncoder().encode(largeCatalog).byteLength).toBeGreaterThan(4_096);

        yield* storage.setItem("t3code.connection-catalog.v1", largeCatalog);
        expect(store.size).toBeGreaterThan(3);
        expect(yield* storage.getItem("t3code.connection-catalog.v1")).toBe(largeCatalog);

        // Overwriting rotates generation and cleans up old chunks.
        const updatedCatalog = `${largeCatalog}::updated`;
        const keysBeforeUpdate = new Set(store.keys());
        yield* storage.setItem("t3code.connection-catalog.v1", updatedCatalog);
        expect(yield* storage.getItem("t3code.connection-catalog.v1")).toBe(updatedCatalog);
        for (const oldKey of keysBeforeUpdate) {
          if (oldKey !== "t3code.connection-catalog.v1") {
            expect(store.has(oldKey)).toBe(false);
          }
        }

        // Shrinking back under the single-key threshold removes all chunk keys.
        yield* storage.setItem("t3code.connection-catalog.v1", '{"targets":[]}');
        expect(store.size).toBe(1);
        expect(yield* storage.getItem("t3code.connection-catalog.v1")).toBe('{"targets":[]}');
      }),
  );

  it.effect(
    "preserves the previous committed generation when a multi-chunk write fails mid-way",
    () =>
      Effect.gen(function* () {
        let shouldFail = false;
        const { backend } = createStrict2048ByteBackend({
          failOnWriteKey: (key) => shouldFail && key.endsWith(".1"),
        });
        const storage = createChunkedMobileSecureStorage(backend, 128);

        const firstValue = "A".repeat(400);
        const secondValue = "B".repeat(400);
        yield* storage.setItem("catalog", firstValue);

        shouldFail = true;
        const writeError = yield* storage.setItem("catalog", secondValue).pipe(Effect.flip);
        expect(writeError._tag).toBe("MobileSecureStorageError");

        shouldFail = false;
        expect(yield* storage.getItem("catalog")).toBe(firstValue);
      }),
  );

  it.effect("removes all chunks on removeItem and fails closed when a chunk is missing", () =>
    Effect.gen(function* () {
      const { backend, store } = createStrict2048ByteBackend();
      const storage = createChunkedMobileSecureStorage(backend, 128);

      const payload = "Z".repeat(400);
      yield* storage.setItem("catalog", payload);
      const chunkKeys = [...store.keys()].filter((key) => key !== "catalog");
      expect(chunkKeys.length).toBeGreaterThan(2);

      // Missing chunk fails with MobileSecureStorageError instead of silently truncating.
      const savedChunk = store.get(chunkKeys[1]!)!;
      store.delete(chunkKeys[1]!);
      const readError = yield* storage.getItem("catalog").pipe(Effect.flip);
      expect(readError._tag).toBe("MobileSecureStorageError");

      // Restore chunk and verify removeItem cleans up manifest and all chunks.
      store.set(chunkKeys[1]!, savedChunk);
      yield* storage.removeItem("catalog");
      expect(store.size).toBe(0);
    }),
  );

  it.effect(
    "remains backwards-compatible with legacy unchunked values and manifest-like strings",
    () =>
      Effect.gen(function* () {
        const { backend, store } = createStrict2048ByteBackend();
        store.set("legacy", '{"targets":[{"id":"env-1"}]}');
        const storage = createChunkedMobileSecureStorage(backend, 128);

        expect(yield* storage.getItem("legacy")).toBe('{"targets":[{"id":"env-1"}]}');

        const manifestLike = "__t3_chunked_v1__:1:99";
        yield* storage.setItem("literal", manifestLike);
        expect(yield* storage.getItem("literal")).toBe(manifestLike);
      }),
  );

  it.effect(
    "serializes concurrent chunked setItem calls per key and fails write if pre-write manifest read fails",
    () =>
      Effect.gen(function* () {
        const store = new Map<string, string>();
        let failManifestRead = false;
        let delayFirstChunkWrite = true;
        let releaseFirstWrite!: () => void;
        const firstWriteGate = new Promise<void>((resolve) => {
          releaseFirstWrite = resolve;
        });
        let firstWriteReached!: () => void;
        const firstWriteStarted = new Promise<void>((resolve) => {
          firstWriteReached = resolve;
        });

        const backend: RawSecureStoreBackend = {
          getItemAsync: async (key) => {
            if (failManifestRead && key === "catalog") {
              throw new Error("Keychain transiently locked");
            }
            return store.get(key) ?? null;
          },
          setItemAsync: async (key, value) => {
            if (delayFirstChunkWrite && key.endsWith(".0")) {
              delayFirstChunkWrite = false;
              firstWriteReached();
              await firstWriteGate;
            }
            store.set(key, value);
          },
          deleteItemAsync: async (key) => {
            store.delete(key);
          },
        };
        const storage = createChunkedMobileSecureStorage(backend, 128);

        const valueA = JSON.stringify({ version: "A", pad: "a".repeat(350) });
        const valueB = JSON.stringify({ version: "B", pad: "b".repeat(350) });

        // Launch two concurrent chunked writes to the same key; serialization prevents interleaving.
        const fiberA = yield* Effect.forkChild(storage.setItem("catalog", valueA));
        yield* Effect.promise(() => firstWriteStarted);
        const fiberB = yield* Effect.forkChild(storage.setItem("catalog", valueB));
        releaseFirstWrite();
        yield* Fiber.join(fiberA);
        yield* Fiber.join(fiberB);

        expect(yield* storage.getItem("catalog")).toBe(valueB);

        // If pre-write manifest read fails, setItem must reject instead of overwriting live chunks in place.
        failManifestRead = true;
        const writeErr = yield* storage.setItem("catalog", valueA).pipe(Effect.flip);
        expect(writeErr._tag).toBe("MobileSecureStorageError");

        failManifestRead = false;
        expect(yield* storage.getItem("catalog")).toBe(valueB);
      }),
  );
});
