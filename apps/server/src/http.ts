import Mime from "@effect/platform-node/Mime";
import {
  AGENT_CALL_DELEGATION_PATH,
  AGENT_CALL_LOOKUP_PATH,
  AgentCallLookupInput,
  ORCHESTRATOR_LOOKUP_PATH,
  ORCHESTRATOR_THREAD_ID,
  OrchestratorLookupInput,
  AGENT_CALL_SESSION_HEARTBEAT_PATH,
  AGENT_CALL_GROK_SESSION_PATH,
  AGENT_CALL_SESSION_PATH,
  AGENT_CALL_SESSION_RELEASE_PATH,
  AgentCallGrokSessionStartInput,
  AgentCallSessionStartInput,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthVmOperateScope,
  EnvironmentHttpApi,
  ORCHESTRATOR_REALTIME_TOKEN_PATH,
  ORCHESTRATOR_RUN_COMMAND_PATH,
  ORCHESTRATOR_LIVE_SESSION_PATH,
  ORCHESTRATOR_LIVE_DELEGATION_PATH,
  OrchestratorLiveStartInput,
  OrchestratorLiveDelegationInput,
  WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
  WEB_PAGE_LIFECYCLE_PATH,
  WebPageLifecycleReport,
  type OrchestratorLiveWorkEvent,
} from "@t3tools/contracts";
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import { decodeOtlpTraceRecords } from "@t3tools/shared/observability";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { cast } from "effect/Function";
import {
  Headers,
  HttpBody,
  HttpClient,
  HttpClientResponse,
  HttpIncomingMessage,
  HttpMiddleware,
  HttpRouter,
  HttpServerResponse,
  HttpServerRequest,
  HttpServerRespondable,
} from "effect/unstable/http";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { OtlpTracer } from "effect/unstable/observability";

import * as ServerConfig from "./config.ts";
import { ASSET_ROUTE_PREFIX, resolveAsset, type ResolvedAsset } from "./assets/AssetAccess.ts";
import { getLinkPreview, getLinkPreviewImage } from "./linkPreview.ts";
import * as ImageThumbnails from "./assets/ImageThumbnails.ts";
import {
  decodeFileViewPath,
  FILE_VIEW_ROUTE_PREFIX,
  FILE_VIEW_TEXT_MAX_BYTES,
} from "@t3tools/shared/fileView";
import { resolveCanonicalSensitiveHostOptions } from "./sensitiveHostOptions.ts";
import { isExecutablePreviewFile } from "./process/executableFile.ts";
import {
  FILE_VIEW_PAGE_HEADERS,
  FILE_VIEW_TEXT_CONTENT_TYPE,
  fileViewContentDisposition,
  fileViewContentType,
  fileViewResponseHeaders,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  renderFileViewDirectoryPage,
  renderFileViewSignInPage,
  resolveByteRange,
  type FileViewDirectoryEntry,
} from "./fileView.ts";
export { resolveByteRange };
import {
  activityAuthorizesExternalFilePath,
  messageAuthorizesExternalFilePath,
  threadFileMentionTerms,
} from "./assets/ThreadAssetAuthorization.ts";
import * as ProjectionSnapshotQuery from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as HttpResponseCompression from "./httpCompression/HttpResponseCompression.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentScopeRequired,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
} from "./auth/http.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as OrchestratorCredentials from "./orchestrator/OrchestratorCredentials.ts";
import { OrchestratorLive, OrchestratorLiveError } from "./orchestrator/OrchestratorLive.ts";
import { type QuickAnswerRequest, type QuickOutcome, VoiceLookups } from "./voice/VoiceLookups.ts";
import * as ReadOnlyCommand from "./orchestrator/readOnlyCommand.ts";
import { AgentCallLive } from "./vm/AgentCallLive.ts";
import { sessionDeviceLabel } from "./vm/AgentCalls.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as Duration from "effect/Duration";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as ServerSettings from "./serverSettings.ts";
import { scrubServerProcessEnv } from "./process/scrubServerEnv.ts";
import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
} from "./httpCors.ts";
import {
  DESKTOP_RENDERER_ORIGINS,
  enforceMutatingRouteSecurity,
  isAllowedCookieBrowserOrigin,
  isLoopbackHostname,
} from "./httpSecurity.ts";
import { isHtmlContentType, withArtifactBaseStyle } from "./artifacts/artifactHtml.ts";

const OTLP_TRACES_PROXY_PATH = "/api/observability/v1/traces";
const OTLP_TRACES_MAX_BODY_BYTES = 4 * 1024 * 1024;
const JSON_CONTROL_ROUTE_MAX_BODY_BYTES = 512 * 1024;

export { isAllowedCookieBrowserOrigin as isAllowedCookieWebSocketOrigin, isLoopbackHostname };
const GZIP_MIN_BYTES = 1024;
export const MUTABLE_ASSET_CACHE_CONTROL = "private, no-store, max-age=0";
// As long as a link stays the same (see `issuedAt` in AssetAccess). It was five
// minutes, after which a phone fetched every picture in view again.
export const REVISIONED_ASSET_CACHE_CONTROL = "private, max-age=3600, immutable";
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

export function assetCacheControlForUrl(url: URL): string {
  return url.searchParams.get("solla_revision")?.trim()
    ? REVISIONED_ASSET_CACHE_CONTROL
    : MUTABLE_ASSET_CACHE_CONTROL;
}

const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const SANDBOXED_ASSET_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), serial=(), bluetooth=()";

function sandboxedHtmlAssetContentSecurityPolicy(url: URL): string {
  const suffix = url.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
  const separatorIndex = suffix.indexOf("/");
  const token = separatorIndex >= 0 ? suffix.slice(0, separatorIndex) : "";
  // A sandbox without allow-same-origin has an opaque origin, so `self` is not
  // a reliable source for sibling scripts and styles. Authorize only this
  // signed capability prefix instead; relative files still load, while
  // arbitrary same-origin app/API resources remain unreachable.
  const capabilitySource = /^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$/u.test(token)
    ? `${url.origin}${ASSET_ROUTE_PREFIX}/${token}/`
    : "'none'";
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
    `font-src ${capabilitySource} data:`,
    "form-action 'none'",
    "frame-src 'none'",
    `img-src ${capabilitySource} data: blob:`,
    "manifest-src 'none'",
    // Video and audio play from the bundle's own files, and from clips a
    // page builds in memory (blob:) or inlines (data:).
    `media-src ${capabilitySource} data: blob:`,
    "object-src 'none'",
    `script-src ${capabilitySource} 'unsafe-inline'`,
    `style-src ${capabilitySource} 'unsafe-inline'`,
    "worker-src 'none'",
    "sandbox allow-scripts",
  ].join("; ");
}

export function artifactResponseHeaders(url: URL): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "private, max-age=3600, immutable",
    "Content-Security-Policy": sandboxedHtmlAssetContentSecurityPolicy(url),
    "Permissions-Policy": SANDBOXED_ASSET_PERMISSIONS_POLICY,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

/**
 * An HTML or XHTML workspace file served from `/api/assets/` would otherwise
 * execute arbitrary JavaScript same-origin with Solla Code (allowing session
 * cookie theft and `/ws` RCE). Always isolate HTML assets in an opaque-origin
 * CSP sandbox.
 */
function isHtmlAsset(path: string | undefined, contentType: string | undefined): boolean {
  if (path !== undefined) {
    const lower = path.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml")) {
      return true;
    }
  }
  if (contentType !== undefined) {
    const lower = contentType.toLowerCase();
    if (lower.includes("text/html") || lower.includes("application/xhtml+xml")) {
      return true;
    }
  }
  return false;
}

