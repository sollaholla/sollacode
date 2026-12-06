import * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  isAllowedCookieBrowserOrigin,
  resolveClientRemoteIp,
  resolvePublicRequestOrigin,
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

  it("ignores forwarded headers from untrusted non-loopback peers", () => {
    const req = fakeRequest({
      remoteAddress: "192.0.2.55",
      xForwardedProto: "https",
      xForwardedHost: "evil.example",
    });
    expect(resolvePublicRequestOrigin(req, new URL("http://192.0.2.10:3773/api/relay/env/x"))).toBe(
      "http://192.0.2.10:3773",
    );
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
