import { expect, it } from "@effect/vitest";
import { describe } from "vite-plus/test";

import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { FILE_VIEW_TEXT_MAX_BYTES } from "@t3tools/shared/fileView";

import {
  assetCacheControlForUrl,
  assetFileEtag,
  assetResponseHeaders,
  assetThumbnailEtag,
  assetThumbnailSize,
  artifactResponseHeaders,
  fileViewFileResponse,
  fileViewRouteLayer,
  heldAssetEtag,
  isAllowedCookieWebSocketOrigin,
  isCrossOriginRemoteApiPath,
  isLoopbackHostname,
  linkPreviewImageResponseHeaders,
  missingFileViewStatus,
  MUTABLE_ASSET_CACHE_CONTROL,
  REVISIONED_ASSET_CACHE_CONTROL,
  STATIC_SPA_HTML_SECURITY_HEADERS,
  resolveByteRange,
  resolveDevRedirectUrl,
  wantsAssetThumbnail,
} from "./http.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import * as ProjectionSnapshotQuery from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { createAuthFailureRateLimiter, isSecureHttpRequest } from "./auth/http.ts";
import { isHardDeniedSensitiveHostPath, isPathWithinCanonicalRoot } from "./fileView.ts";
import { enforceMutatingRouteSecurity, isLoopbackRemoteAddress } from "./httpSecurity.ts";
import { boundedRpcJsonLayer } from "./ws.ts";
import { RpcSerialization } from "effect/unstable/rpc";

describe("direct file previews", () => {
  it.effect("refuses executables and limits text even when the file grew after stat", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const request = HttpServerRequest.fromWeb(new Request("http://example.test/api/view/test"));
        const exe = path.join(dir, "Sample.EXE");
        const log = path.join(dir, "large.log");
        yield* fs.writeFileString(exe, "A filename that must not render as text");
        yield* fs.writeFile(log, new Uint8Array(FILE_VIEW_TEXT_MAX_BYTES + 1).fill(0x61));
        expect(
          (yield* fileViewFileResponse({ request, targetPath: exe, size: 42, mode: 0o644 })).status,
        ).toBe(415);
        expect(
          (yield* fileViewFileResponse({
            request,
            targetPath: log,
            size: FILE_VIEW_TEXT_MAX_BYTES + 1,
            mode: 0o644,
          })).status,
        ).toBe(413);
        expect(
          (yield* fileViewFileResponse({ request, targetPath: log, size: 4096, mode: 0o644 }))
            .status,
        ).toBe(413);
        yield* fs.writeFileString(log, "ordinary text");
        expect(
          (yield* fileViewFileResponse({ request, targetPath: log, size: 13, mode: 0o644 })).status,
        ).toBe(200);
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeHttpPlatform.layer])),
  );

  it.effect(
    "rejects leading-slash UNC-shaped /api/view/* requests with 400 before calling stat",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let statCalls = 0;
          const mockFsLayer = FileSystem.layerNoop({
            stat: () =>
              Effect.sync(() => {
                statCalls += 1;
              }).pipe(Effect.andThen(Effect.die("stat must not be called for invalid UNC paths"))),
          });
          const mockAuthLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: "sess-test" as never,
                clientId: "client-test" as never,
                method: "bearer-session-token" as const,
                role: "client" as const,
                scopes: [AuthOrchestrationReadScope],
                issuedAt: "2026-12-06T00:00:00.000Z",
                expiresAt: "2026-12-07T00:00:00.000Z",
              } as never),
          });
          const mockProjectionLayer = Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)(
            {},
          );
          const depsLayer = Layer.mergeAll(
            mockAuthLayer,
            mockFsLayer,
            Path.layer,
            ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-fileview-unc-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            mockProjectionLayer,
            NodeHttpPlatform.layer,
          );
          const handler = yield* HttpRouter.toHttpEffect(fileViewRouteLayer).pipe(
            Effect.provide(depsLayer),
          );

          for (const pathUrl of [
            "http://example.test/api/view//server/share/file.txt",
            "http://example.test/api/view/%2Fserver%2Fshare%2Ffile.txt",
          ]) {
            const response = yield* handler.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(new Request(pathUrl)),
              ),
              Effect.provide(depsLayer),
            );
            expect(response.status).toBe(400);
          }
          expect(statCalls).toBe(0);
        }),
      ),
  );
});