/**
 * An SVG is a document, not merely an image: it can carry inline script and
 * fetch external references. Serving a user-supplied one from the app's own
 * origin therefore hands an attacker same-origin execution — a stored-XSS
 * vector through anything that can be attached to a thread.
 *
 * Both delivery paths have to be covered. Assets read from disk are recognised
 * by extension; assets already in memory only carry a content type.
 */
function isSvgAsset(path: string | undefined, contentType: string | undefined): boolean {
  if (path !== undefined && path.toLowerCase().endsWith(".svg")) return true;
  return contentType !== undefined && contentType.toLowerCase().includes("image/svg+xml");
}

/**
 * Headers for one workspace asset.
 *
 * Cache-Control stays derived from the URL rather than the file path:
 * unversioned workspace paths must remain no-store, and only a revision-keyed
 * URL may be treated as immutable.
 */
/**
 * A tile asking for a small copy of an image file, which it would otherwise
 * download whole: on a phone's data link that took over a minute per row of
 * 44-point thumbnails. Artifacts are pages, never resized.
 */
export function wantsAssetThumbnail(
  url: URL,
  asset: ResolvedAsset,
): asset is Extract<ResolvedAsset, { readonly kind: "file" }> {
  return asset.kind === "file" && asset.artifact !== true && assetThumbnailSize(url) !== null;
}

/**
 * The longest side a link's `thumbnail` asks for: `1` is the 320-pixel tile,
 * and a chat picture may ask for one of the larger sizes by number. Any other
 * value gets the original, as a server without this list sends it anyway.
 */
export function assetThumbnailSize(url: URL): ImageThumbnails.ThumbnailSize | null {
  const value = url.searchParams.get("thumbnail");
  if (value === "1") return ImageThumbnails.THUMBNAIL_MAX_PX;
  return ImageThumbnails.THUMBNAIL_SIZES.find((size) => String(size) === value) ?? null;
}

/**
 * The tag the platform puts on a file it serves: weak, from the file's size and
 * modification time. Kept in step with `Etag.layerWeak` so a caller's
 * `If-None-Match` can be answered without opening the file.
 */
export function assetFileEtag(info: {
  readonly size: FileSystem.Size;
  readonly mtime: Option.Option<Date>;
}): string {
  const modified = Option.match(info.mtime, {
    onNone: () => "0",
    onSome: (mtime) => mtime.getTime().toString(16),
  });
  return `W/"${info.size.toString(16)}-${modified}"`;
}

/** A thumbnail is a different picture from its file, so it carries its own tag. */
export function assetThumbnailEtag(
  fileEtag: string,
  size: ImageThumbnails.ThumbnailSize = ImageThumbnails.THUMBNAIL_MAX_PX,
): string {
  return `${fileEtag.slice(0, -1)}-t${size}"`;
}

/** The tag the caller already holds, if `If-None-Match` names one of these. */
export function heldAssetEtag(
  ifNoneMatch: string | undefined,
  etags: ReadonlyArray<string>,
): string | null {
  if (!ifNoneMatch) return null;
  const strip = (tag: string) => tag.trim().replace(/^W\//u, "");
  const held = new Set(ifNoneMatch.split(",").map(strip));
  return etags.find((tag) => held.has("*") || held.has(strip(tag))) ?? null;
}

const DEFAULT_SANDBOX_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

const PASSIVE_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".ico",
  ".mp4",
  ".m4v",
  ".mov",
  ".webm",
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".pdf",
]);

function isPassiveMediaAsset(path: string | undefined, contentType: string | undefined): boolean {
  const normalizedType = contentType?.split(";")[0]?.trim().toLowerCase();
  if (normalizedType !== undefined) {
    if (
      normalizedType === "image/svg+xml" ||
      normalizedType.includes("html") ||
      normalizedType.includes("xml")
    ) {
      return false;
    }
    if (
      normalizedType.startsWith("image/") ||
      normalizedType.startsWith("audio/") ||
      normalizedType.startsWith("video/") ||
      normalizedType.startsWith("font/") ||
      normalizedType === "application/pdf"
    ) {
      return true;
    }
    return false;
  }
  if (path === undefined) return false;
  const dotIndex = path.lastIndexOf(".");
  if (dotIndex < 0) return false;
  return PASSIVE_MEDIA_EXTENSIONS.has(path.slice(dotIndex).toLowerCase());
}

export function assetResponseHeaders(input: {
  readonly url: URL;
  readonly path?: string;
  readonly contentType?: string;
  readonly revisioned?: boolean;
}): Record<string, string> {
  return {
    // Unversioned workspace paths remain no-store. Remote/client previews
    // attach the message/activity revision, producing an immutable cache key
    // that changes when a newer result references the same filename. A project
    // favicon's link already names its content: no-store downloaded it twice
    // on every app open (100+ KB each for a large icon on a phone link).
    "Cache-Control": input.revisioned
      ? REVISIONED_ASSET_CACHE_CONTROL
      : assetCacheControlForUrl(input.url),
    "X-Content-Type-Options": "nosniff",
    ...(isSvgAsset(input.path, input.contentType)
      ? { "Content-Security-Policy": SVG_CONTENT_SECURITY_POLICY }
      : isHtmlAsset(input.path, input.contentType)
        ? {
            "Content-Security-Policy": sandboxedHtmlAssetContentSecurityPolicy(input.url),
            "Permissions-Policy": SANDBOXED_ASSET_PERMISSIONS_POLICY,
            "Referrer-Policy": "no-referrer",
          }
        : isPassiveMediaAsset(input.path, input.contentType)
          ? {}
          : {
              "Content-Security-Policy": DEFAULT_SANDBOX_CONTENT_SECURITY_POLICY,
            }),
  };
}

function staticCacheControlForPath(relativePath: string): string {
  if (relativePath === "index.html" || relativePath.endsWith("/index.html")) {
    return STATIC_HTML_CACHE_CONTROL;
  }
  if (relativePath === "assets" || relativePath.startsWith("assets/")) {
    return STATIC_BUNDLE_CACHE_CONTROL;
  }
  return STATIC_FILE_CACHE_CONTROL;
}

function acceptsGzip(value: string | undefined): boolean {
  return acceptsEncoding(value, "gzip");
}

function acceptsEncoding(value: string | undefined, coding: "gzip" | "br"): boolean {
  if (!value) return false;

  const accepted = new Map(
    value.split(",").map((entry) => {
      const [coding = "", ...parameters] = entry.trim().toLowerCase().split(";");
      const quality = parameters
        .map((parameter) => parameter.trim().match(/^q=(.+)$/)?.[1])
        .find((parameter) => parameter !== undefined);
      return [coding, quality === undefined ? 1 : Number(quality)] as const;
    }),
  );
  return (accepted.get(coding) ?? accepted.get("*") ?? 0) > 0;
}

function varyByAcceptEncoding(value: string | undefined): string {
  if (!value) return "Accept-Encoding";
  const values = new Set(value.split(",").map((entry) => entry.trim().toLowerCase()));
  return values.has("*") || values.has("accept-encoding") ? value : `${value}, Accept-Encoding`;
}

/**
 * JSON and the web app's own text files. The app's JavaScript went out
 * uncompressed — 1.6 MB for the chat view alone — so after each release a
 * phone on a weak connection could not finish downloading it, and every failed
 * download reloaded the page and started over.
 */
function isCompressibleContentType(contentType: string): boolean {
  return (
    contentType.startsWith("application/json") ||
    contentType.startsWith("text/") ||
    contentType.startsWith("application/javascript") ||
    contentType.startsWith("image/svg+xml") ||
    contentType.startsWith("application/manifest+json")
  );
}

