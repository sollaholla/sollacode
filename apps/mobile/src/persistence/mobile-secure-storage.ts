import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

import { SerializedAsyncQueue } from "../lib/serialized-async-queue";

const MobileSecureStorageOperation = Schema.Literals(["read", "write", "delete"]);

/**
 * `expo-secure-store` enforces a 2048-byte UTF-8 per-key limit across iOS
 * Keychain and Android EncryptedSharedPreferences. Staying at 1800 UTF-8 bytes
 * per chunk leaves safe headroom for platform encoding overhead while keeping
 * multi-environment catalogs (including DPoP private JWKs) safely persisted.
 */
export const SECURE_STORE_CHUNK_MAX_BYTES = 1_800;
const CHUNK_MANIFEST_PREFIX = "__t3_chunked_v1__:";
const CHUNK_MANIFEST_PATTERN = /^__t3_chunked_v1__:(1|2):(\d+)$/u;

export interface RawSecureStoreBackend {
  readonly getItemAsync: (key: string) => Promise<string | null>;
  readonly setItemAsync: (key: string, value: string) => Promise<void>;
  readonly deleteItemAsync: (key: string) => Promise<void>;
}

export class MobileSecureStorageError extends Schema.TaggedErrorClass<MobileSecureStorageError>()(
  "MobileSecureStorageError",
  {
    operation: MobileSecureStorageOperation,
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile secure storage operation ${this.operation} failed for key ${this.key}.`;
  }
}

export class MobileSecureStorage extends Context.Service<
  MobileSecureStorage,
  {
    readonly getItem: (key: string) => Effect.Effect<string | null, MobileSecureStorageError>;
    readonly setItem: (key: string, value: string) => Effect.Effect<void, MobileSecureStorageError>;
    readonly removeItem: (key: string) => Effect.Effect<void, MobileSecureStorageError>;
  }
>()("@t3tools/mobile/persistence/MobileSecureStorage") {}

function utf8CodePointLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * Splits a string into UTF-8 byte-bounded chunks without ever breaking a
 * UTF-16 surrogate pair across chunk boundaries.
 */
export function splitUtf8Chunks(
  value: string,
  maxChunkBytes = SECURE_STORE_CHUNK_MAX_BYTES,
): ReadonlyArray<string> {
  if (value.length === 0) return [""];
  const chunks: string[] = [];
  let chunkStart = 0;
  let chunkBytes = 0;
  let index = 0;

  while (index < value.length) {
    const codePoint = value.codePointAt(index)!;
    const codeUnits = codePoint > 0xffff ? 2 : 1;
    const bytes = utf8CodePointLength(codePoint);
    if (chunkBytes + bytes > maxChunkBytes && index > chunkStart) {
      chunks.push(value.slice(chunkStart, index));
      chunkStart = index;
      chunkBytes = 0;
    }
    chunkBytes += bytes;
    index += codeUnits;
  }

  if (chunkStart < value.length) {
    chunks.push(value.slice(chunkStart));
  }
  return chunks;
}

function parseChunkManifest(
  raw: string | null,
): { readonly generation: 1 | 2; readonly count: number } | null {
  if (raw === null || !raw.startsWith(CHUNK_MANIFEST_PREFIX)) return null;
  const match = CHUNK_MANIFEST_PATTERN.exec(raw);
  if (!match) return null;
  const generation = match[1] === "2" ? 2 : 1;
  const count = Number(match[2]);
  if (!Number.isSafeInteger(count) || count < 1) return null;
  return { generation, count };
}

function chunkKey(baseKey: string, generation: 1 | 2, index: number): string {
  // Uses only [A-Za-z0-9._-], which expo-secure-store requires for all keys.
  return `${baseKey}.__c.${generation}.${index}`;
}

export function createChunkedMobileSecureStorage(
  backend: RawSecureStoreBackend,
  maxChunkBytes = SECURE_STORE_CHUNK_MAX_BYTES,
) {
  const keyQueues = new Map<string, { queue: SerializedAsyncQueue; pending: number }>();

  const runSerialized = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    let entry = keyQueues.get(key);
    if (!entry) {
      entry = { queue: new SerializedAsyncQueue(), pending: 0 };
      keyQueues.set(key, entry);
    }
    entry.pending += 1;
    try {
      return await entry.queue.run(operation);
    } finally {
      entry.pending -= 1;
      if (entry.pending === 0 && keyQueues.get(key) === entry) {
        keyQueues.delete(key);
      }
    }
  };

  const deleteChunkRange = async (
    baseKey: string,
    generation: 1 | 2,
    count: number,
  ): Promise<void> => {
    for (let index = 0; index < count; index += 1) {
      await backend.deleteItemAsync(chunkKey(baseKey, generation, index)).catch(() => undefined);
    }
  };

  return MobileSecureStorage.of({
    getItem: Effect.fn("MobileSecureStorage.getItem")((key) =>
      Effect.tryPromise({
        try: () =>
          runSerialized(key, async () => {
            const raw = await backend.getItemAsync(key);
            if (raw === null) return null;
            const manifest = parseChunkManifest(raw);
            if (!manifest) return raw;

            const parts: string[] = [];
            for (let index = 0; index < manifest.count; index += 1) {
              const part = await backend.getItemAsync(chunkKey(key, manifest.generation, index));
              if (part === null) {
                throw new Error(
                  `Missing chunk ${index + 1} of ${manifest.count} for secure storage key ${key}.`,
                );
              }
              parts.push(part);
            }
            return parts.join("");
          }),
        catch: (cause) => new MobileSecureStorageError({ operation: "read", key, cause }),
      }),
    ),
    setItem: Effect.fn("MobileSecureStorage.setItem")((key, value) =>
      Effect.tryPromise({
        try: () =>
          runSerialized(key, async () => {
            // Propagate pre-write manifest read errors rather than falling back to
            // generation 1 and overwriting live generation-1 chunks in place.
            const previousRaw = await backend.getItemAsync(key);
            const previousManifest = parseChunkManifest(previousRaw);
            const chunks = splitUtf8Chunks(value, maxChunkBytes);

            if (chunks.length === 1 && !value.startsWith(CHUNK_MANIFEST_PREFIX)) {
              await backend.setItemAsync(key, value);
              if (previousManifest) {
                await deleteChunkRange(key, previousManifest.generation, previousManifest.count);
              }
              return;
            }

            // Write all new chunks into the alternating generation before
            // committing the manifest so an interrupted write preserves the
            // previously committed generation intact.
            const nextGeneration: 1 | 2 = previousManifest?.generation === 1 ? 2 : 1;
            for (let index = 0; index < chunks.length; index += 1) {
              await backend.setItemAsync(chunkKey(key, nextGeneration, index), chunks[index]!);
            }
            await backend.setItemAsync(
              key,
              `${CHUNK_MANIFEST_PREFIX}${nextGeneration}:${chunks.length}`,
            );
            if (previousManifest) {
              await deleteChunkRange(key, previousManifest.generation, previousManifest.count);
            }
          }),
        catch: (cause) => new MobileSecureStorageError({ operation: "write", key, cause }),
      }),
    ),
    removeItem: Effect.fn("MobileSecureStorage.removeItem")((key) =>
      Effect.tryPromise({
        try: () =>
          runSerialized(key, async () => {
            let existingRaw: string | null = null;
            try {
              existingRaw = await backend.getItemAsync(key);
            } catch (cause) {
              console.warn(
                `[MobileSecureStorage] Failed reading existing chunk manifest before delete for "${key}":`,
                cause instanceof Error ? cause.message : String(cause),
              );
            }
            const existingManifest = parseChunkManifest(existingRaw);
            await backend.deleteItemAsync(key);
            if (existingManifest) {
              await deleteChunkRange(key, existingManifest.generation, existingManifest.count);
            }
          }),
        catch: (cause) => new MobileSecureStorageError({ operation: "delete", key, cause }),
      }),
    ),
  });
}

export const make = createChunkedMobileSecureStorage(SecureStore);

export const layer = Layer.succeed(MobileSecureStorage, make);
