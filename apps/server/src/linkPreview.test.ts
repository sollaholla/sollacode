// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  clearLinkPreviewCaches,
  detectHeroImageMimeType,
  fetchLinkPreviewHeroImage,
  fetchLinkPreviewMetadata,
  fetchWithPinnedIp,
  getLinkPreview,
  getLinkPreviewImage,
  isPrivateOrDisallowedIp,
  isPublicPreviewHostname,
  parseHtmlLinkPreview,
} from "./linkPreview.ts";

describe("linkPreview", () => {
  afterEach(() => {
    clearLinkPreviewCaches();
  });

  it("recognises pictures by their bytes and refuses SVG, HTML and cut-off headers", () => {
    const heic = (brand: string) => `\0\0\0\x18ftyp${brand}\0\0\0\0`;
    const cases: ReadonlyArray<readonly [string, string, string | null]> = [
      ["PNG", "\x89PNG\r\n\x1a\n\0", "image/png"],
      ...["heic", "heix", "hevc", "hevx", "mif1", "msf1"].map(
        (brand) => [brand, heic(brand), "image/heic"] as const,
      ),
      ["BMP", "BM\0\0", "image/bmp"],
      ["little-endian TIFF", "II*\0", "image/tiff"],
      ["big-endian TIFF", "MM\0*", "image/tiff"],
      ["MP4 video", heic("isom"), null],
      ["HEIC cut off in its brand", "\0\0\0\x18ftyphei", null],
      ["TIFF cut off in its header", "II*", null],
      ["SVG", '<svg xmlns="http://www.w3.org/2000/svg"></svg>', null],
      ["HTML", "<!doctype html><script>alert(1)</script>", null],
      ["nothing", "", null],
    ];
    for (const [name, bytes, expected] of cases) {
      const type = detectHeroImageMimeType(Uint8Array.from(bytes, (char) => char.charCodeAt(0)));
      expect(type, name).toBe(expected);
    }
  });

  it("extracts Open Graph and Twitter metadata, resolves relative images, and decodes entities", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>Fallback &amp; Title</title>
          <meta property="og:title" content="Acme &mdash; Build &amp; Ship" />
          <meta property="og:description" content="Fast &amp; reliable tools&#39; guide." />
          <meta property="og:site_name" content="Acme Docs" />
          <meta property="og:image" content="/assets/hero.png" />
        </head>
        <body><h1>Hello</h1></body>
      </html>
    `;
    const parsed = parseHtmlLinkPreview(html, "https://docs.example.com/guide");
    expect(parsed).toEqual({
      url: "https://docs.example.com/guide",
      host: "docs.example.com",
      title: "Acme &mdash; Build & Ship",
      description: "Fast & reliable tools' guide.",
      siteName: "Acme Docs",
      imageUrl: "https://docs.example.com/assets/hero.png",
    });
  });

  it("falls back to <title> and ignores private/localhost og:image URLs", () => {
    const html = `
      <html><head>
        <title>  Simple   Page  </title>
        <meta property="og:image" content="http://127.0.0.1:8080/internal.png" />
      </head></html>
    `;
    const parsed = parseHtmlLinkPreview(html, "https://example.org/post");
    expect(parsed.title).toBe("Simple Page");
    expect(parsed.imageUrl).toBeNull();
  });

  it("blocks private, loopback, link-local, and local hostnames", () => {
    expect(isPrivateOrDisallowedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrDisallowedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrDisallowedIp("192.168.1.20")).toBe(true);
    expect(isPrivateOrDisallowedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrDisallowedIp("100.64.0.1")).toBe(true);
    expect(isPrivateOrDisallowedIp("::1")).toBe(true);
    expect(isPrivateOrDisallowedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrDisallowedIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateOrDisallowedIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isPrivateOrDisallowedIp("::ffff:a00:1")).toBe(true);
    expect(isPrivateOrDisallowedIp("64:ff9b::7f00:1")).toBe(true);
    expect(isPrivateOrDisallowedIp("2002:7f00:1::1")).toBe(true);
    expect(isPrivateOrDisallowedIp("2001:db8::1")).toBe(true);
    expect(isPrivateOrDisallowedIp("100::1")).toBe(true);
    expect(isPrivateOrDisallowedIp("::ffff:93.184.216.34")).toBe(false);
    expect(isPrivateOrDisallowedIp("93.184.216.34")).toBe(false);

    expect(isPublicPreviewHostname("localhost")).toBe(false);
    expect(isPublicPreviewHostname("printer.local")).toBe(false);
    expect(isPublicPreviewHostname("intranet")).toBe(false);
    expect(isPublicPreviewHostname("[::ffff:7f00:1]")).toBe(false);
    expect(isPublicPreviewHostname("[::ffff:a9fe:a9fe]")).toBe(false);
    expect(isPublicPreviewHostname("example.com")).toBe(true);
  });

  it("blocks IPv6-mapped IPv4 SSRF URLs through fetchLinkPreviewMetadata with zero fetches", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response("secret", { status: 200 });
    }) as unknown as typeof fetch;

    for (const ssrfUrl of [
      "http://[::ffff:127.0.0.1]/admin",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:10.0.0.1]/internal",
      "http://[64:ff9b::127.0.0.1]/",
    ]) {
      const result = await fetchLinkPreviewMetadata(ssrfUrl, { fetchImpl });
      expect(result.title).toBeNull();
      expect(result.imageUrl).toBeNull();
    }
    expect(fetchCalls).toBe(0);
  });

  it("fetches metadata and verified hero image bytes while refusing private redirects", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    const lookup = async (hostname: string) =>
      hostname === "example.com" ? [{ address: "93.184.216.34" }] : [{ address: "127.0.0.1" }];

    const fetchImpl = (async (input: string | URL | Request) => {
      const target = String(input);
      if (target === "https://example.com/article") {
        return new Response(
          `<html><head><meta property="og:title" content="Launch Notes"><meta property="og:image" content="https://example.com/hero.png"></head></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (target === "https://example.com/hero.png") {
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (target === "https://example.com/evil-redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/secret" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const meta = await fetchLinkPreviewMetadata("https://example.com/article", {
      fetchImpl,
      lookup,
    });
    expect(meta.title).toBe("Launch Notes");
    expect(meta.imageUrl).toBe("https://example.com/hero.png");

    const hero = await fetchLinkPreviewHeroImage("https://example.com/article", {
      fetchImpl,
      lookup,
    });
    expect(hero?.contentType).toBe("image/png");
    expect(hero?.bytes).toEqual(pngBytes);

    const blocked = await fetchLinkPreviewMetadata("https://example.com/evil-redirect", {
      fetchImpl,
      lookup,
    });
    expect(blocked.title).toBeNull();
    expect(blocked.imageUrl).toBeNull();
  });

  it("rejects Tailscale and private hostname suffixes before issuing DNS lookups", async () => {
    for (const privateHost of [
      "studio.tailnet.ts.net",
      "studio.tailnet.ts.net.",
      "intranet.corp",
      "router.home",
      "service.private",
      "host.localdomain",
      "1.0.0.127.in-addr.arpa",
    ]) {
      expect(isPublicPreviewHostname(privateHost), privateHost).toBe(false);
    }

    let lookupCalled = 0;
    let fetchCalled = 0;
    const blocked = await fetchLinkPreviewMetadata("https://studio.tailnet.ts.net/dashboard", {
      lookup: async () => {
        lookupCalled += 1;
        return [{ address: "100.64.0.1" }];
      },
      fetchImpl: (async () => {
        fetchCalled += 1;
        return new Response("<html><title>Private</title></html>", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(blocked.title).toBeNull();
    expect(blocked.imageUrl).toBeNull();
    expect(lookupCalled).toBe(0);
    expect(fetchCalled).toBe(0);
  });

  it("handles image URLs with literal percent signs without throwing URIError", async () => {
    const lookup = async () => [{ address: "93.184.216.34" }];
    const fetchImpl = (async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "content-type": "image/png" },
      })) as unknown as typeof fetch;

    const meta = await fetchLinkPreviewMetadata("https://example.com/charts/100%_report.png", {
      fetchImpl,
      lookup,
    });
    expect(meta.title).toBe("100%_report.png");
    expect(meta.imageUrl).toBe("https://example.com/charts/100%_report.png");
  });

  it("coalesces concurrent metadata requests for the same URL", async () => {
    const lookup = async () => [{ address: "93.184.216.34" }];
    let fetchCount = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchImpl = (async () => {
      fetchCount += 1;
      await gate;
      return new Response(
        '<html><head><meta property="og:title" content="Coalesced"></head></html>',
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }) as unknown as typeof fetch;

    const first = fetchLinkPreviewMetadata("https://example.com/shared", { fetchImpl, lookup });
    const second = fetchLinkPreviewMetadata("https://example.com/shared", { fetchImpl, lookup });
    releaseFetch();
    const [a, b] = await Promise.all([first, second]);

    expect(fetchCount).toBe(1);
    expect(a.title).toBe("Coalesced");
    expect(b.title).toBe("Coalesced");
  });

  it("aborts slow-drip responses once the total wall-clock deadline elapses", async () => {
    const timers: Array<ReturnType<typeof setInterval>> = [];
    const server = NodeHttp.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.write("<html><head>");
      const interval = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write("<!-- drip -->");
        }
      }, 15);
      timers.push(interval);
      res.on("close", () => clearInterval(interval));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP server address");
      }
      const response = await fetchWithPinnedIp(
        {
          url: new URL(`http://127.0.0.1:${address.port}/drip`),
          address: "127.0.0.1",
          family: 4,
        },
        { Accept: "text/html" },
        80,
      );
      await expect(response.text()).rejects.toThrow(/timed out/iu);
    } finally {
      for (const timer of timers) clearInterval(timer);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles HTTP 205 Reset Content and rejects out-of-range statuses without throwing uncaught exceptions", async () => {
    const server205 = NodeHttp.createServer((_req, res) => {
      res.writeHead(205, { "content-type": "text/plain" });
      res.end();
    });
    const rawInvalidStatusServer = NodeNet.createServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 999 Invalid Status\r\nContent-Length: 0\r\n\r\n");
      });
    });

    await Promise.all([
      new Promise<void>((resolve) => server205.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => rawInvalidStatusServer.listen(0, "127.0.0.1", resolve)),
    ]);
    try {
      const addr205 = server205.address();
      const addrInvalid = rawInvalidStatusServer.address();
      if (
        !addr205 ||
        typeof addr205 === "string" ||
        !addrInvalid ||
        typeof addrInvalid === "string"
      ) {
        throw new Error("Expected TCP server addresses");
      }

      const response205 = await fetchWithPinnedIp(
        {
          url: new URL(`http://127.0.0.1:${addr205.port}/reset`),
          address: "127.0.0.1",
          family: 4,
        },
        { Accept: "text/html" },
        2_000,
      );
      expect(response205.status).toBe(205);
      expect(await response205.text()).toBe("");

      await expect(
        fetchWithPinnedIp(
          {
            url: new URL(`http://127.0.0.1:${addrInvalid.port}/invalid`),
            address: "127.0.0.1",
            family: 4,
          },
          { Accept: "text/html" },
          2_000,
        ),
      ).rejects.toThrow(/invalid HTTP status 999/iu);

      // Synchronous transport.request throw (invalid header CRLF) rejects cleanly
      // and clears the deadline listener without a TDZ ReferenceError.
      await expect(
        fetchWithPinnedIp(
          {
            url: new URL(`http://127.0.0.1:${addr205.port}/bad-header`),
            address: "127.0.0.1",
            family: 4,
          },
          { "x-invalid": "bad\r\nheader" },
          50,
        ),
      ).rejects.toThrow(/invalid character/iu);
    } finally {
      server205.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((resolve) => server205.close(() => resolve())),
        new Promise<void>((resolve) => rawInvalidStatusServer.close(() => resolve())),
      ]);
    }
  });

  it("closes slow-dripping chunked HTTP 205 responses immediately instead of draining in the background", async () => {
    let markSocketClosed!: () => void;
    const socketClosed = new Promise<void>((resolve) => {
      markSocketClosed = resolve;
    });
    const timers: Array<ReturnType<typeof setInterval>> = [];
    const drip205Server = NodeNet.createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 205 Reset Content\r\nTransfer-Encoding: chunked\r\n\r\n");
        const interval = setInterval(() => {
          if (!socket.destroyed) {
            socket.write("4\r\nAAAA\r\n");
          }
        }, 15);
        timers.push(interval);
        socket.once("close", () => {
          clearInterval(interval);
          markSocketClosed();
        });
      });
    });

    await new Promise<void>((resolve) => drip205Server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = drip205Server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected TCP server address");
      }
      const response = await fetchWithPinnedIp(
        {
          url: new URL(`http://127.0.0.1:${addr.port}/drip-205`),
          address: "127.0.0.1",
          family: 4,
        },
        { Accept: "text/html" },
        2_000,
      );
      expect(response.status).toBe(205);
      expect(await response.text()).toBe("");
      // Resolving the socket close event proves the TCP connection was torn down
      // immediately rather than left draining chunks after deadline cancellation.
      await socketClosed;
    } finally {
      for (const timer of timers) clearInterval(timer);
      await new Promise<void>((resolve) => drip205Server.close(() => resolve()));
    }
  });

  it("cancels oversized Content-Length responses immediately, errors on premature TCP reset, and never exceeds max concurrency under handoff bursts", async () => {
    // 1. Oversized Content-Length on a held socket must tear down the TCP socket immediately.
    let markOversizedClosed!: () => void;
    const oversizedClosed = new Promise<void>((resolve) => {
      markOversizedClosed = resolve;
    });
    const oversizedServer = NodeNet.createServer((socket) => {
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 99999999\r\n\r\n",
        );
        socket.once("close", () => markOversizedClosed());
      });
    });

    // 2. Premature TCP reset after partial body must reject stream reads instead of hanging.
    const resetServer = NodeNet.createServer((socket) => {
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 1000\r\n\r\n<html>partial",
        );
        socket.destroy();
      });
    });

    await Promise.all([
      new Promise<void>((resolve) => oversizedServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => resetServer.listen(0, "127.0.0.1", resolve)),
    ]);
    try {
      const oversizedAddr = oversizedServer.address();
      const resetAddr = resetServer.address();
      if (
        !oversizedAddr ||
        typeof oversizedAddr === "string" ||
        !resetAddr ||
        typeof resetAddr === "string"
      ) {
        throw new Error("Expected TCP server addresses");
      }

      const hero = await fetchLinkPreviewHeroImage("https://example.com/oversized.png", {
        lookup: async () => [{ address: "93.184.216.34" }],
        fetchImpl: (async () =>
          fetchWithPinnedIp(
            {
              url: new URL(`http://127.0.0.1:${oversizedAddr.port}/oversized.png`),
              address: "127.0.0.1",
              family: 4,
            },
            { Accept: "image/*" },
            8_000,
          )) as unknown as typeof fetch,
      });
      expect(hero).toBeNull();
      await oversizedClosed;

      const resetRes = await fetchWithPinnedIp(
        {
          url: new URL(`http://127.0.0.1:${resetAddr.port}/reset`),
          address: "127.0.0.1",
          family: 4,
        },
        { Accept: "text/html" },
        2_000,
      );
      await expect(resetRes.text()).rejects.toThrow();

      // 3. Burst of 16 fetches with staggered arrivals during permit handoffs must stay <= 8.
      let active = 0;
      let peakActive = 0;
      let autoRelease = false;
      const releases: Array<() => void> = [];
      let markEightEntered!: () => void;
      const eightEntered = new Promise<void>((resolve) => {
        markEightEntered = resolve;
      });
      const lookup = async () => [{ address: "93.184.216.34" }];
      const fetchImpl = (async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        if (active === 8 && releases.length === 7) {
          markEightEntered();
        }
        if (!autoRelease) {
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        }
        active -= 1;
        return new Response("<html><title>Burst</title></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }) as unknown as typeof fetch;

      const firstBatch = Array.from({ length: 12 }, (_, idx) =>
        fetchLinkPreviewMetadata(`https://example.com/burst-${idx}`, { lookup, fetchImpl }),
      );
      await eightEntered;
      // Release 4 permits while simultaneously firing 4 brand-new requests to exercise
      // atomic handoff across microtasks, then drain remaining waiters deterministically.
      for (let i = 0; i < 4; i += 1) {
        releases.shift()?.();
      }
      const arrivingBatch = Array.from({ length: 4 }, (_, idx) =>
        fetchLinkPreviewMetadata(`https://example.com/burst-late-${idx}`, { lookup, fetchImpl }),
      );
      autoRelease = true;
      while (releases.length > 0) {
        releases.shift()?.();
      }
      await Promise.all([...firstBatch, ...arrivingBatch]);
      expect(peakActive).toBeLessThanOrEqual(8);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => oversizedServer.close(() => resolve())),
        new Promise<void>((resolve) => resetServer.close(() => resolve())),
      ]);
    }
  });

  it("returns clean fallback without throwing or caching failure when fetch permits are saturated", async () => {
    const lookup = async () => [{ address: "93.184.216.34" }];
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let activeEntered = 0;
    let markAllActiveEntered!: () => void;
    const allActiveEntered = new Promise<void>((resolve) => {
      markAllActiveEntered = resolve;
    });
    let overflowAttempts = 0;

    const fetchImpl = (async (input: string | URL | Request) => {
      const target = String(input);
      if (target.includes("/overflow")) {
        overflowAttempts += 1;
        return new Response(
          '<html><head><meta property="og:title" content="Recovered After Saturation"></head></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      activeEntered += 1;
      if (activeEntered === 8) {
        markAllActiveEntered();
      }
      await hold;
      return new Response('<html><head><meta property="og:title" content="Held"></head></html>', {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;

    // Occupy all 8 active permits + 64 queued waiters = 72 permits saturated.
    // Permit acquisition runs synchronously before the first await, and waiting
    // on the 8th fetch entry guarantees all active permits are held without sleeps.
    const heldRequests = Array.from({ length: 72 }, (_, index) =>
      fetchLinkPreviewMetadata(`https://example.com/held-${index}`, { fetchImpl, lookup }),
    );
    await allActiveEntered;

    // Additional request beyond the permit queue cap must resolve cleanly to fallback.
    const saturated = await fetchLinkPreviewMetadata("https://example.com/overflow", {
      fetchImpl,
      lookup,
    });
    expect(saturated.title).toBeNull();
    expect(saturated.host).toBe("example.com");
    expect(overflowAttempts).toBe(0);

    // Release held requests and confirm /overflow was NOT poisoned in the failure cache.
    releaseHold();
    await Promise.all(heldRequests);

    const recovered = await fetchLinkPreviewMetadata("https://example.com/overflow", {
      fetchImpl,
      lookup,
    });
    expect(recovered.title).toBe("Recovered After Saturation");
    expect(overflowAttempts).toBe(1);
  });

  effectIt.effect(
    "getLinkPreview and getLinkPreviewImage never die on blocked or fallback URLs",
    () =>
      Effect.gen(function* () {
        const preview = yield* getLinkPreview("http://127.0.0.1/blocked");
        expect(preview.title).toBeNull();
        const image = yield* getLinkPreviewImage("http://127.0.0.1/blocked");
        expect(image).toBeNull();
      }),
  );
});