const compressHttpResponse = Effect.fnUntraced(function* (
  response: HttpServerResponse.HttpServerResponse,
  acceptEncoding: string | undefined,
) {
  const body = response.body;
  if (
    body._tag !== "Uint8Array" ||
    body.contentLength < GZIP_MIN_BYTES ||
    !isCompressibleContentType(body.contentType) ||
    response.headers["content-encoding"]
  ) {
    return response;
  }

  const variedResponse = HttpServerResponse.setHeader(
    response,
    "vary",
    varyByAcceptEncoding(response.headers.vary),
  );
  if (!acceptsGzip(acceptEncoding)) return variedResponse;

  const compression = yield* HttpResponseCompression.HttpResponseCompression;
  const headers = Headers.set(
    Headers.remove(variedResponse.headers, "content-length"),
    "content-encoding",
    "gzip",
  );
  return compression.gzip(body.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    cookies: response.cookies,
    contentType: body.contentType,
  });
});

export const httpCompressionLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(
      Effect.all([httpEffect, HttpServerRequest.HttpServerRequest]),
      ([response, request]) => compressHttpResponse(response, request.headers["accept-encoding"]),
    ),
  { global: true },
);

const CROSS_ORIGIN_REMOTE_API_EXACT_PATHS = new Set<string>([
  "/.well-known/t3/environment",
  "/oauth/token",
  "/api/auth/session",
  "/api/auth/renew",
  "/api/auth/websocket-ticket",
  "/api/auth/pairing-token",
  "/api/auth/pairing-links",
  "/api/auth/pairing-links/revoke",
  "/api/auth/clients",
  "/api/auth/clients/revoke",
  "/api/auth/clients/revoke-others",
  WEB_PAGE_LIFECYCLE_PATH,
]);

const CROSS_ORIGIN_REMOTE_API_PATH_PREFIXES: ReadonlyArray<string> = [
  "/api/orchestration/",
  "/api/orchestrator/",
  "/api/agent-call/",
  "/api/assets/",
  "/api/observability/",
  "/api/connect/",
  "/api/link-preview",
  "/api/push/",
  "/api/spark/",
  "/api/vm/",
];

/**
 * Production CORS allowlist for cross-origin Bearer/public-discovery API routes
 * reached by multi-environment remote browsers (`credentials: "omit"`).
 * Cookie-only browser routes (`/api/view/*`, `/api/relay/*`, `/api/auth/browser-session`,
 * `/api/auth/logout`) and SPA HTML never emit `Access-Control-Allow-Origin: *`.
 */
export function isCrossOriginRemoteApiPath(pathname: string): boolean {
  if (CROSS_ORIGIN_REMOTE_API_EXACT_PATHS.has(pathname)) {
    return true;
  }
  return CROSS_ORIGIN_REMOTE_API_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export const browserApiCorsLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const devOrigin = config.devUrl?.origin;
    if (devOrigin) {
      // Dev uses credentialed requests from Vite or the Electron custom origin, so all dev
      // origins must be explicit. T3CODE_DEV_ALLOWED_ORIGINS covers secondary dev origins
      // (a tailnet name, LAN IP, or phone).
      return HttpRouter.cors({
        allowedOrigins: [devOrigin, ...DESKTOP_RENDERER_ORIGINS, ...config.devAllowedOrigins],
        credentials: true,
        allowedMethods: browserApiCorsAllowedMethods,
        allowedHeaders: browserApiCorsAllowedHeaders,
        exposedHeaders: browserApiCorsExposedHeaders,
        maxAge: 600,
      });
    }

    // Production omits credentials on cross-origin requests so session cookies are never shared.
    // Remote multi-environment browsers use Bearer tokens on the explicit remote API surface;
    // SPA HTML, `/api/view/*`, `/api/relay/*`, and cookie-session routes only allow desktop
    // renderer origins cross-origin.
    const remoteApiCors = HttpMiddleware.cors({
      allowedMethods: browserApiCorsAllowedMethods,
      allowedHeaders: browserApiCorsAllowedHeaders,
      exposedHeaders: browserApiCorsExposedHeaders,
      maxAge: 600,
    });
    const desktopOnlyCors = HttpMiddleware.cors({
      allowedOrigins: [...DESKTOP_RENDERER_ORIGINS, ...config.devAllowedOrigins],
      allowedMethods: browserApiCorsAllowedMethods,
      allowedHeaders: browserApiCorsAllowedHeaders,
      exposedHeaders: browserApiCorsExposedHeaders,
      maxAge: 600,
    });

    return HttpRouter.middleware(
      (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const pathname = Option.match(HttpServerRequest.toURL(request), {
            onNone: () => request.url.split("?", 1)[0] ?? "/",
            onSome: (url) => url.pathname,
          });
          return isCrossOriginRemoteApiPath(pathname)
            ? remoteApiCors(httpEffect)
            : desktopOnlyCors(httpEffect);
        }),
      { global: true },
    );
  }),
);

export function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

export const authenticateRawRouteWithScope = (
  scope:
    | typeof AuthOrchestrationReadScope
    | typeof AuthOrchestrationOperateScope
    | typeof AuthTerminalOperateScope
    | typeof AuthVmOperateScope,
  options?: { readonly requireJsonContentType?: boolean | undefined },
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(EnvironmentAuth.serverAuthCredentialReason(error)),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    yield* enforceMutatingRouteSecurity(request, session, options);
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
    return session;
  });

export const serverEnvironmentHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    return handlers.handle(
      "descriptor",
      Effect.fn("environment.metadata.descriptor")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        return yield* serverEnvironment.getDescriptor;
      }),
    );
  }),
);

class DecodeOtlpTraceRecordsError extends Data.TaggedError("DecodeOtlpTraceRecordsError")<{
  readonly cause: unknown;
}> {}

export const otlpTracesProxyRouteLayer = HttpRouter.add(
  "POST",
  OTLP_TRACES_PROXY_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      requireJsonContentType: true,
    });
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const otlpTracesUrl = config.otlpTracesUrl;
    const browserTraceCollector = yield* BrowserTraceCollector.BrowserTraceCollector;
    const httpClient = yield* HttpClient.HttpClient;
    const bodyJson = yield* request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(OTLP_TRACES_MAX_BODY_BYTES),
      ),
      Effect.map((raw) => cast<unknown, OtlpTracer.TraceData>(raw)),
      Effect.option,
    );
    if (Option.isNone(bodyJson)) {
      return HttpServerResponse.text("Invalid or oversized trace payload.", { status: 413 });
    }
    const tracePayload = bodyJson.value;

    yield* Effect.try({
      try: () => decodeOtlpTraceRecords(tracePayload),
      catch: (cause) => new DecodeOtlpTraceRecordsError({ cause }),
    }).pipe(
      Effect.flatMap((records) => browserTraceCollector.record(records)),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to decode browser OTLP traces", {
          cause,
          contentLength: request.headers["content-length"] ?? null,
          topLevelKeys:
            tracePayload !== null && typeof tracePayload === "object"
              ? Object.keys(tracePayload).slice(0, 16)
              : [],
        }),
      ),
    );

    if (otlpTracesUrl === undefined) {
      return HttpServerResponse.empty({ status: 204 });
    }

    return yield* httpClient
      .post(otlpTracesUrl, {
        body: HttpBody.jsonUnsafe(tracePayload),
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to export browser OTLP traces", {
            cause,
            otlpTracesUrl,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.text("Trace export failed.", { status: 502 }),
        ),
      );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
    }),
  ),
);

