import { describe, expect, it } from "vite-plus/test";

import { REDACTED_HOST, redactEndpointHost } from "./endpointRedaction.ts";

describe("redactEndpointHost", () => {
  // The reported shape: a reconnect banner published the LAN address of the
  // user's other machine, and that banner gets screenshotted.
  it("masks the host of a remote environment endpoint but keeps it actionable", () => {
    expect(redactEndpointHost("http://192.0.2.44:3773/.well-known/t3/environment")).toBe(
      `http://${REDACTED_HOST}:3773/.well-known/t3/environment`,
    );
  });

  it("masks named hosts too, not just literal addresses", () => {
    expect(redactEndpointHost("https://workstation.example.ts.net/api")).toBe(
      `https://${REDACTED_HOST}/api`,
    );
  });

  it("strips query strings and hash fragments so tickets, tokens, and PII never leak", () => {
    expect(
      redactEndpointHost(
        "https://workstation.example.ts.net:3773/ws?wsTicket=secret-ticket&token=abc&email=dev@example.com#frag",
      ),
    ).toBe(`https://${REDACTED_HOST}:3773/ws`);
    expect(redactEndpointHost("http://192.168.1.7:3773/probe?attempt=2")).toBe(
      `http://${REDACTED_HOST}:3773/probe`,
    );
  });

  it("masks signed /api/assets/<token> path segments", () => {
    expect(
      redactEndpointHost(
        "https://studio.example.ts.net/api/assets/payload.secret-sig/report.png?download=1",
      ),
    ).toBe(`https://${REDACTED_HOST}/api/assets/${REDACTED_HOST}/report.png`);
    expect(
      redactEndpointHost(
        "https://studio.example.ts.net/api/relay/env-1/api/assets/payload.secret-sig/index.html",
      ),
    ).toBe(`https://${REDACTED_HOST}/api/relay/env-1/api/assets/${REDACTED_HOST}/index.html`);
  });

  it("masks an IPv6 endpoint", () => {
    expect(redactEndpointHost("http://[fe80::1c2d:3e4f]:3773/health")).toBe(
      `http://${REDACTED_HOST}:3773/health`,
    );
  });

  it("falls back to masking bare hostnames, literal addresses, asset tokens, and query strings", () => {
    expect(redactEndpointHost("192.0.2.44:3773")).toBe(`${REDACTED_HOST}:3773`);
    expect(redactEndpointHost("[fe80::1c2d:3e4f]:3773")).toBe(`${REDACTED_HOST}:3773`);
    expect(redactEndpointHost("192.0.2.44:3773/ws?wsTicket=secret")).toBe(
      `${REDACTED_HOST}:3773/ws`,
    );
    expect(redactEndpointHost("studio-mac.tail1234.ts.net:5733")).toBe(`${REDACTED_HOST}:5733`);
    expect(redactEndpointHost("my-host.local:3773/api/assets/secret-tok?wsTicket=abc#frag")).toBe(
      `${REDACTED_HOST}:3773/api/assets/${REDACTED_HOST}`,
    );
    expect(redactEndpointHost("studio-mac.tail1234.ts.net/ws?token=1")).toBe(`${REDACTED_HOST}/ws`);
  });

  it("leaves an empty value alone", () => {
    expect(redactEndpointHost("")).toBe("");
  });

  it("redacts malformed/unparseable credentialed URLs and never echoes invalid >65535 ports", () => {
    expect(redactEndpointHost("redis://:my[pass]@cache-node:6379/0")).toBe(
      `redis://${REDACTED_HOST}:6379/0`,
    );
    expect(redactEndpointHost("https://user:p[w@[2001:db8::1]:8443/v1?tok=1")).toBe(
      `https://${REDACTED_HOST}:8443/v1`,
    );
    expect(redactEndpointHost("postgres://admin:123456")).toBe(`postgres://${REDACTED_HOST}`);
    expect(redactEndpointHost("postgres://admin:999999/db?token=abc")).toBe(
      `postgres://${REDACTED_HOST}/db`,
    );
    expect(redactEndpointHost("postgres://admin:supersecret@")).toBe(`postgres://${REDACTED_HOST}`);
    expect(redactEndpointHost("admin:999999")).toBe(REDACTED_HOST);
  });
});
