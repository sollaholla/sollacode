// @effect-diagnostics nodeBuiltinImport:off - Brotli decompression of a stored file.
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import Mime from "@effect/platform-node/Mime";
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import { isPathWithinCanonicalRoot, resolveByteRange } from "../fileView.ts";
import { isLoopbackHostname } from "../httpSecurity.ts";
import { assetFileEtag, heldAssetEtag } from "./assetHeaders.ts";
import { acceptsEncoding, isCompressibleContentType } from "./corsAndCompression.ts";
import { readRetainedAsset, retainableAssetName, retainedAssetsDir } from "./retainedAssets.ts";

const decompressBrotli = NodeUtil.promisify(NodeZlib.brotliDecompress);

const STATIC_INLINE_COMPRESS_MAX_BYTES = 4 * 1024 * 1024;

export const STATIC_HTML_CACHE_CONTROL = "no-store, max-age=0";
// Defense-in-depth headers for the production SPA shell HTML: restrict script
// execution to self-hosted bundles + ONNX Runtime WASM (no 'unsafe-inline' or
// 'unsafe-eval'), restrict plugin <object> embeds to same-origin and revocable
// blob: URLs (remote PDFs are fetched into blob: URLs), block cross-origin
// framing and base-tag hijacking, and permit connections and sandboxed artifact
// iframes across local and user-configured remote environments.
export const STATIC_SPA_HTML_SECURITY_HEADERS = {
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data: http: https:",
    "font-src 'self' data:",
    "media-src 'self' blob: data: http: https:",
    "worker-src 'self' blob:",
    "connect-src 'self' http: https: ws: wss:",
    "frame-src 'self' blob: http: https:",
    "object-src 'self' blob:",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
  ].join("; "),
} as const;
export const STATIC_BUNDLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const STATIC_FILE_CACHE_CONTROL = "no-cache";

export function staticCacheControlForPath(relativePath: string): string {
  const posixPath = relativePath.replaceAll("\\", "/");
  if (posixPath === "index.html" || posixPath.endsWith("/index.html")) {
    return STATIC_HTML_CACHE_CONTROL;
  }
  if (posixPath === "assets" || posixPath.startsWith("assets/")) {
    return STATIC_BUNDLE_CACHE_CONTROL;
  }
  return STATIC_FILE_CACHE_CONTROL;
}

export function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

/**
 * One `Range: bytes=` request, resolved against a known file size.
 *
 * Video is the reason this exists. Safari will not begin playback at all
 * without a 206 answer, and every browser needs one to seek: dragging the
 * scrubber asks for a byte window, and a server that always replies 200 with
 * the whole file forces a restart from zero. The same header makes a large PDF
 * page-seekable instead of a full download before the first page paints.
 *
 * Only the single-range form is honoured. Multipart ranges would need a
 * multipart/byteranges body, no browser media element asks for one, and
 * answering 200 with the whole file is a valid response to a Range a server
 * chooses not to satisfy.
 */