const decodeWebPageLifecycleReport = Schema.decodeUnknownEffect(WebPageLifecycleReport);
const encodeWebPageLifecycleReport = Schema.encodeSync(
  Schema.fromJsonString(WebPageLifecycleReport),
);

export const webPageLifecycleRouteLayer = HttpRouter.add(
  "POST",
  WEB_PAGE_LIFECYCLE_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope, {
      requireJsonContentType: true,
    });
    const request = yield* HttpServerRequest.HttpServerRequest;
    const report = yield* request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES),
      ),
      Effect.flatMap(decodeWebPageLifecycleReport),
      Effect.option,
    );
    if (Option.isNone(report)) return HttpServerResponse.empty({ status: 400 });

    yield* Effect.annotateCurrentSpan({
      "web.page_lifecycle": encodeWebPageLifecycleReport(report.value),
    });
    return HttpServerResponse.empty({ status: 204 });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
    }),
  ),
);

const liveRouteError = (error: OrchestratorLiveError) =>
  Effect.succeed(HttpServerResponse.text(error.detail, { status: error.status }));

/** NDJSON work events, with blank keepalive lines so idle proxies keep the stream open. */
/** What the fast path made of a voice request; with none to try, the chat takes it. */
const quickWork = (request: Option.Option<QuickAnswerRequest>) =>
  Option.match(request, {
    onNone: () => Effect.succeed<QuickOutcome>({ kind: "work", alongside: false }),
    onSome: (quick) => VoiceLookups.pipe(Effect.flatMap((voice) => voice.quickAnswer(quick))),
  });

/** A lookup's JSON text, which goes straight back to the voice as a tool result. */
const lookupResponse = (text: string) =>
  HttpServerResponse.text(text, {
    contentType: "application/json",
    headers: { "cache-control": "no-store" },
  });

const liveWorkResponse = <E>(events: Stream.Stream<OrchestratorLiveWorkEvent, E>) => {
  const encoder = new TextEncoder();
  return HttpServerResponse.stream(
    events.pipe(
      Stream.map((event) => encoder.encode(JSON.stringify(event) + "\n")),
      Stream.merge(Stream.tick("15 seconds").pipe(Stream.map(() => encoder.encode("\n"))), {
        haltStrategy: "left",
      }),
    ),
    {
      contentType: "application/x-ndjson",
      headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
    },
  );
};

export const orchestratorLiveRouteLayer = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    ORCHESTRATOR_LIVE_SESSION_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* OrchestratorLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLiveStartInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid voice connection offer is required.",
            }),
        ),
      );
      return yield* service
        .start(input)
        .pipe(
          Effect.map((result) =>
            HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } }),
          ),
        );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    ORCHESTRATOR_LIVE_DELEGATION_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* OrchestratorLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLiveDelegationInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid voice delegation is required.",
            }),
        ),
      );
      const outcome = yield* quickWork(yield* service.quickRequest(input));
      if (outcome.kind === "answer")
        return liveWorkResponse(yield* service.spokenBeside(input, outcome.text));
      const id = yield* service.delegate(input);
      return liveWorkResponse(service.watch(id));
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    `${ORCHESTRATOR_LIVE_SESSION_PATH}/release`,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* OrchestratorLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.NonEmptyString })),
        ),
        Effect.mapError(
          () => new OrchestratorLiveError({ status: 400, detail: "A session id is required." }),
        ),
      );
      yield* service.release(input.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
);

/** `{ sessionId }`, the body of the agent-call release and heartbeat routes. */
const agentCallSessionRef = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((request) =>
    request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
      ),
    ),
  ),
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.NonEmptyString }))),
  Effect.mapError(
    () => new OrchestratorLiveError({ status: 400, detail: "A session id is required." }),
  ),
);

/**
 * GPT-Live voice calls with one agent. Starting a session answers (claims) the
 * call for this device, which then keeps the call's lease with heartbeats
 * (delegations renew it too); delegations carry what was said into the agent's
 * chat and stream its progress back. Needs only vm:operate and the OpenAI key,
 * not the orchestrator.
 */
export const agentCallRouteLayer = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    AGENT_CALL_SESSION_PATH,
    Effect.gen(function* () {
      const session = yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(AgentCallSessionStartInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid call and voice connection offer are required.",
            }),
        ),
      );
      const deviceLabel = yield* sessionDeviceLabel(
        yield* SessionStore.SessionStore,
        session.sessionId,
      );
      return yield* service
        .start(input, deviceLabel)
        .pipe(
          Effect.map((result) =>
            HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } }),
          ),
        );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_GROK_SESSION_PATH,
    Effect.gen(function* () {
      const session = yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(AgentCallGrokSessionStartInput)),
        Effect.mapError(
          () => new OrchestratorLiveError({ status: 400, detail: "A valid call is required." }),
        ),
      );
      const deviceLabel = yield* sessionDeviceLabel(
        yield* SessionStore.SessionStore,
        session.sessionId,
      );
      return yield* service
        .startGrok(input, deviceLabel)
        .pipe(
          Effect.map((result) =>
            HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } }),
          ),
        );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_DELEGATION_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLiveDelegationInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid voice delegation is required.",
            }),
        ),
      );
      const outcome = yield* quickWork(yield* service.quickRequest(input));
      if (outcome.kind === "answer")
        return liveWorkResponse(yield* service.spokenBeside(input, outcome.text));
      return liveWorkResponse(
        yield* service.delegate(outcome.alongside ? { ...input, alongside: true } : input),
      );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_SESSION_RELEASE_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const input = yield* agentCallSessionRef;
      yield* service.release(input.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_LOOKUP_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const voice = yield* VoiceLookups;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(AgentCallLookupInput)),
        Effect.mapError(
          () => new OrchestratorLiveError({ status: 400, detail: "A valid lookup is required." }),
        ),
      );
      const speaksFor = yield* service.speaksFor(input.sessionId);
      return lookupResponse(yield* voice.lookup(speaksFor, input.name, input.args));
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  // The device holding the call checks in; a call whose device stops ends.
  HttpRouter.add(
    "POST",
    AGENT_CALL_SESSION_HEARTBEAT_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const input = yield* agentCallSessionRef;
      yield* service.heartbeat(input.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
);

/** Mints a short-lived OpenAI Realtime or Grok Voice credential without exposing the server key. */
export const orchestratorRealtimeTokenRouteLayer = HttpRouter.add(
  "POST",
  ORCHESTRATOR_REALTIME_TOKEN_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;

    if (!settings.orchestrator.enabled) {
      return HttpServerResponse.text("The orchestrator is disabled.", { status: 409 });
    }

    const provider = settings.orchestrator.provider;

    return yield* OrchestratorCredentials.mintRealtimeToken({
      provider,
      model: settings.orchestrator.model,
      voice: settings.orchestrator.voice,
    }).pipe(
      // The only positive record of which model a voice session actually ran
      // on. Settings are read here, at mint time, so an edit reaches the next
      // session rather than a running one — this line is what lets that be
      // checked after the fact instead of inferred.
      Effect.tap((token) =>
        Effect.logInfo("orchestrator realtime session minted", {
          provider: token.provider,
          transport: token.transport,
          model: token.model,
          voice: token.voice,
          configuredModel: settings.orchestrator.model,
          authority: settings.orchestrator.authority,
        }),
      ),
      Effect.map((token) =>
        HttpServerResponse.jsonUnsafe(
          {
            value: token.value,
            model: token.model,
            voice: token.voice,
            provider: token.provider,
            transport: token.transport,
            ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
            ...(token.realtimeUrl === undefined ? {} : { realtimeUrl: token.realtimeUrl }),
          },
          { headers: { "cache-control": "no-store" } },
        ),
      ),
      Effect.catchTag("OrchestratorApiKeyMissingError", () =>
        Effect.succeed(
          HttpServerResponse.text("No orchestrator API key is configured.", { status: 409 }),
        ),
      ),
      Effect.catchTag("OrchestratorTokenMintError", (error) =>
        // The detail comes from the voice backend and may name the account;
        // log it, but return something generic so it does not surface in the
        // renderer. The one exception is a spent balance: that names nothing
        // sensitive, is the only thing the user can actually act on, and
        // reading as a generic failure sent them debugging the app instead of
        // their billing.
        Effect.logWarning("orchestrator realtime token mint failed", {
          provider,
          status: error.status,
          detail: error.detail,
        }).pipe(
          Effect.as(
            OrchestratorCredentials.isQuotaExhausted(error.status, error.detail)
              ? HttpServerResponse.text(
                  OrchestratorCredentials.describeMintFailure(error.detail) ??
                    OrchestratorCredentials.quotaExhaustedMessage(provider),
                  { status: 402 },
                )
              : HttpServerResponse.text("Could not start a voice session.", { status: 502 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
      ServerSettingsError: (error) =>
        Effect.logWarning("orchestrator settings unavailable", { cause: error }).pipe(
          Effect.as(HttpServerResponse.text("Settings unavailable.", { status: 500 })),
        ),
    }),
  ),
);

/**
 * Runs one command on the host and returns its output to the voice orchestrator.
 *
 * Through a shell deliberately: pipes and globs are most of what makes looking
 * around a machine practical, and refusing them pushed the model into
 * contortions that were harder to reason about than the shell itself. Read-only
 * is instructed rather than enforced — `assessCommand` blocks only the handful
 * of irreversible actions that a mis-transcribed sentence could otherwise
 * trigger.
 */
/** Runs one read-only host lookup for the orchestrator's voice. */
export const orchestratorLookupRouteLayer = HttpRouter.add(
  "POST",
  ORCHESTRATOR_LOOKUP_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      requireJsonContentType: true,
    });
    const voice = yield* VoiceLookups;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const input = yield* request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
      ),
      Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLookupInput)),
      Effect.mapError(
        () => new OrchestratorLiveError({ status: 400, detail: "A valid lookup is required." }),
      ),
    );
    return lookupResponse(yield* voice.lookup(ORCHESTRATOR_THREAD_ID, input.name, input.args));
  }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
);

