import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import { describe } from "vite-plus/test";

import { isSecureHttpRequest } from "./auth/http.ts";
import {
  enforceMutatingRouteSecurity,
  isAllowedCookieBrowserOrigin,
  normalizeSecurityRoutePath,
  resolveClientRemoteIp,
  resolvePublicRequestOrigin,
  resolveTrustedRequestUrl,
} from "./httpSecurity.ts";

function fakeRequest(input: {
  readonly remoteAddress?: string | undefined;
  readonly xForwardedFor?: string | undefined;
  readonly xForwardedHost?: string | undefined;
  readonly xForwardedProto?: string | undefined;
}): HttpServerRequest.HttpServerRequest {
  return {
    headers: {
      ...(input.xForwardedFor ? { "x-forwarded-for": input.xForwardedFor } : {}),
      ...(input.xForwardedHost ? { "x-forwarded-host": input.xForwardedHost } : {}),
      ...(input.xForwardedProto ? { "x-forwarded-proto": input.xForwardedProto } : {}),
    },
    remoteAddress: input.remoteAddress ? Option.some(input.remoteAddress) : Option.none(),
    source: undefined,
  } as unknown as HttpServerRequest.HttpServerRequest;
}

describe("resolveClientRemoteIp", () => {
  it("uses the rightmost X-Forwarded-For entry behind a trusted loopback proxy to prevent spoofing", () => {
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      xForwardedFor: "198.51.100.7, 203.0.113.42, 100.64.0.9",
    });
    expect(resolveClientRemoteIp(req, "local")).toBe("100.64.0.9");
  });

  it("ignores X-Forwarded-For completely when the direct TCP peer is not loopback", () => {
    const req = fakeRequest({
      remoteAddress: "192.0.2.55",
      xForwardedFor: "100.64.0.9",
    });
    expect(resolveClientRemoteIp(req, "local")).toBe("192.0.2.55");
  });

  it("falls back to direct address or default when X-Forwarded-For is absent or blank", () => {
    expect(
      resolveClientRemoteIp(fakeRequest({ remoteAddress: "::1", xForwardedFor: " , " }), "local"),
    ).toBe("::1");
    expect(resolveClientRemoteIp(fakeRequest({}), "unknown")).toBe("unknown");
  });
});

describe("resolvePublicRequestOrigin", () => {
  it("uses X-Forwarded-Proto and X-Forwarded-Host behind a trusted loopback proxy", () => {
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      xForwardedProto: "https",
      xForwardedHost: "studio.example.ts.net",
    });
    expect(resolvePublicRequestOrigin(req, new URL("http://127.0.0.1:3773/api/relay/env/x"))).toBe(
      "https://studio.example.ts.net",
    );
  });

  it("ignores forwarded headers from untrusted non-loopback peers, including spoofed https protocol", () => {
    const req = fakeRequest({
      remoteAddress: "192.0.2.55",
      xForwardedProto: "https",
      xForwardedHost: "evil.example",
    });
    expect(resolvePublicRequestOrigin(req, new URL("http://192.0.2.10:3773/api/relay/env/x"))).toBe(
      "http://192.0.2.10:3773",
    );
    // Effect's HttpServerRequest.toURL derives https: from x-forwarded-proto
    // unconditionally; resolvePublicRequestOrigin must downgrade back to http:
    // for non-TLS direct connections from untrusted peers.
    expect(
      resolvePublicRequestOrigin(req, new URL("https://192.0.2.10:3773/api/assets/a.b/index.html")),
    ).toBe("http://192.0.2.10:3773");
  });

  it("uses X-Forwarded-Proto behind a trusted loopback proxy even without X-Forwarded-Host", () => {
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      xForwardedProto: "http, https",
    });
    expect(
      resolvePublicRequestOrigin(
        req,
        new URL("http://studio.example.ts.net/api/assets/a.b/index.html"),
      ),
    ).toBe("https://studio.example.ts.net");
  });

  it("uses the rightmost X-Forwarded-Host and X-Forwarded-Proto entries behind appending proxies", () => {
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      xForwardedProto: "http, https",
      xForwardedHost: "spoofed.example, studio.example.ts.net",
    });
    expect(resolvePublicRequestOrigin(req, new URL("http://127.0.0.1:3773/api/relay/env/x"))).toBe(
      "https://studio.example.ts.net",
    );

    expect(
      isAllowedCookieBrowserOrigin({
        originHeader: "https://spoofed.example",
        secFetchSiteHeader: "same-origin",
        requestUrl: new URL("http://127.0.0.1:3773/api/auth/logout"),
        forwardedHost: "spoofed.example, studio.example.ts.net",
        forwardedProto: "http, https",
        trustForwardedHeaders: true,
      }),
    ).toBe(false);

    expect(
      isAllowedCookieBrowserOrigin({
        originHeader: "https://studio.example.ts.net",
        secFetchSiteHeader: "same-origin",
        requestUrl: new URL("http://127.0.0.1:3773/api/auth/logout"),
        forwardedHost: "spoofed.example, studio.example.ts.net",
        forwardedProto: "http, https",
        trustForwardedHeaders: true,
      }),
    ).toBe(true);
  });
});