export const staticAndDevRouteLayer = HttpRouter.add(
  "GET",
  "*",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);

    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig.ServerConfig;
    if (config.devUrl && isDevProxiedPath(url.value.pathname)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (config.devUrl && isLoopbackHostname(url.value.hostname)) {
      return HttpServerResponse.redirect(resolveDevRedirectUrl(config.devUrl, url.value), {
        status: 302,
      });
    }

    const staticDir =
      config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
    if (!staticDir) {
      return HttpServerResponse.text("No static directory configured and no dev URL set.", {
        status: 503,
      });
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const staticRoot = path.resolve(staticDir);
    const staticRequestPath = url.value.pathname === "/" ? "/index.html" : url.value.pathname;
    const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
    const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
    const staticRelativePath = path.normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
    const hasPathTraversalSegment = staticRelativePath.startsWith("..");
    if (
      staticRelativePath.length === 0 ||
      hasRawLeadingParentSegment ||
      hasPathTraversalSegment ||
      staticRelativePath.includes("\0")
    ) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const isWithinStaticRoot = (candidate: string) =>
      candidate === staticRoot ||
      candidate.startsWith(staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`);

    let filePath = path.resolve(staticRoot, staticRelativePath);
    if (!isWithinStaticRoot(filePath)) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const requestedExtension = path.extname(filePath);
    if (!requestedExtension) {
      filePath = path.resolve(filePath, "index.html");
      if (!isWithinStaticRoot(filePath)) {
        return HttpServerResponse.text("Invalid static file path", { status: 400 });
      }
    }

    let resolvedRelativePath = staticRelativePath;
    let canonicalStaticRoot: string | null = null;
    const fileInfo = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
    if (fileInfo && fileInfo.type === "File") {
      const [realStaticRoot, realFilePath] = yield* Effect.all([
        fileSystem.realPath(staticRoot).pipe(Effect.orElseSucceed(() => null)),
        fileSystem.realPath(filePath).pipe(Effect.orElseSucceed(() => null)),
      ]);
      if (
        realStaticRoot === null ||
        realFilePath === null ||
        !isPathWithinCanonicalRoot(realFilePath, realStaticRoot)
      ) {
        return HttpServerResponse.text("Forbidden", { status: 403 });
      }
      filePath = realFilePath;
      canonicalStaticRoot = realStaticRoot;
      resolvedRelativePath = path.relative(realStaticRoot, realFilePath);
    }
    if (!fileInfo || fileInfo.type !== "File") {
      // A missing browser asset must remain a real 404. Falling through to the
      // SPA shell returns text/html for a retired JavaScript URL, so Safari
      // rejects the module and leaves the static boot logo on screen forever.
      // A page still running an earlier version gets that version's file.
      if (requestedExtension) {
        const retainedName = retainableAssetName(staticRelativePath);
        const retained =
          retainedName === null
            ? null
            : yield* Effect.promise(() =>
                readRetainedAsset(retainedAssetsDir(config.stateDir), retainedName),
              );
        if (retained) {
          const asStored =
            retained.compressed && acceptsEncoding(request.headers["accept-encoding"], "br");
          return HttpServerResponse.uint8Array(
            retained.compressed && !asStored
              ? yield* Effect.promise(() => decompressBrotli(retained.data))
              : retained.data,
            {
              status: 200,
              contentType: Mime.getType(filePath) ?? "application/octet-stream",
              headers: {
                "Cache-Control": STATIC_BUNDLE_CACHE_CONTROL,
                "X-Content-Type-Options": "nosniff",
                ...(retained.compressed ? { vary: "Accept-Encoding" } : {}),
                ...(asStored ? { "content-encoding": "br" } : {}),
              },
            },
          );
        }
        return HttpServerResponse.text("Not Found", {
          status: 404,
          headers: {
            "Cache-Control": STATIC_HTML_CACHE_CONTROL,
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      const indexPath = path.resolve(staticRoot, "index.html");
      const indexData = yield* fileSystem
        .readFile(indexPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (!indexData) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
      return HttpServerResponse.uint8Array(indexData, {
        status: 200,
        contentType: "text/html; charset=utf-8",
        headers: {
          "Cache-Control": STATIC_HTML_CACHE_CONTROL,
          "X-Content-Type-Options": "nosniff",
          ...STATIC_SPA_HTML_SECURITY_HEADERS,
        },
      });
    }

    const contentType = Mime.getType(filePath) ?? "application/octet-stream";
    const fileSize = Number(fileInfo.size);
    const range =
      request.headers.range !== undefined && Number.isSafeInteger(fileSize)
        ? resolveByteRange(request.headers.range, fileSize)
        : null;
    if (range === "unsatisfiable") {
      return HttpServerResponse.text("Range Not Satisfiable", {
        status: 416,
        headers: { "Accept-Ranges": "bytes", "Content-Range": `bytes */${fileSize}` },
      });
    }
    const cacheControl = staticCacheControlForPath(resolvedRelativePath);
    // The build writes a Brotli copy beside each hashed asset (see
    // apps/web/buildPerformance.ts); about 20% smaller than gzip, which
    // matters most on a phone's cellular link right after a release.
    // Skip pre-compressed variants when servicing an HTTP Range probe.
    if (
      range === null &&
      cacheControl === STATIC_BUNDLE_CACHE_CONTROL &&
      resolvedRelativePath.replaceAll("\\", "/").startsWith("assets/") &&
      acceptsEncoding(request.headers["accept-encoding"], "br")
    ) {
      const realBrotliPath = yield* fileSystem
        .realPath(`${filePath}.br`)
        .pipe(Effect.orElseSucceed(() => null));
      const brotli =
        realBrotliPath !== null &&
        canonicalStaticRoot !== null &&
        isPathWithinCanonicalRoot(realBrotliPath, canonicalStaticRoot)
          ? yield* fileSystem.readFile(realBrotliPath).pipe(Effect.orElseSucceed(() => null))
          : null;
      if (brotli) {
        return HttpServerResponse.uint8Array(brotli, {
          status: 200,
          contentType,
          headers: {
            "Cache-Control": cacheControl,
            "content-encoding": "br",
            vary: "Accept-Encoding",
            "X-Content-Type-Options": "nosniff",
            ...(contentType.startsWith("text/html") ? STATIC_SPA_HTML_SECURITY_HEADERS : {}),
          },
        });
      }
    }
    // Unhashed files (icons, the manifest) are `no-cache`: the browser asks
    // again on every load, and without a tag to compare it got the whole file
    // back each time, a 280 KB favicon.ico included.
    const etag = cacheControl === STATIC_FILE_CACHE_CONTROL ? assetFileEtag(fileInfo) : null;
    if (
      range === null &&
      etag !== null &&
      heldAssetEtag(request.headers["if-none-match"], [etag]) !== null
    ) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { "Cache-Control": cacheControl, etag },
      });
    }
    // Honour HTTP byte ranges (`206 Partial Content`) on static media such as
    // `/assets/*.mp4`: iOS Safari AVFoundation sends `Range: bytes=0-1` and
    // aborts/re-downloads the full file if the server answers `200 OK`.
    if (range !== null) {
      return yield* HttpServerResponse.file(filePath, {
        status: 206,
        offset: range.offset,
        bytesToRead: range.bytesToRead,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${fileSize}`,
          "Cache-Control": cacheControl,
          "X-Content-Type-Options": "nosniff",
          ...(contentType.startsWith("text/html") ? STATIC_SPA_HTML_SECURITY_HEADERS : {}),
          ...(etag === null ? {} : { etag }),
        },
      }).pipe(
        Effect.map((response) =>
          HttpServerResponse.setHeader(response, "content-type", contentType),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.text("Internal Server Error", { status: 500 }),
        ),
      );
    }
    const sharedHeaders = {
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...(contentType.startsWith("text/html") ? STATIC_SPA_HTML_SECURITY_HEADERS : {}),
      ...(etag === null ? {} : { etag }),
    };

    // Only buffer small compressible text/bundle assets so httpCompressionLayer
    // can gzip them; stream all binary media/images/fonts and large files from
    // disk directly without holding them in Node heap memory.
    if (isCompressibleContentType(contentType) && fileSize <= STATIC_INLINE_COMPRESS_MAX_BYTES) {
      const data = yield* fileSystem.readFile(filePath).pipe(Effect.orElseSucceed(() => null));
      if (!data) {
        return HttpServerResponse.text("Internal Server Error", { status: 500 });
      }
      return HttpServerResponse.uint8Array(data, {
        status: 200,
        contentType,
        headers: sharedHeaders,
      });
    }

    return yield* HttpServerResponse.file(filePath, {
      status: 200,
      headers: sharedHeaders,
    }).pipe(
      Effect.map((response) => HttpServerResponse.setHeader(response, "content-type", contentType)),
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }),
);