export const orchestratorRunCommandRouteLayer = HttpRouter.add(
  "POST",
  ORCHESTRATOR_RUN_COMMAND_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthTerminalOperateScope, {
      requireJsonContentType: true,
    });
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;
    if (!settings.orchestrator.enabled) {
      return HttpServerResponse.text("The orchestrator is disabled.", { status: 409 });
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    const bodyOption = yield* request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
      ),
      Effect.option,
    );
    if (Option.isNone(bodyOption)) {
      return HttpServerResponse.text("Request body is invalid or too large.", { status: 413 });
    }
    const payload = (bodyOption.value ?? {}) as Record<string, unknown>;
    const command = typeof payload.command === "string" ? payload.command : "";
    const cwd = typeof payload.cwd === "string" && payload.cwd.length > 0 ? payload.cwd : undefined;

    const verdict = ReadOnlyCommand.assessCommand(command);
    if (!verdict.ok) {
      // 200 with a refusal rather than an error status: this is an answer the
      // model has to relay, not a transport failure it should retry.
      return HttpServerResponse.jsonUnsafe({ refused: true, reason: verdict.reason });
    }

    // Constructed here rather than taken from context: this is the only route
    // that runs a process, and threading the service through the whole server
    // layer graph for it made every unrelated bootstrap require it too.
    const runner = yield* ProcessRunner.make();
    const platform = yield* HostProcessPlatform;
    const hostEnv = yield* HostProcessEnvironment;
    const windows = platform === "win32";

    return yield* runner
      .run({
        command: windows ? "cmd" : "/bin/sh",
        args: windows ? ["/c", command] : ["-lc", command],
        ...(cwd === undefined ? {} : { cwd }),
        env: scrubServerProcessEnv(hostEnv),
        extendEnv: false,
        timeout: Duration.millis(ReadOnlyCommand.COMMAND_TIMEOUT_MS),
        maxOutputBytes: ReadOnlyCommand.COMMAND_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((result) =>
          HttpServerResponse.jsonUnsafe({
            refused: false,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.code,
            timedOut: result.timedOut,
            truncated: result.stdoutTruncated || result.stderrTruncated,
          }),
        ),
        // A command that fails is a normal outcome to report, not a route
        // error: the model needs the message so it can say what went wrong.
        Effect.catch((cause) =>
          Effect.logWarning("orchestrator command failed", { cause }).pipe(
            Effect.as(
              HttpServerResponse.jsonUnsafe({
                refused: false,
                stdout: "",
                stderr: "The command could not be run.",
                exitCode: null,
                timedOut: false,
                truncated: false,
              }),
            ),
          ),
        ),
      );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
      ServerSettingsError: (error) =>
        Effect.logWarning("orchestrator settings unavailable", { cause: error }).pipe(
          Effect.as(HttpServerResponse.text("Settings unavailable.", { status: 500 })),
        ),
    }),
  ),
);

