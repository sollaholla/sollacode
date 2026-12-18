import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/unstable/http";

import type { AuthenticatedSession } from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
export const DESKTOP_RENDERER_ORIGINS: ReadonlyArray<string> = [
  "sollacode://app",
  "t3code://app",
  "t3code-dev://app",
];
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const CORS_SAFELISTED_MEDIA_TYPES = new Set([
  "text/plain",
  "application/x-www-form-urlencoded",
  "multipart/form-data",
]);

/**
 * Canonicalizes a URL pathname for security checks (relay denylists, body-size
 * tiers, media WS upgrade caps, CORS allowlists) to match Effect's
 * case-insensitive, percent-decoded router semantics.
 *
 * Returns `null` when a segment has malformed percent-encoding, an encoded path
 * separator (`/` or `\`), a null byte, or dot-segment traversal (`.` / `..`).
 */
export function normalizeSecurityRoutePath(rawPath: string): string | null {
  const withoutQuery = rawPath.split(/[?#]/, 1)[0] ?? "";
  if (withoutQuery.length === 0 || !withoutQuery.startsWith("/")) return null;
  const decodedSegments: Array<string> = [];
  for (const segment of withoutQuery.split("/")) {
    if (segment.length === 0) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null;
    }
    decodedSegments.push(decoded.toLowerCase());
  }
  return decodedSegments.length === 0 ? "/" : `/${decodedSegments.join("/")}`;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTNAMES.has(normalized);
}

/**
 * Checks whether a TCP peer IP address is loopback (`127.0.0.0/8`, `::1`, or
 * IPv4-mapped `::ffff:127.0.0.0/8`). Local reverse proxies such as Tailscale
 * Serve and the Vite dev proxy always connect from loopback.
 */
export function isLoopbackRemoteAddress(remoteAddress: string | undefined | null): boolean {
  if (!remoteAddress) return false;
  const normalized = remoteAddress
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (normalized === "::1" || normalized === "127.0.0.1") return true;
  if (normalized.startsWith("127.")) return true;
  if (normalized.startsWith("::ffff:127.")) return true;
  return false;
}

/**
 * Extracts the direct TCP peer IP from an `HttpServerRequest` when running
 * behind a real socket, or `undefined` for synthetic in-memory Web Requests.
 */
export function getDirectRemoteAddress(
  request: HttpServerRequest.HttpServerRequest,
): string | undefined {
  if (Option.isSome(request.remoteAddress) && request.remoteAddress.value.trim().length > 0) {
    return request.remoteAddress.value.trim();
  }
  const source = request.source as
    | { readonly socket?: { readonly remoteAddress?: unknown } }
    | undefined;
  return typeof source?.socket?.remoteAddress === "string" &&
    source.socket.remoteAddress.trim().length > 0
    ? source.socket.remoteAddress.trim()
    : undefined;
}

/**
 * `X-Forwarded-Host` and `X-Forwarded-Proto` are trusted only when the direct
 * peer is a local loopback proxy (Tailscale Serve, Vite dev proxy, or a local
 * reverse proxy) or when no TCP peer exists (synthetic in-memory test request).
 * Non-loopback LAN/remote peers cannot forge forwarded headers.
 */
export function isTrustedForwardedProxy(request: HttpServerRequest.HttpServerRequest): boolean {
  const remoteAddress = getDirectRemoteAddress(request);
  return remoteAddress === undefined || isLoopbackRemoteAddress(remoteAddress);
}

/**
 * Reads the rightmost non-empty value from a comma-separated forwarded header
 * (`X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`). Trusted local
 * reverse proxies append to the right, so reading the rightmost entry prevents
 * clients from spoofing a leftmost value.
 */
export function rightmostForwardedHeaderValue(header: string | undefined): string | undefined {
  return header
    ?.split(",")
    .map((entry) => entry.trim())
    .findLast((entry) => entry.length > 0);
}

/**
 * Resolves the real client IP for rate-limiting and per-peer isolation.
 * Standard loopback reverse proxies (Tailscale Serve, Vite dev proxy, nginx,
 * Caddy) append the connecting peer's IP to the **right** end of
 * `X-Forwarded-For`, so reading the rightmost entry prevents clients from
 * spoofing a fake prefix (`X-Forwarded-For: <spoofed>, <real-ip>`).
 */
export function resolveClientRemoteIp(
  request: HttpServerRequest.HttpServerRequest,
  fallback = "local",
): string {
  const direct = getDirectRemoteAddress(request)?.trim();
  if (isTrustedForwardedProxy(request)) {
    const forwardedFor = rightmostForwardedHeaderValue(request.headers["x-forwarded-for"]);
    if (forwardedFor) return forwardedFor;
  }
  return direct && direct.length > 0 ? direct : fallback;
}

function isEncryptedDirectSocket(request: HttpServerRequest.HttpServerRequest): boolean {
  const source = request.source as
    | { readonly socket?: { readonly encrypted?: unknown } }
    | undefined;
  return source?.socket?.encrypted === true;
}

/**
 * Resolves the browser-facing public origin of a request, honoring
 * `X-Forwarded-Proto` and `X-Forwarded-Host` only when the request arrived
 * through a trusted loopback reverse proxy (e.g., Tailscale Serve, Vite dev).
 *
 * When a direct non-loopback peer spoofs `X-Forwarded-Proto`, Effect's
 * `HttpServerRequest.toURL` may have already set `fallbackUrl.protocol` to
 * `https:`; this helper restores the true direct socket protocol instead.
 */
export function resolvePublicRequestOrigin(
  request: HttpServerRequest.HttpServerRequest,
  fallbackUrl: URL,
): string {
  if (isTrustedForwardedProxy(request)) {
    const rawProto = rightmostForwardedHeaderValue(
      request.headers["x-forwarded-proto"],
    )?.toLowerCase();
    const proto =
      rawProto === "https" || rawProto === "http" ? `${rawProto}:` : fallbackUrl.protocol;
    const forwardedHost = rightmostForwardedHeaderValue(request.headers["x-forwarded-host"]);
    const host =
      forwardedHost && !/[\s/@\\?#]/.test(forwardedHost) ? forwardedHost : fallbackUrl.host;
    try {
      return new URL(`${proto}//${host}`).origin;
    } catch {
      // Fall through to fallbackUrl.origin on malformed forwarded host.
    }
    return fallbackUrl.origin;
  }

  const directProto = isEncryptedDirectSocket(request)
    ? "https:"
    : request.headers["x-forwarded-proto"] !== undefined
      ? "http:"
      : fallbackUrl.protocol;
  try {
    return new URL(`${directProto}//${fallbackUrl.host}`).origin;
  } catch {
    return fallbackUrl.origin;
  }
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
  readonly trustForwardedHeaders?: boolean | undefined;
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

  const forwardedHost =
    input.trustForwardedHeaders === false
      ? undefined
      : rightmostForwardedHeaderValue(input.forwardedHost);
  if (forwardedHost && !/[\s/@\\?#]/.test(forwardedHost)) {
    const rawProto = rightmostForwardedHeaderValue(input.forwardedProto)?.toLowerCase();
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
/**
 * Resolves the request's URL while neutralizing Effect's `HttpServerRequest.toURL`
 * promotion of `X-Forwarded-Proto: https` when the direct peer is not a trusted
 * loopback reverse proxy.
 */
export function resolveTrustedRequestUrl(request: HttpServerRequest.HttpServerRequest): URL | null {
  let url: URL | null = null;
  if (!request.headers.host && /^https?:\/\//iu.test(request.originalUrl)) {
    try {
      url = new URL(request.originalUrl);
    } catch {
      // Fall through to HttpServerRequest.toURL.
    }
  }
  if (url === null) {
    const parsed = HttpServerRequest.toURL(request);
    if (Option.isNone(parsed)) return null;
    url = parsed.value;
  }
  if (
    !isTrustedForwardedProxy(request) &&
    !isEncryptedDirectSocket(request) &&
    request.headers["x-forwarded-proto"] !== undefined &&
    url.protocol === "https:"
  ) {
    const sanitized = new URL(url.toString());
    sanitized.protocol = "http:";
    return sanitized;
  }
  return url;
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
      const requestUrl = resolveTrustedRequestUrl(request);
      const trustForwardedHeaders = isTrustedForwardedProxy(request);
      if (
        requestUrl === null ||
        !isAllowedCookieBrowserOrigin({
          originHeader: request.headers.origin,
          secFetchSiteHeader: request.headers["sec-fetch-site"],
          requestUrl,
          forwardedHost: trustForwardedHeaders ? request.headers["x-forwarded-host"] : undefined,
          forwardedProto: trustForwardedHeaders ? request.headers["x-forwarded-proto"] : undefined,
          trustForwardedHeaders,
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
