import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  MEDIA_CHANNEL_PATH,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";
import * as Socket from "effect/unstable/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  withOptionalSessionRevocationScope,
  withSessionLifetime,
} from "../auth/sessionLifetime.ts";
import * as ServerConfig from "../config.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import {
  enforceMutatingRouteSecurity,
  isAllowedCookieBrowserOrigin,
  isTrustedForwardedProxy,
  normalizeSecurityRoutePath,
  resolvePublicRequestOrigin,
  resolveTrustedRequestUrl,
} from "../httpSecurity.ts";
import { MEDIA_RELAY_MAX_INBOUND_FRAME_BYTES } from "../media/MediaRelay.ts";
import { RELAY_HOP_HEADER, RELAY_SCOPES_HEADER } from "./relayHeaders.ts";
import { RelayedEnvironments } from "./RelayedEnvironments.ts";

export { RELAY_HOP_HEADER, RELAY_SCOPES_HEADER };

/**
 * `/api/relay/<environment id>/<path>` reaches another machine through this
 * host: a phone connected to a Mac opens the Windows machine the Mac's desktop
 * app added. Each request is checked against the caller's session on this
 * host, then sent on with the host's own credential for that machine, so the
 * caller never holds one. The live connection carries a one-time ticket the
 * other machine issued through this route, which is what authorizes it.
 */
export const RELAY_ROUTE_PREFIX = "/api/relay";

export interface RelayRequestPath {
  readonly environmentId: string;
  /** The path on the other machine, always starting with `/`. */
  readonly path: string;
}

function hasTraversalOrEncodedSeparator(path: string): boolean {
  for (const segment of path.split("/")) {
    if (segment === "." || segment === "..") return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return true;
    }
  }
  return false;
}

export function parseRelayPath(pathname: string): RelayRequestPath | null {
  if (!pathname.startsWith("/") || pathname.includes("//")) return null;
  const rawSegments = pathname.slice(1).split("/");
  if (rawSegments.length < 3) return null;
  let firstSegment: string;
  let secondSegment: string;
  let environmentId: string;
  try {
    firstSegment = decodeURIComponent(rawSegments[0] ?? "").toLowerCase();
    secondSegment = decodeURIComponent(rawSegments[1] ?? "").toLowerCase();
    environmentId = decodeURIComponent(rawSegments[2] ?? "");
  } catch {
    return null;
  }
  if (firstSegment !== "api" || secondSegment !== "relay") return null;
  if (
    environmentId.length === 0 ||
    environmentId === "." ||
    environmentId === ".." ||
    environmentId.includes("/") ||
    environmentId.includes("\\") ||
    environmentId.includes("\0")
  ) {
    return null;
  }
  const restSegments = rawSegments.slice(3);
  const path = restSegments.length === 0 ? "/" : `/${restSegments.join("/")}`;
  if (hasTraversalOrEncodedSeparator(path)) return null;
  const normalizedPath = normalizeSecurityRoutePath(path);
  if (normalizedPath === null) return null;
  // Block multi-hop/cyclic relay chaining (`/api/relay/<A>/api/relay/<B>/...`),
  // including mixed-case or percent-encoded variants.
  if (
    normalizedPath === RELAY_ROUTE_PREFIX ||
    normalizedPath.startsWith(`${RELAY_ROUTE_PREFIX}/`)
  ) {
    return null;
  }
  return { environmentId, path };
}

/**
 * Requests that carry their own authority: the public environment descriptor,
 * and signed asset links, which pages load without the session (an artifact
 * frame's opaque origin sends no cookies). Restricted to safe read methods
 * (`GET`/`HEAD`) and forwarded unsigned.
 */
export function relayPathIsPublic(path: string, method = "GET"): boolean {
  const upper = method.toUpperCase();
  if (upper !== "GET" && upper !== "HEAD") return false;
  if (path.includes("//")) return false;
  const normalizedPath = normalizeSecurityRoutePath(path);
  if (normalizedPath === null) return false;
  return (
    normalizedPath === "/.well-known/t3/environment" || normalizedPath.startsWith("/api/assets/")
  );
}

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "range",
  "if-none-match",
  "if-modified-since",
  "if-range",
  "traceparent",
  "b3",
] as const;

export type RelayPathAuthorization =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: "forbidden" }
  | { readonly ok: false; readonly kind: "scope_required"; readonly scope: AuthEnvironmentScope };

/**
 * Enforces scope parity on authentication routes crossed via relay.
 *
 * A host may hold an administrative bearer credential for a relayed machine,
 * so standard-scope callers must never reach admin auth endpoints or token
 * minting/renewal routes through `/api/relay/*`.
 */
