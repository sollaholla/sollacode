import {
  AuthSessionId,
  AuthStandardClientScopes,
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthEnvironmentScope,
  type ServerAuthSessionMethod,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import {
  ActiveSessionsListError,
  InvalidSessionExpirationClaimError,
  InvalidSessionTokenPayloadError,
  InvalidSessionTokenSignatureError,
  InvalidWebSocketTokenPayloadError,
  InvalidWebSocketTokenSignatureError,
  MalformedSessionTokenError,
  MalformedWebSocketTokenError,
  OtherSessionsRevocationError,
  SessionClaimsEncodingError,
  SessionCredentialError,
  SessionCredentialInternalError,
  SessionCredentialInvalidError,
  SessionCredentialIssueError,
  SessionCredentialVerificationError,
  SessionRevocationError,
  SessionTokenExpiredError,
  SessionTokenRevokedError,
  UnknownSessionTokenError,
  UnknownWebSocketSessionError,
  WebSocketSessionExpiredError,
  WebSocketSessionRevokedError,
  WebSocketTokenExpiredError,
  WebSocketTokenIssueError,
  WebSocketTokenVerificationError,
  isSessionCredentialInvalidError,
  type IssuedSession,
  type SessionCredentialChange,
  type VerifiedSession,
} from "./sessionStoreErrors.ts";
import {
  DEFAULT_WEBSOCKET_TOKEN_TTL,
  DESKTOP_BOOTSTRAP_CLIENT_LABEL,
  DESKTOP_BOOTSTRAP_SESSION_ID,
  DESKTOP_BOOTSTRAP_SUBJECT,
  DEVICE_RENEWAL_GRACE,
  SIGNING_SECRET_NAME,
  createDefaultClientMetadata,
  decodeSignedSessionToken,
  decodeSignedWebSocketToken,
  encodeSignedSessionToken,
  encodeSignedWebSocketToken,
  resolveSessionTtl,
  toAuthClientSession,
  toClientMetadata,
  type SessionClaims,
  type WebSocketClaims,
} from "./sessionTokenCodec.ts";
import { resolveSessionCookieName } from "./utils.ts";

export {
  ActiveSessionsListError,
  InvalidSessionExpirationClaimError,
  InvalidSessionTokenPayloadError,
  InvalidSessionTokenSignatureError,
  InvalidWebSocketTokenPayloadError,
  InvalidWebSocketTokenSignatureError,
  MalformedSessionTokenError,
  MalformedWebSocketTokenError,
  OtherSessionsRevocationError,
  SessionClaimsEncodingError,
  SessionCredentialError,
  SessionCredentialInternalError,
  SessionCredentialInvalidError,
  SessionCredentialIssueError,
  SessionCredentialVerificationError,
  SessionRevocationError,
  SessionTokenExpiredError,
  SessionTokenRevokedError,
  UnknownSessionTokenError,
  UnknownWebSocketSessionError,
  WebSocketSessionExpiredError,
  WebSocketSessionRevokedError,
  WebSocketTokenExpiredError,
  WebSocketTokenIssueError,
  WebSocketTokenVerificationError,
  isSessionCredentialInvalidError,
  resolveSessionTtl,
  type IssuedSession,
  type SessionCredentialChange,
  type VerifiedSession,
};

export class SessionStore extends Context.Service<
  SessionStore,
  {
    readonly cookieName: string;
    readonly issue: (input?: {
      readonly ttl?: Duration.Duration;
      readonly subject?: string;
      readonly method?: ServerAuthSessionMethod;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly client?: AuthClientMetadata;
      readonly proofKeyThumbprint?: string;
    }) => Effect.Effect<IssuedSession, SessionCredentialInternalError>;
    readonly issueDesktopBootstrapAccessToken: (input: {
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
      readonly client: AuthClientMetadata;
    }) => Effect.Effect<IssuedSession, SessionCredentialInternalError>;
    readonly verify: (token: string) => Effect.Effect<VerifiedSession, SessionCredentialError>;
    /**
     * Trade a lapsed device bearer credential for a fresh one. Atomically
     * rotates the superseded session after issuing its replacement, while
     * caching the replacement for a short idempotency window so a client whose
     * response dropped in transit can safely retry without minting extra rows.
     */
    readonly renew: (token: string) => Effect.Effect<IssuedSession, SessionCredentialError>;
    readonly issueWebSocketToken: (
      sessionId: AuthSessionId,
      input?: {
        readonly ttl?: Duration.Duration;
        readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      },
    ) => Effect.Effect<
      {
        readonly token: string;
        readonly expiresAt: DateTime.DateTime;
      },
      SessionCredentialInternalError
    >;
    readonly verifyWebSocketToken: (
      token: string,
    ) => Effect.Effect<VerifiedSession, SessionCredentialError>;
    readonly listActive: () => Effect.Effect<
      ReadonlyArray<AuthClientSession>,
      SessionCredentialInternalError
    >;
    readonly streamChanges: Stream.Stream<SessionCredentialChange>;
    /** Acquire before authenticating a socket to retain handshake-time revocations. */
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<SessionCredentialChange>,
      never,
      Scope.Scope
    >;
    readonly revoke: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<boolean, SessionCredentialInternalError>;
    readonly revokeAllExcept: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<number, SessionCredentialInternalError>;
    readonly markConnected: (sessionId: AuthSessionId) => Effect.Effect<void, never>;
    readonly markDisconnected: (sessionId: AuthSessionId) => Effect.Effect<void, never>;
  }
>()("t3/auth/SessionStore") {}

export const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32);
  const connectedSessionsRef = yield* Ref.make(new Map<string, number>());
  const changesPubSub = yield* PubSub.unbounded<SessionCredentialChange>();
  const renewSemaphore = yield* Semaphore.make(1);
  const RECENT_RENEWAL_IDEMPOTENCY_TTL_MS = Duration.toMillis(Duration.seconds(60));
  const MAX_RECENT_RENEWALS = 1_024;
  const recentRenewals = new Map<
    AuthSessionId,
    { readonly issued: IssuedSession; readonly expiresAtMs: number }
  >();
  const getRecentRenewal = (sessionId: AuthSessionId, nowMs: number): IssuedSession | null => {
    const entry = recentRenewals.get(sessionId);
    if (entry === undefined) return null;
    if (entry.expiresAtMs <= nowMs) {
      recentRenewals.delete(sessionId);
      return null;
    }
    return entry.issued;
  };
  const rememberRecentRenewal = (
    supersededSessionId: AuthSessionId,
    issued: IssuedSession,
    nowMs: number,
  ): void => {
    recentRenewals.delete(supersededSessionId);
    recentRenewals.set(supersededSessionId, {
      issued,
      expiresAtMs: nowMs + RECENT_RENEWAL_IDEMPOTENCY_TTL_MS,
    });
    if (recentRenewals.size <= MAX_RECENT_RENEWALS) return;
    for (const [key, entry] of recentRenewals) {
      if (entry.expiresAtMs <= nowMs) {
        recentRenewals.delete(key);
      }
    }
    for (const oldestKey of recentRenewals.keys()) {
      if (recentRenewals.size <= MAX_RECENT_RENEWALS) break;
      recentRenewals.delete(oldestKey);
    }
  };
  const cookieName = resolveSessionCookieName({
    mode: serverConfig.mode,
    port: serverConfig.port,
    host: serverConfig.host,
    instanceKey: serverConfig.stateDir,
    development: serverConfig.devUrl !== undefined,
  });

  const emitUpsert = (clientSession: AuthClientSession) =>
    PubSub.publish(changesPubSub, {
      type: "clientUpserted",
      clientSession,
    }).pipe(Effect.asVoid);

  const emitRemoved = (sessionId: AuthSessionId) =>
    PubSub.publish(changesPubSub, {
      type: "clientRemoved",
      sessionId,
    }).pipe(Effect.asVoid);

  const loadActiveSession = (sessionId: AuthSessionId) =>
    Effect.gen(function* () {
      const row = yield* authSessions.getById({ sessionId });
      if (Option.isNone(row) || row.value.revokedAt !== null) {
        return Option.none<AuthClientSession>();
      }

      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      return Option.some(
        toAuthClientSession({
          sessionId: row.value.sessionId,
          subject: row.value.subject,
          scopes: row.value.scopes,
          method: row.value.method,
          client: toClientMetadata(row.value.client),
          issuedAt: row.value.issuedAt,
          expiresAt: row.value.expiresAt,
          lastConnectedAt: row.value.lastConnectedAt,
          connected: connectedSessions.has(row.value.sessionId),
        }),
      );
    });

  const markConnected: SessionStore["Service"]["markConnected"] = (sessionId) =>
    Ref.modify(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const wasDisconnected = !next.has(sessionId);
      next.set(sessionId, (next.get(sessionId) ?? 0) + 1);
      return [wasDisconnected, next] as const;
    }).pipe(
      Effect.flatMap((wasDisconnected) =>
        wasDisconnected
          ? DateTime.now.pipe(
              Effect.flatMap((lastConnectedAt) =>
                authSessions.setLastConnectedAt({
                  sessionId,
                  lastConnectedAt,
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish connected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
      Effect.withSpan("SessionStore.markConnected"),
    );

  const markDisconnected: SessionStore["Service"]["markDisconnected"] = (sessionId) =>
    Ref.update(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const remaining = (next.get(sessionId) ?? 0) - 1;
      if (remaining > 0) {
        next.set(sessionId, remaining);
      } else {
        next.delete(sessionId);
      }
      return next;
    }).pipe(
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish disconnected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
      Effect.withSpan("SessionStore.markDisconnected"),
    );

  const issueSession = Effect.fn("SessionStore.issueSession")(function* (
    input:
      | {
          readonly kind: "random";
          readonly ttl?: Duration.Duration;
          readonly subject?: string;
          readonly method?: ServerAuthSessionMethod;
          readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
          readonly client?: AuthClientMetadata;
          readonly proofKeyThumbprint?: string;
        }
      | {
          readonly kind: "desktop-bootstrap";
          readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
          readonly client: AuthClientMetadata;
        },
  ) {
    const sessionId =
      input.kind === "desktop-bootstrap"
        ? DESKTOP_BOOTSTRAP_SESSION_ID
        : AuthSessionId.make(
            yield* crypto.randomUUIDv4.pipe(
              Effect.mapError((cause) => new SessionCredentialIssueError({ cause })),
            ),
          );
    const issuedAt = yield* DateTime.now;
    const expiresAt = DateTime.add(issuedAt, {
      milliseconds: Duration.toMillis(resolveSessionTtl(input)),
    });
    const claims: SessionClaims = {
      v: 1,
      kind: "session",
      sid: sessionId,
      sub:
        input.kind === "desktop-bootstrap"
          ? DESKTOP_BOOTSTRAP_SUBJECT
          : (input.subject ?? "browser"),
      scopes: input.scopes ?? AuthStandardClientScopes,
      method:
        input.kind === "desktop-bootstrap"
          ? "bearer-access-token"
          : (input.method ?? "browser-session-cookie"),
      ...(input.kind === "random" && input.proofKeyThumbprint
        ? { jkt: input.proofKeyThumbprint }
        : {}),
      iat: issuedAt.epochMilliseconds,
      exp: expiresAt.epochMilliseconds,
    };

    const token = yield* encodeSignedSessionToken(claims, signingSecret);
    const client = input.client ?? createDefaultClientMetadata();
    const persistedSession = {
      sessionId,
      subject: claims.sub,
      scopes: claims.scopes,
      method: claims.method,
      client: {
        label: client.label ?? null,
        ipAddress: client.ipAddress ?? null,
        userAgent: client.userAgent ?? null,
        deviceType: client.deviceType,
        os: client.os ?? null,
        browser: client.browser ?? null,
      },
      issuedAt,
      expiresAt,
    };
    yield* (
      input.kind === "desktop-bootstrap"
        ? authSessions.upsert(persistedSession)
        : authSessions.create(persistedSession)
    ).pipe(Effect.mapError((cause) => new SessionCredentialIssueError({ sessionId, cause })));

    if (input.kind === "desktop-bootstrap") {
      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      const activeSessions = yield* authSessions
        .listActive({ now: issuedAt })
        .pipe(Effect.mapError((cause) => new SessionCredentialIssueError({ sessionId, cause })));
      const disconnectedLegacySessionIds = activeSessions
        .filter(
          (session) =>
            session.sessionId !== sessionId &&
            session.subject === DESKTOP_BOOTSTRAP_SUBJECT &&
            session.method === "bearer-access-token" &&
            session.client.label === DESKTOP_BOOTSTRAP_CLIENT_LABEL &&
            session.client.deviceType === "desktop" &&
            !connectedSessions.has(session.sessionId),
        )
        .map((session) => session.sessionId);
      if (disconnectedLegacySessionIds.length > 0) {
        const revokedAt = issuedAt;
        const revokedSessionIds = yield* Effect.filter(
          disconnectedLegacySessionIds,
          (legacySessionId) =>
            authSessions
              .revoke({
                sessionId: legacySessionId,
                revokedAt,
              })
              .pipe(
                Effect.mapError((cause) => new SessionCredentialIssueError({ sessionId, cause })),
              ),
        );
        yield* Effect.forEach(revokedSessionIds, emitRemoved, {
          concurrency: "unbounded",
          discard: true,
        });
      }
    }

    if (input.kind === "desktop-bootstrap") {
      const stableSession = yield* loadActiveSession(sessionId).pipe(
        Effect.mapError((cause) => new SessionCredentialIssueError({ sessionId, cause })),
      );
      if (Option.isSome(stableSession)) {
        yield* emitUpsert(stableSession.value);
      }
    } else {
      yield* emitUpsert(
        toAuthClientSession({
          sessionId,
          subject: claims.sub,
          scopes: claims.scopes,
          method: claims.method,
          client,
          issuedAt,
          expiresAt,
          lastConnectedAt: null,
          connected: false,
        }),
      );
    }

    return {
      sessionId,
      token,
      method: claims.method,
      client,
      expiresAt,
      scopes: claims.scopes,
      ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
    } satisfies IssuedSession;
  });

  const renew: SessionStore["Service"]["renew"] = Effect.fn("SessionStore.renew")(
    function* (token) {
      const { claims, expiresAt } = yield* decodeSignedSessionToken(token, signingSecret);
      if (claims.method !== "bearer-access-token" || claims.jkt !== undefined) {
        return yield* new InvalidSessionTokenPayloadError({
          cause: "Only bearer access tokens can be renewed.",
        });
      }
      const observedAt = yield* DateTime.now;
      const graceEndsAt = DateTime.add(expiresAt, {
        milliseconds: Duration.toMillis(DEVICE_RENEWAL_GRACE),
      });
      if (graceEndsAt.epochMilliseconds <= observedAt.epochMilliseconds) {
        return yield* new SessionTokenExpiredError({
          sessionId: claims.sid,
          expiresAt,
          observedAt,
        });
      }

      return yield* renewSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const row = yield* authSessions
            .getById({ sessionId: claims.sid })
            .pipe(
              Effect.mapError(
                (cause) => new SessionCredentialVerificationError({ sessionId: claims.sid, cause }),
              ),
            );
          if (Option.isNone(row)) {
            return yield* new UnknownSessionTokenError({ sessionId: claims.sid });
          }
          if (row.value.method !== "bearer-access-token") {
            return yield* new InvalidSessionTokenPayloadError({
              cause: "Only bearer access tokens can be renewed.",
            });
          }

          // If a recent renewal rotated this credential and its response was
          // lost in transit, return the same replacement idempotently while the
          // replacement itself remains active (never undoing a revocation).
          if (row.value.revokedAt !== null) {
            const cached = getRecentRenewal(claims.sid, observedAt.epochMilliseconds);
            if (cached !== null) {
              const replacementRow = yield* authSessions
                .getById({ sessionId: cached.sessionId })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new SessionCredentialVerificationError({
                        sessionId: cached.sessionId,
                        cause,
                      }),
                  ),
                );
              if (Option.isSome(replacementRow) && replacementRow.value.revokedAt === null) {
                return cached;
              }
              recentRenewals.delete(claims.sid);
            }
            return yield* new SessionTokenRevokedError({
              sessionId: claims.sid,
              revokedAt: row.value.revokedAt,
            });
          }

          // Issue the replacement BEFORE revoking the superseded session so a
          // failed DB write never leaves the client stranded with a revoked token.
          const issued = yield* issueSession({
            kind: "random",
            subject: claims.sub,
            method: "bearer-access-token",
            // A signed token proves identity; its grants can predate a migration
            // or a restriction. Renewal must retain the same authoritative grants
            // that verification and WebSocket tickets use.
            scopes: row.value.scopes,
            client: toClientMetadata(row.value.client),
          });

          const revoked = yield* revoke(claims.sid).pipe(
            Effect.tapError(() => revoke(issued.sessionId).pipe(Effect.ignoreCause({ log: true }))),
          );
          if (!revoked) {
            // The superseded session was concurrently revoked before rotation
            // completed; roll back the unused replacement so no orphan row remains.
            yield* revoke(issued.sessionId).pipe(Effect.ignoreCause({ log: true }));
            return yield* new SessionTokenRevokedError({
              sessionId: claims.sid,
              revokedAt: observedAt,
            });
          }

          rememberRecentRenewal(claims.sid, issued, observedAt.epochMilliseconds);
          return issued;
        }),
      );
    },
  );

  const issue: SessionStore["Service"]["issue"] = (input) =>
    issueSession({
      kind: "random",
      ...input,
    });

  const issueDesktopBootstrapAccessToken: SessionStore["Service"]["issueDesktopBootstrapAccessToken"] =
    (input) =>
      issueSession({
        kind: "desktop-bootstrap",
        ...input,
      });

  const verify: SessionStore["Service"]["verify"] = Effect.fn("SessionStore.verify")(
    function* (token) {
      const { claims, expiresAt } = yield* decodeSignedSessionToken(token, signingSecret);

      const observedAt = yield* DateTime.now;
      if (claims.exp <= observedAt.epochMilliseconds) {
        return yield* new SessionTokenExpiredError({
          sessionId: claims.sid,
          expiresAt,
          observedAt,
        });
      }

      const row = yield* authSessions
        .getById({ sessionId: claims.sid })
        .pipe(
          Effect.mapError(
            (cause) => new SessionCredentialVerificationError({ sessionId: claims.sid, cause }),
          ),
        );
      if (Option.isNone(row)) {
        return yield* new UnknownSessionTokenError({ sessionId: claims.sid });
      }
      if (row.value.revokedAt !== null) {
        return yield* new SessionTokenRevokedError({
          sessionId: claims.sid,
          revokedAt: row.value.revokedAt,
        });
      }

      return {
        sessionId: claims.sid,
        token,
        method: claims.method,
        client: toClientMetadata(row.value.client),
        expiresAt,
        subject: claims.sub,
        // The persisted session is the authorization source of truth. Signed
        // cookies prove the session identity, but their embedded scope list can
        // become stale when a compatibility migration grants a new standard
        // capability. WebSocket tickets already resolve scopes from this row;
        // direct same-origin cookie upgrades must behave the same way so an
        // existing paired browser does not need to be paired again.
        scopes: row.value.scopes,
        ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
      } satisfies VerifiedSession;
    },
  );

  const issueWebSocketToken: SessionStore["Service"]["issueWebSocketToken"] = Effect.fn(
    "SessionStore.issueWebSocketToken",
  )(function* (sessionId, input) {
    const issuedAt = yield* DateTime.now;
    const expiresAt = DateTime.add(issuedAt, {
      milliseconds: Duration.toMillis(input?.ttl ?? DEFAULT_WEBSOCKET_TOKEN_TTL),
    });
    const claims: WebSocketClaims = {
      v: 1,
      kind: "websocket",
      sid: sessionId,
      iat: issuedAt.epochMilliseconds,
      exp: expiresAt.epochMilliseconds,
      ...(input?.scopes !== undefined ? { scopes: input.scopes } : {}),
    };
    const token = yield* encodeSignedWebSocketToken(claims, signingSecret);
    return {
      token,
      expiresAt,
    };
  });

  const verifyWebSocketToken: SessionStore["Service"]["verifyWebSocketToken"] = Effect.fn(
    "SessionStore.verifyWebSocketToken",
  )(function* (token) {
    const { claims, expiresAt } = yield* decodeSignedWebSocketToken(token, signingSecret);

    const observedAt = yield* DateTime.now;
    if (claims.exp <= observedAt.epochMilliseconds) {
      return yield* new WebSocketTokenExpiredError({
        sessionId: claims.sid,
        expiresAt,
        observedAt,
      });
    }

    const row = yield* authSessions
      .getById({ sessionId: claims.sid })
      .pipe(
        Effect.mapError(
          (cause) => new WebSocketTokenVerificationError({ sessionId: claims.sid, cause }),
        ),
      );
    if (Option.isNone(row)) {
      return yield* new UnknownWebSocketSessionError({ sessionId: claims.sid });
    }
    if (row.value.expiresAt.epochMilliseconds <= observedAt.epochMilliseconds) {
      return yield* new WebSocketSessionExpiredError({
        sessionId: claims.sid,
        expiresAt: row.value.expiresAt,
        observedAt,
      });
    }
    if (row.value.revokedAt !== null) {
      return yield* new WebSocketSessionRevokedError({
        sessionId: claims.sid,
        revokedAt: row.value.revokedAt,
      });
    }

    const effectiveScopes =
      claims.scopes === undefined
        ? row.value.scopes
        : row.value.scopes.filter((scope) => claims.scopes!.includes(scope));

    return {
      sessionId: row.value.sessionId,
      token,
      method: row.value.method,
      client: toClientMetadata(row.value.client),
      expiresAt: row.value.expiresAt,
      subject: row.value.subject,
      scopes: effectiveScopes,
    } satisfies VerifiedSession;
  });

  const listActive: SessionStore["Service"]["listActive"] = Effect.fn("SessionStore.listActive")(
    function* () {
      const now = yield* DateTime.now;
      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      const rows = yield* authSessions.listActive({ now });

      return rows.map((row) =>
        toAuthClientSession({
          sessionId: row.sessionId,
          subject: row.subject,
          scopes: row.scopes,
          method: row.method,
          client: toClientMetadata(row.client),
          issuedAt: row.issuedAt,
          expiresAt: row.expiresAt,
          lastConnectedAt: row.lastConnectedAt,
          connected: connectedSessions.has(row.sessionId),
        }),
      );
    },
    Effect.mapError((cause) => new ActiveSessionsListError({ cause })),
  );

  const revoke: SessionStore["Service"]["revoke"] = Effect.fn("SessionStore.revoke")(
    function* (sessionId) {
      const revokedAt = yield* DateTime.now;
      const revoked = yield* authSessions
        .revoke({
          sessionId,
          revokedAt,
        })
        .pipe(Effect.mapError((cause) => new SessionRevocationError({ sessionId, cause })));
      if (revoked) {
        yield* Ref.update(connectedSessionsRef, (current) => {
          const next = new Map(current);
          next.delete(sessionId);
          return next;
        });
        yield* emitRemoved(sessionId);
      }
      return revoked;
    },
  );

  const revokeAllExcept: SessionStore["Service"]["revokeAllExcept"] = Effect.fn(
    "SessionStore.revokeAllExcept",
  )(function* (sessionId) {
    const revokedAt = yield* DateTime.now;
    const revokedSessionIds = yield* authSessions
      .revokeAllExcept({
        currentSessionId: sessionId,
        revokedAt,
      })
      .pipe(
        Effect.mapError(
          (cause) => new OtherSessionsRevocationError({ currentSessionId: sessionId, cause }),
        ),
      );
    if (revokedSessionIds.length > 0) {
      yield* Ref.update(connectedSessionsRef, (current) => {
        const next = new Map(current);
        for (const revokedSessionId of revokedSessionIds) {
          next.delete(revokedSessionId);
        }
        return next;
      });
      yield* Effect.forEach(
        revokedSessionIds,
        (revokedSessionId) => emitRemoved(revokedSessionId),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    }
    return revokedSessionIds.length;
  });

  return SessionStore.of({
    cookieName,
    issue,
    issueDesktopBootstrapAccessToken,
    verify,
    renew,
    issueWebSocketToken,
    verifyWebSocketToken,
    listActive,
    subscribeChanges: PubSub.subscribe(changesPubSub),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    revoke,
    revokeAllExcept,
    markConnected,
    markDisconnected,
  });
});

export const layer = Layer.effect(SessionStore, make).pipe(Layer.provideMerge(AuthSessions.layer));