describe("resolveTrustedRequestUrl and isSecureHttpRequest", () => {
  it.effect("neutralizes X-Forwarded-Proto: https from untrusted non-loopback peers", () =>
    Effect.gen(function* () {
      const withUntrustedSocket = (
        webRequest: Request,
        originalUrl: string,
      ): HttpServerRequest.HttpServerRequest => {
        const base = HttpServerRequest.fromWeb(webRequest);
        const headers = base.headers;
        return Object.create(base, {
          headers: { value: headers, enumerable: true },
          method: { value: webRequest.method, enumerable: true },
          originalUrl: { value: originalUrl, enumerable: true },
          remoteAddress: { value: Option.some("192.0.2.55"), enumerable: true },
          source: {
            value: { socket: { encrypted: false, remoteAddress: "192.0.2.55" } },
            enumerable: true,
          },
        }) as HttpServerRequest.HttpServerRequest;
      };

      const untrustedRequest = withUntrustedSocket(
        new Request("http://192.0.2.10:3773/api/auth/browser-session", {
          method: "POST",
          headers: {
            host: "192.0.2.10:3773",
            origin: "http://192.0.2.10:3773",
            "x-forwarded-proto": "https",
          },
        }),
        "/api/auth/browser-session",
      );

      // Effect's toURL promotes x-forwarded-proto unconditionally, while our
      // trusted resolver and isSecureHttpRequest must restore plain http:.
      expect(resolveTrustedRequestUrl(untrustedRequest)?.protocol).toBe("http:");
      expect(isSecureHttpRequest(untrustedRequest)).toBe(false);

      const allowed = yield* enforceMutatingRouteSecurity(untrustedRequest, {
        method: "browser-session-cookie",
      }).pipe(Effect.result);
      expect(allowed._tag).toBe("Success");

      const spoofedHttpsOriginRequest = withUntrustedSocket(
        new Request("http://192.0.2.10:3773/api/auth/logout", {
          method: "POST",
          headers: {
            host: "192.0.2.10:3773",
            origin: "https://192.0.2.10:3773",
            "x-forwarded-proto": "https",
          },
        }),
        "/api/auth/logout",
      );

      const rejected = yield* enforceMutatingRouteSecurity(spoofedHttpsOriginRequest, {
        method: "browser-session-cookie",
      }).pipe(Effect.result);
      expect(rejected._tag).toBe("Failure");
    }),
  );
});

describe("normalizeSecurityRoutePath", () => {
  it("canonicalizes mixed case, percent-encoded path characters, query strings, and trailing slashes", () => {
    expect(normalizeSecurityRoutePath("/API/Auth/Renew/?foo=1#bar")).toBe("/api/auth/renew");
    expect(normalizeSecurityRoutePath("/%6fauth/%74oken")).toBe("/oauth/token");
    expect(normalizeSecurityRoutePath("/api/%61uth/pairing-token/")).toBe(
      "/api/auth/pairing-token",
    );
    expect(normalizeSecurityRoutePath("/WS/%4dedia?token=abc")).toBe("/ws/media");
    expect(normalizeSecurityRoutePath("/")).toBe("/");
  });

  it("fails closed on malformed percent-encoding, encoded separators, null bytes, and dot segments", () => {
    expect(normalizeSecurityRoutePath("/api/%ZZ/renew")).toBeNull();
    expect(normalizeSecurityRoutePath("/api%2fauth/renew")).toBeNull();
    expect(normalizeSecurityRoutePath("/api/%5cauth/renew")).toBeNull();
    expect(normalizeSecurityRoutePath("/api/%00auth/renew")).toBeNull();
    expect(normalizeSecurityRoutePath("/api/../auth/renew")).toBeNull();
    expect(normalizeSecurityRoutePath("/api/%2e%2e/auth/renew")).toBeNull();
    expect(normalizeSecurityRoutePath("/api/./auth/renew")).toBeNull();
  });
});
