import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import {
  resolveDevRedirectUrl,
  STATIC_BUNDLE_CACHE_CONTROL,
  STATIC_FILE_CACHE_CONTROL,
  STATIC_HTML_CACHE_CONTROL,
  staticAndDevRouteLayer,
  staticCacheControlForPath,
} from "./staticRoutes.ts";

describe("staticCacheControlForPath", () => {
  it("returns immutable bundle caching for hashed assets on both POSIX and Windows paths", () => {
    expect(staticCacheControlForPath("assets/app-abc123.js")).toBe(STATIC_BUNDLE_CACHE_CONTROL);
    expect(staticCacheControlForPath("assets\\app-abc123.js")).toBe(STATIC_BUNDLE_CACHE_CONTROL);
    expect(staticCacheControlForPath("assets\\nested\\chunk-xyz.css")).toBe(
      STATIC_BUNDLE_CACHE_CONTROL,
    );
    expect(staticCacheControlForPath("assets")).toBe(STATIC_BUNDLE_CACHE_CONTROL);
  });

  it("returns no-store caching for root and nested index.html on both POSIX and Windows paths", () => {
    expect(staticCacheControlForPath("index.html")).toBe(STATIC_HTML_CACHE_CONTROL);
    expect(staticCacheControlForPath("docs/index.html")).toBe(STATIC_HTML_CACHE_CONTROL);
    expect(staticCacheControlForPath("docs\\index.html")).toBe(STATIC_HTML_CACHE_CONTROL);
  });

  it("returns revalidating no-cache for unhashed static files", () => {
    expect(staticCacheControlForPath("favicon.ico")).toBe(STATIC_FILE_CACHE_CONTROL);
    expect(staticCacheControlForPath("manifest.webmanifest")).toBe(STATIC_FILE_CACHE_CONTROL);
    expect(staticCacheControlForPath("icons\\logo.png")).toBe(STATIC_FILE_CACHE_CONTROL);
  });
});

describe("resolveDevRedirectUrl", () => {
  it("preserves pathname, query, and hash against the dev server origin", () => {
    expect(
      resolveDevRedirectUrl(
        new URL("http://localhost:5733/"),
        new URL("http://127.0.0.1:3773/env/thread-1?tab=diff#line-12"),
      ),
    ).toBe("http://localhost:5733/env/thread-1?tab=diff#line-12");
  });
});

describe("staticAndDevRouteLayer", () => {
  it.effect(
    "computes cache policy from canonical resolved paths and blocks escaped .br symlinks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "solla-static-routes-" });
          const staticRoot = path.join(sandbox, "static");
          const outside = path.join(sandbox, "outside");
          yield* fs.makeDirectory(path.join(staticRoot, "docs"), { recursive: true });
          yield* fs.makeDirectory(path.join(staticRoot, "assets", "sub"), { recursive: true });
          yield* fs.makeDirectory(outside, { recursive: true });

          yield* fs.writeFileString(path.join(staticRoot, "index.html"), "<html>root</html>");
          yield* fs.writeFileString(
            path.join(staticRoot, "docs", "index.html"),
            "<html>docs</html>",
          );
          yield* fs.writeFileString(
            path.join(staticRoot, "assets", "sub", "index.html"),
            "<html>assets-sub</html>",
          );
          yield* fs.writeFileString(
            path.join(staticRoot, "assets", "safe.js"),
            "console.log('safe');",
          );
          yield* fs.writeFileString(
            path.join(staticRoot, "assets", "safe.js.br"),
            "brotli-in-root",
          );
          yield* fs.writeFileString(
            path.join(staticRoot, "assets", "escaped.js"),
            "console.log('fallback');",
          );
          const outsideSecret = path.join(outside, "secret.txt");
          yield* fs.writeFileString(outsideSecret, "OUTSIDE_SECRET_CONTENT");
          yield* fs.symlink(outsideSecret, path.join(staticRoot, "assets", "escaped.js.br"));

          const depsLayer = Layer.mergeAll(
            Layer.succeed(ServerConfig.ServerConfig, {
              staticDir: staticRoot,
              devUrl: undefined,
            } as unknown as ServerConfig.ServerConfig["Service"]),
            NodeHttpPlatform.layer,
            NodeServices.layer,
          );
          const handler = yield* HttpRouter.toHttpEffect(staticAndDevRouteLayer).pipe(
            Effect.provide(depsLayer),
          );

          const requestPath = (pathname: string, headers?: Record<string, string>) =>
            handler.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(
                  new Request(`http://example.test${pathname}`, headers ? { headers } : undefined),
                ),
              ),
              Effect.provide(depsLayer),
            );

          // Extensionless directory `/docs` -> `docs/index.html` must get no-store HTML cache control.
          const docsRes = yield* requestPath("/docs");
          expect(docsRes.status).toBe(200);
          expect(docsRes.headers["cache-control"]).toBe(STATIC_HTML_CACHE_CONTROL);
          expect(docsRes.headers["content-security-policy"]).toContain("default-src 'self'");

          // Extensionless `/assets/sub` -> `assets/sub/index.html` must NOT get immutable caching.
          const assetsSubRes = yield* requestPath("/assets/sub");
          expect(assetsSubRes.status).toBe(200);
          expect(assetsSubRes.headers["cache-control"]).toBe(STATIC_HTML_CACHE_CONTROL);

          // In-root `.br` sibling serves compressed with immutable cache control.
          const safeBrRes = yield* requestPath("/assets/safe.js", {
            "accept-encoding": "br, gzip",
          });
          expect(safeBrRes.status).toBe(200);
          expect(safeBrRes.headers["content-encoding"]).toBe("br");
          expect(safeBrRes.headers["cache-control"]).toBe(STATIC_BUNDLE_CACHE_CONTROL);

          // Escaped `.br` symlink must be rejected and safely fall back to the real in-root JS asset.
          const escapedBrRes = yield* requestPath("/assets/escaped.js", {
            "accept-encoding": "br, gzip",
          });
          expect(escapedBrRes.status).toBe(200);
          expect(escapedBrRes.headers["content-encoding"]).toBeUndefined();
          const escapedBody =
            escapedBrRes.body._tag === "Uint8Array"
              ? new TextDecoder().decode(escapedBrRes.body.body)
              : "";
          expect(escapedBody).toBe("console.log('fallback');");
          expect(escapedBody).not.toContain("OUTSIDE_SECRET_CONTENT");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
