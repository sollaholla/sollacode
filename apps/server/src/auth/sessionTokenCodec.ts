import {
  AuthEnvironmentScopes,
  AuthSessionId,
  type AuthClientMetadata,
  type AuthClientSession,
  type ServerAuthSessionMethod,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  InvalidSessionExpirationClaimError,
  InvalidSessionTokenPayloadError,
  InvalidSessionTokenSignatureError,
  InvalidWebSocketTokenPayloadError,
  InvalidWebSocketTokenSignatureError,
  MalformedSessionTokenError,
  MalformedWebSocketTokenError,
  SessionClaimsEncodingError,
  SessionCredentialIssueError,
  WebSocketTokenIssueError,
} from "./sessionStoreErrors.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  signPayload,
  timingSafeEqualBase64Url,
} from "./utils.ts";

export const SIGNING_SECRET_NAME = "server-signing-key";
export const DEFAULT_SESSION_TTL = Duration.days(30);
/**
 * A device the user deliberately paired is a trusted device, and its credential
 * is revocable from the sessions list at any time. Expiring it on a timer only
 * ever produced one outcome: a machine that had been working for weeks stopped
 * connecting, with nothing but "the environment credential is invalid" to
 * explain it and no way back except pairing again. Revocation is the control
 * here; the clock is not.
 */
export const DEVICE_SESSION_TTL = Duration.days(365);
/**
 * How long after a device credential lapses the user can still take it back
 * with one confirmation. Past its expiry the credential authorises nothing —
 * it only identifies which session the user is offering to renew, and the
 * session row still has to exist and be unrevoked. Revoking a device therefore
 * remains final; forgetting about one for a while does not.
 */
export const DEVICE_RENEWAL_GRACE = Duration.days(180);
export const DEFAULT_WEBSOCKET_TOKEN_TTL = Duration.minutes(5);
export const DESKTOP_BOOTSTRAP_SESSION_ID = AuthSessionId.make("desktop-bootstrap-access-token");
export const DESKTOP_BOOTSTRAP_SUBJECT = "desktop-bootstrap";
export const DESKTOP_BOOTSTRAP_CLIENT_LABEL = "Solla Code Desktop";

export type IssueSessionTtlInput =
  | {
      readonly kind: "random";
      readonly ttl?: Duration.Duration;
      readonly method?: ServerAuthSessionMethod;
    }
  | { readonly kind: "desktop-bootstrap" };

export const resolveSessionTtl = (input: IssueSessionTtlInput): Duration.Duration => {
  if (input.kind !== "random") return DEFAULT_SESSION_TTL;
  if (input.ttl) return input.ttl;
  // Only a paired device gets the long credential. Browser cookie sessions and
  // DPoP access tokens keep their short lives — the first is a browser the user
  // can sign in to again in one click, and the second is refreshed by its own
  // grant every hour.
  return input.method === "bearer-access-token" ? DEVICE_SESSION_TTL : DEFAULT_SESSION_TTL;
};

export const SessionClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: AuthSessionId,
  sub: Schema.String,
  scopes: AuthEnvironmentScopes,
  method: Schema.Literals(["browser-session-cookie", "bearer-access-token", "dpop-access-token"]),
  jkt: Schema.optionalKey(Schema.String),
  iat: Schema.Number,
  exp: Schema.Number,
});
export type SessionClaims = typeof SessionClaims.Type;

export const WebSocketClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("websocket"),
  sid: AuthSessionId,
  iat: Schema.Number,
  exp: Schema.Number,
  scopes: Schema.optional(AuthEnvironmentScopes),
});
export type WebSocketClaims = typeof WebSocketClaims.Type;

const encodeSessionClaims = Schema.encodeEffect(Schema.fromJsonString(SessionClaims));
const decodeSessionClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(SessionClaims));
const encodeWsClaims = Schema.encodeEffect(Schema.fromJsonString(WebSocketClaims));
const decodeWebSocketClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(WebSocketClaims));

export function createDefaultClientMetadata(): AuthClientMetadata {
  return {
    deviceType: "unknown",
  };
}

