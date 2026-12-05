import * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import { describe, expect, it } from "vite-plus/test";

import { resolveClientRemoteIp } from "./httpSecurity.ts";

function fakeRequest(input: {
  readonly remoteAddress?: string | undefined;
  readonly xForwardedFor?: string | undefined;
}): HttpServerRequest.HttpServerRequest {
  return {
    headers: input.xForwardedFor ? { "x-forwarded-for": input.xForwardedFor } : {},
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
