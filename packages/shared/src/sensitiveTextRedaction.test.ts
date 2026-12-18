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
    containsInlineSensitiveText("warmup a@b.c");
    const startedAt = performance.now();
    expect(containsInlineSensitiveText(`${"a".repeat(25_000)}!`)).toBe(false);
    expect(containsInlineSensitiveText(`a@${"a".repeat(25_000)}!`)).toBe(false);
    expect(containsInlineSensitiveText(`${"a.".repeat(10_000)}!`)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(1_000);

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
      ["https://user:p[w@10.0.0.1/secret?tok=1 ok", ["user", "p[w", "10.0.0.1", "tok=1"]],
      ["https://user:p]w@10.0.0.1/secret?tok=1 ok", ["user", "p]w", "10.0.0.1", "tok=1"]],
      ["https://user:p(w)@10.0.0.1/v1?token=abc ok", ["user", "p(w)", "10.0.0.1", "token=abc"]],
      ["https://[2001:db8::1]:8443/v1(foo)?token=abc ok", ["2001:db8", "token=abc"]],
      ["postgres://admin:999999/db?token=abc ok", ["admin", "999999", "token=abc"]],
      ["git@[2001:db8::1]:org/repo.git ok", ["git@", "2001:db8"]],
      ["path/git@prod-box:org/repo.git ok", ["git@prod-box", "prod-box"]],
      [
        "https://10.0.0.5/users/alice@example.com/profile ok",
        ["10.0.0.5", "alice@example.com", "example.com"],
      ],
      ["git@prod-box:alice@example.com/repo.git ok", ["prod-box", "alice@example.com"]],
      ["https://host.local/path/192.168.1.99/status ok", ["host.local", "192.168.1.99"]],
      ["http://localhost.:5733/secret?tok=supersecret ok", ["localhost", "supersecret"]],
      ["http://prod-box./api?token=supersecret ok", ["prod-box", "supersecret"]],
      ["http://mybox.ts.net.:3000/api?key=supersecret ok", ["mybox", "ts.net", "supersecret"]],
      ["http://mybox.local./api?token=supersecret ok", ["mybox", "local", "supersecret"]],
      ["http://app.localhost:5733/api?token=supersecret ok", ["app.localhost", "supersecret"]],
      ["http://app.localhost.:5733/api?token=supersecret ok", ["app.localhost", "supersecret"]],
      ["http://sub.app.localhost/secret?tok=supersecret ok", ["sub.app.localhost", "supersecret"]],
      [
        "https://public.example.org/login?next=https://admin:SuperSecretPass@prod-box/panel?token=xyz ok",
        ["admin:", "SuperSecretPass", "prod-box", "token=xyz"],
      ],
      [
        "https://public.example.org/login?next=https://admin:SuperSecretPass@prod-box/panel?cb=https://public2.example.org/ok&secret=SUPERSECRET ok",
        ["admin:", "SuperSecretPass", "prod-box", "cb=", "SUPERSECRET"],
      ],
      [
        "https://public.example.org/login?next=https://admin:SuperSecretPass@prod-box/panel#https://public2.example.org/ok&secret=SUPERSECRET ok",
        ["admin:", "SuperSecretPass", "prod-box", "SUPERSECRET"],
      ],
      [
        "https://public.example.org/login?next=https://admin:SuperSecretPass@public.example.com/secret?token=xyz ok",
        ["admin:", "SuperSecretPass", "token=xyz"],
      ],
      [
        "git@[fe80::1%eth0]:org/repo.git?token=secret ok",
        ["git@", "fe80::1", "eth0", "token=secret"],
      ],
    ] as const) {
      const out = redactSensitiveEndpoints(input);
      const inlineOut = redactSensitiveTextInline(input);
      for (const secret of forbidden) {
        expect(out, `redactSensitiveEndpoints(${input}) leaked ${secret}`).not.toContain(secret);
        expect(inlineOut, `redactSensitiveTextInline(${input}) leaked ${secret}`).not.toContain(
          secret,
        );
      }
    }

    // Trailing-dot public FQDNs stay non-sensitive while `*.localhost` and trailing-dot local/private FQDNs are sensitive.
    expect(isSensitiveRemoteUrl("https://example.com./docs")).toBe(false);
    expect(isSensitiveRemoteUrl("http://localhost.:5733/secret")).toBe(true);
    expect(isSensitiveRemoteUrl("http://app.localhost:5733/api")).toBe(true);
    expect(isSensitiveRemoteUrl("http://app.localhost.:5733/api")).toBe(true);
    expect(isSensitiveRemoteUrl("http://mybox.ts.net.:3000/api")).toBe(true);
    expect(containsInlineSensitiveText("Connect to app.localhost now")).toBe(true);
    expect(redactSensitiveEndpoints("git@[fe80::1%eth0]:org/repo.git?token=secret")).toBe(
      "•••••:org/repo.git",
    );
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?a=https://public1.example.org/ok&b=https://admin:pw@prod-box/panel?tok=1",
      ),
    ).toBe(
      "https://public.example.org/login?a=https://public1.example.org/ok&b=https://•••••/panel",
    );
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://admin:SuperSecretPass@prod-box/panel?cb=https://public2.example.org/ok&secret=SUPERSECRET",
      ),
    ).toBe("https://public.example.org/login?next=https://•••••/panel");

    // Digit + separator prefixes (`1.https://`, `123-https://`, `42+https://`, `?q=123+https://`) still redact,
    // while `123https://` without separator does not false-match.
    for (const prefixed of [
      "1.https://admin:SuperSecretPass@prod-box/panel?tok=SUPERSECRET",
      "123-https://admin:SuperSecretPass@prod-box/panel?tok=SUPERSECRET",
      "42+https://admin:SuperSecretPass@prod-box/panel?tok=SUPERSECRET",
      "https://public.example.org/?q=123+https://admin:SuperSecretPass@prod-box/panel?tok=SUPERSECRET",
      "https://public.example.org/?q=1.https://admin:SuperSecretPass@prod-box/panel?tok=SUPERSECRET",
    ]) {
      const ep = redactSensitiveEndpoints(prefixed);
      const inline = redactSensitiveTextInline(prefixed);
      for (const sec of ["SuperSecretPass", "prod-box", "SUPERSECRET"]) {
        expect(ep, `${prefixed} leaked ${sec}`).not.toContain(sec);
        expect(inline, `${prefixed} inline leaked ${sec}`).not.toContain(sec);
      }
    }

    // Path-embedded nested URLs strip trailing secrets while sibling outer `&` params stay intact.
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://admin:SuperSecretPass@prod-box/proxy/https://public2.example.org/ok?secret=SUPERSECRET",
      ),
    ).toBe(
      "https://public.example.org/login?next=https://•••••/proxy/https://public2.example.org/ok",
    );
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://10.0.0.1/panel&other=foo?bar=1",
      ),
    ).toBe("https://public.example.org/login?next=https://•••••/panel&other=foo?bar=1");
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://10.0.0.1/panel&a=1?b=https://public2.example.org/ok",
      ),
    ).toBe(
      "https://public.example.org/login?next=https://•••••/panel&a=1?b=https://public2.example.org/ok",
    );

    // Path-embedded nested URLs with `#...&secret=...` fragments never leak trailing `&` tokens,
    // while `&ref=home#outer` preceding `#` stays intact.
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://10.0.0.1/proxy/https://public2.example.org/ok#access_token=AAA&refresh_token=BBB",
      ),
    ).toBe(
      "https://public.example.org/login?next=https://•••••/proxy/https://public2.example.org/ok",
    );
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://10.0.0.1/proxy/https://public2.example.org/ok#frag&secret=SUPERSECRET",
      ),
    ).toBe(
      "https://public.example.org/login?next=https://•••••/proxy/https://public2.example.org/ok",
    );
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://10.0.0.1/panel#access_token=AAA&refresh_token=BBB",
      ),
    ).toBe("https://public.example.org/login?next=https://•••••/panel");
    expect(
      redactSensitiveEndpoints(
        "https://public.example.org/login?next=https://10.0.0.1/proxy/https://public2.example.org/ok&ref=home#outer",
      ),
    ).toBe(
      "https://public.example.org/login?next=https://•••••/proxy/https://public2.example.org/ok&ref=home#outer",
    );

    // Sensitive URLs and SCP authorities nested inside an already-sensitive URL pathname also redact cleanly.
    for (const [nestedSensitive, forbidden] of [
      [
        "https://admin:SuperSecretPass@prod-box/proxy/https://user:TOPSECRET@prod-box-2/ok",
        ["SuperSecretPass", "prod-box", "user", "TOPSECRET", "prod-box-2"],
      ],
      [
        "https://public.example.org/login?next=https://admin:SuperSecretPass@prod-box/proxy/https://user:TOPSECRET@prod-box-2/ok",
        ["SuperSecretPass", "prod-box", "user", "TOPSECRET", "prod-box-2"],
      ],
      ["https://10.0.0.1/proxy/http://localhost:5733/admin", ["10.0.0.1", "localhost"]],
      [
        "https://10.0.0.1/proxy/ssh://git@private-git/org/repo",
        ["10.0.0.1", "git@", "private-git"],
      ],
      [
        "https://10.0.0.1/proxy/https://admin:TOPSECRET@public.example.com/ok",
        ["10.0.0.1", "admin", "TOPSECRET"],
      ],
      ["https://10.0.0.1/proxy/git@prod-box:org/repo", ["10.0.0.1", "git@", "prod-box"]],
      [
        "https://public.example.org/open?repo=git@prod-box:org/repo&next=https://10.0.0.1/ok",
        ["git@", "prod-box", "10.0.0.1"],
      ],
      [
        "https://public.example.org/open?a=git@prod-box:org/repo1&b=git@prod-box-2:org/repo2",
        ["git@", "prod-box", "prod-box-2"],
      ],
      [
        "https://10.0.0.1/proxy/https://10.0.0.2/git@prod-box:org/repo",
        ["10.0.0.1", "10.0.0.2", "git@", "prod-box"],
      ],
      [
        "https://public.example.org/open?next=https://10.0.0.1/proxy/https://10.0.0.2/git@prod-box:org/repo",
        ["10.0.0.1", "10.0.0.2", "git@", "prod-box"],
      ],
      [
        "https://10.0.0.1/proxy/git@prod-box:org/https://admin:TOPSECRET@prod-box-2/ok",
        ["10.0.0.1", "git@", "prod-box", "admin", "TOPSECRET", "prod-box-2"],
      ],
      [
        "git@prod-box:org/https://admin:TOPSECRET@prod-box-2/ok",
        ["git@", "prod-box", "admin", "TOPSECRET", "prod-box-2"],
      ],
      [
        "_https://admin:SuperSecretPass@prod-box/panel?token=SUPERSECRET_",
        ["admin", "SuperSecretPass", "prod-box", "SUPERSECRET"],
      ],
      [
        "__https://admin:SuperSecretPass@prod-box/panel?token=SUPERSECRET__",
        ["admin", "SuperSecretPass", "prod-box", "SUPERSECRET"],
      ],
      ["Visit _http://localhost:5733/admin?token=SUPERSECRET_ now", ["localhost", "SUPERSECRET"]],
      ["Visit _http://10.0.0.1/admin?token=SUPERSECRET_ now", ["10.0.0.1", "SUPERSECRET"]],
    ] as const) {
      const ep = redactSensitiveEndpoints(nestedSensitive);
      const inline = redactSensitiveTextInline(nestedSensitive);
      for (const secret of forbidden) {
        expect(ep, `ep(${nestedSensitive}) leaked ${secret}`).not.toContain(secret);
        expect(inline, `inline(${nestedSensitive}) leaked ${secret}`).not.toContain(secret);
      }
    }

    // Query `?`/`&` delimiters before SCP authorities must stay intact instead of being swallowed.
    expect(redactSensitiveEndpoints("https://public.example.org/open?git@prod-box:org/repo")).toBe(
      "https://public.example.org/open?•••••:org/repo",
    );
    expect(redactSensitiveEndpoints("?a=1&git@prod-box:org/repo")).toBe("?a=1&•••••:org/repo");
    expect(redactSensitiveEndpoints("git@prod-box:org/repo?a=1&secret=SUPERSECRET")).toBe(
      "•••••:org/repo",
    );

    // Public multi-label domains and snake_case code identifiers must NOT be over-redacted.
    for (const safeValue of [
      "https://app.localhost.example.com/docs",
      "https://api.internal.example.com/v1/status",
      "https://foo.local.example.com/page",
      "config.internal_port",
      "this.local_state",
      "user.home_dir",
      "app.localhost_env",
      "my_app.local",
    ]) {
      expect(redactSensitiveEndpoints(safeValue), safeValue).toBe(safeValue);
      expect(redactSensitiveTextInline(safeValue), safeValue).toBe(safeValue);
      expect(containsInlineSensitiveText(safeValue), safeValue).toBe(false);
    }

    // Scheme scanning, nested-path redaction, and multi-pass span dedup stay strictly O(n) on 60–120 KB inputs.
    const nestedStart = performance.now();
    const evilNested = `https://public.example.org/?${"a=https://public.example.org/".repeat(2_000)}`;
    const evilDashed = `${"a-".repeat(30_000)} https://public.example.org/docs`;
    const evilNestedAlpha = `https://public.example.org/?${"a".repeat(60_000)}=https://public.example.org/`;
    const evilPathChain = `https://10.0.0.1${"/p/https://10.0.0.1".repeat(2_000)}`;
    const denseScp = "a@b:c ".repeat(10_000);
    const denseAssets = "/api/assets/x ".repeat(4_500);
    const denseMixed = `${"http://10.0.0.1/x ".repeat(2_000)}${"a@b:c ".repeat(5_000)}`;
    const denseAmpScp = `https://public.example.org/open?${"a=git@b:c&".repeat(6_000)}`;
    const denseSchemeScp = "git@b:c/https://public.example.org/".repeat(1_700);
    expect(redactSensitiveEndpoints(evilNested)).toBe(evilNested);
    expect(redactSensitiveEndpoints(evilDashed)).toBe(evilDashed);
    expect(redactSensitiveEndpoints(evilNestedAlpha)).toBe(evilNestedAlpha);
    expect(redactSensitiveEndpoints(evilPathChain)).not.toContain("10.0.0.1");
    expect(redactSensitiveEndpoints(denseScp)).not.toContain("a@b");
    expect(redactSensitiveEndpoints(denseAssets)).not.toContain("/x ");
    expect(redactSensitiveEndpoints(denseMixed)).not.toContain("10.0.0.1");
    expect(redactSensitiveEndpoints(denseAmpScp)).not.toContain("git@");
    expect(redactSensitiveEndpoints(denseSchemeScp)).not.toContain("git@");
    expect(performance.now() - nestedStart).toBeLessThan(2_000);

    // Preserve URL/delimiter boundaries while redacting embedded PII cleanly.
    expect(redactSensitiveEndpoints("See /api/assets/secret-token-123. Next")).toBe(
      "See /api/assets/•••••. Next",
    );
    expect(redactSensitiveEndpoints("foo,git@prod-box:org/repo.git")).toBe(
      "foo,•••••:org/repo.git",
    );
    expect(redactSensitiveEndpoints("foo;git@prod-box:org/repo.git")).toBe(
      "foo;•••••:org/repo.git",
    );
    expect(redactSensitiveEndpoints("path/git@prod-box:org/repo.git")).toBe(
      "path/•••••:org/repo.git",
    );
    expect(redactSensitiveEndpoints("git@[2001:db8::1]:org/repo.git")).toBe("•••••:org/repo.git");
    expect(redactSensitiveEndpoints("[label](https://admin:pw@[2001:db8::1]/path?k=1)")).toBe(
      "[label](https://•••••/path)",
    );
    expect(redactSensitiveEndpoints("(see https://host.internal:8080/x?tok=1])")).toBe(
      "(see https://•••••:8080/x])",
    );
    expect(redactSensitiveEndpoints("https://10.0.0.5/users/alice@example.com/profile")).toBe(
      "https://•••••/users/•••••/profile",
    );
    const publicEmailUrl = redactSensitiveTextInline(
      "https://public.example.org/path?email=alice@example.com",
    );
    expect(publicEmailUrl).toContain("https://public.example.org/path?email=");
    expect(publicEmailUrl).not.toContain("alice@example.com");
  });

  it("redacts Markdown-emphasized and brace-delimited bare-origin URLs and inline hosts/IPs without over-redacting snake_case or public paths", () => {
    // Bare-origin URLs wrapped in Markdown emphasis, strikethrough, braces, or prose punctuation
    const delimitedUrls: ReadonlyArray<readonly [string, string, string]> = [
      ["Visit _http://10.0.0.1_ now", "Visit _http://•••••/_ now", "10.0.0.1"],
      ["Visit _http://mybox.ts.net_ now", "Visit _http://•••••/_ now", "mybox.ts.net"],
      ["Visit __http://mybox.local__ now", "Visit __http://•••••/__ now", "mybox.local"],
      ["Visit _http://app.localhost_ now", "Visit _http://•••••/_ now", "app.localhost"],
      ["Visit _https://internal.corp_ now", "Visit _https://•••••/_ now", "internal.corp"],
      ["Visit *http://10.0.0.1* now", "Visit *http://•••••/* now", "10.0.0.1"],
      ["Visit **http://mybox.ts.net** now", "Visit **http://•••••/** now", "mybox.ts.net"],
      ["Visit ~~http://mybox.internal~~ now", "Visit ~~http://•••••/~~ now", "mybox.internal"],
      ["Visit {http://10.0.0.1} now", "Visit {http://•••••/} now", "10.0.0.1"],
      ["Visit **_http://10.0.0.1_**. now", "Visit **_http://•••••/_**. now", "10.0.0.1"],
      ["See _my server http://10.0.0.1_.", "See _my server http://•••••/_.", "10.0.0.1"],
      ["See **my server http://10.0.0.1.**", "See **my server http://•••••/.**", "10.0.0.1"],
      ["See _http://10.0.0.1_: offline", "See _http://•••••/_: offline", "10.0.0.1"],
      ["See _http://[fe80::1]_: offline", "See _http://•••••/_: offline", "fe80::1"],
      ["See https://10.0.0.1:8080_: offline", "See https://•••••:8080/_: offline", "10.0.0.1"],
      [
        "Visit _https://admin:pw@prod-box/panel?token=SUPERSECRET_ now",
        "Visit _https://•••••/panel_ now",
        "SUPERSECRET",
      ],
      [
        "Visit _https://public.example.org/open?next=https://10.0.0.1_ now",
        "Visit _https://public.example.org/open?next=https://•••••/_ now",
        "10.0.0.1",
      ],
      [
        "Visit **https://public.example.org/open?next=https://mybox.ts.net** now",
        "Visit **https://public.example.org/open?next=https://•••••/** now",
        "mybox.ts.net",
      ],
      [
        "See **visit https://public.example.org/open?next=https://mybox.ts.net**",
        "See **visit https://public.example.org/open?next=https://•••••/**",
        "mybox.ts.net",
      ],
      [
        "Visit https://public.example.org/open?next=_https://10.0.0.1_ now",
        "Visit https://public.example.org/open?next=_https://•••••/_ now",
        "10.0.0.1",
      ],
      [
        "Visit _https://public.example.org/open?next=https://10.0.0.1/foo_bar__ now",
        "Visit _https://public.example.org/open?next=https://•••••/foo_bar__ now",
        "10.0.0.1",
      ],
      ["https://10.0.0.1/foo_bar_", "https://•••••/foo_bar_", "10.0.0.1"],
    ];

    for (const [input, expectedEndpoints, secret] of delimitedUrls) {
      expect(redactSensitiveEndpoints(input), input).toBe(expectedEndpoints);
      const inlineRedacted = redactSensitiveTextInline(input);
      expect(inlineRedacted, input).not.toContain(secret);
      expect(inlineRedacted, input).not.toBe(input);
    }

    // Direct defense-in-depth URL classifier checks on trailing non-DNS delimiters.
    for (const raw of [
      "http://10.0.0.1_",
      "https://mybox.ts.net*",
      "http://mybox.local~",
      "http://10.0.0.1}",
    ]) {
      expect(isSensitiveRemoteUrl(raw), raw).toBe(true);
    }

    // Underscore- and Markdown-emphasized inline IPv4, IPv6, and private host tokens.
    const emphasizedInlineTokens: ReadonlyArray<readonly [string, string]> = [
      ["Visit _10.0.0.1_ now", "10.0.0.1"],
      ["Visit __192.168.1.50__ now", "192.168.1.50"],
      ["Visit _mybox.ts.net_ now", "mybox.ts.net"],
      ["Visit __mybox.local__ now", "mybox.local"],
      ["Visit ___mybox.local___ now", "mybox.local"],
      ["Visit _fe80::1_ now", "fe80::1"],
      ["Visit _fe80::1%en0_ now", "fe80::1"],
      ["Visit _fe80::1%eth_0_ now", "fe80::1"],
      ["See _the host is mybox.ts.net_", "mybox.ts.net"],
    ];
    for (const [input, secret] of emphasizedInlineTokens) {
      expect(containsInlineSensitiveText(input), input).toBe(true);
      const redacted = redactSensitiveTextInline(input);
      expect(redacted, input).not.toContain(secret);
      expect(redacted.startsWith(input.slice(0, input.indexOf("_") + 1)), input).toBe(true);
      expect(redacted.endsWith(input.slice(input.lastIndexOf("_"))), input).toBe(true);
    }

    // Legitimate public URLs with underscores/braces and snake_case identifiers remain untouched.
    for (const safeValue of [
      "https://docs.example.com/foo_bar_",
      "_https://docs.example.com/guide_",
      "https://docs.example.com/items/{id}",
      "my_service.local_config",
      "app_host.internal_flag",
      "v1_2_3.home_page",
      "foo_bar.local",
      "a__b.local",
      "v1.2.3.4",
      "1.2.3.4beta",
    ]) {
      expect(redactSensitiveEndpoints(safeValue), safeValue).toBe(safeValue);
      expect(redactSensitiveTextInline(safeValue), safeValue).toBe(safeValue);
      expect(containsInlineSensitiveText(safeValue), safeValue).toBe(false);
    }

    // Linear-time guard for large underscore runs before nested URLs and IPv6 zone suffixes.
    redactSensitiveTextInline("warmup _http://10.0.0.1_");
    const startedAt = performance.now();
    const underscoreNested = `${"_".repeat(30_000)}https://public.example.org/open?${"a=https://public.example.org/&".repeat(2_000)}`;
    const zoneBacktrack = `fe80::1%${"a_".repeat(30_000)}:`;
    expect(redactSensitiveTextInline(underscoreNested)).toBe(underscoreNested);
    redactSensitiveTextInline(zoneBacktrack);
    expect(performance.now() - startedAt).toBeLessThan(1_500);
  });

  it("redacts percent-encoded nested OAuth redirects, typographic-quoted URLs, and Markdown table/emphasis wrappers without over-redacting version identifiers", () => {
    // F-01: Percent-encoded nested OAuth/SSO redirects (single-, double-, mixed-case, and standalone)
    const encodedRedirects: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
      [
        "https://auth.example.com/login?redirect_uri=http%3A%2F%2F10.0.0.1%3A5733%2Fcallback",
        "https://auth.example.com/login?redirect_uri=http://•••••:5733/callback",
        ["10.0.0.1"],
      ],
      [
        "https://auth.example.com/login?next=http%3a%2f%2f192.168.1.50%2fadmin",
        "https://auth.example.com/login?next=http://•••••/admin",
        ["192.168.1.50"],
      ],
      [
        "https://auth.example.com/login?next=http%3A%2F%2Fadmin%3Apw%40prod-box%2Fpanel%3Ftoken%3DSUPERSECRET",
        "https://auth.example.com/login?next=http://•••••/panel",
        ["admin", "prod-box", "SUPERSECRET"],
      ],
      [
        "https://auth.example.com/login?next=http%3A%2F%2Fmybox.ts.net%2Fsecret%3Ftoken%3DSUPERSECRET&state=public",
        "https://auth.example.com/login?next=http://•••••/secret&state=public",
        ["mybox.ts.net", "SUPERSECRET"],
      ],
      [
        "https://auth.example.com/login?next=http%253A%252F%252F10.0.0.1%252Fpanel%253Ftok%253DSECRET",
        "https://auth.example.com/login?next=http://•••••/panel",
        ["10.0.0.1", "SECRET"],
      ],
      [
        "https://auth.example.com/login?next=https%3A%2F%2Fdocs.example.com%2Fopen%3Fcb%3Dhttps%253A%252F%252F10.0.0.1",
        "https://auth.example.com/login?next=https%3A%2F%2Fdocs.example.com%2Fopen%3Fcb%3Dhttps://•••••/",
        ["10.0.0.1"],
      ],
      [
        "https://auth.example.com/login?next=http%3A%2F%2F10.0.0.1%2Flogin%3Fcb%3Dhttp%253A%252F%252F192.168.1.50%26k%3DSECRET&state=ok",
        "https://auth.example.com/login?next=http://•••••/login&state=ok",
        ["10.0.0.1", "192.168.1.50", "SECRET"],
      ],
      [
        "https://auth.example.com/login?next=http%3A%2F%2F%5Bfe80%3A%3A1%5D%3A8080%2Fpanel",
        "https://auth.example.com/login?next=http://•••••:8080/panel",
        ["fe80"],
      ],
      [
        "https://10.0.0.1/proxy/http%3A%2F%2F192.168.1.50%2Fadmin/status",
        "https://•••••/proxy/http://•••••/admin/status",
        ["10.0.0.1", "192.168.1.50"],
      ],
      [
        "redirect_uri=http%3A%2F%2F10.0.0.1%3A5733%2Fcallback&state=abc",
        "redirect_uri=http://•••••:5733/callback&state=abc",
        ["10.0.0.1"],
      ],
      [
        "Visit _https://auth.example.com/login?redirect_uri=http%3A%2F%2F10.0.0.1_ now",
        "Visit _https://auth.example.com/login?redirect_uri=http://•••••/_ now",
        ["10.0.0.1"],
      ],
      [
        "https://auth.example.com/login?a=http%3A%2F%2F10.0.0.1&b=http://192.168.1.1",
        "https://auth.example.com/login?a=http://•••••/&b=http://•••••/",
        ["10.0.0.1", "192.168.1.1"],
      ],
      [
        "https://auth.example.com/login?q=visit%20http%3A%2F%2F10.0.0.1%20now",
        "https://auth.example.com/login?q=visit%20http://•••••/%20now",
        ["10.0.0.1"],
      ],
    ];
    for (const [input, expectedEndpoints, secrets] of encodedRedirects) {
      expect(redactSensitiveEndpoints(input), input).toBe(expectedEndpoints);
      const inlineRedacted = redactSensitiveTextInline(input);
      for (const secret of secrets) {
        expect(inlineRedacted, `${input} (${secret})`).not.toContain(secret);
      }
    }
    expect(
      containsInlineSensitiveText(
        "https://auth.example.com/login?redirect_uri=http%3A%2F%2F10.0.0.1%3A5733%2Fcallback",
      ),
    ).toBe(true);
    expect(
      containsInlineSensitiveText(
        "https://auth.example.com/login?next=http%3A%2F%2Fmybox.ts.net%2Fsecret",
      ),
    ).toBe(true);
    expect(
      redactSensitiveTextInline("https://auth.example.com/login?email=alice%40example.com&ok=1"),
    ).not.toContain("alice");

    // Public percent-encoded redirects remain untouched.
    for (const safeEncoded of [
      "https://auth.example.com/login?redirect_uri=https%3A%2F%2Fdocs.example.com%2Fcallback&state=ok",
      "https://auth.example.com/login?q=visit%20https%3A%2F%2Fdocs.example.com%20now",
    ]) {
      expect(redactSensitiveEndpoints(safeEncoded), safeEncoded).toBe(safeEncoded);
      expect(redactSensitiveTextInline(safeEncoded), safeEncoded).toBe(safeEncoded);
    }

    // F-02: Version identifiers & OIDs must NOT be falsely redacted as IPv4, while emphasized IPs still are.
    for (const safeVersion of [
      "v_1.2.3.4",
      "release_1.0.0.0",
      "schema_1.2.3.4_rc1",
      "1.2.3.4_beta",
      "oid 1.2.3.4.5",
      "foo%20v_1.2.3.4",
      "test%2Ffoo_bar.local",
    ]) {
      expect(redactSensitiveTextInline(safeVersion), safeVersion).toBe(safeVersion);
      expect(containsInlineSensitiveText(safeVersion), safeVersion).toBe(false);
    }
    for (const emphasizedIp of [
      "_10.0.0.1_",
      "__192.168.1.50__",
      "___10.0.0.1___",
      "IP:_10.0.0.1_",
    ]) {
      expect(containsInlineSensitiveText(emphasizedIp), emphasizedIp).toBe(true);
      expect(redactSensitiveTextInline(emphasizedIp), emphasizedIp).not.toMatch(
        /10\.0\.0\.1|192\.168\.1\.50/,
      );
    }

    // F-03: Compact Markdown tables (`|...|`) and trailing `^` preserve public URLs and table pipes.
    expect(redactSensitiveEndpoints("| Docs |https://docs.example.com|")).toBe(
      "| Docs |https://docs.example.com|",
    );
    expect(redactSensitiveEndpoints("| Docs |https://docs.example.com/guide|")).toBe(
      "| Docs |https://docs.example.com/guide|",
    );
    expect(redactSensitiveEndpoints("| Priv |http://10.0.0.1|")).toBe("| Priv |http://•••••/|");
    expect(redactSensitiveEndpoints("| Priv |http://10.0.0.1/panel|")).toBe(
      "| Priv |http://•••••/panel|",
    );
    expect(redactSensitiveEndpoints("Visit https://docs.example.com^ now")).toBe(
      "Visit https://docs.example.com^ now",
    );
    expect(redactSensitiveEndpoints("https://docs.example.com/path?a=1|b=2")).toBe(
      "https://docs.example.com/path?a=1|b=2",
    );

    // F-04: Unicode curly quotes, em-dash, and CJK punctuation must not punycode-bypass redaction.
    expect(redactSensitiveEndpoints("Visit “http://10.0.0.1” now")).toBe(
      "Visit “http://•••••/” now",
    );
    expect(redactSensitiveEndpoints("Visit “http://mybox.ts.net” now")).toBe(
      "Visit “http://•••••/” now",
    );
    expect(redactSensitiveEndpoints("Visit http://mybox.ts.net—offline")).toBe(
      "Visit http://•••••/—offline",
    );
    expect(redactSensitiveEndpoints("Visit 「http://mybox.internal」 now")).toBe(
      "Visit 「http://•••••/」 now",
    );
    expect(redactSensitiveEndpoints("Visit https://docs.example.com—great")).toBe(
      "Visit https://docs.example.com—great",
    );
    expect(isSensitiveRemoteUrl("http://mybox.ts.net”")).toBe(true);
    expect(isSensitiveRemoteUrl("http://10.0.0.1”")).toBe(true);
    expect(isSensitiveRemoteUrl("http://mybox.ts.net—offline")).toBe(true);
    expect(isSensitiveRemoteUrl("http://mybox.ts.net”/foo")).toBe(true);
    expect(isSensitiveRemoteUrl("https://docs.example.com”")).toBe(false);
    expect(isSensitiveRemoteUrl("https://docs.example.com|")).toBe(false);
    expect(isSensitiveRemoteUrl("https://docs.example.com^")).toBe(false);
    expect(isSensitiveRemoteUrl("https://docs.example.com|evil")).toBe(true);

    // F-05: Markdown wrappers around SCP authorities and signed asset paths stay intact.
    expect(redactSensitiveEndpoints("Clone _git@prod-box:org/repo_ now")).toBe(
      "Clone _•••••:org/repo_ now",
    );
    expect(redactSensitiveEndpoints("Clone **git@prod-box:org/repo** now")).toBe(
      "Clone **•••••:org/repo** now",
    );
    expect(redactSensitiveEndpoints("Clone “git@prod-box:org/repo” now")).toBe(
      "Clone “•••••:org/repo” now",
    );
    expect(redactSensitiveEndpoints("Image **/api/assets/SECRET_TOKEN** now")).toBe(
      "Image **/api/assets/•••••** now",
    );
    expect(redactSensitiveEndpoints("Image _/api/assets/SECRET_TOKEN_ now")).toBe(
      "Image _/api/assets/•••••_ now",
    );
    expect(redactSensitiveEndpoints("Image /api/assets/token_v1_ now")).toBe(
      "Image /api/assets/••••• now",
    );

    // Linear-time stress guard for 100 KB+ percent-encoded nested redirects & mixed URLs.
    redactSensitiveTextInline("warmup https://a.example/?u=http%3A%2F%2F10.0.0.1");
    const t0 = performance.now();
    const manyEncoded = "https://a.example/?u=http%3A%2F%2F10.0.0.1 ".repeat(2_500);
    const denseEncodedQuery = `https://auth.example.com/?${"a=https%3A%2F%2Fdocs.example.com%2F&".repeat(2_600)}`;
    expect(redactSensitiveTextInline(manyEncoded)).not.toContain("10.0.0.1");
    expect(redactSensitiveTextInline(denseEncodedQuery)).toBe(denseEncodedQuery);
    expect(performance.now() - t0).toBeLessThan(1_500);
  });

  it("handles IPv6 %40 zone IDs, hybrid/partial encoded URLs, protocol-relative redirects, encoded assets, double-encoded %2520/%2540, CJK/leading Unicode stops, and O(n) SCP+encoded interleaving", () => {
    // IPv6 addresses with %40 / %2540 zone IDs must redact as addresses, never dropped as malformed emails.
    for (const v6 of ["fe80::1%40", "fe80::1%40eth0", "fe80::1%400", "fe80::1%2540"]) {
      expect(containsInlineSensitiveText(`Connect to ${v6}`), v6).toBe(true);
      expect(redactSensitiveTextInline(`Connect to ${v6}`), v6).not.toContain("fe80");
    }

    // Partially-encoded and hybrid percent-encoded URLs must strip raw ?query and #fragment secrets.
    expect(redactSensitiveEndpoints("http:%2F%2F10.0.0.1/callback?token=SUPERSECRET")).toBe(
      "http://•••••/callback",
    );
    expect(redactSensitiveEndpoints("http%3A//10.0.0.1:5733/callback?token=SUPERSECRET")).toBe(
      "http://•••••:5733/callback",
    );
    expect(redactSensitiveEndpoints("http:%2F%2F10.0.0.1/callback#access_token=SUPERSECRET")).toBe(
      "http://•••••/callback",
    );
    expect(redactSensitiveEndpoints("http%3A%2F%2F10.0.0.1%2Fcallback?token=SUPERSECRET")).toBe(
      "http://•••••/callback",
    );
    expect(
      redactSensitiveEndpoints(
        "https://auth.example.com/goto/http%3A//10.0.0.1/admin?token=SUPERSECRET",
      ),
    ).toBe("https://auth.example.com/goto/http://•••••/admin");

    // %20_-prefixed emphasized inline tokens, protocol-relative redirects, encoded signed assets, and %2540 emails.
    const pctUnderscore = redactSensitiveTextInline(
      "foo%20_10.0.0.1_ bar%20_mybox.local_ baz%20_fe80::1_",
    );
    expect(pctUnderscore).not.toContain("10.0.0.1");
    expect(pctUnderscore).not.toContain("mybox.local");
    expect(pctUnderscore).not.toContain("fe80::1");

    expect(
      redactSensitiveEndpoints(
        "https://auth.example.com/login?next=%2F%2Fadmin%3Apw%40prod-box%2Fpanel%3Ftoken%3DSECRET",
      ),
    ).toBe("https://auth.example.com/login?next=//•••••/panel");
    expect(
      redactSensitiveEndpoints(
        "https://auth.example.com/login?next=//admin:pw@prod-box/panel?token=SECRET",
      ),
    ).toBe("https://auth.example.com/login?next=//•••••/panel");
    expect(
      redactSensitiveEndpoints("https://auth.example.com/login?a=%2F%2F192.168.1.50&b=//10.0.0.1"),
    ).toBe("https://auth.example.com/login?a=//•••••/&b=//•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://auth.example.com/login?next=%2Fapi%2Fassets%2FSECRET_TOKEN&ok=1",
      ),
    ).toBe("https://auth.example.com/login?next=/api/assets/•••••&ok=1");
    expect(
      redactSensitiveEndpoints(
        "https://auth.example.com/login?next=%252Fapi%252Fassets%252FSECRET_TOKEN&ok=1",
      ),
    ).toBe("https://auth.example.com/login?next=/api/assets/•••••&ok=1");
    expect(
      redactSensitiveTextInline(
        "https://auth.example.com/?next=https%3A%2F%2Fapp.example.com%3Femail%3Dalice%2540example.com",
      ),
    ).not.toContain("alice");

    // Public protocol-relative redirects, JS comments, and double-encoded %2520 bare-origin public URLs stay untouched.
    for (const safe of [
      "https://auth.example.com/login?next=//docs.example.com/guide",
      "https://auth.example.com/login?next=%2F%2Fdocs.example.com%2Fguide",
      "// normal code comment",
      "https://auth.example.com/?r=https%253A%252F%252Fdocs.example.com%2520hello",
    ]) {
      expect(redactSensitiveEndpoints(safe), safe).toBe(safe);
      expect(redactSensitiveTextInline(safe), safe).toBe(safe);
    }
    expect(
      redactSensitiveEndpoints("https://auth.example.com/?r=http%253A%252F%252F10.0.0.1%2520hello"),
    ).toBe("https://auth.example.com/?r=http://•••••/%2520hello");

    // Leading Unicode quote/bracket wrappers, CJK stops, nested italic SCP, and asymmetric table cells.
    for (const raw of [
      "“http://prod-box”",
      "「http://prod-box」",
      "«http://intranet»",
      "“ssh://github.com/org/repo”",
    ]) {
      expect(isSensitiveRemoteUrl(raw), raw).toBe(true);
    }
    expect(isSensitiveRemoteUrl("“https://docs.example.com”")).toBe(false);
    expect(redactSensitiveEndpoints("「git@prod-box:org/repo」")).toBe("「•••••:org/repo」");
    expect(
      redactSensitiveEndpoints("「/api/assets/SECRET_TOKEN」 /api/assets/SECRET_TOKEN。"),
    ).toBe("「/api/assets/•••••」 /api/assets/•••••。");
    expect(redactSensitiveEndpoints("**_git@prod-box:org/repo_**")).toBe("**_•••••:org/repo_**");
    expect(redactSensitiveEndpoints("_git@prod-box:org/repo_.")).toBe("_•••••:org/repo_.");
    expect(redactSensitiveEndpoints("_git@prod-box:org/repo?tok=S_.")).toBe("_•••••:org/repo_.");
    expect(redactSensitiveEndpoints("| Priv | http://10.0.0.1/admin?tok=S|")).toBe(
      "| Priv | http://•••••/admin|",
    );
    expect(redactSensitiveEndpoints("| Asset | /api/assets/SECRET|")).toBe(
      "| Asset | /api/assets/•••••|",
    );

    // Strictly O(n) timing guard on interleaved SCP+percent-encoded URLs and protocol-relative query runs.
    redactSensitiveTextInline("warmup a@b:x/http%3A%2F%2F10.0.0.1/");
    const startedAt = performance.now();
    const scpEncoded = "a@b:x/http%3A%2F%2F10.0.0.1/".repeat(4_000);
    const protoRelRun = "a=//10.0.0.1&b=%2F%2F192.168.1.50&".repeat(3_000);
    const protoRelPublicQ = "a=//docs.example.com?".repeat(4_000);
    expect(redactSensitiveTextInline(scpEncoded)).not.toContain("10.0.0.1");
    expect(redactSensitiveTextInline(protoRelRun)).not.toContain("10.0.0.1");
    expect(redactSensitiveTextInline(protoRelPublicQ)).toBe(protoRelPublicQ);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("redacts adjacent encoded inline tokens, path-embedded encoded URLs, nested sensitive path redirects/assets, double-encoded delimiters, mixed slashes, and stays O(n) & stack-safe", () => {
    // F-01 & F-06: Adjacent emails/IPs/IPv6/private hosts separated by single- and double-encoded delimiters.
    for (const [input, secrets] of [
      ["alice@example.com%20bob@example.com", ["alice", "bob"]],
      ["alice@example.com%20bob%40example.com", ["alice", "bob"]],
      ["https://docs.example.com/?q=alice@example.com%26cc%3Dbob@example.com", ["alice", "bob"]],
      [
        "https://docs.example.com/?q=hello%20_10.0.0.1_%20_fe80::1_%20_box.local_%20_alice@example.com_",
        ["10.0.0.1", "fe80::1", "box.local", "alice"],
      ],
      ["https://docs.example.com/?q=10.0.0.1%20alice@example.com", ["10.0.0.1", "alice"]],
      ["https://docs.example.com/?q=box.local%20alice@example.com", ["box.local", "alice"]],
      ["https://docs.example.com/?q=10.0.0.1%26email%3Dalice%40example.com", ["10.0.0.1", "alice"]],
      ["https://docs.example.com/?q=fe80::1%26email%3Dalice%40example.com", ["fe80::1", "alice"]],
      [
        "https://docs.example.com/?q=fe80::1%20alice@example.com",
        ["fe80::1", "alice", "@example.com"],
      ],
      [
        "https://docs.example.com/?q=foo%252010.0.0.1%2520fe80::1%2520box.local",
        ["10.0.0.1", "fe80::1", "box.local"],
      ],
      [
        "https://docs.example.com/?q=foo%2520_10.0.0.1_%2520_fe80::1_%2520_box.local_",
        ["10.0.0.1", "fe80::1", "box.local"],
      ],
      [
        "https://docs.example.com/?q=ip%253D10.0.0.1%2526host%253Dbox.local",
        ["10.0.0.1", "box.local"],
      ],
      ["https://docs.example.com/?q=fe80::1%23alice@example.com", ["fe80::1", "alice"]],
    ] as const) {
      const redacted = redactSensitiveTextInline(input);
      for (const secret of secrets) {
        expect(redacted, `${input} (${secret})`).not.toContain(secret);
      }
    }

    // F-03: Path-embedded percent-encoded URLs strip raw and encoded query values containing `/`.
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/http%3A%2F%2F10.0.0.1?redirect=/secret/TOKEN",
      ),
    ).toBe("https://docs.example.com/proxy/http://•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/http%3A%2F%2F10.0.0.1%3Fredirect%3D/secret/TOKEN",
      ),
    ).toBe("https://docs.example.com/proxy/http://•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/http%3A%2F%2F10.0.0.1/admin?tok=SECRET",
      ),
    ).toBe("https://docs.example.com/proxy/http://•••••/admin");

    // F-04: Encoded sensitive URLs & encoded protocol-relative URLs embedding public URLs in path strip query secrets.
    expect(
      redactSensitiveEndpoints(
        "http%3A%2F%2F10.0.0.1%2Fproxy%2Fhttp%3A%2F%2Fdocs.example.com%3Ftoken%3DSUPERSECRET",
      ),
    ).toBe("http://•••••/proxy/http://docs.example.com");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/?next=http%3A%2F%2F10.0.0.1%2Fproxy%2Fhttp%3A%2F%2Fdocs.example.com%3Ftoken%3DSUPERSECRET",
      ),
    ).toBe("https://docs.example.com/?next=http://•••••/proxy/http://docs.example.com");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/?a=%2F%2F10.0.0.1%2Fproxy%2Fnext%3D%2F%2Fdocs.example.com%3Ftok%3DSUPERSECRET",
      ),
    ).toBe("https://docs.example.com/?a=//•••••/proxy/next=//docs.example.com");

    // F-05: Encoded signed assets strip raw ?/# secrets; sensitive URL pathnames redact nested assets & protocol-relative credentials.
    expect(redactSensitiveEndpoints("%2Fapi%2Fassets%2FSECRET?sig=TOPSECRET")).toBe(
      "/api/assets/•••••",
    );
    expect(redactSensitiveEndpoints("%2Fapi%2Fassets%2FSECRET#frag=TOPSECRET")).toBe(
      "/api/assets/•••••",
    );
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/?asset=%2Fapi%2Fassets%2FSECRET?sig=TOPSECRET",
      ),
    ).toBe("https://docs.example.com/?asset=/api/assets/•••••");
    expect(redactSensitiveEndpoints("http://10.0.0.1/proxy/%2Fapi%2Fassets%2FSECRET")).toBe(
      "http://•••••/proxy//api/assets/•••••",
    );
    expect(
      redactSensitiveEndpoints("http://10.0.0.1/proxy/next=%2F%2Fadmin%3Apw%40prod-box%2Fpanel"),
    ).toBe("http://•••••/proxy/next=//•••••/panel");
    expect(redactSensitiveEndpoints("http://10.0.0.1/proxy/a=//admin:pw@prod-box/secret")).toBe(
      "http://•••••/proxy/a=//•••••/secret",
    );

    // F-07 & F-08: Mixed single-slash encoded separators, mixed `/api/assets%2F`, and labeled asymmetric table cells.
    expect(redactSensitiveEndpoints("http%3A%2F/10.0.0.1/admin?tok=S1")).toBe("http://•••••/admin");
    expect(redactSensitiveEndpoints("http:%2F/10.0.0.2/admin?tok=S2")).toBe("http://•••••/admin");
    expect(redactSensitiveEndpoints("http:/%2F10.0.0.3/admin?tok=S3")).toBe("http://•••••/admin");
    expect(redactSensitiveEndpoints("http%3A/%2F10.0.0.4/admin?tok=S4")).toBe("http://•••••/admin");
    expect(redactSensitiveEndpoints("/api/assets%2FSECRET")).toBe("/api/assets/•••••");
    expect(redactSensitiveEndpoints("| Label: http://10.0.0.1/admin?tok=SECRET|")).toBe(
      "| Label: http://•••••/admin|",
    );
    expect(redactSensitiveEndpoints("| Label: /api/assets/SECRET_TOKEN|")).toBe(
      "| Label: /api/assets/•••••|",
    );
    expect(redactSensitiveEndpoints("| Label: https://docs.example.com/guide|")).toBe(
      "| Label: https://docs.example.com/guide|",
    );

    // F-02 & stack-safety guard: repeated nested paths & chained protocol-relative paths stay strictly O(n) and non-recursive.
    redactSensitiveTextInline("warmup http://10.0.0.1/p/a=//10.0.0.2");
    const t0 = performance.now();
    const nestedPriv = `https://docs.example.com/?q=${"a=http://10.0.0.1/http://10.0.0.2&".repeat(2_500)}`;
    const nestedPub = `https://docs.example.com/?q=${"a=http://10.0.0.1/http://docs.example.com&".repeat(2_500)}`;
    const nestedProtoPath = `https://10.0.0.1${"/p/a=//10.0.0.2".repeat(2_500)}`;
    const nestedEncProtoPath = `https://10.0.0.1${"/p/a=%2F%2F10.0.0.2".repeat(2_500)}`;
    expect(redactSensitiveTextInline(nestedPriv)).not.toContain("10.0.0.1");
    expect(redactSensitiveTextInline(nestedPub)).not.toContain("10.0.0.1");
    expect(redactSensitiveTextInline(nestedProtoPath)).not.toContain("10.0.0.2");
    expect(redactSensitiveTextInline(nestedEncProtoPath)).not.toContain("10.0.0.2");
    expect(performance.now() - t0).toBeLessThan(2_000);
  });

  it("redacts deeply nested sensitive pathname query secrets, SCP encoded assets, mixed single/double encoded separators, %5C/%2B/%21 inline delimiters, and compact multi-column GFM tables", () => {
    // Nested sensitive URLs inside sensitive outer URL pathnames must strip trailing query secrets & 3-level private hosts.
    for (const [input, secrets] of [
      [
        "http://10.0.0.1/proxy/http%3A%2F%2F10.0.0.2%3Fnext%3Dhttp%3A%2F%2Fdocs.example.com%2Fcb%26api_key%3DSUPERSECRET",
        ["10.0.0.1", "10.0.0.2", "SUPERSECRET"],
      ],
      [
        "http://10.0.0.1/proxy/http%3A%2F%2F10.0.0.2%2Fproxy%2Fhttp%3A%2F%2Fdocs.example.com%3Ftoken%3DSUPERSECRET",
        ["10.0.0.1", "10.0.0.2", "SUPERSECRET"],
      ],
      [
        "http://10.0.0.1/proxy/a=%2F%2F10.0.0.2%3Fnext%3D%2F%2Fdocs.example.com%2Fcb%26api_key%3DSUPERSECRET",
        ["10.0.0.1", "10.0.0.2", "SUPERSECRET"],
      ],
      [
        "http://10.0.0.1/proxy/a=%2F%2F10.0.0.2%2Fproxy%2Fnext%3D%2F%2Fdocs.example.com%3Ftok%3DSUPERSECRET",
        ["10.0.0.1", "10.0.0.2", "SUPERSECRET"],
      ],
      [
        "http://10.0.0.1/proxy/http%3A%2F%2F10.0.0.2%2Fproxy%2Fhttp%3A%2F%2F10.0.0.3%3Ftok%3DSECRET",
        ["10.0.0.1", "10.0.0.2", "10.0.0.3", "SECRET"],
      ],
      [
        "http://10.0.0.1/proxy/a=%2F%2F10.0.0.2%2Fproxy%2Fa%3D%2F%2F10.0.0.3%3Ftok%3DSECRET",
        ["10.0.0.1", "10.0.0.2", "10.0.0.3", "SECRET"],
      ],
    ] as const) {
      const ep = redactSensitiveEndpoints(input);
      const inl = redactSensitiveTextInline(input);
      for (const secret of secrets) {
        expect(ep, `${input} (${secret})`).not.toContain(secret);
        expect(inl, `${input} (${secret})`).not.toContain(secret);
      }
    }

    // SCP authorities carrying percent-encoded `/api/assets/` segments must redact both authority and asset token.
    expect(redactSensitiveEndpoints("git@prod-box:/api/assets%2FSECRET_TOKEN")).toBe(
      "•••••:/api/assets/•••••",
    );
    expect(redactSensitiveEndpoints("git@prod-box:%2Fapi%2Fassets%2FSECRET_TOKEN")).toBe(
      "•••••:/api/assets/•••••",
    );
    expect(redactSensitiveEndpoints("git@prod-box:/api/relay/env1/api/assets%2FSECRET_TOKEN")).toBe(
      "•••••:/api/relay/env1/api/assets/•••••",
    );

    // Mixed single- and double-encoded scheme & protocol-relative separators redact hosts, credentials, and query tokens.
    for (const [input, secrets] of [
      ["http://10.0.0.1/proxy/next=%2F/admin:pw@prod-box/panel", ["10.0.0.1", "admin", "prod-box"]],
      ["http://10.0.0.1/proxy/next=/%2Fadmin:pw@prod-box/panel", ["10.0.0.1", "admin", "prod-box"]],
      ["https://docs.example.com/?next=%2F/10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["https://docs.example.com/?next=/%2F10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["http%253A%252F/10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["http%253A//10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["http%253A%2F%2F10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["http:%252F%252F10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["http:/%252F10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["https://docs.example.com/?next=%252F/10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
      ["https://docs.example.com/?next=/%252F10.0.0.1/admin?tok=SECRET", ["10.0.0.1", "SECRET"]],
    ] as const) {
      const ep = redactSensitiveEndpoints(input);
      const inl = redactSensitiveTextInline(input);
      for (const secret of secrets) {
        expect(ep, `${input} (${secret})`).not.toContain(secret);
        expect(inl, `${input} (${secret})`).not.toContain(secret);
      }
    }

    // Encoded `%5C`, `%2B`, `%21` delimit inline IPs & private hosts while keeping `alice%2Btag@example.com` intact.
    for (const [input, secret] of [
      ["https://docs.example.com/?q=corp%5C10.0.0.1", "10.0.0.1"],
      ["https://docs.example.com/?q=corp%5Cbox.local", "box.local"],
      ["https://docs.example.com/?q=host%2B10.0.0.1", "10.0.0.1"],
      ["https://docs.example.com/?q=host%2Bbox.local", "box.local"],
      ["https://docs.example.com/?q=warn%2110.0.0.1", "10.0.0.1"],
      ["https://docs.example.com/?q=corp%5Calice@example.com", "alice"],
    ] as const) {
      expect(redactSensitiveTextInline(input), input).not.toContain(secret);
    }
    expect(redactSensitiveTextInline("alice%2Btag@example.com")).not.toContain("alice");
    expect(redactSensitiveTextInline("alice%2Btag@example.com")).not.toContain("tag");

    // Compact multi-column GFM tables preserve subsequent columns and query pipes outside tables stay intact.
    expect(redactSensitiveEndpoints("| Label: http://10.0.0.1/admin?tok=SECRET|second_col|")).toBe(
      "| Label: http://•••••/admin|second_col|",
    );
    expect(redactSensitiveEndpoints("| Label: /api/assets/SECRET_TOKEN|second_col|")).toBe(
      "| Label: /api/assets/•••••|second_col|",
    );
    expect(redactSensitiveEndpoints("| Docs |https://docs.example.com/guide|second_col|")).toBe(
      "| Docs |https://docs.example.com/guide|second_col|",
    );
    expect(redactSensitiveEndpoints("| SCP | Label: git@prod-box:org/repo|second_col|")).toBe(
      "| SCP | Label: •••••:org/repo|second_col|",
    );
    expect(redactSensitiveEndpoints("https://docs.example.com/path?a=1|b=2")).toBe(
      "https://docs.example.com/path?a=1|b=2",
    );

    // Multi-column compact GFM tables redact every signed asset, SCP, and URL column without skipping or quadratic blowup.
    expect(
      redactSensitiveEndpoints(
        "| col1 | /api/assets/SECRET1|/api/assets/SECRET2|/api/assets/SECRET3|",
      ),
    ).toBe("| col1 | /api/assets/•••••|/api/assets/•••••|/api/assets/•••••|");
    expect(
      redactSensitiveEndpoints(
        "| col1 | /api/assets%2FSECRET1|/api/assets%2FSECRET2|/api/assets%2FSECRET3|",
      ),
    ).toBe("| col1 | /api/assets/•••••|/api/assets/•••••|/api/assets/•••••|");
    expect(
      redactSensitiveEndpoints(
        "| col1 | /api/assets/SECRET1|http://10.0.0.1/x?t=S2|/api/assets/SECRET3|",
      ),
    ).toBe("| col1 | /api/assets/•••••|http://•••••/x|/api/assets/•••••|");
    expect(
      redactSensitiveEndpoints(
        "| col1 | /api/relay/env1/api/assets/SECRET1|/api/relay/env2/api/assets%2FSECRET2|",
      ),
    ).toBe("| col1 | /api/relay/env1/api/assets/•••••|/api/relay/env2/api/assets/•••••|");
    expect(
      redactSensitiveEndpoints("| col1 | http://10.0.0.1/admin?a=1\\|secret=SUPERSECRET|col2|"),
    ).toBe("| col1 | http://•••••/admin|col2|");

    // Non-table shell pipelines & pipe-delimited logs must NOT truncate URLs at `|`, while >256-char GFM table cells still preserve columns.
    expect(
      redactSensitiveEndpoints("echo ok | curl http://10.0.0.1/admin?a=1|secret=SUPERSECRET"),
    ).toBe("echo ok | curl http://•••••/admin");
    expect(
      redactSensitiveEndpoints(
        "2026-12-08 | INFO | GET https://user:pw@prod.example.com/cb?a=1|token=SUPERSECRET",
      ),
    ).toBe("2026-12-08 | INFO | GET https://•••••/cb");
    expect(
      redactSensitiveEndpoints("echo ok | curl http://admin:p|w@10.0.0.1/admin?tok=SECRET"),
    ).toBe("echo ok | curl http://•••••/admin");
    const longCell = "a".repeat(260);
    expect(
      redactSensitiveEndpoints(`| col1 | ${longCell} http://10.0.0.1/admin?tok=SECRET|second_col|`),
    ).toBe(`| col1 | ${longCell} http://•••••/admin|second_col|`);
    expect(
      redactSensitiveEndpoints("> | Priv | http://10.0.0.1/admin?tok=SECRET|second_col|"),
    ).toBe("> | Priv | http://•••••/admin|second_col|");

    // Nested `%3F` + raw `&` inside sensitive outer pathnames and standalone/path encoded URLs strip trailing secrets.
    expect(
      redactSensitiveEndpoints(
        "http://10.0.0.1/proxy/http%3A%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("http://•••••/proxy/http://•••••/");
    expect(
      redactSensitiveEndpoints(
        "http://10.0.0.1/proxy/a=%2F%2F10.0.0.2%3Fnext=1&api_key=SUPERSECRET",
      ),
    ).toBe("http://•••••/proxy/a=//•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/http%3A%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("https://docs.example.com/proxy/http://•••••/");

    // Encoded `%5E` (`^`) and `%2D` (`-`) delimit inline IPs/private hosts/IPv6 without swallowing into zone IDs or breaking emails/versions.
    for (const [input, secrets] of [
      [
        "https://docs.example.com/?q=foo%5E10.0.0.1%5Ebox.local%5Efe80::1",
        ["10.0.0.1", "box.local", "fe80::1"],
      ],
      [
        "https://docs.example.com/?q=foo%2D10.0.0.1%2Dbox.local%2Dfe80::1",
        ["10.0.0.1", "box.local", "fe80::1"],
      ],
      ["fe80::1%5E10.0.0.1 fe80::1%2D10.0.0.1", ["fe80::1", "10.0.0.1"]],
    ] as const) {
      const redacted = redactSensitiveTextInline(input);
      for (const secret of secrets) {
        expect(redacted, `${input} (${secret})`).not.toContain(secret);
      }
    }
    expect(redactSensitiveTextInline("v1%2E2.3.4.5")).toBe("v1%2E2.3.4.5");
    expect(redactSensitiveTextInline("first%2Dlast@example.com")).not.toContain("first");
    expect(redactSensitiveTextInline("first%2Dlast@example.com")).not.toContain("last");

    // Linear-time guard for 4,000-column compact GFM tables of raw/encoded signed assets.
    redactSensitiveTextInline("warmup | /api/assets/x|");
    const tableStart = performance.now();
    const rawTable4k = `| ${"/api/assets/SECRET1|".repeat(4_000)}`;
    const encTable4k = `| ${"/api/assets%2FSECRET1|".repeat(4_000)}`;
    expect(redactSensitiveTextInline(rawTable4k)).not.toContain("SECRET1");
    expect(redactSensitiveTextInline(encTable4k)).not.toContain("SECRET1");
    expect(performance.now() - tableStart).toBeLessThan(1_500);
  });

  it("redacts nested encoded signed assets after raw assets, public-outer pathname encoded queries, and even-backslash GFM table pipes", () => {
    // Raw signed asset paths followed by single- or double-encoded `/api/assets/` segments must redact both.
    expect(redactSensitiveEndpoints("/api/assets/SECRET1/foo/api/assets%2FSECRET2")).toBe(
      "/api/assets/•••••/foo/api/assets/•••••",
    );
    expect(redactSensitiveEndpoints("/api/assets/SECRET1/foo/api/assets%252FSECRET2")).toBe(
      "/api/assets/•••••/foo/api/assets/•••••",
    );
    expect(
      redactSensitiveEndpoints("| col1 | /api/assets/SECRET1/foo/api/assets%2FSECRET2 |"),
    ).toBe("| col1 | /api/assets/•••••/foo/api/assets/••••• |");
    expect(redactSensitiveEndpoints("col1 | /api/assets/SECRET1|/api/assets%2FSECRET2")).toBe(
      "col1 | /api/assets/•••••/api/assets/•••••",
    );
    expect(
      redactSensitiveEndpoints(
        "/api/assets/SECRET1/foo/api/assets%2FSECRET2%3Ftoken%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("/api/assets/•••••/foo/api/assets/•••••");

    // Encoded sensitive URLs/assets inside a public outer URL's pathname (no raw `?`) strip trailing `&` secrets.
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("https://docs.example.com/proxy/a=//•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%23frag&api_key=SUPERSECRET",
      ),
    ).toBe("https://docs.example.com/proxy/a=//•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/next=http%3A%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("https://docs.example.com/proxy/next=http://•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/proxy/a=%2Fapi%2Fassets%2FSECRET1%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("https://docs.example.com/proxy/a=/api/assets/•••••");
    expect(
      redactSensitiveEndpoints(
        "[Why?](https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET)",
      ),
    ).toBe("[Why?](https://docs.example.com/proxy/a=//•••••/)");

    // Genuine outer `?query` and `#fragment` parameters still preserve sibling `&state=public`.
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/login?next=http%3A%2F%2F10.0.0.2%3Fnext%3D1&state=public",
      ),
    ).toBe("https://docs.example.com/login?next=http://•••••/&state=public");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/login?next=%2F%2F10.0.0.2%3Fnext%3D1&state=public",
      ),
    ).toBe("https://docs.example.com/login?next=//•••••/&state=public");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/login?next=%2Fapi%2Fassets%2FSECRET1%3Fnext%3D1&state=public",
      ),
    ).toBe("https://docs.example.com/login?next=/api/assets/•••••&state=public");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/login#next=%2F%2F10.0.0.2%3Fnext%3D1&state=public",
      ),
    ).toBe("https://docs.example.com/login#next=//•••••/&state=public");

    // Escaped backslash parity before GFM table pipes (`\\|` is a literal backslash + real column pipe).
    expect(redactSensitiveEndpoints("| col1 | /api/assets/SECRET1\\\\|/api/assets/SECRET2|")).toBe(
      "| col1 | /api/assets/•••••|/api/assets/•••••|",
    );
    expect(
      redactSensitiveEndpoints("| col1 | /api/assets/SECRET1\\\\|/api/assets%2FSECRET2|"),
    ).toBe("| col1 | /api/assets/•••••|/api/assets/•••••|");
    expect(
      redactSensitiveEndpoints("| col1 | http://10.0.0.1/admin?a=1\\\\\\|secret=SUPERSECRET|col2|"),
    ).toBe("| col1 | http://•••••/admin|col2|");

    // Comma/paren/attribute-separated URLs strip trailing `&` secrets in pathnames while preserving bare query sibling params.
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/a?x=1,https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("https://docs.example.com/a?x=1,https://docs.example.com/proxy/a=//•••••/");
    expect(
      redactSensitiveEndpoints(
        "(https://docs.example.com/a?x=1),(https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET)",
      ),
    ).toBe("(https://docs.example.com/a?x=1),(https://docs.example.com/proxy/a=//•••••/)");
    expect(
      redactSensitiveEndpoints(
        "[a](/p?x=1),https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("[a](/p?x=1),https://docs.example.com/proxy/a=//•••••/");
    expect(
      redactSensitiveEndpoints("href=/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET"),
    ).toBe("href=/proxy/a=//•••••/");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/foo,next=%2F%2F10.0.0.2%3Fnext%3D1&state=public",
      ),
    ).toBe("https://docs.example.com/foo,next=//•••••/&state=public");
    expect(
      redactSensitiveEndpoints(
        "a=https://docs.example.com/foo&next=%2F%2F10.0.0.2%3Fnext%3D1&state=public",
      ),
    ).toBe("a=https://docs.example.com/foo&next=//•••••/&state=public");

    // Raw `/api/assets/` paths containing literal `%23`/`%20`/`%2F` must not be re-matched, decoded, or truncated.
    expect(redactSensitiveEndpoints("/api/assets/SECRET1/doc%23v2.pdf")).toBe(
      "/api/assets/•••••/doc%23v2.pdf",
    );
    expect(
      redactSensitiveEndpoints("https://10.0.0.1/api/assets/SECRET1/file%20name%231.png"),
    ).toBe("https://•••••/api/assets/•••••/file%20name%231.png");
    expect(redactSensitiveEndpoints("git@10.0.0.1:/api/assets/SECRET1/doc%23v2.pdf")).toBe(
      "•••••:/api/assets/•••••/doc%23v2.pdf",
    );
    expect(redactSensitiveEndpoints("/api/assets/SECRET1/hello%20world.png")).toBe(
      "/api/assets/•••••/hello%20world.png",
    );
    expect(redactSensitiveEndpoints("/api/assets/SECRET1/a%2Fb.png")).toBe(
      "/api/assets/•••••/a%2Fb.png",
    );

    // SCP authorities carrying encoded signed assets with `%3F` + raw `&` strip trailing secrets while preserving outer query params.
    expect(
      redactSensitiveEndpoints(
        "git@10.0.0.1:/api/assets/SECRET1/foo/api/assets%2FSECRET2%3Ft%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("•••••:/api/assets/•••••/foo/api/assets/•••••");
    expect(
      redactSensitiveEndpoints(
        "https://docs.example.com/?repo=git@10.0.0.1:/api/assets%2FSECRET2%3Ft%3D1&state=public",
      ),
    ).toBe("https://docs.example.com/?repo=•••••:/api/assets/•••••&state=public");

    // Function/CSS/colon/bracket/SCP wrappers strip trailing `&` secrets without clobbering list neighbors.
    for (const [input, expected] of [
      [
        "open(https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET)",
        "open(https://docs.example.com/proxy/a=//•••••/)",
      ],
      ["url(/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET)", "url(/proxy/a=//•••••/)"],
      [
        "href=(https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET)",
        "href=(https://docs.example.com/proxy/a=//•••••/)",
      ],
      [
        "a=(https://docs.example.com/a?x=1),b=(https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET)",
        "a=(https://docs.example.com/a?x=1),b=(https://docs.example.com/proxy/a=//•••••/)",
      ],
      [
        "endpoint:https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
        "endpoint:https://docs.example.com/proxy/a=//•••••/",
      ],
      [
        "xlink:href=/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
        "xlink:href=/proxy/a=//•••••/",
      ],
      [
        "arr[https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET]",
        "arr[https://docs.example.com/proxy/a=//•••••/]",
      ],
      [
        "obj{https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET}",
        "obj{https://docs.example.com/proxy/a=//•••••/}",
      ],
      [
        "git@10.0.0.1:/proxy/a=https%3A%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
        "•••••:/proxy/a=https://•••••/",
      ],
      [
        "git@10.0.0.1:/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
        "•••••:/proxy/a=//•••••/",
      ],
      ["git@[::1]:/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET", "•••••:/proxy/a=//•••••/"],
      [
        "[doc](https://docs.example.com/wiki/Foo_(bar)/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET)",
        "[doc](https://docs.example.com/wiki/Foo_(bar)/a=//•••••/)",
      ],
      [
        "https://docs.example.com/?repo=git@10.0.0.1:/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&state=public",
        "https://docs.example.com/?repo=•••••:/proxy/a=//•••••/&state=public",
      ],
      // Comma/semicolon list neighbors survive intact while single-URL query lists stay stripped.
      [
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET,https://docs.example.com/public",
        "https://docs.example.com/proxy/a=//•••••/,https://docs.example.com/public",
      ],
      [
        "https://docs.example.com/proxy/a=https%3A%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET;https://docs.example.com/public",
        "https://docs.example.com/proxy/a=https://•••••/;https://docs.example.com/public",
      ],
      [
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&k=S1,https://docs.example.com/proxy/b=%2F%2F10.0.0.3%3Ft%3D2&k=S2",
        "https://docs.example.com/proxy/a=//•••••/,https://docs.example.com/proxy/b=//•••••/",
      ],
      [
        "git@10.0.0.1:/api/assets%2FSECRET2%3Ft%3D1&api_key=SUPERSECRET,next_item",
        "•••••:/api/assets/•••••,next_item",
      ],
      [
        "/api/assets%2FSECRET%3Ft%3D1&api_key=SUPERSECRET,https://docs.example.com/public",
        "/api/assets/•••••,https://docs.example.com/public",
      ],
      ["https://10.0.0.1/a?ids=1,2,3", "https://•••••/a"],
    ] as const) {
      expect(redactSensitiveEndpoints(input), input).toBe(expected);
      expect(redactSensitiveTextInline(input), input).toBe(expected);
    }

    // Linear-time guard for 4,000 encoded pathname redirects, comma-separated URLs & raw+encoded asset tables.
    redactSensitiveTextInline("warmup https://docs.example.com/proxy/a=%2F%2F10.0.0.2");
    const t0 = performance.now();
    const longPublicPath = `https://docs.example.com/proxy/${"a=%2F%2F10.0.0.2&".repeat(4_000)}`;
    const commaUrls4k =
      "https://docs.example.com/a?x=1,https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=S,".repeat(
        2_000,
      );
    const mixedAssetTable = `| ${"/api/assets/S1/x/api/assets%2FS2|".repeat(4_000)}`;
    expect(redactSensitiveTextInline(longPublicPath)).not.toContain("10.0.0.2");
    const redactedComma = redactSensitiveTextInline(commaUrls4k);
    expect(redactedComma).not.toContain("10.0.0.2");
    expect(redactedComma).not.toContain("api_key=S");
    expect((redactedComma.match(/https:\/\/docs\.example\.com\/a\?x=1/gu) ?? []).length).toBe(
      2_000,
    );
    expect(
      (redactedComma.match(/https:\/\/docs\.example\.com\/proxy\/a=\/\/•••••\//gu) ?? []).length,
    ).toBe(2_000);
    const redactedTable = redactSensitiveTextInline(mixedAssetTable);
    expect(redactedTable).not.toContain("S1");
    expect(redactedTable).not.toContain("S2");
    expect(performance.now() - t0).toBeLessThan(1_500);
  });
});