describe("http dev routing", () => {
  it("treats localhost and loopback addresses as local", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
  });

  it("does not treat LAN addresses as local", () => {
    expect(isLoopbackHostname("192.168.86.35")).toBe(false);
    expect(isLoopbackHostname("10.0.0.24")).toBe(false);
    expect(isLoopbackHostname("example.local")).toBe(false);
  });

  it("preserves path and query when redirecting to the dev server", () => {
    const devUrl = new URL("http://127.0.0.1:5173/");
    const requestUrl = new URL("http://127.0.0.1:3774/pair?token=test-token");

    expect(resolveDevRedirectUrl(devUrl, requestUrl)).toBe(
      "http://127.0.0.1:5173/pair?token=test-token",
    );
  });

  it("never caches mutable workspace assets by their stable signed URL", () => {
    expect(MUTABLE_ASSET_CACHE_CONTROL).toBe("private, no-store, max-age=0");
  });

  it("caches revision-keyed workspace assets without pinning later revisions", () => {
    expect(
      assetCacheControlForUrl(
        new URL(
          "http://remote.test/api/assets/token/preview.png?solla_revision=assistant-message-42",
        ),
      ),
    ).toBe(REVISIONED_ASSET_CACHE_CONTROL);
    expect(
      assetCacheControlForUrl(new URL("http://remote.test/api/assets/token/preview.png")),
    ).toBe(MUTABLE_ASSET_CACHE_CONTROL);
  });
});