export const assetRouteLayer = HttpRouter.add(
  "GET",
  `${ASSET_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const suffix = url.value.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    if (separatorIndex <= 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const asset = yield* resolveAsset(
      suffix.slice(0, separatorIndex),
      suffix.slice(separatorIndex + 1),
    );
    if (!asset) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    if (asset.kind === "directory" && asset.fileViewer) {
      const normalizedRoot = asset.rootPath.replaceAll("\\", "/").replace(/\/+$/u, "");
      const linkForPath = (absolutePath: string): string | null => {
        const normalized = absolutePath.replaceAll("\\", "/").replace(/\/+$/u, "");
        if (normalized === normalizedRoot) return asset.tokenPrefix;
        if (!normalized.startsWith(`${normalizedRoot}/`)) return null;
        const relative = normalized.slice(normalizedRoot.length + 1);
        const encoded = relative
          .split("/")
          .filter((segment) => segment.length > 0)
          .map((segment) => encodeURIComponent(segment))
          .join("/");
        return encoded.length > 0 ? `${asset.tokenPrefix}/${encoded}` : asset.tokenPrefix;
      };
      return yield* fileViewDirectoryResponse({
        targetPath: asset.path,
        linkForPath,
      });
    }
    if (asset.kind === "file" && asset.fileViewer) {
      const fileSystem = yield* FileSystem.FileSystem;
      const info = yield* fileSystem.stat(asset.path).pipe(Effect.orElseSucceed(() => null));
      if (info === null) {
        return HttpServerResponse.text("Not Found", {
          status: 404,
          headers: FILE_VIEW_PAGE_HEADERS,
        });
      }
      // Honour thumbnail requests and revisioned caching for thread-file raster
      // images instead of falling straight through to fileViewFileResponse,
      // which otherwise served unresized multi-MB PNGs with `no-store` for
      // mobile tiles and gallery preloads.
      const thumbnailSize = wantsAssetThumbnail(url.value, asset)
        ? assetThumbnailSize(url.value)
        : null;
      if (thumbnailSize !== null) {
        const fileEtag = assetFileEtag(info);
        const thumbnailEtag = assetThumbnailEtag(fileEtag, thumbnailSize);
        if (request.headers.range === undefined) {
          const held = heldAssetEtag(request.headers["if-none-match"], [thumbnailEtag, fileEtag]);
          if (held !== null) {
            return HttpServerResponse.empty({
              status: 304,
              headers: {
                ...assetResponseHeaders({ url: url.value, contentType: "image/jpeg" }),
                "Access-Control-Allow-Origin": "*",
                etag: held,
              },
            });
          }
        }
        const thumbnails = yield* ImageThumbnails.ImageThumbnails;
        const thumbnail = yield* thumbnails.thumbnail(asset.path, thumbnailSize);
        if (thumbnail !== null) {
          return HttpServerResponse.uint8Array(thumbnail, {
            status: 200,
            headers: {
              ...assetResponseHeaders({ url: url.value, contentType: "image/jpeg" }),
              "Access-Control-Allow-Origin": "*",
              etag: thumbnailEtag,
            },
            contentType: "image/jpeg",
          });
        }
      }
      return yield* fileViewFileResponse({
        request,
        targetPath: asset.path,
        size: Number(info.size),
        mode: info.mode,
        allowCrossOrigin: true,
      });
    }
    const fileSystem = yield* FileSystem.FileSystem;
    // A client that already holds this picture asks whether it changed. Saying
    // "no" is a few hundred bytes; the whole file used to be sent again.
    const fileEtag =
      asset.kind === "file" && asset.artifact !== true
        ? yield* fileSystem.stat(asset.path).pipe(
            Effect.map(assetFileEtag),
            Effect.orElseSucceed(() => null),
          )
        : null;
    const thumbnailSize = wantsAssetThumbnail(url.value, asset)
      ? assetThumbnailSize(url.value)
      : null;
    const thumbnailEtag =
      fileEtag !== null && thumbnailSize !== null
        ? assetThumbnailEtag(fileEtag, thumbnailSize)
        : null;
    // Content that never changes under its link (a chat attachment) is kept by
    // the browser for the link's lifetime, in every form it is sent.
    const immutable =
      asset.kind === "file"
        ? asset.revisioned === true || asset.immutable === true
        : asset.immutable === true;
    if (fileEtag !== null && request.headers.range === undefined) {
      const held = heldAssetEtag(
        request.headers["if-none-match"],
        // A thumbnail link serves the file itself where no thumbnail can be made.
        thumbnailEtag === null ? [fileEtag] : [thumbnailEtag, fileEtag],
      );
      if (held !== null) {
        return HttpServerResponse.empty({
          status: 304,
          headers: {
            ...assetResponseHeaders({
              url: url.value,
              ...(asset.kind === "file" ? { path: asset.path } : {}),
              ...(immutable ? { revisioned: true } : {}),
            }),
            etag: held,
          },
        });
      }
    }
    if (asset.kind === "file" && asset.revisioned) {
      const thumbnails = yield* ImageThumbnails.ImageThumbnails;
      const favicon = yield* thumbnails.favicon(asset.path);
      if (favicon !== null) {
        return HttpServerResponse.uint8Array(favicon, {
          status: 200,
          headers: {
            ...assetResponseHeaders({ url: url.value, contentType: "image/png", revisioned: true }),
            ...(fileEtag === null ? {} : { etag: fileEtag }),
          },
          contentType: "image/png",
        });
      }
    }
    if (thumbnailSize !== null && wantsAssetThumbnail(url.value, asset)) {
      const thumbnails = yield* ImageThumbnails.ImageThumbnails;
      const thumbnail = yield* thumbnails.thumbnail(asset.path, thumbnailSize);
      if (thumbnail !== null) {
        return HttpServerResponse.uint8Array(thumbnail, {
          status: 200,
          headers: {
            ...assetResponseHeaders({
              url: url.value,
              contentType: "image/jpeg",
              ...(immutable ? { revisioned: true } : {}),
            }),
            ...(thumbnailEtag === null ? {} : { etag: thumbnailEtag }),
          },
          contentType: "image/jpeg",
        });
      }
    }
    const responseOptions = {
      status: 200,
      headers:
        asset.kind === "file" && asset.artifact
          ? artifactResponseHeaders(url.value)
          : assetResponseHeaders({
              url: url.value,
              ...(asset.kind === "bytes"
                ? { contentType: asset.contentType }
                : {
                    path: asset.path,
                    ...(asset.contentType ? { contentType: asset.contentType } : {}),
                  }),
              ...(immutable ? { revisioned: true } : {}),
            }),
    } as const;
    if (asset.kind === "bytes") {
      return HttpServerResponse.uint8Array(asset.bytes, {
        ...responseOptions,
        contentType: asset.contentType,
      });
    }
    // A web artifact's pages get Solla's small base style (see artifactHtml.ts).
    // Pages are small and never ranged, so they are read and sent whole.
    if (asset.artifact && isHtmlContentType(asset.contentType)) {
      const page = yield* fileSystem.readFileString(asset.path).pipe(Effect.option);
      if (Option.isSome(page)) {
        const contentType = asset.contentType ?? "text/html; charset=utf-8";
        return HttpServerResponse.uint8Array(
          new TextEncoder().encode(withArtifactBaseStyle(page.value)),
          {
            ...responseOptions,
            headers: { ...responseOptions.headers, "content-type": contentType },
            contentType,
          },
        );
      }
    }

    // Advertise range support on every file asset, then honour the request.
    // A media element checks for `Accept-Ranges` before it will seek at all, so
    // the header has to be present even on the initial 200.
    const assetSize = yield* fileSystem.stat(asset.path).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => Number.NaN),
    );
    const range = Number.isSafeInteger(assetSize)
      ? resolveByteRange(request.headers.range, assetSize)
      : null;

    if (range === "unsatisfiable") {
      return HttpServerResponse.text("Range Not Satisfiable", {
        status: 416,
        headers: { "Accept-Ranges": "bytes", "Content-Range": `bytes */${assetSize}` },
      });
    }

    const rangedOptions = range
      ? {
          ...responseOptions,
          status: 206,
          headers: {
            ...responseOptions.headers,
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${assetSize}`,
          },
          offset: range.offset,
          bytesToRead: range.bytesToRead,
        }
      : {
          ...responseOptions,
          headers: { ...responseOptions.headers, "Accept-Ranges": "bytes" },
        };

    return yield* HttpServerResponse.file(asset.path, rangedOptions).pipe(
      Effect.map((response) =>
        asset.contentType
          ? HttpServerResponse.setHeader(response, "content-type", asset.contentType)
          : response,
      ),
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }),
);

const FILE_VIEW_SNIFF_BYTES = 8192;
const FILE_VIEW_DIRECTORY_MAX_ENTRIES = 2_000;

/**
 * One file under the viewer's rules: text is never a document, media keeps its type,
 * and the sandbox holds if a content type slips. Shared by the cookie-authenticated
 * viewer route and the signed `thread-file` link.
 */
