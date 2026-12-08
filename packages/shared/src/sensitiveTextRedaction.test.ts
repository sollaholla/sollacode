import { describe, expect, it } from "vite-plus/test";

import {
  containsInlineSensitiveText,
  extractInlineSensitiveSegments,
  formatRedactedSensitivePlaceholder,
  isSensitiveRemoteUrl,
  redactSensitiveEndpoints,
  redactSensitiveTextInline,
  resolveRemoteProjectDisplayPresentation,
} from "./sensitiveTextRedaction.ts";

describe("sensitiveTextRedaction", () => {
  it("flags private hosts, IPs, Tailscale hosts, SSH authorities, and credentialed URLs", () => {
    for (const sensitive of [
      "http://10.0.0.42/acme/repo.git",
      "https://192.168.1.10:8443/acme/repo.git",
      "https://[::1]/acme/repo.git",
      "https://studio-mac.tailnet.ts.net/acme/repo.git",
      "https://git.corp.internal/acme/repo.git",
      "https://studio.local/acme/repo.git",
      "http://localhost:3000/acme/repo.git",
      "ssh://git@github.com/acme/repo.git",
      "git@studio-mac.internal:acme/repo.git",
      "https://work@example.com/acme/repo.git",
    ]) {
      expect(isSensitiveRemoteUrl(sensitive), sensitive).toBe(true);
    }
  });

  it("allows standard public HTTPS repository URLs and owner/repo titles without redaction", () => {
    for (const safe of [
      "https://github.com/acme/studio-app.git",
      "https://gitlab.com/acme/studio-app",
      "acme/studio-app",
      "Git repository",
      "",
      null,
      undefined,
    ]) {
      expect(isSensitiveRemoteUrl(safe), String(safe)).toBe(false);
    }
  });

  it("replaces duplicate sensitive clone URL titles with a safe label and redacts independent sensitive titles", () => {
    expect(
      resolveRemoteProjectDisplayPresentation({
        title: "http://10.0.0.42/acme/repo.git",
        remoteUrl: "http://10.0.0.42/acme/repo.git",
      }),
    ).toEqual({
      title: "Git repository",
      redactTitle: false,
      remoteUrl: "http://10.0.0.42/acme/repo.git",
      redactRemoteUrl: true,
    });

    expect(
      resolveRemoteProjectDisplayPresentation({
        title: "git@internal.corp:acme/repo.git",
        remoteUrl: "ssh://git@internal.corp/acme/repo.git",
      }),
    ).toEqual({
      title: "git@internal.corp:acme/repo.git",
      redactTitle: true,
      remoteUrl: "ssh://git@internal.corp/acme/repo.git",
      redactRemoteUrl: true,
    });

    expect(
      resolveRemoteProjectDisplayPresentation({
        title: "acme/studio-app",
        remoteUrl: "https://github.com/acme/studio-app.git",
      }),
    ).toEqual({
      title: "acme/studio-app",
      redactTitle: false,
      remoteUrl: "https://github.com/acme/studio-app.git",
      redactRemoteUrl: false,
    });
  });

  it("deterministically masks sensitive text while preserving structural punctuation", () => {
    const masked = formatRedactedSensitivePlaceholder("work@example.com");
    expect(masked).not.toBe("work@example.com");
    expect(masked).toContain("@");
    expect(masked).toContain(".");
    expect(formatRedactedSensitivePlaceholder("work@example.com")).toBe(masked);
  });

  it("extracts full RFC 4291 IPv6 addresses, IPv4, emails, and private hosts without leaking prefixes or mangling timestamps", () => {
    expect(extractInlineSensitiveSegments("Connected to 2001:db8::1 and mac-mini.local")).toEqual([
      { text: "Connected to ", sensitive: false },
      { text: "2001:db8::1", sensitive: true },
      { text: " and ", sensitive: false },
      { text: "mac-mini.local", sensitive: true },
    ]);

    expect(extractInlineSensitiveSegments("Host fe80::1 or [2001:db8::1] or [::1]")).toEqual([
      { text: "Host ", sensitive: false },
      { text: "fe80::1", sensitive: true },
      { text: " or ", sensitive: false },
      { text: "[2001:db8::1]", sensitive: true },
      { text: " or ", sensitive: false },
      { text: "[::1]", sensitive: true },
    ]);

    expect(
      extractInlineSensitiveSegments(
        "Prefix 2001:db8:: and mapped ::ffff:192.0.2.1 and fe80::1%en0",
      ),
    ).toEqual([
      { text: "Prefix ", sensitive: false },
      { text: "2001:db8::", sensitive: true },
      { text: " and mapped ", sensitive: false },
      { text: "::ffff:192.0.2.1", sensitive: true },
      { text: " and ", sensitive: false },
      { text: "fe80::1%en0", sensitive: true },
    ]);

    expect(
      extractInlineSensitiveSegments(
        "Full 2001:db8:85a3::8a2e:370:7334 and 2001:0db8:85a3:0000:0000:8a2e:0370:7334",
      ),
    ).toEqual([
      { text: "Full ", sensitive: false },
      { text: "2001:db8:85a3::8a2e:370:7334", sensitive: true },
      { text: " and ", sensitive: false },
      { text: "2001:0db8:85a3:0000:0000:8a2e:0370:7334", sensitive: true },
    ]);

    expect(extractInlineSensitiveSegments("Email alice@example.com.")).toEqual([
      { text: "Email ", sensitive: false },
      { text: "alice@example.com", sensitive: true },
      { text: ".", sensitive: false },
    ]);
    expect(extractInlineSensitiveSegments("Link-local fe80::1%en0.")).toEqual([
      { text: "Link-local ", sensitive: false },
      { text: "fe80::1%en0", sensitive: true },
      { text: ".", sensitive: false },
    ]);

    // Colon-prefixed IPv6 (including labels ending in hex digits and :: addresses),
    // RFC 4291 IPv4-embedded/compatible IPv6, mailto:, .home.arpa, and schemeless remotes.
    expect(extractInlineSensitiveSegments("IP:2001:db8::1 host:fe80::1")).toEqual([
      { text: "IP:", sensitive: false },
      { text: "2001:db8::1", sensitive: true },
      { text: " host:", sensitive: false },
      { text: "fe80::1", sensitive: true },
    ]);
    expect(extractInlineSensitiveSegments("addr:2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toEqual([
      { text: "addr:", sensitive: false },
      { text: "2001:0db8:85a3:0000:0000:8a2e:0370:7334", sensitive: true },
    ]);
    for (const [input, prefix, ip] of [
      ["ipv6:2001:db8::1", "ipv6:", "2001:db8::1"],
      ["remote:2001:db8::1", "remote:", "2001:db8::1"],
      ["node:fe80::1", "node:", "fe80::1"],
      ["src:2001:db8::1", "src:", "2001:db8::1"],
      ["bind:fe80::1", "bind:", "fe80::1"],
      ["mac:fe80::1", "mac:", "fe80::1"],
      ["deadbeef:2001:db8::1", "deadbeef:", "2001:db8::1"],
      ["IP:::1", "IP:", "::1"],
      ["bind:::1", "bind:", "::1"],
      ["db:::1", "db:", "::1"],
      ["a:::1", "a:", "::1"],
      [
        "db:2001:0db8:85a3:0000:0000:8a2e:0370:7334",
        "db:",
        "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
      ],
      [
        "123:2001:0db8:85a3:0000:0000:8a2e:0370:7334",
        "123:",
        "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
      ],
      ["db:2001:db8:85a3:0:0:8a2e:192.0.2.1", "db:", "2001:db8:85a3:0:0:8a2e:192.0.2.1"],
      ["host:::ffff:192.0.2.1", "host:", "::ffff:192.0.2.1"],
    ] as const) {
      expect(extractInlineSensitiveSegments(input), input).toEqual([
        { text: prefix, sensitive: false },
        { text: ip, sensitive: true },
      ]);
    }
    for (const schemeless of [
      "192.168.1.50/repo.git",
      "my-mac.ts.net/repo.git",
      "[2001:db8::1]:2222/repo.git",
      "localhost/repo.git",
    ]) {
      expect(isSensitiveRemoteUrl(schemeless), schemeless).toBe(true);
    }
    expect(
      extractInlineSensitiveSegments(
        "NAT64 64:ff9b:0:0:0:0:192.0.2.1 compat ::192.0.2.1 full 2001:db8:0:0:0:0:192.0.2.1",
      ),
    ).toEqual([
      { text: "NAT64 ", sensitive: false },
      { text: "64:ff9b:0:0:0:0:192.0.2.1", sensitive: true },
      { text: " compat ", sensitive: false },
      { text: "::192.0.2.1", sensitive: true },
      { text: " full ", sensitive: false },
      { text: "2001:db8:0:0:0:0:192.0.2.1", sensitive: true },
    ]);
    expect(
      extractInlineSensitiveSegments("connect to my-mac.home.arpa or mailto:alice@example.com"),
    ).toEqual([
      { text: "connect to ", sensitive: false },
      { text: "my-mac.home.arpa", sensitive: true },
      { text: " or mailto:", sensitive: false },
      { text: "alice@example.com", sensitive: true },
    ]);
    expect(isSensitiveRemoteUrl("https://my-mac.home.arpa/repo.git")).toBe(true);

    // Linear-time guard against ReDoS on large non-matching tokens.
    const startedAt = performance.now();
    expect(containsInlineSensitiveText(`${"a".repeat(25_000)}!`)).toBe(false);
    expect(containsInlineSensitiveText(`a@${"a".repeat(25_000)}!`)).toBe(false);
    expect(containsInlineSensitiveText(`${"a.".repeat(10_000)}!`)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(100);

    // Timestamps and C++/Rust scopes must never false-positive as IPv6 addresses.
    for (const benign of [
      "Meeting at 12:30:45 or 09:05:00",
      "2026-10-01T12:00:00Z",
      "a:b:c and foo::bar and std::bad",
      "Studio Mac",
    ]) {
      expect(containsInlineSensitiveText(benign), benign).toBe(false);
      expect(redactSensitiveTextInline(benign), benign).toBe(benign);
    }

    const redacted = redactSensitiveTextInline(
      "Alert from alice@example.com via 2001:db8::1 (studio.ts.net).",
    );
    expect(redacted).not.toContain("alice@example.com");
    expect(redacted).not.toContain("2001:db8");
    expect(redacted).not.toContain("studio.ts.net");
    expect(redacted.endsWith(").")).toBe(true);
  });

  it("redacts IPv6/bracketed credentialed URLs, query tokens, SCP asset tokens, and colon-prefixed SCP hosts", () => {
    for (const [input, forbidden] of [
      [
        "postgres://admin:supersecret@[2001:db8::1]:5432/prod ok",
        ["admin", "supersecret", "2001:db8"],
      ],
      [
        "https://admin:supersecret@[2001:db8::1]/panel?ticket=xyz ok",
        ["admin", "supersecret", "2001:db8", "ticket=xyz"],
      ],
      ["https://[::1]:8443/api?token=secret123 ok", ["::1", "secret123"]],
      ["redis://:my[pass]@cache-node:6379/0 ok", ["my[pass]", "cache-node"]],
      ["postgres://admin:supersecret@ ok", ["admin", "supersecret"]],
      ["git@prod-box:/api/assets/secret-token-xyz ok", ["prod-box", "secret-token-xyz"]],
      ["ssh:git@prod-box:org/repo.git ok", ["git@prod-box", "prod-box"]],
      ["origin:git@prod-box:org/repo.git ok", ["git@prod-box", "prod-box"]],
    ] as const) {
      const out = redactSensitiveEndpoints(input);
      for (const secret of forbidden) {
        expect(out, `${input} leaked ${secret}`).not.toContain(secret);
      }
    }

    const sentenceAsset = redactSensitiveEndpoints("See /api/assets/secret-token-123. Next");
    expect(sentenceAsset).toBe("See /api/assets/•••••. Next");
  });
});
