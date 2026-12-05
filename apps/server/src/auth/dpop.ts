import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";

import {
  ServerAuthDpopReplayKeyCalculationError,
  ServerAuthDpopReplayStateRecordError,
  ServerAuthInvalidCredentialError,
  type ServerAuthInternalError,
} from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

/**
 * Covers `DEFAULT_MAX_AGE_SECONDS` (300s) plus the 60s future clock-skew window
 * enforced by `verifyDpopProof`, so any proof older than this window is already
 * rejected before replay lookup.
 */
export const DPOP_REPLAY_TTL_MS = 360_000;
export const DPOP_REPLAY_MAX_ENTRIES = 16_384;

export interface DpopReplayCache {
  /** Returns `true` if the key is fresh and recorded; `false` on replay within TTL. */
  readonly record: (key: string, nowMs: number) => boolean;
  readonly size: () => number;
  readonly clear: () => void;
}

/**
 * Bounded, TTL-pruned in-memory DPoP replay cache. Avoids writing an unpruned
 * `.bin` file + `fsync` per authenticated request while keeping replay memory
 * strictly bounded.
 */
export function createDpopReplayCache(options?: {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}): DpopReplayCache {
  const ttlMs = options?.ttlMs ?? DPOP_REPLAY_TTL_MS;
  const maxEntries = options?.maxEntries ?? DPOP_REPLAY_MAX_ENTRIES;
  const entries = new Map<string, number>();

  const pruneExpired = (nowMs: number) => {
    for (const [entryKey, expiresAt] of entries) {
      if (expiresAt > nowMs) break;
      entries.delete(entryKey);
    }
  };

  return {
    record(key: string, nowMs: number): boolean {
      pruneExpired(nowMs);
      const existingExpiry = entries.get(key);
      if (existingExpiry !== undefined && existingExpiry > nowMs) {
        return false;
      }
      if (existingExpiry !== undefined) {
        entries.delete(key);
      }
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(key, nowMs + ttlMs);
      return true;
    },
    size: () => entries.size,
    clear: () => {
      entries.clear();
    },
  };
}

const defaultDpopReplayCache = createDpopReplayCache();

export const mapDpopReplayStoreError = (
  error: ServerSecretStore.SecretStoreError,
): ServerAuthInvalidCredentialError | ServerAuthInternalError =>
  ServerSecretStore.isSecretAlreadyExistsError(error)
    ? new ServerAuthInvalidCredentialError({
        diagnostic: "DPoP proof replayed.",
        cause: error,
      })
    : new ServerAuthDpopReplayStateRecordError({
        cause: error,
      });

export const verifyRequestDpopProof = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly expectedThumbprint?: string;
  readonly expectedAccessToken?: string;
  readonly replayCache?: DpopReplayCache;
}) =>
  Effect.gen(function* () {
    const proof = input.request.headers.dpop;
    const url = HttpServerRequest.toURL(input.request);
    if (Option.isNone(url)) {
      return yield* new ServerAuthInvalidCredentialError({
        diagnostic: "Invalid DPoP request URL.",
      });
    }
    const now = yield* DateTime.now;
    const result = verifyDpopProof({
      proof,
      method: input.request.method,
      url: url.value.href,
      nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
      ...(input.expectedThumbprint ? { expectedThumbprint: input.expectedThumbprint } : {}),
      ...(input.expectedAccessToken ? { expectedAccessToken: input.expectedAccessToken } : {}),
    });
    if (!result.ok) {
      return yield* new ServerAuthInvalidCredentialError({
        diagnostic: result.reason,
      });
    }
    const replayKey = yield* Crypto.Crypto.pipe(
      Effect.flatMap((crypto) =>
        crypto.digest("SHA-256", new TextEncoder().encode(`${result.thumbprint}:${result.jti}`)),
      ),
      Effect.map(Encoding.encodeBase64Url),
      Effect.mapError(
        (cause) =>
          new ServerAuthDpopReplayKeyCalculationError({
            cause,
          }),
      ),
    );
    const cache = input.replayCache ?? defaultDpopReplayCache;
    if (!cache.record(replayKey, now.epochMilliseconds)) {
      return yield* new ServerAuthInvalidCredentialError({
        diagnostic: "DPoP proof replayed.",
      });
    }
    return result.thumbprint;
  });
