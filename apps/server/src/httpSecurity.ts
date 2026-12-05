import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/unstable/http";

import type { AuthenticatedSession } from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
export const DESKTOP_RENDERER_ORIGINS: ReadonlyArray<string> = ["t3code://app", "t3code-dev://app"];
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const CORS_SAFELISTED_MEDIA_TYPES = new Set([
  "text/plain",
  "application/x-www-form-urlencoded",
  "multipart/form-data",
]);

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTNAMES.has(normalized);
}

export function isSafeHttpMethod(method: string): boolean {
  return SAFE_HTTP_METHODS.has(method.toUpperCase());
}

export function mediaTypeOfContentType(header: string | undefined): string {
  return header?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function hasJsonContentType(request: HttpServerRequest.HttpServerRequest): boolean {
  return mediaTypeOfContentType(request.headers["content-type"]) === "application/json";
}

export function isCorsSafelistedContentType(request: HttpServerRequest.HttpServerRequest): boolean {
  return CORS_SAFELISTED_MEDIA_TYPES.has(mediaTypeOfContentType(request.headers["content-type"]));
}

/**
 * Error raised when a mutating HTTP request fails CSRF origin verification
 * (`403`) or JSON media-type enforcement (`415`). Implements
 * `HttpServerRespondable` so Effect's `HttpRouter` automatically converts it
 * into the corresponding HTTP response.
 */
export class HttpRequestSecurityError extends Data.TaggedError("HttpRequestSecurityError")<{
  readonly status: 403 | 415;
  readonly message: string;
}> {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(HttpServerResponse.text(this.message, { status: this.status }));
  }
}

/**
 * Validates that a cookie-authenticated browser request or WebSocket upgrade
 * originates from the app's own origin (or its configured Vite dev origin /
 * reverse-proxy origin), blocking same-site cross-port CSRF and CSWSH attacks
 * without interfering with desktop, mobile, CLI, or Vite-proxied users.
 */
export function isAllowedCookieBrowserOrigin(input: {
  readonly originHeader: string | undefined;
  readonly secFetchSiteHeader: string | undefined;
  readonly requestUrl: URL;
  readonly forwardedHost?: string | undefined;
  readonly forwardedProto?: string | undefined;
  readonly devUrl?: URL | undefined;
}): boolean {
  const secFetchSite = input.secFetchSiteHeader?.trim().toLowerCase();
  if (secFetchSite === "cross-site") return false;

  const rawOrigin = input.originHeader?.trim();
  if (!rawOrigin) {
    // Non-browser clients omit both headers; browser cross-site/same-site
    // requests without an Origin header are rejected unless Sec-Fetch-Site is same-origin.
    return secFetchSite === undefined || secFetchSite === "same-origin";
  }

  let origin: URL;
  try {
    origin = new URL(rawOrigin);
  } catch {
    return false;
  }

  if (DESKTOP_RENDERER_ORIGINS.includes(`${origin.protocol}//${origin.host}`)) {
    return true;
  }

  const matchesTargetOrigin = (target: URL): boolean => {
    if (origin.origin === target.origin) return true;
    const sameProtocol = origin.protocol === target.protocol;
    const samePort = origin.port === target.port;
    return (
      sameProtocol &&
      samePort &&
      isLoopbackHostname(origin.hostname) &&
      isLoopbackHostname(target.hostname)
    );
  };

  if (matchesTargetOrigin(input.requestUrl)) return true;
  if (input.devUrl && matchesTargetOrigin(input.devUrl)) return true;

  const forwardedHost = input.forwardedHost?.split(",")[0]?.trim();
  if (forwardedHost) {
    const rawProto = input.forwardedProto?.split(",")[0]?.trim().toLowerCase();
    const proto =
      rawProto === "https" || rawProto === "http" ? `${rawProto}:` : input.requestUrl.protocol;
    try {
      const forwardedUrl = new URL(`${proto}//${forwardedHost}`);
      if (matchesTargetOrigin(forwardedUrl)) return true;
    } catch {
      // Ignore malformed forwarded headers.
    }
  }

  return false;
}

/**
 * Enforces CSRF origin and Content-Type protections on mutating HTTP routes:
 *
 * - For browser-session-cookie requests on non-GET/HEAD/OPTIONS methods, the
 *   `Origin` / `Sec-Fetch-Site` headers must match this server, its Vite dev
 *   proxy, its reverse proxy (`X-Forwarded-Host`), or the desktop renderer.
 * - For JSON endpoints (`requireJsonContentType: true`), `Content-Type` must
 *   have media type `application/json`, blocking CORS-safelisted simple POSTs
 *   (`text/plain`, `application/x-www-form-urlencoded`, `multipart/form-data`).
 * - For pass-through relay endpoints (`rejectSimpleContentTypes: true`),
 *   cookie-authenticated requests with CORS-safelisted simple content types
 *   are rejected while preserving empty-body and JSON/binary requests.
 */
function resolveRequestUrl(request: HttpServerRequest.HttpServerRequest): URL | null {
  if (!request.headers.host && /^https?:\/\//iu.test(request.originalUrl)) {
    try {
      return new URL(request.originalUrl);
    } catch {
      // Fall through to HttpServerRequest.toURL.
    }
  }
  const url = HttpServerRequest.toURL(request);
  return Option.isSome(url) ? url.value : null;
}

export const enforceMutatingRouteSecurity = (
  request: HttpServerRequest.HttpServerRequest,
  session: Pick<AuthenticatedSession, "method">,
  options?: {
    readonly requireJsonContentType?: boolean | undefined;
    readonly rejectSimpleContentTypes?: boolean | undefined;
    readonly devUrl?: URL | undefined;
  },
): Effect.Effect<void, HttpRequestSecurityError> =>
  Effect.gen(function* () {
    if (isSafeHttpMethod(request.method)) return;

    if (session.method === "browser-session-cookie") {
      const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const devUrl =
        options?.devUrl ?? (Option.isSome(configOption) ? configOption.value.devUrl : undefined);
      const requestUrl = resolveRequestUrl(request);
      if (
        requestUrl === null ||
        !isAllowedCookieBrowserOrigin({
          originHeader: request.headers.origin,
          secFetchSiteHeader: request.headers["sec-fetch-site"],
          requestUrl,
          forwardedHost: request.headers["x-forwarded-host"],
          forwardedProto: request.headers["x-forwarded-proto"],
          devUrl,
        })
      ) {
        return yield* new HttpRequestSecurityError({
          status: 403,
          message: "Cross-origin cookie request rejected.",
        });
      }

      if (options?.rejectSimpleContentTypes === true && isCorsSafelistedContentType(request)) {
        return yield* new HttpRequestSecurityError({
          status: 415,
          message: "Unsupported Content-Type for cookie-authenticated request.",
        });
      }
    }

    if (options?.requireJsonContentType === true && !hasJsonContentType(request)) {
      return yield* new HttpRequestSecurityError({
        status: 415,
        message: "Content-Type must be application/json.",
      });
    }
  });