const fileViewDirectoryResponse = Effect.fn("fileViewDirectoryResponse")(function* (input: {
  readonly targetPath: string;
  readonly linkForPath?: (absolutePath: string) => string | null;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fileSystem
    .readDirectory(input.targetPath)
    .pipe(Effect.orElseSucceed(() => null));
  if (names === null) {
    return HttpServerResponse.text("Forbidden", {
      status: 403,
      headers: FILE_VIEW_PAGE_HEADERS,
    });
  }
  const truncatedCount = Math.max(0, names.length - FILE_VIEW_DIRECTORY_MAX_ENTRIES);
  const boundedNames =
    truncatedCount > 0
      ? names
          .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .slice(0, FILE_VIEW_DIRECTORY_MAX_ENTRIES)
      : names;
  const entries = yield* Effect.forEach(
    boundedNames,
    (name) =>
      fileSystem.stat(path.join(input.targetPath, name)).pipe(
        Effect.map(
          (entryInfo): FileViewDirectoryEntry => ({
            name,
            kind:
              entryInfo.type === "Directory"
                ? "directory"
                : entryInfo.type === "File"
                  ? "file"
                  : "other",
            size: entryInfo.type === "File" ? Number(entryInfo.size) : null,
          }),
        ),
        Effect.orElseSucceed((): FileViewDirectoryEntry => ({ name, kind: "other", size: null })),
      ),
    { concurrency: 16 },
  );
  return HttpServerResponse.text(
    renderFileViewDirectoryPage({
      path: input.targetPath,
      entries,
      ...(input.linkForPath ? { linkForPath: input.linkForPath } : {}),
      ...(truncatedCount > 0 ? { truncatedCount } : {}),
    }),
    {
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: FILE_VIEW_PAGE_HEADERS,
    },
  );
});

export const fileViewFileResponse = Effect.fn("fileViewFileResponse")(function* (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly targetPath: string;
  readonly size: number;
  readonly mode: number;
  readonly allowCrossOrigin?: boolean;
}) {
  const { request, targetPath, size, mode } = input;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const head = yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(targetPath, { flag: "r" });
      const budget = Math.min(FILE_VIEW_SNIFF_BYTES, Math.max(size, 0));
      if (budget === 0) return new Uint8Array(0);
      const chunk = yield* file.readAlloc(budget);
      return Option.isNone(chunk) ? new Uint8Array(0) : chunk.value;
    }),
  ).pipe(Effect.orElseSucceed(() => null));
  if (head === null) {
    return HttpServerResponse.text("Forbidden", { status: 403, headers: FILE_VIEW_PAGE_HEADERS });
  }
  const fileName = path.basename(targetPath);
  const executableResponse = () =>
    HttpServerResponse.text(
      "Open this executable from its chat in Solla Code to review and run it.",
      {
        status: 415,
        headers: FILE_VIEW_PAGE_HEADERS,
      },
    );
  if (isExecutablePreviewFile(fileName, head, mode)) return executableResponse();
  const contentType = fileViewContentType({
    fileName,
    mimeType: Mime.getType(targetPath),
    looksBinary: head.includes(0),
  });
  const headers = {
    ...fileViewResponseHeaders(contentType, input),
    "Content-Disposition": fileViewContentDisposition(fileName),
  };
  if (contentType === FILE_VIEW_TEXT_CONTENT_TYPE) {
    const tooLarge = () =>
      HttpServerResponse.text("This file is too large to open as text (1 MiB limit).", {
        status: 413,
        headers: FILE_VIEW_PAGE_HEADERS,
      });
    if (size > FILE_VIEW_TEXT_MAX_BYTES) return tooLarge();
    // Cap the actual read as well, in case a writer grows the file after stat.
    const bytes = yield* Effect.scoped(
      Effect.flatMap(fileSystem.open(targetPath, { flag: "r" }), (file) =>
        file.readAlloc(FILE_VIEW_TEXT_MAX_BYTES + 1),
      ),
    ).pipe(Effect.orElseSucceed(() => null));
    if (bytes === null)
      return HttpServerResponse.text("Forbidden", { status: 403, headers: FILE_VIEW_PAGE_HEADERS });
    const body = Option.getOrElse(bytes, () => new Uint8Array(0));
    if (body.byteLength > FILE_VIEW_TEXT_MAX_BYTES) return tooLarge();
    if (isExecutablePreviewFile(fileName, body, mode)) return executableResponse();
    if (body.includes(0)) {
      return HttpServerResponse.text("This file cannot be opened as text.", {
        status: 415,
        headers: FILE_VIEW_PAGE_HEADERS,
      });
    }
    const textHeaders = { ...headers, "Accept-Ranges": "bytes" };
    const range = resolveByteRange(request.headers.range, body.byteLength);
    if (range === "unsatisfiable") {
      return HttpServerResponse.text("Range Not Satisfiable", {
        status: 416,
        headers: { ...textHeaders, "Content-Range": `bytes */${body.byteLength}` },
      });
    }
    return range
      ? HttpServerResponse.uint8Array(
          body.subarray(range.offset, range.offset + range.bytesToRead),
          {
            status: 206,
            contentType,
            headers: {
              ...textHeaders,
              "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${body.byteLength}`,
            },
          },
        )
      : HttpServerResponse.uint8Array(body, { contentType, headers: textHeaders });
  }
  const baseHeaders = { ...headers, "Accept-Ranges": "bytes" };
  const range = Number.isSafeInteger(size) ? resolveByteRange(request.headers.range, size) : null;
  if (range === "unsatisfiable") {
    return HttpServerResponse.text("Range Not Satisfiable", {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${size}` },
    });
  }
  const options = range
    ? {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${size}`,
        },
        offset: range.offset,
        bytesToRead: range.bytesToRead,
      }
    : { status: 200, headers: baseHeaders };
  return yield* HttpServerResponse.file(targetPath, options).pipe(
    Effect.map((response) => HttpServerResponse.setHeader(response, "content-type", contentType)),
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
  );
});

export const LINK_PREVIEW_ROUTE_PATH = "/api/link-preview";
export const LINK_PREVIEW_IMAGE_ROUTE_PATH = "/api/link-preview/image";

/**
 * Authenticated, SSRF-guarded link preview metadata and hero-image endpoints
 * for Solla Code web/desktop/mobile clients.
 */
export function linkPreviewImageResponseHeaders(contentType: string): Record<string, string> {
  return {
    ...fileViewResponseHeaders(contentType),
    "Cache-Control": "private, max-age=1800",
  };
}

export const linkPreviewRouteLayer = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    LINK_PREVIEW_ROUTE_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const requestUrl = HttpServerRequest.toURL(request);
      const targetUrl = Option.isSome(requestUrl)
        ? (requestUrl.value.searchParams.get("url")?.trim() ?? "")
        : "";
      if (targetUrl.length === 0) {
        return HttpServerResponse.text("Missing url parameter", { status: 400 });
      }
      const preview = yield* getLinkPreview(targetUrl);
      return HttpServerResponse.jsonUnsafe(preview, {
        headers: {
          "cache-control": "private, max-age=1800",
        },
      });
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    LINK_PREVIEW_IMAGE_ROUTE_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const requestUrl = HttpServerRequest.toURL(request);
      const targetUrl = Option.isSome(requestUrl)
        ? (requestUrl.value.searchParams.get("url")?.trim() ?? "")
        : "";
      if (targetUrl.length === 0) {
        return HttpServerResponse.empty({ status: 400 });
      }
      const image = yield* getLinkPreviewImage(targetUrl);
      if (image === null) {
        return HttpServerResponse.empty({ status: 404 });
      }
      return HttpServerResponse.uint8Array(image.bytes, {
        contentType: image.contentType,
        headers: linkPreviewImageResponseHeaders(image.contentType),
      });
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  ),
);

/**
 * Plain-HTTP file viewer: `GET /api/view/<absolute path>`.
 *
 * Chat file chips carry this URL as their `href` (see
 * `@t3tools/shared/fileView`). It exists for the browser paths the app's own
 * click handler never sees — Safari's long-press preview, "Open in New Tab",
 * a link pasted elsewhere — which used to land on the SPA catch-all and read
 * "Not Found". A folder answers with a listing page whose entries link back
 * into the viewer; a file streams with a type the browser can show inline.
 *
 * Authentication is the browser session the app already holds (cookie), so
 * the same link works from a phone over Tailscale. Text is always served as
 * `text/plain` and every file response is sandboxed: this route is on the
 * app's origin, and a workspace HTML file must never execute there.
 */