describe("assetResponseHeaders", () => {
  const assetUrl = new URL("http://remote.test/api/assets/token/user-image.svg");

  it("sandboxes SVG assets served from disk", () => {
    // An SVG runs script and fetches references like any document, so serving a
    // user-supplied one from the app's own origin is a stored-XSS vector.
    expect(
      assetResponseHeaders({ url: assetUrl, path: "/attachments/user-image.svg" }),
    ).toMatchObject({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
    expect(
      assetResponseHeaders({ url: assetUrl, path: "/attachments/user-image.SVG" }),
    ).toHaveProperty("Content-Security-Policy");
  });

  it("sandboxes SVG assets served from memory", () => {
    // The in-memory path carries no filename, so the content type is the only
    // thing left to recognise it by.
    expect(assetResponseHeaders({ url: assetUrl, contentType: "image/svg+xml" })).toHaveProperty(
      "Content-Security-Policy",
    );
  });

  it("does not apply document policy to raster images", () => {
    expect(assetResponseHeaders({ url: assetUrl, path: "/attachments/user-image.png" })).toEqual({
      "Cache-Control": MUTABLE_ASSET_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
    });
    expect(assetResponseHeaders({ url: assetUrl, contentType: "image/png" })).not.toHaveProperty(
      "Content-Security-Policy",
    );
  });

  it("applies fail-closed sandbox CSP to XML, XHTML, and unknown asset types", () => {
    expect(assetResponseHeaders({ url: assetUrl, path: "/attachments/feed.xml" })).toMatchObject({
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
    expect(
      assetResponseHeaders({
        url: assetUrl,
        path: "/attachments/blob",
        contentType: "application/xml",
      }),
    ).toMatchObject({
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    expect(
      assetResponseHeaders({
        url: assetUrl,
        path: "/attachments/blob",
        contentType: "image/svg+xml",
      }),
    ).toMatchObject({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  });

  it("keeps cache-control derived from the URL, not the file path", () => {
    // The fork's revision-keyed URLs are what make an asset immutable; a
    // path-derived header would wrongly pin unversioned workspace files.
    expect(
      assetResponseHeaders({
        url: new URL("http://remote.test/api/assets/token/p.png?solla_revision=msg-42"),
        path: "/attachments/p.png",
      })["Cache-Control"],
    ).toBe(REVISIONED_ASSET_CACHE_CONTROL);
  });
});

describe("asset tags", () => {
  const fileEtag = assetFileEtag({
    size: 1_433_867n as never,
    mtime: Option.some(DateTime.toDate(DateTime.makeUnsafe(1_794_279_600_000))),
  });

  it("tags a file by size and modification time, and its thumbnail apart from it", () => {
    expect(fileEtag).toBe('W/"15e10b-1a1c365ef80"');
    expect(assetThumbnailEtag(fileEtag)).toBe('W/"15e10b-1a1c365ef80-t320"');
    expect(assetThumbnailEtag(fileEtag, 1024)).toBe('W/"15e10b-1a1c365ef80-t1024"');
  });

  it("recognises the tag a client already holds", () => {
    const thumbnailEtag = assetThumbnailEtag(fileEtag);
    expect(heldAssetEtag(undefined, [fileEtag])).toBeNull();
    expect(heldAssetEtag(fileEtag, [fileEtag])).toBe(fileEtag);
    // Proxies and browsers drop or add the weak prefix, and send lists.
    expect(heldAssetEtag('"15e10b-1a1c365ef80"', [fileEtag])).toBe(fileEtag);
    expect(heldAssetEtag(`"other", ${thumbnailEtag}`, [thumbnailEtag, fileEtag])).toBe(
      thumbnailEtag,
    );
    // A thumbnail is not the file: holding one says nothing about the other.
    expect(heldAssetEtag(thumbnailEtag, [fileEtag])).toBeNull();
    expect(heldAssetEtag("*", [fileEtag])).toBe(fileEtag);
  });
});

describe("wantsAssetThumbnail", () => {
  const file = { kind: "file", path: "/repo/shot.png" } as const;
  const thumbnailUrl = new URL(
    "http://remote.test/api/assets/t/shot.png?solla_revision=r&thumbnail=1",
  );

  it("resizes an image file only when a tile asks for it", () => {
    expect(wantsAssetThumbnail(thumbnailUrl, file)).toBe(true);
    expect(wantsAssetThumbnail(new URL("http://remote.test/api/assets/t/shot.png"), file)).toBe(
      false,
    );
  });

  it("reads the size a link asks for from a fixed list", () => {
    const sized = (value: string) =>
      assetThumbnailSize(new URL(`http://remote.test/api/assets/t/shot.png?thumbnail=${value}`));
    expect(sized("1")).toBe(320);
    expect(sized("640")).toBe(640);
    expect(sized("1024")).toBe(1024);
    expect(sized("2048")).toBe(2048);
    // Anything else is the original, as an older server would send.
    expect(sized("2000")).toBeNull();
    expect(sized("0")).toBeNull();
    expect(assetThumbnailSize(new URL("http://remote.test/api/assets/t/shot.png"))).toBeNull();
    expect(
      wantsAssetThumbnail(new URL("http://remote.test/api/assets/t/shot.png?thumbnail=640"), file),
    ).toBe(true);
  });

  it("never resizes artifacts or bytes made in memory", () => {
    expect(wantsAssetThumbnail(thumbnailUrl, { ...file, artifact: true })).toBe(false);
    expect(
      wantsAssetThumbnail(thumbnailUrl, {
        kind: "bytes",
        bytes: new Uint8Array(),
        contentType: "image/jpeg",
      }),
    ).toBe(false);
  });
});

describe("artifactResponseHeaders", () => {
  it("sandboxes executable bundles and disables ambient browser capabilities", () => {
    const headers = artifactResponseHeaders(
      new URL("https://remote.test/api/assets/payload.signature/site/index.html"),
    );
    expect(headers).toMatchObject({
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "private, max-age=3600, immutable",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    expect(headers["Content-Security-Policy"]).toContain("sandbox allow-scripts");
    expect(headers["Content-Security-Policy"]).toContain("connect-src 'none'");
    expect(headers["Content-Security-Policy"]).toContain(
      "script-src https://remote.test/api/assets/payload.signature/",
    );
    // Video and audio play from the revision's own files and from clips a
    // page assembles in memory; `media-src 'none'` left every player at 0:00.
    expect(headers["Content-Security-Policy"]).toContain(
      "media-src https://remote.test/api/assets/payload.signature/ data: blob:",
    );
    expect(headers["Content-Security-Policy"]).not.toContain("allow-same-origin");
    expect(headers["Content-Security-Policy"]).not.toContain("'self'");
    expect(headers["Permissions-Policy"]).toContain("camera=()");
    expect(headers["Permissions-Policy"]).toContain("microphone=()");
    expect(headers["Permissions-Policy"]).toContain("display-capture=()");
    expect(headers["Permissions-Policy"]).toContain("clipboard-read=()");
    expect(headers["Permissions-Policy"]).toContain("pointer-lock=()");
  });

  it("uses the resolved reverse-proxy public origin in CSP capability prefixes", () => {
    const internalUrl = new URL(
      "http://127.0.0.1:3773/api/assets/payload.signature/site/index.html",
    );
    const artifactHeaders = artifactResponseHeaders(internalUrl, "https://studio.example.ts.net");
    expect(artifactHeaders["Content-Security-Policy"]).toContain(
      "script-src https://studio.example.ts.net/api/assets/payload.signature/ 'unsafe-inline'",
    );
    expect(artifactHeaders["Content-Security-Policy"]).toContain(
      "media-src https://studio.example.ts.net/api/assets/payload.signature/ data: blob:",
    );
    expect(artifactHeaders["Content-Security-Policy"]).not.toContain("127.0.0.1");

    const htmlAssetHeaders = assetResponseHeaders({
      url: internalUrl,
      publicOrigin: "https://studio.example.ts.net",
      path: "/workspace/site/index.html",
    });
    expect(htmlAssetHeaders["Content-Security-Policy"]).toContain(
      "script-src https://studio.example.ts.net/api/assets/payload.signature/ 'unsafe-inline'",
    );
    expect(htmlAssetHeaders["Content-Security-Policy"]).not.toContain("127.0.0.1");
  });
});

/**
 * Video is why this exists. Safari refuses to start playback at all without a
 * 206 answer, and every browser needs one to seek - dragging the scrubber asks
 * for a byte window, and a server that always replies 200 restarts from zero.
 */
describe("asset byte ranges", () => {
  it("resolves an ordinary window", () => {
    expect(resolveByteRange("bytes=0-499", 10_000)).toEqual({ offset: 0, bytesToRead: 500 });
    expect(resolveByteRange("bytes=500-999", 10_000)).toEqual({ offset: 500, bytesToRead: 500 });
  });

  it("reads an open-ended range to the end of the file", () => {
    expect(resolveByteRange("bytes=9000-", 10_000)).toEqual({ offset: 9000, bytesToRead: 1000 });
  });

  // "bytes=-500" is the LAST 500 bytes, not the first. MP4 players lean on this
  // to find a trailing moov atom before asking for any media data, so reading
  // it as a prefix would break playback of exactly the common case.
  it("treats a suffix range as the tail, not the head", () => {
    expect(resolveByteRange("bytes=-500", 10_000)).toEqual({ offset: 9500, bytesToRead: 500 });
    expect(resolveByteRange("bytes=-50000", 10_000)).toEqual({ offset: 0, bytesToRead: 10_000 });
  });

  it("clamps an end past the file rather than over-reading", () => {
    expect(resolveByteRange("bytes=9990-99999", 10_000)).toEqual({
      offset: 9990,
      bytesToRead: 10,
    });
  });

  it("reports an unsatisfiable range instead of guessing", () => {
    expect(resolveByteRange("bytes=10000-", 10_000)).toBe("unsatisfiable");
    expect(resolveByteRange("bytes=500-100", 10_000)).toBe("unsatisfiable");
    expect(resolveByteRange("bytes=-0", 10_000)).toBe("unsatisfiable");
  });

  it("declines anything it should not try to satisfy", () => {
    // No header at all: an ordinary 200 with the whole body.
    expect(resolveByteRange(undefined, 10_000)).toBeNull();
    // Multipart ranges need a multipart/byteranges body; answering 200 is a
    // valid response to a Range a server chooses not to satisfy.
    expect(resolveByteRange("bytes=0-99,200-299", 10_000)).toBeNull();
    expect(resolveByteRange("items=0-99", 10_000)).toBeNull();
    expect(resolveByteRange("bytes=-", 10_000)).toBeNull();
    // An empty file cannot serve a range.
    expect(resolveByteRange("bytes=0-99", 0)).toBeNull();
  });
});

describe("WebSocket cookie origin enforcement (CSWSH protection)", () => {
  const serverUrl = new URL("http://127.0.0.1:3773/ws");

  it("allows same-origin, loopback alias on same port, Vite dev origin, and reverse-proxy origin", () => {
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "http://127.0.0.1:3773",
        secFetchSiteHeader: "same-origin",
        requestUrl: serverUrl,
      }),
    ).toBe(true);
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "http://localhost:3773",
        secFetchSiteHeader: "same-site",
        requestUrl: serverUrl,
      }),
    ).toBe(true);
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "http://localhost:5173",
        secFetchSiteHeader: "same-origin",
        requestUrl: serverUrl,
        devUrl: new URL("http://127.0.0.1:5173/"),
      }),
    ).toBe(true);
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "https://studio-mac.example.ts.net",
        secFetchSiteHeader: "same-origin",
        requestUrl: serverUrl,
        forwardedHost: "studio-mac.example.ts.net",
        forwardedProto: "https",
      }),
    ).toBe(true);
  });

  it("rejects cross-port localhost pages, external origins, sandboxed null origins, and cross-site fetches", () => {
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "http://localhost:3000",
        secFetchSiteHeader: "same-site",
        requestUrl: serverUrl,
      }),
    ).toBe(false);
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "https://evil.example",
        secFetchSiteHeader: "cross-site",
        requestUrl: serverUrl,
      }),
    ).toBe(false);
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "null",
        secFetchSiteHeader: undefined,
        requestUrl: serverUrl,
      }),
    ).toBe(false);
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: undefined,
        secFetchSiteHeader: "cross-site",
        requestUrl: serverUrl,
      }),
    ).toBe(false);
  });
});