export function toClientMetadata(record: {
  readonly label: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly deviceType: AuthClientMetadata["deviceType"];
  readonly os: string | null;
  readonly browser: string | null;
}): AuthClientMetadata {
  return {
    ...(record.label ? { label: record.label } : {}),
    ...(record.ipAddress ? { ipAddress: record.ipAddress } : {}),
    ...(record.userAgent ? { userAgent: record.userAgent } : {}),
    deviceType: record.deviceType,
    ...(record.os ? { os: record.os } : {}),
    ...(record.browser ? { browser: record.browser } : {}),
  };
}

export function toAuthClientSession(input: Omit<AuthClientSession, "current">): AuthClientSession {
  return {
    ...input,
    current: false,
  };
}

export const encodeSignedSessionToken = (claims: SessionClaims, signingSecret: Uint8Array) =>
  encodeSessionClaims(claims).pipe(
    Effect.map(base64UrlEncode),
    Effect.map(
      (encodedPayload) => `${encodedPayload}.${signPayload(encodedPayload, signingSecret)}`,
    ),
    Effect.mapError(
      (cause) =>
        new SessionCredentialIssueError({
          sessionId: claims.sid,
          cause: new SessionClaimsEncodingError({
            sessionId: claims.sid,
            operation: "encode_session_claims",
            cause,
          }),
        }),
    ),
  );

// Signature, payload and expiry claim, with no judgement about whether the
// expiry has passed — renewal needs everything this establishes about a
// credential precisely when it is too old to authorise anything.
export const decodeSignedSessionToken = Effect.fn("SessionStore.decodeSessionToken")(function* (
  token: string,
  signingSecret: Uint8Array,
) {
  const [encodedPayload, signature] = token.split(".");
  if (!encodedPayload || !signature) {
    return yield* new MalformedSessionTokenError({});
  }

  const expectedSignature = signPayload(encodedPayload, signingSecret);
  if (!timingSafeEqualBase64Url(signature, expectedSignature)) {
    return yield* new InvalidSessionTokenSignatureError({});
  }

  const claims = yield* decodeSessionClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
    Effect.mapError((cause) => new InvalidSessionTokenPayloadError({ cause })),
  );

  const expiresAt = DateTime.make(claims.exp);
  if (Option.isNone(expiresAt)) {
    return yield* new InvalidSessionExpirationClaimError({
      sessionId: claims.sid,
      expirationClaim: claims.exp,
    });
  }
  return { claims, expiresAt: expiresAt.value };
});

export const encodeSignedWebSocketToken = (claims: WebSocketClaims, signingSecret: Uint8Array) =>
  encodeWsClaims(claims).pipe(
    Effect.map(base64UrlEncode),
    Effect.map(
      (encodedPayload) => `${encodedPayload}.${signPayload(encodedPayload, signingSecret)}`,
    ),
    Effect.mapError(
      (cause) =>
        new WebSocketTokenIssueError({
          sessionId: claims.sid,
          cause: new SessionClaimsEncodingError({
            sessionId: claims.sid,
            operation: "encode_websocket_claims",
            cause,
          }),
        }),
    ),
  );

export const decodeSignedWebSocketToken = (token: string, signingSecret: Uint8Array) =>
  Effect.gen(function* () {
    const [encodedPayload, signature] = token.split(".");
    if (!encodedPayload || !signature) {
      return yield* new MalformedWebSocketTokenError({});
    }

    const expectedSignature = signPayload(encodedPayload, signingSecret);
    if (!timingSafeEqualBase64Url(signature, expectedSignature)) {
      return yield* new InvalidWebSocketTokenSignatureError({});
    }

    const claims = yield* decodeWebSocketClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
      Effect.mapError((cause) => new InvalidWebSocketTokenPayloadError({ cause })),
    );

    const expiresAt = DateTime.make(claims.exp);
    if (Option.isNone(expiresAt)) {
      return yield* new InvalidSessionExpirationClaimError({
        sessionId: claims.sid,
        expirationClaim: claims.exp,
      });
    }
    return { claims, expiresAt: expiresAt.value };
  });