export function missingFileViewStatus(input: {
  readonly resolvedTargetPath: string;
  readonly canonicalRoots: ReadonlyArray<string>;
}): 403 | 404 {
  return input.canonicalRoots.some((root) =>
    isPathWithinCanonicalRoot(input.resolvedTargetPath, root),
  )
    ? 404
    : 403;
}

export const fileViewRouteLayer = HttpRouter.add(
  "GET",
  `${FILE_VIEW_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);

    const requestedPath = decodeFileViewPath(url.value.pathname);
    if (requestedPath === null) {
      return HttpServerResponse.text("Invalid file path", {
        status: 400,
        headers: FILE_VIEW_PAGE_HEADERS,
      });
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const targetPath = path.normalize(requestedPath);
    const resolvedTargetPath = path.resolve(targetPath);
    const sensitiveOptions = yield* resolveCanonicalSensitiveHostOptions({
      stateDir: config.stateDir,
      baseDir: config.baseDir,
    });
    // Deny hard-denied sensitive paths before `stat` so callers cannot use
    // 404 vs 403 responses as an existence oracle for host secrets.
    if (isHardDeniedSensitiveHostPath(resolvedTargetPath, sensitiveOptions)) {
      return HttpServerResponse.text("Forbidden", { status: 403, headers: FILE_VIEW_PAGE_HEADERS });
    }

    let rawWorkspaceRoots: ReadonlyArray<string>;
    if (projectionSnapshotQuery.listAuthorizedWorkspaceRoots) {
      const loaded = yield* projectionSnapshotQuery
        .listAuthorizedWorkspaceRoots()
        .pipe(Effect.orElseSucceed(() => null));
      rawWorkspaceRoots = loaded?.roots ?? [];
    } else {
      const shellSnapshot = yield* projectionSnapshotQuery
        .getShellSnapshot()
        .pipe(Effect.orElseSucceed(() => null));
      const candidateRoots = new Set<string>();
      if (shellSnapshot !== null) {
        for (const project of shellSnapshot.projects) {
          if (project.workspaceRoot) candidateRoots.add(project.workspaceRoot);
        }
        for (const thread of shellSnapshot.threads) {
          if (thread.worktreePath) candidateRoots.add(thread.worktreePath);
        }
      }
      rawWorkspaceRoots = [...candidateRoots];
    }
    const canonicalRoots = yield* Effect.forEach(
      rawWorkspaceRoots,
      (root) => fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => path.resolve(root))),
      { concurrency: 8 },
    );

    const info = yield* fileSystem.stat(targetPath).pipe(Effect.orElseSucceed(() => null));
    if (info === null) {
      // Never distinguish nonexistent vs unauthorized paths outside authorized
      // workspace roots; only return 404 inside an authorized workspace.
      const status = missingFileViewStatus({ resolvedTargetPath, canonicalRoots });
      return HttpServerResponse.text(status === 404 ? "Not Found" : "Forbidden", {
        status,
        headers: FILE_VIEW_PAGE_HEADERS,
      });
    }

    const canonicalTarget = yield* fileSystem
      .realPath(targetPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (canonicalTarget === null) {
      return HttpServerResponse.text("Forbidden", { status: 403, headers: FILE_VIEW_PAGE_HEADERS });
    }
    const homeDir = sensitiveOptions.homeDir;
    if (isHardDeniedSensitiveHostPath(canonicalTarget, sensitiveOptions)) {
      return HttpServerResponse.text("Forbidden", { status: 403, headers: FILE_VIEW_PAGE_HEADERS });
    }
    const insideWorkspace = canonicalRoots.some((root) =>
      isPathWithinCanonicalRoot(canonicalTarget, root),
    );

    if (!insideWorkspace) {
      if (info.type !== "File") {
        return HttpServerResponse.text("Forbidden", {
          status: 403,
          headers: FILE_VIEW_PAGE_HEADERS,
        });
      }
      const terms = [
        ...new Set([
          ...threadFileMentionTerms(targetPath),
          ...threadFileMentionTerms(canonicalTarget),
        ]),
      ];
      const [messages, activities] = yield* Effect.all([
        (
          projectionSnapshotQuery.listAnyAssistantMessagesMentioning?.(terms) ?? Effect.succeed([])
        ).pipe(Effect.orElseSucceed(() => [])),
        (
          projectionSnapshotQuery.listAnyFileToolActivitiesMentioning?.(terms) ?? Effect.succeed([])
        ).pipe(Effect.orElseSucceed(() => [])),
      ]);
      const referencedInChat =
        messages.some(
          (message) =>
            messageAuthorizesExternalFilePath(message, targetPath, homeDir) ||
            messageAuthorizesExternalFilePath(message, canonicalTarget, homeDir),
        ) ||
        activities.some(
          (activity) =>
            activityAuthorizesExternalFilePath(activity, targetPath, path) ||
            activityAuthorizesExternalFilePath(activity, canonicalTarget, path),
        );
      if (!referencedInChat) {
        return HttpServerResponse.text("Forbidden", {
          status: 403,
          headers: FILE_VIEW_PAGE_HEADERS,
        });
      }
    }

    if (info.type === "Directory") {
      return yield* fileViewDirectoryResponse({ targetPath: canonicalTarget });
    }

    if (info.type !== "File") {
      return HttpServerResponse.text("Not a file", {
        status: 415,
        headers: FILE_VIEW_PAGE_HEADERS,
      });
    }

    return yield* fileViewFileResponse({
      request,
      targetPath: canonicalTarget,
      size: Number(info.size),
      mode: info.mode,
    });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: () =>
        Effect.succeed(
          HttpServerResponse.text(renderFileViewSignInPage(), {
            status: 401,
            contentType: "text/html; charset=utf-8",
            headers: FILE_VIEW_PAGE_HEADERS,
          }),
        ),
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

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
    }
    if (!fileInfo || fileInfo.type !== "File") {
      // A missing browser asset must remain a real 404. Falling through to the
      // SPA shell returns text/html for a retired JavaScript URL, so Safari
      // rejects the module and leaves the static boot logo on screen forever.
      if (requestedExtension) {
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
    // The build writes a Brotli copy beside each hashed asset (see
    // apps/web/buildPerformance.ts); about 20% smaller than gzip, which
    // matters most on a phone's cellular link right after a release.
    // Skip pre-compressed variants when servicing an HTTP Range probe.
    if (
      range === null &&
      staticRelativePath.startsWith(`assets${path.sep}`) &&
      acceptsEncoding(request.headers["accept-encoding"], "br")
    ) {
      const brotli = yield* fileSystem
        .readFile(`${filePath}.br`)
        .pipe(Effect.orElseSucceed(() => null));
      if (brotli) {
        return HttpServerResponse.uint8Array(brotli, {
          status: 200,
          contentType,
          headers: {
            "Cache-Control": staticCacheControlForPath(staticRelativePath),
            "content-encoding": "br",
            vary: "Accept-Encoding",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
    }
    // Unhashed files (icons, the manifest) are `no-cache`: the browser asks
    // again on every load, and without a tag to compare it got the whole file
    // back each time, a 280 KB favicon.ico included.
    const cacheControl = staticCacheControlForPath(staticRelativePath);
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
    const data = yield* fileSystem.readFile(filePath).pipe(Effect.orElseSucceed(() => null));
    if (!data) {
      return HttpServerResponse.text("Internal Server Error", { status: 500 });
    }

    return HttpServerResponse.uint8Array(data, {
      status: 200,
      contentType,
      headers: {
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
        ...(contentType.startsWith("text/html") ? STATIC_SPA_HTML_SECURITY_HEADERS : {}),
        ...(etag === null ? {} : { etag }),
      },
    });
  }),
);