export function authorizeRelayPath(
  path: string,
  method: string,
  callerScopes: ReadonlyArray<AuthEnvironmentScope>,
): RelayPathAuthorization {
  const normalizedPath = normalizeSecurityRoutePath(path);
  if (normalizedPath === null) {
    return { ok: false, kind: "forbidden" };
  }
  if (
    normalizedPath === RELAY_ROUTE_PREFIX ||
    normalizedPath.startsWith(`${RELAY_ROUTE_PREFIX}/`)
  ) {
    return { ok: false, kind: "forbidden" };
  }
  const upper = method.toUpperCase();
  if (normalizedPath === "/oauth" || normalizedPath.startsWith("/oauth/")) {
    return { ok: false, kind: "forbidden" };
  }
  // Spark session endpoints mint browser cookies or mutate/revoke the
  // authenticated session itself; over a relay hop that session belongs to the
  // relay host rather than the remote caller.
  if (
    normalizedPath === "/api/spark/web-session" ||
    normalizedPath === "/api/spark/sign-out" ||
    normalizedPath === "/api/spark/device" ||
    normalizedPath === "/api/spark/device/remove"
  ) {
    return { ok: false, kind: "forbidden" };
  }
  if (normalizedPath === "/api/auth" || normalizedPath.startsWith("/api/auth/")) {
    if (normalizedPath === "/api/auth/websocket-ticket" && upper === "POST") {
      return { ok: true };
    }
    if (normalizedPath === "/api/auth/session" && (upper === "GET" || upper === "HEAD")) {
      return { ok: true };
    }
    if (
      (normalizedPath === "/api/auth/clients" || normalizedPath === "/api/auth/pairing-links") &&
      (upper === "GET" || upper === "HEAD")
    ) {
      return callerScopes.includes(AuthAccessReadScope)
        ? { ok: true }
        : { ok: false, kind: "scope_required", scope: AuthAccessReadScope };
    }
    if (
      normalizedPath === "/api/auth/pairing-token" ||
      normalizedPath === "/api/auth/pairing-credential" ||
      normalizedPath.startsWith("/api/auth/pairing-links/") ||
      normalizedPath.startsWith("/api/auth/clients/")
    ) {
      return callerScopes.includes(AuthAccessWriteScope)
        ? { ok: true }
        : { ok: false, kind: "scope_required", scope: AuthAccessWriteScope };
    }
    return { ok: false, kind: "forbidden" };
  }
  return { ok: true };
}

/** The caller's request headers worth passing on, signed with the host's credential. */
export function relayRequestHeaders(
  incoming: Readonly<Record<string, string | undefined>>,
  bearerToken: string | null,
  callerScopes?: ReadonlyArray<AuthEnvironmentScope>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incoming[name];
    if (value !== undefined) headers[name] = value;
  }
  headers[RELAY_HOP_HEADER] = "1";
  if (bearerToken !== null) {
    headers.authorization = `Bearer ${bearerToken}`;
    headers[RELAY_SCOPES_HEADER] = (callerScopes ?? AuthStandardClientScopes).join(",");
  }
  return headers;
}

const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  // The body arrives decoded, and this host compresses its own responses.
  "content-encoding",
  "set-cookie",
  // This host answers CORS for its own origin.
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-headers",
  "access-control-allow-methods",
  "access-control-expose-headers",
  "access-control-max-age",
]);

/**
 * An artifact's policy names the address the other machine was reached on, but
 * the browser loads the page from this host, under the relay's path. Left alone
 * the policy refuses the page's own files: a video stays black with "Media load
 * rejected by URL safety check". `assetRoot` is where those files really are.
 */
export function relayedContentSecurityPolicy(policy: string, assetRoot: string): string {
  return policy.replaceAll(/https?:\/\/[^\s/]+\/api\/assets\//gu, assetRoot);
}

export function relayResponseHeaders(
  upstream: Readonly<Record<string, string | undefined>>,
  /** Where this machine's assets appear to the browser, through the relay. */
  assetRoot: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(upstream)) {
    if (value !== undefined && !DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
      headers[name] =
        name.toLowerCase() === "content-security-policy"
          ? relayedContentSecurityPolicy(value, assetRoot)
          : value;
    }
  }
  // Decoded bytes no longer match a compressed length. Otherwise it stays:
  // Safari wants it on the byte ranges a video is read in.
  if (upstream["content-encoding"] !== undefined) {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "content-length") delete headers[name];
    }
  }
  return headers;
}