describe("HTTPS session cookie security and file-view containment", () => {
  it("sets Secure cookie flag on direct HTTPS and reverse-proxied HTTPS requests only", () => {
    expect(
      isSecureHttpRequest(HttpServerRequest.fromWeb(new Request("https://studio.example.ts.net/"))),
    ).toBe(true);
    expect(
      isSecureHttpRequest(
        HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1:3773/", {
            headers: { "x-forwarded-proto": "https" },
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isSecureHttpRequest(HttpServerRequest.fromWeb(new Request("http://localhost:3773/"))),
    ).toBe(false);
  });

  it("enforces workspace containment and hard-denies Solla secrets and OS credential stores", () => {
    expect(isPathWithinCanonicalRoot("/Users/me/proj/src/app.ts", "/Users/me/proj")).toBe(true);
    expect(isPathWithinCanonicalRoot("/Users/me/proj-evil/a.ts", "/Users/me/proj")).toBe(false);

    const opts = {
      stateDir: "/Users/me/.solla-code/userdata",
      baseDir: "/Users/me/.solla-code",
      homeDir: "/Users/me",
    };
    expect(isHardDeniedSensitiveHostPath("/Users/me/.ssh/id_ed25519", opts)).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.aws/credentials", opts)).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.config/gh/hosts.yml", opts)).toBe(true);
    expect(
      isHardDeniedSensitiveHostPath("/Users/me/Library/Keychains/login.keychain-db", opts),
    ).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.claude/credentials.json", opts)).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.codex/auth.json", opts)).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.cursor/auth.json", opts)).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.config/opencode/auth.json", opts)).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.solla-code/dev/secrets/k", opts)).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.t3/dev/state.sqlite", opts)).toBe(true);
    expect(
      isHardDeniedSensitiveHostPath("/Users/me/work/repo/.t3/userdata/secrets/token", opts),
    ).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/Users/me/.solla-code/userdata/secrets/k", opts)).toBe(
      true,
    );
    expect(isHardDeniedSensitiveHostPath("/Users/me/.solla-code/userdata/state.sqlite", opts)).toBe(
      true,
    );
    expect(
      isHardDeniedSensitiveHostPath("/Users/me/.solla-code/userdata/state.sqlite-wal", opts),
    ).toBe(true);
    expect(isHardDeniedSensitiveHostPath("/etc/shadow", opts)).toBe(true);
    // Registered agent/orchestrator workspaces under stateDir remain viewable.
    expect(
      isHardDeniedSensitiveHostPath("/Users/me/.solla-code/userdata/orchestrator/notes.md", opts),
    ).toBe(false);
    expect(isHardDeniedSensitiveHostPath("/Users/me/proj/README.md", opts)).toBe(false);
  });
});

