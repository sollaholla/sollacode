import { IMAGE_CONVERT_ROUTE_PATH, WEB_PAGE_LIFECYCLE_PATH } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  Headers,
  HttpIncomingMessage,
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import * as HttpResponseCompression from "../httpCompression/HttpResponseCompression.ts";
import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
} from "../httpCors.ts";
import { DESKTOP_RENDERER_ORIGINS, normalizeSecurityRoutePath } from "../httpSecurity.ts";

const GZIP_MIN_BYTES = 1024;

function acceptsGzip(value: string | undefined): boolean {
  return acceptsEncoding(value, "gzip");
}

export function acceptsEncoding(value: string | undefined, coding: "gzip" | "br"): boolean {
  if (!value) return false;

  const accepted = new Map(
    value.split(",").map((entry) => {
      const [entryCoding = "", ...parameters] = entry.trim().toLowerCase().split(";");
      const quality = parameters
        .map((parameter) => parameter.trim().match(/^q=(.+)$/)?.[1])
        .find((parameter) => parameter !== undefined);
      return [entryCoding, quality === undefined ? 1 : Number(quality)] as const;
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
export function isCompressibleContentType(contentType: string): boolean {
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

export const AUTH_ROUTE_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_HTTP_MAX_BODY_BYTES = 32 * 1024 * 1024;

function resolveHttpRequestMaxBodyBytes(pathname: string): number {
  const normalizedPath = normalizeSecurityRoutePath(pathname);
  if (
    normalizedPath === null ||
    normalizedPath === "/api/auth" ||
    normalizedPath.startsWith("/api/auth/") ||
    normalizedPath === "/oauth" ||
    normalizedPath.startsWith("/oauth/")
  ) {
    return AUTH_ROUTE_MAX_BODY_BYTES;
  }
  return DEFAULT_HTTP_MAX_BODY_BYTES;
}

export function isMaxBodySizeExceededError(error: unknown): boolean {
  if (!HttpServerError.isHttpServerError(error)) return false;
  if (error.reason._tag !== "RequestParseError") return false;
  const cause = error.reason.cause;
  return cause instanceof Error && cause.message.includes("maxBytes exceeded");
}

function isMaxBodySizeExceededCause(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some(
    (reason) =>
      (reason._tag === "Fail" && isMaxBodySizeExceededError(reason.error)) ||
      (reason._tag === "Die" && isMaxBodySizeExceededError(reason.defect)),
  );
}

function webRequestBodyExceedsLimit(webRequest: Request, maxBytes: number): Effect.Effect<boolean> {
  if (!webRequest.body) return Effect.succeed(false);
  return Effect.tryPromise({
    try: async () => {
      const cloned = webRequest.clone();
      const clonedBody = cloned.body;
      if (!clonedBody) return false;
      const reader = clonedBody.getReader();
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return false;
          total += value.byteLength;
          if (total > maxBytes) {
            // Do not await tee-branch cancellation on a single branch;
            // WHATWG ReadableStream.tee() waits for both branches to cancel.
            void reader.cancel().catch(() => undefined);
            return true;
          }
        }
      } finally {
        reader.releaseLock();
      }
    },
    catch: () => true,
  }).pipe(Effect.orElseSucceed(() => true));
}

/**
 * Bounds HTTP request bodies globally so unauthenticated `HttpApiBuilder`
 * routes (`/api/auth/*`, `/oauth/token`) cannot buffer unbounded JSON payloads
 * into V8 heap before rate limiting or handler execution. Tighter per-route
 * `HttpIncomingMessage.MaxBodySize` overrides remain effective downstream.
 */
export const httpRequestBodyLimitLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
        return yield* httpEffect;
      }
      const pathname = Option.match(HttpServerRequest.toURL(request), {
        onNone: () => request.url.split("?", 1)[0] ?? "/",
        onSome: (url) => url.pathname,
      });
      const maxBytes = resolveHttpRequestMaxBodyBytes(pathname);
      const declaredLength = request.headers["content-length"];
      if (declaredLength !== undefined) {
        const declaredBytes = Number(declaredLength);
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
          return HttpServerResponse.text("Request body is too large.", { status: 413 });
        }
      }
      // Only pre-check sub-default limits (e.g. 64 KiB auth routes) via
      // `Request.clone()` on Web/Bun adapters; the default 32 MiB ceiling is
      // enforced at the transport layer (`Bun.serve({ maxRequestBodySize })`)
      // and per-route `readBoundedJson` without buffering 32 MiB pre-auth.
      if (
        maxBytes < DEFAULT_HTTP_MAX_BODY_BYTES &&
        typeof Request !== "undefined" &&
        request.source instanceof Request &&
        (yield* webRequestBodyExceedsLimit(request.source, maxBytes))
      ) {
        void request.source.body?.cancel().catch(() => undefined);
        return HttpServerResponse.text("Request body is too large.", { status: 413 });
      }
      return yield* httpEffect.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(maxBytes)),
        // `HttpApiBuilder` wraps `httpRequest.text` in `Effect.orDie`, turning
        // Node.js chunked `MaxBodySize` failures into `Cause.Die`; match both
        // typed failures and defects so chunked oversized payloads cleanly get 413.
        Effect.catchCause((cause) =>
          isMaxBodySizeExceededCause(cause)
            ? Effect.succeed(HttpServerResponse.text("Request body is too large.", { status: 413 }))
            : Effect.failCause(cause),
        ),
      );
    }),
  { global: true },
);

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
  IMAGE_CONVERT_ROUTE_PATH,
  WEB_PAGE_LIFECYCLE_PATH,
]);

const CROSS_ORIGIN_REMOTE_API_PATH_PREFIXES: ReadonlyArray<string> = [
  "/api/orchestration/",
  "/api/orchestrator/",
  "/api/agent-call/",
  "/api/assets/",
  "/api/observability/",
  "/api/connect/",
  "/api/link-preview/",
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
  const normalizedPath = normalizeSecurityRoutePath(pathname);
  if (normalizedPath === null) return false;
  if (CROSS_ORIGIN_REMOTE_API_EXACT_PATHS.has(normalizedPath)) {
    return true;
  }
  return CROSS_ORIGIN_REMOTE_API_PATH_PREFIXES.some(
    (prefix) => normalizedPath === prefix.slice(0, -1) || normalizedPath.startsWith(prefix),
  );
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