/** The same request on the other machine, as HTTP or as its websocket. */
export function relayUpstreamUrl(
  httpBaseUrl: string,
  path: string,
  search: string,
  protocol: "http" | "ws",
): string {
  const url = new URL(httpBaseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}${path}`;
  url.search = search;
  url.hash = "";
  if (protocol === "ws") url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** Maximum request body size accepted by the relay HTTP proxy (32 MiB). */
const RELAY_MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
/** Bounded per-direction queue capacity for piped relay WebSockets. */
const RELAY_SOCKET_QUEUE_CAPACITY = 256;
/** Maximum queued bytes per direction for piped relay WebSockets (32 MiB). */
export const RELAY_SOCKET_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
/** One-time WS tickets observed from authenticated `/api/auth/websocket-ticket` relay calls. */
const RELAY_WS_TICKET_TTL_MS = 120_000;
const RELAY_WS_TICKET_MAX_ENTRIES = 1_024;
/** One-time media tickets observed from authenticated relayed `/ws` RPC responses. */
const RELAY_MEDIA_TICKET_DEFAULT_TTL_MS = 30_000;
const RELAY_MEDIA_TICKET_MIN_TTL_MS = 5_000;
const RELAY_MEDIA_TICKET_MAX_TTL_MS = 60_000;
const RELAY_MEDIA_TICKET_MAX_ENTRIES = 4_096;
const RELAY_MEDIA_TICKET_MIN_LENGTH = 16;

interface IssuedRelayTicketEntry {
  readonly expiresAt: number;
  readonly sessionId: AuthSessionId;
}

export interface RelayGuardState {
  readonly recordIssuedWsTicket: (
    environmentId: string,
    ticket: string,
    now: number,
    sessionId: AuthSessionId,
  ) => void;
  readonly consumeIssuedWsTicket: (
    environmentId: string,
    ticket: string,
    now: number,
  ) => AuthSessionId | null;
  /**
   * Verifies a `/ws` ticket presented alongside an authenticated host session.
   * Rejects cross-session ticket redemption (`false`) without consuming the true
   * owner's ticket; consumes matching tickets (enforcing expiry); allows
   * unrecorded tickets through for authenticated callers so upstream validates.
   */
  readonly verifyWsTicketForSession: (
    environmentId: string,
    ticket: string,
    callerSessionId: AuthSessionId,
    now: number,
  ) => boolean;
  readonly recordIssuedMediaTicket: (
    environmentId: string,
    ticket: string,
    now: number,
    sessionId: AuthSessionId,
    expiresInMs?: number,
  ) => void;
  /**
   * Redeems a single-use media ticket observed on an authenticated relayed `/ws`
   * pipe, returning the exact owning host session. Unknown, expired, revoked, or
   * already-redeemed tickets return `null` without touching any shared quota.
   */
  readonly consumeIssuedMediaTicket: (
    environmentId: string,
    ticket: string,
    now: number,
  ) => AuthSessionId | null;
  /**
   * Verifies a media ticket presented alongside an authenticated host session.
   * Rejects cross-session ticket redemption (`false`) without consuming the true
   * owner's ticket; consumes matching tickets (enforcing expiry); allows
   * unrecorded tickets through for authenticated callers so upstream validates.
   */
  readonly verifyMediaTicketForSession: (
    environmentId: string,
    ticket: string,
    callerSessionId: AuthSessionId,
    now: number,
  ) => boolean;
  readonly revokeSession: (sessionId: AuthSessionId) => void;
  readonly revokeEnvironment: (environmentId: string) => void;
}

/**
 * Per-server-instance guard tables binding relayed one-time `/ws` and
 * `/ws/media` tickets directly to their exact owning host session.
 * Encapsulated in a factory so distinct server instances and tests never share
 * mutable module state, and two sessions behind the same NAT IP stay strictly
 * isolated from each other.
 */
export function createRelayGuardState(): RelayGuardState {
  const issuedRelayWsTickets = new Map<string, IssuedRelayTicketEntry>();
  const issuedRelayMediaTickets = new Map<string, IssuedRelayTicketEntry>();

  const RELAY_MAX_TICKETS_PER_SESSION = 64;

  const pruneTicketMap = (
    store: Map<string, IssuedRelayTicketEntry>,
    now: number,
    maxEntries: number,
    sessionId: AuthSessionId,
  ): void => {
    let sessionCount = 0;
    for (const [key, entry] of store) {
      if (entry.expiresAt <= now) {
        store.delete(key);
      } else if (entry.sessionId === sessionId) {
        sessionCount += 1;
      }
    }
    // Bound tickets per session first so one session cannot evict another session's tickets.
    if (sessionCount >= RELAY_MAX_TICKETS_PER_SESSION) {
      for (const [key, entry] of store) {
        if (entry.sessionId === sessionId) {
          store.delete(key);
          sessionCount -= 1;
          if (sessionCount < RELAY_MAX_TICKETS_PER_SESSION) break;
        }
      }
    }
    while (store.size >= maxEntries) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  };

  const revokeSession = (sessionId: AuthSessionId): void => {
    for (const [ticketKey, entry] of issuedRelayWsTickets) {
      if (entry.sessionId === sessionId) {
        issuedRelayWsTickets.delete(ticketKey);
      }
    }
    for (const [ticketKey, entry] of issuedRelayMediaTickets) {
      if (entry.sessionId === sessionId) {
        issuedRelayMediaTickets.delete(ticketKey);
      }
    }
  };

  const revokeEnvironment = (environmentId: string): void => {
    const prefix = `${environmentId}\0`;
    for (const ticketKey of issuedRelayWsTickets.keys()) {
      if (ticketKey.startsWith(prefix)) {
        issuedRelayWsTickets.delete(ticketKey);
      }
    }
    for (const ticketKey of issuedRelayMediaTickets.keys()) {
      if (ticketKey.startsWith(prefix)) {
        issuedRelayMediaTickets.delete(ticketKey);
      }
    }
  };

  const recordIssuedWsTicket = (
    environmentId: string,
    ticket: string,
    now: number,
    sessionId: AuthSessionId,
  ): void => {
    if (ticket.length === 0) return;
    pruneTicketMap(issuedRelayWsTickets, now, RELAY_WS_TICKET_MAX_ENTRIES, sessionId);
    issuedRelayWsTickets.set(`${environmentId}\0${ticket}`, {
      expiresAt: now + RELAY_WS_TICKET_TTL_MS,
      sessionId,
    });
  };

  const consumeIssuedWsTicket = (
    environmentId: string,
    ticket: string,
    now: number,
  ): AuthSessionId | null => {
    const key = `${environmentId}\0${ticket}`;
    const entry = issuedRelayWsTickets.get(key);
    if (entry === undefined) return null;
    issuedRelayWsTickets.delete(key);
    if (entry.expiresAt <= now) return null;
    return entry.sessionId;
  };

  const verifyWsTicketForSession = (
    environmentId: string,
    ticket: string,
    callerSessionId: AuthSessionId,
    now: number,
  ): boolean => {
    const key = `${environmentId}\0${ticket}`;
    const entry = issuedRelayWsTickets.get(key);
    if (entry === undefined) return false;
    if (entry.sessionId !== callerSessionId) return false;
    issuedRelayWsTickets.delete(key);
    return entry.expiresAt > now;
  };

  const recordIssuedMediaTicket = (
    environmentId: string,
    ticket: string,
    now: number,
    sessionId: AuthSessionId,
    expiresInMs?: number,
  ): void => {
    if (ticket.length < RELAY_MEDIA_TICKET_MIN_LENGTH) return;
    pruneTicketMap(issuedRelayMediaTickets, now, RELAY_MEDIA_TICKET_MAX_ENTRIES, sessionId);
    const ttlMs =
      expiresInMs !== undefined && Number.isFinite(expiresInMs)
        ? Math.min(
            Math.max(expiresInMs, RELAY_MEDIA_TICKET_MIN_TTL_MS),
            RELAY_MEDIA_TICKET_MAX_TTL_MS,
          )
        : RELAY_MEDIA_TICKET_DEFAULT_TTL_MS;
    issuedRelayMediaTickets.set(`${environmentId}\0${ticket}`, {
      expiresAt: now + ttlMs,
      sessionId,
    });
  };

  const consumeIssuedMediaTicket = (
    environmentId: string,
    ticket: string,
    now: number,
  ): AuthSessionId | null => {
    if (ticket.length < RELAY_MEDIA_TICKET_MIN_LENGTH) return null;
    const key = `${environmentId}\0${ticket}`;
    const entry = issuedRelayMediaTickets.get(key);
    if (entry === undefined) return null;
    issuedRelayMediaTickets.delete(key);
    if (entry.expiresAt <= now) return null;
    return entry.sessionId;
  };

  const verifyMediaTicketForSession = (
    environmentId: string,
    ticket: string,
    callerSessionId: AuthSessionId,
    now: number,
  ): boolean => {
    const key = `${environmentId}\0${ticket}`;
    const entry = issuedRelayMediaTickets.get(key);
    if (entry === undefined) return false;
    if (entry.sessionId !== callerSessionId) return false;
    issuedRelayMediaTickets.delete(key);
    return entry.expiresAt > now;
  };

  return {
    recordIssuedWsTicket,
    consumeIssuedWsTicket,
    verifyWsTicketForSession,
    recordIssuedMediaTicket,
    consumeIssuedMediaTicket,
    verifyMediaTicketForSession,
    revokeSession,
    revokeEnvironment,
  };
}

const RELAY_MEDIA_TICKET_RPC_TAGS = new Set(["preview.mediaTicket", "remoteControl.mediaTicket"]);
const RELAY_RPC_INSPECT_MAX_BYTES = 64 * 1024;
const RELAY_PENDING_MEDIA_TICKET_MAX = 64;

function decodeUtf8IfContains(
  data: string | Uint8Array,
  needle: string,
  maxBytes: number,
): string | null {
  if (typeof data === "string") {
    if (data.length > maxBytes || !data.includes(needle)) return null;
    return data;
  }
  if (data.byteLength > maxBytes) return null;
  if (!Buffer.from(data.buffer, data.byteOffset, data.byteLength).includes(needle)) {
    return null;
  }
  return new TextDecoder().decode(data);
}

/**
 * Observes `preview.mediaTicket` and `remoteControl.mediaTicket` RPC exchanges
 * over a relayed `/ws` pipe so each issued `/ws/media` ticket is bound 1-to-1
 * to the exact host session that requested it.
 */
export function createRelayMediaTicketObserver(params: {
  readonly environmentId: string;
  readonly sessionId: AuthSessionId;
  readonly guardState: RelayGuardState;
  readonly now: () => number;
}): {
  readonly onClientMessage: (data: string | Uint8Array) => void;
  readonly onUpstreamMessage: (data: string | Uint8Array) => void;
} {
  const pendingRequestIds = new Set<string>();

  const onClientMessage = (data: string | Uint8Array): void => {
    const text = decodeUtf8IfContains(data, "mediaTicket", RELAY_RPC_INSPECT_MAX_BYTES);
    if (text === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) {
      if (typeof message !== "object" || message === null) continue;
      const candidate = message as {
        readonly _tag?: unknown;
        readonly id?: unknown;
        readonly tag?: unknown;
      };
      if (
        candidate._tag === "Request" &&
        typeof candidate.tag === "string" &&
        RELAY_MEDIA_TICKET_RPC_TAGS.has(candidate.tag) &&
        (typeof candidate.id === "string" || typeof candidate.id === "number")
      ) {
        const requestId = String(candidate.id);
        pendingRequestIds.delete(requestId);
        while (pendingRequestIds.size >= RELAY_PENDING_MEDIA_TICKET_MAX) {
          const oldest = pendingRequestIds.values().next().value;
          if (oldest === undefined) break;
          pendingRequestIds.delete(oldest);
        }
        pendingRequestIds.add(requestId);
      }
    }
  };

  const onUpstreamMessage = (data: string | Uint8Array): void => {
    if (pendingRequestIds.size === 0) return;
    const text = decodeUtf8IfContains(data, '"Exit"', RELAY_RPC_INSPECT_MAX_BYTES);
    if (text === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) {
      if (typeof message !== "object" || message === null) continue;
      const candidate = message as {
        readonly _tag?: unknown;
        readonly requestId?: unknown;
        readonly exit?: unknown;
      };
      if (
        candidate._tag !== "Exit" ||
        (typeof candidate.requestId !== "string" && typeof candidate.requestId !== "number")
      ) {
        continue;
      }
      const requestId = String(candidate.requestId);
      if (!pendingRequestIds.delete(requestId)) continue;
      if (typeof candidate.exit !== "object" || candidate.exit === null) continue;
      const exit = candidate.exit as { readonly _tag?: unknown; readonly value?: unknown };
      if (exit._tag !== "Success" || typeof exit.value !== "object" || exit.value === null) {
        continue;
      }
      const value = exit.value as { readonly ticket?: unknown; readonly expiresInMs?: unknown };
      if (typeof value.ticket !== "string" || value.ticket.length < RELAY_MEDIA_TICKET_MIN_LENGTH) {
        continue;
      }
      const expiresInMs =
        typeof value.expiresInMs === "number" && Number.isFinite(value.expiresInMs)
          ? value.expiresInMs
          : undefined;
      params.guardState.recordIssuedMediaTicket(
        params.environmentId,
        value.ticket,
        params.now(),
        params.sessionId,
        expiresInMs,
      );
    }
  };

  return { onClientMessage, onUpstreamMessage };
}

const decodeRelayWsTicketJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ticket: Schema.String })),
);

class RelayBodyStreamError extends Data.TaggedError("RelayBodyStreamError")<{
  readonly cause: unknown;
}> {}

/**
 * Relayed requests act with the host's standard grants on the other machine,
 * so only a caller holding all of them here may use the route; anything less
 * would be an escalation.
 */
const authenticateRelayCaller = Effect.fn("relay.authenticateCaller")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(EnvironmentAuth.serverAuthCredentialReason(error)),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  yield* enforceMutatingRouteSecurity(request, session, { rejectSimpleContentTypes: true });
  const missing = AuthStandardClientScopes.find((scope) => !session.scopes.includes(scope));
  if (missing !== undefined) return yield* failEnvironmentScopeRequired(missing);
  return session;
});

const decodeRenewedCredential = Schema.decodeUnknownEffect(
  Schema.Struct({ credential: Schema.String }),
);

class RelayRenewalRefusedError extends Schema.TaggedErrorClass<RelayRenewalRefusedError>()(
  "RelayRenewalRefusedError",
  { status: Schema.Number },
) {}

/** The host's credential lapsed: trade it in once, the way a client reconnecting would. */
export const renewRelayCredential = Effect.fn("relay.renewCredential")(function* (
  httpBaseUrl: string,
  bearerToken: string,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* httpClient.execute(
    HttpClientRequest.post(relayUpstreamUrl(httpBaseUrl, "/api/auth/renew", "", "http"), {
      body: HttpBody.jsonUnsafe({ credential: bearerToken }),
    }),
  );
  if (response.status < 200 || response.status >= 300) {
    return yield* new RelayRenewalRefusedError({ status: response.status });
  }
  const renewed = yield* decodeRenewedCredential(yield* response.json);
  return renewed.credential;
});

const relayHttp = Effect.fn("relay.http")(function* (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  environmentId: EnvironmentId,
  path: string,
  guardState: RelayGuardState,
) {
  const relays = yield* RelayedEnvironments;
  const httpClient = yield* HttpClient.HttpClient;
  const canonicalPath = normalizeSecurityRoutePath(path);
  const isPublic = relayPathIsPublic(path, request.method);
  const execute = (
    attachToStream: <A, E, R>(
      sessionId: AuthSessionId,
      stream: Stream.Stream<A, E, R>,
    ) => Stream.Stream<A, E, R>,
  ) =>
    Effect.gen(function* () {
      let callerScopes: ReadonlyArray<AuthEnvironmentScope> | undefined;
      let callerSessionId: AuthSessionId | null = null;
      if (!isPublic) {
        const callerSession = yield* authenticateRelayCaller(request);
        const pathAuthorization = authorizeRelayPath(path, request.method, callerSession.scopes);
        if (!pathAuthorization.ok) {
          if (pathAuthorization.kind === "scope_required") {
            return yield* failEnvironmentScopeRequired(pathAuthorization.scope);
          }
          return HttpServerResponse.text(
            "This authentication endpoint is not available over relay.",
            { status: 403 },
          );
        }
        callerScopes = callerSession.scopes;
        callerSessionId = callerSession.sessionId;
      }
      const source = yield* relays.get(environmentId);
      if (Option.isNone(source)) {
        return HttpServerResponse.text("This machine is not shared here anymore.", { status: 404 });
      }

      const upstreamUrl = relayUpstreamUrl(source.value.httpBaseUrl, path, url.search, "http");
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? null
          : yield* request.arrayBuffer.pipe(
              Effect.provideService(
                HttpIncomingMessage.MaxBodySize,
                FileSystem.Size(RELAY_MAX_REQUEST_BODY_BYTES),
              ),
              Effect.map((buf) => new Uint8Array(buf)),
              Effect.option,
            );
      if (body !== null && Option.isNone(body)) {
        return HttpServerResponse.text("Request payload too large.", { status: 413 });
      }
      const bodyBytes = body === null ? null : body.value;
      const send = (bearerToken: string | null) =>
        httpClient.execute(
          HttpClientRequest.make(request.method)(upstreamUrl, {
            headers: relayRequestHeaders(request.headers, bearerToken, callerScopes),
            ...(bodyBytes === null
              ? {}
              : { body: HttpBody.uint8Array(bodyBytes, request.headers["content-type"]) }),
          }),
        );

      let response = yield* send(isPublic ? null : source.value.bearerToken);
      if (!isPublic && response.status === 401) {
        const renewed = yield* renewRelayCredential(
          source.value.httpBaseUrl,
          source.value.bearerToken,
        ).pipe(Effect.option);
        if (Option.isSome(renewed)) {
          // Drain the discarded 401 body so its keep-alive socket returns to the pool cleanly.
          yield* Stream.runDrain(response.stream).pipe(Effect.ignoreCause({ log: false }));
          yield* relays.renewToken(environmentId, source.value.bearerToken, renewed.value);
          response = yield* send(renewed.value);
        }
      }

      const publicOrigin = resolvePublicRequestOrigin(request, url);
      const headers = relayResponseHeaders(
        response.headers,
        `${publicOrigin}/api/relay/${environmentId}/api/assets/`,
      );
      if (
        request.method === "HEAD" ||
        response.status === 204 ||
        response.status === 205 ||
        response.status === 304
      ) {
        yield* Stream.runDrain(response.stream).pipe(Effect.ignoreCause({ log: false }));
        return HttpServerResponse.empty({ status: response.status, headers });
      }
      const wrapStream = <E>(stream: Stream.Stream<Uint8Array, E>) =>
        callerSessionId !== null ? attachToStream(callerSessionId, stream) : stream;
      if (relayBuffersForCompression(response.status, response.headers)) {
        const bufferedOrStream = yield* readBoundedRelayBody(
          response.stream,
          RELAY_COMPRESS_MAX_BYTES,
        );
        if (bufferedOrStream.kind === "buffered") {
          if (
            !isPublic &&
            callerSessionId !== null &&
            canonicalPath === "/api/auth/websocket-ticket"
          ) {
            const parsed = decodeRelayWsTicketJson(
              new TextDecoder().decode(bufferedOrStream.bytes),
            );
            if (Option.isSome(parsed) && parsed.value.ticket.length > 0) {
              guardState.recordIssuedWsTicket(
                environmentId,
                parsed.value.ticket,
                yield* Clock.currentTimeMillis,
                callerSessionId,
              );
            }
          }
          return HttpServerResponse.uint8Array(bufferedOrStream.bytes, {
            status: response.status,
            headers,
          });
        }
        return HttpServerResponse.stream(wrapStream(bufferedOrStream.stream), {
          status: response.status,
          headers,
        });
      }
      return HttpServerResponse.stream(wrapStream(response.stream), {
        status: response.status,
        headers,
      });
    });

  if (isPublic) {
    return yield* execute((_sessionId, stream) => stream);
  }
  return yield* withOptionalSessionRevocationScope((revocation) =>
    execute(revocation.attachToStream),
  );
});

/** Larger answers stream through as they are rather than wait in memory. */
const RELAY_COMPRESS_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Buffers an upstream stream up to `maxBytes` so small JSON answers can be
 * gzip-compressed, and switches to passthrough streaming if a chunked response
 * exceeds `maxBytes` so upstream responses can never exhaust host memory.
 */
export function readBoundedRelayBody<E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
): Effect.Effect<
  | { readonly kind: "buffered"; readonly bytes: Uint8Array }
  | { readonly kind: "stream"; readonly stream: Stream.Stream<Uint8Array, RelayBodyStreamError> },
  RelayBodyStreamError
> {
  return Effect.tryPromise({
    try: async () => {
      const readable = Stream.toReadableStream(stream);
      const reader = readable.getReader();
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) {
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            return { kind: "buffered" as const, bytes: merged };
          }
          chunks.push(next.value);
          total += next.value.byteLength;
          if (total > maxBytes) {
            const passthrough = new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                chunks.length = 0;
              },
              async pull(controller) {
                const step = await reader.read();
                if (step.done) {
                  controller.close();
                } else {
                  controller.enqueue(step.value);
                }
              },
              async cancel(reason) {
                await reader.cancel(reason);
              },
            });
            return {
              kind: "stream" as const,
              stream: Stream.fromReadableStream({
                evaluate: () => passthrough,
                onError: (cause) => new RelayBodyStreamError({ cause }),
              }),
            };
          }
        }
      } catch (error) {
        await reader.cancel(error).catch(() => undefined);
        throw error;
      }
    },
    catch: (cause) => new RelayBodyStreamError({ cause }),
  });
}

/**
 * Whether a relayed answer is read whole so this host's gzip middleware can
 * compress it. The other machine's encoding is undone on the way in, and a
 * streamed body is never compressed, so a phone reaching a relayed machine got
 * its JSON (a shell snapshot is ~55 KB, ~9 KB gzipped) at full size over
 * cellular. Only complete JSON answers qualify: ranges, media and anything
 * that might be a long-lived stream keep streaming.
 */
export function relayBuffersForCompression(
  status: number,
  upstream: Readonly<Record<string, string | undefined>>,
): boolean {
  if (status !== 200 || upstream["content-range"] !== undefined) return false;
  const contentType = upstream["content-type"]?.toLowerCase() ?? "";
  if (!contentType.startsWith("application/json")) return false;
  const declared = upstream["content-length"];
  return declared === undefined || Number(declared) <= RELAY_COMPRESS_MAX_BYTES;
}

class RelaySocketBackpressureError extends Data.TaggedError("RelaySocketBackpressureError")<{
  readonly queuedBytes: number;
}> {}

function relayFrameByteLength(data: string | Uint8Array): number {
  return typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
}

/**
 * Carries frames both ways, in order, until either side closes. Incoming
 * frames are queued synchronously: socket handlers run in their own fibers, so
 * writing from inside them could reorder a burst. Both frame count and total
 * queued bytes are bounded per direction so a stalled peer cannot force
 * unbounded heap growth on the relay host.
 */
export const pipeSockets = (
  left: Socket.Socket,
  right: Socket.Socket,
  options?: {
    readonly queueCapacity?: number;
    readonly maxQueuedBytes?: number;
    readonly maxMessageBytes?: number;
    readonly onLeftMessage?: (data: string | Uint8Array) => void;
    readonly onRightMessage?: (data: string | Uint8Array) => void;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const capacity = options?.queueCapacity ?? RELAY_SOCKET_QUEUE_CAPACITY;
      const maxQueuedBytes = options?.maxQueuedBytes ?? RELAY_SOCKET_MAX_QUEUED_BYTES;
      const maxMessageBytes = options?.maxMessageBytes ?? maxQueuedBytes;
      const writeLeft = yield* left.writer;
      const writeRight = yield* right.writer;
      const makeBoundedPipe = <E>(
        write: (chunk: string | Uint8Array) => Effect.Effect<void, E>,
        onMessage?: (data: string | Uint8Array) => void,
      ) =>
        Effect.gen(function* () {
          const queue = yield* Queue.bounded<{
            readonly data: string | Uint8Array;
            readonly bytes: number;
          }>(capacity);
          let queuedFrames = 0;
          let queuedBytes = 0;
          const drain = Queue.take(queue).pipe(
            Effect.flatMap((entry) =>
              write(entry.data).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    queuedFrames = Math.max(0, queuedFrames - 1);
                    queuedBytes = Math.max(0, queuedBytes - entry.bytes);
                  }),
                ),
              ),
            ),
            Effect.forever,
            Effect.ensuring(Queue.shutdown(queue)),
          );
          const enqueue = (data: string | Uint8Array) =>
            Effect.suspend(() => {
              const bytes = relayFrameByteLength(data);
              if (
                bytes > maxMessageBytes ||
                queuedFrames >= capacity ||
                bytes > maxQueuedBytes ||
                queuedBytes + bytes > maxQueuedBytes
              ) {
                return Effect.fail(new RelaySocketBackpressureError({ queuedBytes }));
              }
              onMessage?.(data);
              queuedFrames += 1;
              queuedBytes += bytes;
              return Queue.offer(queue, { data, bytes }).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    queuedFrames = Math.max(0, queuedFrames - 1);
                    queuedBytes = Math.max(0, queuedBytes - bytes);
                  }),
                ),
                Effect.asVoid,
              );
            });
          return { enqueue, drain };
        });

      const toRight = yield* makeBoundedPipe(writeRight, options?.onLeftMessage);
      const toLeft = yield* makeBoundedPipe(writeLeft, options?.onRightMessage);
      yield* Effect.raceAll([
        Effect.exit(left.runRaw(toRight.enqueue)),
        Effect.exit(right.runRaw(toLeft.enqueue)),
        Effect.exit(toRight.drain),
        Effect.exit(toLeft.drain),
      ]).pipe(Effect.asVoid);
    }),
  );

/**
 * Sockets the relay pipes, with the one-time ticket each carries. The far
 * machine checks the ticket. The media channel carries a remote browser tab's
 * video; before it was piped, a relayed tab fell back to still pictures.
 */
const RELAYED_SOCKET_TICKETS: Readonly<Record<string, string>> = {
  "/ws": "wsTicket",
  [MEDIA_CHANNEL_PATH]: "ticket",
};

const relayWebSocket = Effect.fn("relay.websocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  environmentId: EnvironmentId,
  path: string,
  guardState: RelayGuardState,
) {
  const relays = yield* RelayedEnvironments;
  const canonicalPath = normalizeSecurityRoutePath(path);
  const ticketParam = canonicalPath === null ? undefined : RELAYED_SOCKET_TICKETS[canonicalPath];
  const ticket = ticketParam === undefined ? null : url.searchParams.get(ticketParam);
  if (canonicalPath === null || ticketParam === undefined || !ticket) {
    return HttpServerResponse.text("A websocket ticket is required.", { status: 401 });
  }
  if (request.headers.origin !== undefined || request.headers.cookie !== undefined) {
    const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const devUrl = Option.isSome(configOption) ? configOption.value.devUrl : undefined;
    const trustForwardedHeaders = isTrustedForwardedProxy(request);
    if (
      !isAllowedCookieBrowserOrigin({
        originHeader: request.headers.origin,
        secFetchSiteHeader: request.headers["sec-fetch-site"],
        requestUrl: url,
        forwardedHost: trustForwardedHeaders ? request.headers["x-forwarded-host"] : undefined,
        forwardedProto: trustForwardedHeaders ? request.headers["x-forwarded-proto"] : undefined,
        trustForwardedHeaders,
        devUrl,
      })
    ) {
      return HttpServerResponse.text("Cross-origin websocket rejected.", { status: 403 });
    }
  }
  // Subscribe to SessionStore changes BEFORE authenticating so a revocation
  // during the handshake or while the relayed pipe is open immediately closes
  // both WebSockets and evicts this session from active relay slots.
  const sessionsOption = yield* Effect.serviceOption(SessionStore.SessionStore);
  const sessionChanges = Option.isSome(sessionsOption)
    ? yield* sessionsOption.value.subscribeChanges
    : null;
  const callerSession = yield* authenticateRelayCaller(request).pipe(Effect.option);
  const clock = yield* Effect.clockWith((current) => Effect.succeed(current));
  const now = clock.currentTimeMillisUnsafe();
  let authorizedSessionId: AuthSessionId | null = null;
  if (Option.isSome(callerSession)) {
    // Check shared environment existence first for authenticated callers so
    // unshared environment IDs answer 404 before fail-closed ticket ownership.
    const shared = yield* relays.get(environmentId);
    if (Option.isNone(shared)) {
      return HttpServerResponse.text("This machine is not shared here anymore.", { status: 404 });
    }
    const ownsTicket =
      canonicalPath === "/ws"
        ? guardState.verifyWsTicketForSession(
            environmentId,
            ticket,
            callerSession.value.sessionId,
            now,
          )
        : guardState.verifyMediaTicketForSession(
            environmentId,
            ticket,
            callerSession.value.sessionId,
            now,
          );
    if (!ownsTicket) {
      return HttpServerResponse.text("Relay websocket authorization required.", { status: 401 });
    }
    authorizedSessionId = callerSession.value.sessionId;
  } else if (canonicalPath === "/ws") {
    authorizedSessionId = guardState.consumeIssuedWsTicket(environmentId, ticket, now);
  } else {
    authorizedSessionId = guardState.consumeIssuedMediaTicket(environmentId, ticket, now);
  }
  if (authorizedSessionId === null) {
    return HttpServerResponse.text("Relay websocket authorization required.", { status: 401 });
  }
  // When authorized via a relay ticket without a fresh bearer or cookie check
  // on this upgrade, verify the owning host session is still active.
  if (Option.isNone(callerSession) && Option.isSome(sessionsOption)) {
    const activeSessions = yield* sessionsOption.value
      .listActive()
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly sessionId: AuthSessionId }>));
    if (!activeSessions.some((entry) => entry.sessionId === authorizedSessionId)) {
      guardState.revokeSession(authorizedSessionId);
      return HttpServerResponse.text("Relay websocket authorization required.", { status: 401 });
    }
  }
  const source = yield* relays.get(environmentId);
  if (Option.isNone(source)) {
    return HttpServerResponse.text("This machine is not shared here anymore.", { status: 404 });
  }
  const upstream = yield* Socket.makeWebSocket(
    relayUpstreamUrl(source.value.httpBaseUrl, canonicalPath, url.search, "ws"),
    { openTimeout: "10 seconds" },
  );
  const client = yield* request.upgrade;
  const mediaTicketObserver =
    canonicalPath === "/ws"
      ? createRelayMediaTicketObserver({
          environmentId,
          sessionId: authorizedSessionId,
          guardState,
          now: () => clock.currentTimeMillisUnsafe(),
        })
      : undefined;
  const pipe = pipeSockets(client, upstream, {
    maxMessageBytes:
      canonicalPath === MEDIA_CHANNEL_PATH
        ? MEDIA_RELAY_MAX_INBOUND_FRAME_BYTES
        : RELAY_SOCKET_MAX_QUEUED_BYTES,
    ...(mediaTicketObserver === undefined
      ? {}
      : {
          onLeftMessage: mediaTicketObserver.onClientMessage,
          onRightMessage: mediaTicketObserver.onUpstreamMessage,
        }),
  });
  const withShareLifetime = <A, E, R>(
    operation: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    if (relays.list === undefined) return operation;
    return withRelayShareLifetime(environmentId, relays.list, operation);
  };
  const guardedPipe =
    sessionChanges !== null
      ? withSessionLifetime(authorizedSessionId, sessionChanges, withShareLifetime(pipe))
      : withShareLifetime(pipe);
  yield* guardedPipe;
  return HttpServerResponse.empty();
});

/**
 * Tears down an active relayed WebSocket pipe as soon as `environmentId` is
 * unshared (either removed from published sources or `shareConnectedComputers`
 * is toggled off).
 */
export const withRelayShareLifetime = <A, E, R>(
  environmentId: EnvironmentId,
  shareList: Stream.Stream<{
    readonly environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>;
  }>,
  operation: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.raceFirst(
    operation,
    shareList.pipe(
      Stream.filter(
        (list) => !list.environments.some((entry) => entry.environmentId === environmentId),
      ),
      Stream.runHead,
      Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: () => Effect.interrupt })),
    ),
  );

export function makeRelayRouteLayer(guardState: RelayGuardState = createRelayGuardState()) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const sessionsOption = yield* Effect.serviceOption(SessionStore.SessionStore);
      if (Option.isSome(sessionsOption)) {
        yield* Effect.forkScoped(
          sessionsOption.value.streamChanges.pipe(
            Stream.runForEach((change) =>
              change.type === "clientRemoved"
                ? Effect.sync(() => guardState.revokeSession(change.sessionId))
                : Effect.void,
            ),
          ),
          { startImmediately: true },
        );
      }
      const relaysOption = yield* Effect.serviceOption(RelayedEnvironments);
      if (Option.isSome(relaysOption) && relaysOption.value.list !== undefined) {
        let previousSharedIds = new Set<string>();
        yield* Effect.forkScoped(
          relaysOption.value.list.pipe(
            Stream.runForEach((list) =>
              Effect.sync(() => {
                const currentSharedIds = new Set<string>(
                  list.environments.map((entry) => String(entry.environmentId)),
                );
                for (const id of previousSharedIds) {
                  if (!currentSharedIds.has(id)) {
                    guardState.revokeEnvironment(id);
                  }
                }
                previousSharedIds = currentSharedIds;
              }),
            ),
          ),
          { startImmediately: true },
        );
      }
      return HttpRouter.add(
        "*",
        `${RELAY_ROUTE_PREFIX}/*`,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers[RELAY_HOP_HEADER] !== undefined) {
            return HttpServerResponse.text("Relay hop limit exceeded.", { status: 508 });
          }
          const url = resolveTrustedRequestUrl(request);
          const parsed = url !== null ? parseRelayPath(url.pathname) : null;
          if (url === null || parsed === null) {
            return HttpServerResponse.text("Not Found", { status: 404 });
          }
          const environmentId = EnvironmentId.make(parsed.environmentId);
          const canonicalPath = normalizeSecurityRoutePath(parsed.path);
          if (
            canonicalPath !== null &&
            Object.hasOwn(RELAYED_SOCKET_TICKETS, canonicalPath) &&
            request.method === "GET" &&
            request.headers.upgrade?.toLowerCase() === "websocket"
          ) {
            return yield* relayWebSocket(request, url, environmentId, canonicalPath, guardState);
          }
          return yield* relayHttp(request, url, environmentId, parsed.path, guardState);
        }).pipe(
          Effect.provide(Socket.layerWebSocketConstructorGlobal),
          Effect.catchTags({
            EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
            EnvironmentInternalError: HttpServerRespondable.toResponse,
            EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
            HttpRequestSecurityError: HttpServerRespondable.toResponse,
          }),
          Effect.catch((cause) =>
            Effect.logWarning("Relayed request failed.", { cause }).pipe(
              Effect.as(
                HttpServerResponse.text("The other machine could not be reached.", { status: 502 }),
              ),
            ),
          ),
        ),
      );
    }),
  );
}

export const relayRouteLayer = Layer.unwrap(Effect.sync(() => makeRelayRouteLayer()));