describe("mutating HTTP CSRF and Content-Type enforcement", () => {
  const cookieSession = { method: "browser-session-cookie" as const };
  const bearerSession = { method: "bearer-access-token" as const };

  it.effect(
    "rejects cross-port localhost cookie POSTs with 403 and text/plain JSON POSTs with 415",
    () =>
      Effect.gen(function* () {
        const crossPort = HttpServerRequest.fromWeb(
          new Request("http://localhost:5733/api/orchestrator/run-command", {
            method: "POST",
            headers: {
              origin: "http://localhost:3000",
              "sec-fetch-site": "same-site",
              "content-type": "text/plain",
            },
            body: '{"command":"id"}',
          }),
        );
        const crossPortErr = yield* Effect.flip(
          enforceMutatingRouteSecurity(crossPort, cookieSession, { requireJsonContentType: true }),
        );
        expect(crossPortErr.status).toBe(403);

        const simpleTextPlain = HttpServerRequest.fromWeb(
          new Request("http://localhost:5733/api/orchestrator/run-command", {
            method: "POST",
            headers: {
              host: "localhost:5733",
              origin: "http://localhost:5733",
              "sec-fetch-site": "same-origin",
              "content-type": "text/plain",
            },
            body: '{"command":"id"}',
          }),
        );
        const simpleErr = yield* Effect.flip(
          enforceMutatingRouteSecurity(simpleTextPlain, cookieSession, {
            requireJsonContentType: true,
          }),
        );
        expect(simpleErr.status).toBe(415);
      }),
  );

  it.effect(
    "allows same-origin, Vite dev proxy, desktop renderer, and bearer JSON POSTs seamlessly",
    () =>
      Effect.gen(function* () {
        const sameOrigin = HttpServerRequest.fromWeb(
          new Request("http://localhost:5733/api/orchestrator/run-command", {
            method: "POST",
            headers: {
              origin: "http://localhost:5733",
              "sec-fetch-site": "same-origin",
              "content-type": "application/json; charset=utf-8",
            },
            body: '{"command":"ls"}',
          }),
        );
        yield* enforceMutatingRouteSecurity(sameOrigin, cookieSession, {
          requireJsonContentType: true,
        });

        const viteProxied = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1:13773/api/orchestrator/run-command", {
            method: "POST",
            headers: {
              origin: "http://localhost:5733",
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: '{"command":"ls"}',
          }),
        );
        yield* enforceMutatingRouteSecurity(viteProxied, cookieSession, {
          requireJsonContentType: true,
          devUrl: new URL("http://localhost:5733"),
        });

        const desktopOrigin = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1:13773/api/orchestrator/realtime-token", {
            method: "POST",
            headers: { origin: "sollacode://app" },
          }),
        );
        yield* enforceMutatingRouteSecurity(desktopOrigin, cookieSession);

        const legacyDesktopOrigin = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1:13773/api/orchestrator/realtime-token", {
            method: "POST",
            headers: { origin: "t3code://app" },
          }),
        );
        yield* enforceMutatingRouteSecurity(legacyDesktopOrigin, cookieSession);

        const bearerJson = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1:13773/api/agents/call/session/heartbeat", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: '{"text":"hi"}',
          }),
        );
        yield* enforceMutatingRouteSecurity(bearerJson, bearerSession, {
          requireJsonContentType: true,
        });
      }),
  );

  it("sandboxes non-artifact workspace HTML assets without allow-same-origin", () => {
    const htmlUrl = new URL("https://host.example/api/assets/payload.sig/preview/index.html");
    const headers = assetResponseHeaders({
      url: htmlUrl,
      path: "/workspace/preview/index.html",
    });
    expect(headers["Content-Security-Policy"]).toContain("sandbox allow-scripts");
    expect(headers["Content-Security-Policy"]).not.toContain("allow-same-origin");
    expect(headers["Content-Security-Policy"]).toContain("connect-src 'none'");
    expect(headers["Content-Security-Policy"]).toContain(
      "script-src https://host.example/api/assets/payload.sig/ 'unsafe-inline'",
    );
    expect(headers["Cache-Control"]).toBe(MUTABLE_ASSET_CACHE_CONTROL);
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
  });

  it("applies full SPA CSP, clickjacking, and referrer hardening without blocking remote PDF objects or artifacts", () => {
    expect(STATIC_SPA_HTML_SECURITY_HEADERS["X-Frame-Options"]).toBe("SAMEORIGIN");
    expect(STATIC_SPA_HTML_SECURITY_HEADERS["Referrer-Policy"]).toBe("no-referrer");
    const csp = STATIC_SPA_HTML_SECURITY_HEADERS["Content-Security-Policy"];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toMatch(/script-src [^;]*'self'[^;]*; /);
    expect(csp.split(";").find((part) => part.trim().startsWith("script-src"))).not.toContain(
      "'unsafe-inline'",
    );
    expect(csp).toContain("frame-src 'self' blob: http: https:");
    expect(csp).toContain("object-src 'self' blob:");
    expect(csp).not.toContain("object-src 'self' blob: http:");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("base-uri 'none'");
  });

  it("sandboxes link-preview image responses with CSP and Referrer-Policy while keeping private caching", () => {
    const headers = linkPreviewImageResponseHeaders("image/png");
    expect(headers["Cache-Control"]).toBe("private, max-age=1800");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
    expect(headers["Content-Security-Policy"]).toContain("default-src 'none'");
    expect(headers["Content-Security-Policy"]).toContain("sandbox");
  });

  it("accepts sollacode://app and ignores forged forwarded headers from untrusted peers", () => {
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "sollacode://app",
        secFetchSiteHeader: undefined,
        requestUrl: new URL("http://127.0.0.1:13773/ws"),
      }),
    ).toBe(true);
    expect(
      isAllowedCookieWebSocketOrigin({
        originHeader: "https://evil.example",
        secFetchSiteHeader: "same-site",
        requestUrl: new URL("http://127.0.0.1:13773/ws"),
        forwardedHost: "evil.example",
        forwardedProto: "https",
        trustForwardedHeaders: false,
      }),
    ).toBe(false);
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("::1")).toBe(true);
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("198.51.100.7")).toBe(false);
  });

  it("throttles only repeated auth failures per peer and recovers after the window", () => {
    const limiter = createAuthFailureRateLimiter({ windowMs: 10_000, maxFailures: 3 });
    expect(limiter.retryAfterSeconds("198.51.100.9", 1_000)).toBeNull();
    limiter.recordFailure("198.51.100.9", 1_000);
    limiter.recordFailure("198.51.100.9", 2_000);
    expect(limiter.retryAfterSeconds("198.51.100.9", 2_500)).toBeNull();
    limiter.recordFailure("198.51.100.9", 3_000);
    expect(limiter.retryAfterSeconds("198.51.100.9", 3_500)).toBe(8);
    expect(limiter.retryAfterSeconds("198.51.100.10", 3_500)).toBeNull();
    expect(limiter.retryAfterSeconds("198.51.100.9", 11_001)).toBeNull();
  });

  it.effect("rejects WebSocket RPC JSON frames exceeding 32 MiB before parsing", () =>
    Effect.gen(function* () {
      const serialization = yield* RpcSerialization.RpcSerialization;
      const parser = serialization.makeUnsafe();
      expect(parser.decode('{"ok":true}')).toEqual([{ ok: true }]);
      const oversized = new Uint8Array(32 * 1024 * 1024 + 1);
      expect(() => parser.decode(oversized)).toThrow(/exceeded/);
    }).pipe(Effect.provide(boundedRpcJsonLayer)),
  );

  it("returns 403 rather than 404 for missing paths outside authorized workspaces and denies sensitive paths pre-stat", () => {
    expect(
      isHardDeniedSensitiveHostPath("/Users/me/.ssh/nonexistent_key", {
        homeDir: "/Users/me",
        stateDir: "/Users/me/.t3/userdata",
        baseDir: "/Users/me/.t3",
      }),
    ).toBe(true);
    expect(
      missingFileViewStatus({
        resolvedTargetPath: "/Users/me/private/missing.txt",
        canonicalRoots: ["/Users/me/workspace"],
      }),
    ).toBe(403);
    expect(
      missingFileViewStatus({
        resolvedTargetPath: "/Users/me/workspace/missing.txt",
        canonicalRoots: ["/Users/me/workspace"],
      }),
    ).toBe(404);
  });

  it("limits production wildcard CORS strictly to cross-origin remote API routes", () => {
    for (const allowed of [
      "/.well-known/t3/environment",
      "/oauth/token",
      "/api/auth/session",
      "/api/auth/websocket-ticket",
      "/api/orchestration/shell",
      "/api/assets/signed-token/image.png",
      "/api/observability/v1/traces",
    ]) {
      expect(isCrossOriginRemoteApiPath(allowed)).toBe(true);
    }
    for (const restricted of [
      "/",
      "/index.html",
      "/assets/main.js",
      "/api/view/Users/me/file.txt",
      "/api/relay/env-1/api/auth/session",
      "/api/auth/browser-session",
      "/api/auth/logout",
      "/api/link-previe",
      "/api/link-preview-extra",
    ]) {
      expect(isCrossOriginRemoteApiPath(restricted)).toBe(false);
    }
    expect(isCrossOriginRemoteApiPath("/api/link-preview")).toBe(true);
    expect(isCrossOriginRemoteApiPath("/api/link-preview/fetch")).toBe(true);
  });

  it.effect(
    "rejects simple text/plain and form-encoded cookie POSTs while allowing empty-body POSTs under rejectSimpleContentTypes",
    () =>
      Effect.gen(function* () {
        const cookieSession = { method: "browser-session-cookie" as const };
        for (const contentType of ["text/plain", "application/x-www-form-urlencoded"]) {
          const rejected = yield* enforceMutatingRouteSecurity(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1:3773/api/orchestrator/realtime-token", {
                method: "POST",
                headers: {
                  origin: "http://127.0.0.1:3773",
                  "content-type": contentType,
                },
                body: "x=1",
              }),
            ),
            cookieSession,
            { rejectSimpleContentTypes: true },
          ).pipe(Effect.result);
          expect(rejected._tag).toBe("Failure");
          if (rejected._tag === "Failure") {
            expect(rejected.failure.status).toBe(415);
          }
        }

        const emptyAllowed = yield* enforceMutatingRouteSecurity(
          HttpServerRequest.fromWeb(
            new Request("http://127.0.0.1:3773/api/orchestrator/realtime-token", {
              method: "POST",
              headers: {
                origin: "http://127.0.0.1:3773",
              },
            }),
          ),
          cookieSession,
          { rejectSimpleContentTypes: true },
        ).pipe(Effect.result);
        expect(emptyAllowed._tag).toBe("Success");
      }),
  );
});
