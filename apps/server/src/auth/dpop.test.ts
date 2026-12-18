import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { DpopPublicJwk } from "@t3tools/shared/dpop";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";

import { createDpopReplayCache, verifyRequestDpopProof } from "./dpop.ts";

function signDpopProof(input: {
  readonly method: string;
  readonly url: string;
  readonly iat: number;
  readonly jti: string;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicJwk: DpopPublicJwk;
}): string {
  const header = Buffer.from(
    JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: input.publicJwk,
    }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      htm: input.method,
      htu: input.url,
      jti: input.jti,
      iat: input.iat,
    }),
  ).toString("base64url");
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: input.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function makeSocketRequest(input: {
  readonly webRequest: Request;
  readonly originalUrl: string;
  readonly remoteAddress: string;
  readonly encrypted?: boolean;
}): HttpServerRequest.HttpServerRequest {
  const base = HttpServerRequest.fromWeb(input.webRequest);
  const headers = base.headers;
  return Object.create(base, {
    headers: { value: headers, enumerable: true },
    method: { value: input.webRequest.method, enumerable: true },
    originalUrl: { value: input.originalUrl, enumerable: true },
    remoteAddress: { value: Option.some(input.remoteAddress), enumerable: true },
    source: {
      value: {
        socket: {
          encrypted: input.encrypted ?? false,
          remoteAddress: input.remoteAddress,
        },
      },
      enumerable: true,
    },
  }) as HttpServerRequest.HttpServerRequest;
}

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

describe("verifyRequestDpopProof", () => {
  it.effect(
    "ignores spoofed X-Forwarded-Proto: https from untrusted non-loopback peers while honoring trusted loopback proxies",
    () =>
      Effect.gen(function* () {
        const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
          namedCurve: "P-256",
        });
        const publicJwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
        const now = yield* DateTime.now;
        const iat = Math.floor(now.epochMilliseconds / 1_000);
        const replayCache = createDpopReplayCache();

        const httpsProof = signDpopProof({
          method: "POST",
          url: "https://192.0.2.10:3773/oauth/token",
          iat,
          jti: "untrusted-https-proof",
          privateKey,
          publicJwk,
        });
        const untrustedHttpsRequest = makeSocketRequest({
          webRequest: new Request("http://192.0.2.10:3773/oauth/token", {
            method: "POST",
            headers: {
              host: "192.0.2.10:3773",
              "x-forwarded-proto": "https",
              dpop: httpsProof,
            },
          }),
          originalUrl: "/oauth/token",
          remoteAddress: "192.0.2.55",
        });
        const untrustedHttpsResult = yield* verifyRequestDpopProof({
          request: untrustedHttpsRequest,
          replayCache,
        }).pipe(Effect.result);
        expect(untrustedHttpsResult._tag).toBe("Failure");

        const httpProof = signDpopProof({
          method: "POST",
          url: "http://192.0.2.10:3773/oauth/token",
          iat,
          jti: "untrusted-http-proof",
          privateKey,
          publicJwk,
        });
        const untrustedHttpRequest = makeSocketRequest({
          webRequest: new Request("http://192.0.2.10:3773/oauth/token", {
            method: "POST",
            headers: {
              host: "192.0.2.10:3773",
              "x-forwarded-proto": "https",
              dpop: httpProof,
            },
          }),
          originalUrl: "/oauth/token",
          remoteAddress: "192.0.2.55",
        });
        const untrustedHttpResult = yield* verifyRequestDpopProof({
          request: untrustedHttpRequest,
          replayCache,
        }).pipe(Effect.result);
        expect(untrustedHttpResult._tag).toBe("Success");

        const trustedProxyProof = signDpopProof({
          method: "POST",
          url: "https://studio.example.ts.net/oauth/token",
          iat,
          jti: "trusted-proxy-https-proof",
          privateKey,
          publicJwk,
        });
        const trustedProxyRequest = makeSocketRequest({
          webRequest: new Request("http://studio.example.ts.net/oauth/token", {
            method: "POST",
            headers: {
              host: "studio.example.ts.net",
              "x-forwarded-proto": "https",
              dpop: trustedProxyProof,
            },
          }),
          originalUrl: "/oauth/token",
          remoteAddress: "127.0.0.1",
        });
        const trustedProxyResult = yield* verifyRequestDpopProof({
          request: trustedProxyRequest,
          replayCache,
        }).pipe(Effect.result);
        expect(trustedProxyResult._tag).toBe("Success");

        // Loopback proxy that preserves local Host while setting X-Forwarded-Host:
        // rightmost forwarded host must match the DPoP htu claim.
        const forwardedHostProof = signDpopProof({
          method: "POST",
          url: "https://studio.example.ts.net/oauth/token",
          iat,
          jti: "trusted-proxy-forwarded-host-proof",
          privateKey,
          publicJwk,
        });
        const forwardedHostRequest = makeSocketRequest({
          webRequest: new Request("http://127.0.0.1:3773/oauth/token", {
            method: "POST",
            headers: {
              host: "127.0.0.1:3773",
              "x-forwarded-host": "spoof.example, studio.example.ts.net",
              "x-forwarded-proto": "https",
              dpop: forwardedHostProof,
            },
          }),
          originalUrl: "/oauth/token",
          remoteAddress: "127.0.0.1",
        });
        const forwardedHostResult = yield* verifyRequestDpopProof({
          request: forwardedHostRequest,
          replayCache,
        }).pipe(Effect.result);
        expect(forwardedHostResult._tag).toBe("Success");

        // Untrusted non-loopback peer sending X-Forwarded-Host must NOT match the spoofed host.
        const spoofedForwardedHostProof = signDpopProof({
          method: "POST",
          url: "http://spoof.example/oauth/token",
          iat,
          jti: "untrusted-forwarded-host-proof",
          privateKey,
          publicJwk,
        });
        const spoofedForwardedHostRequest = makeSocketRequest({
          webRequest: new Request("http://192.0.2.10:3773/oauth/token", {
            method: "POST",
            headers: {
              host: "192.0.2.10:3773",
              "x-forwarded-host": "spoof.example",
              dpop: spoofedForwardedHostProof,
            },
          }),
          originalUrl: "/oauth/token",
          remoteAddress: "192.0.2.55",
        });
        const spoofedForwardedHostResult = yield* verifyRequestDpopProof({
          request: spoofedForwardedHostRequest,
          replayCache,
        }).pipe(Effect.result);
        expect(spoofedForwardedHostResult._tag).toBe("Failure");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
