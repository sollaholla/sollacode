import type { AuthSessionId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SessionStore from "./SessionStore.ts";
import type { SessionCredentialChange } from "./SessionStore.ts";

/** Resolves once `sessionId` is revoked (`clientRemoved`), or stays pending forever. */
export const awaitSessionRevocation = (
  sessionId: AuthSessionId,
  changes: PubSub.Subscription<SessionCredentialChange>,
): Effect.Effect<void> =>
  Stream.fromSubscription(changes).pipe(
    Stream.filter((event) => event.type === "clientRemoved" && event.sessionId === sessionId),
    Stream.runHead,
    Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: () => Effect.void })),
  );

/**
 * A revoked socket must stop owning scoped streams, including preview video
 * watches and desktop hosts. Subscribe before authenticating so revocation
 * during the handshake is queued rather than missed.
 */
export const withSessionLifetime = <A, E, R>(
  sessionId: AuthSessionId,
  changes: PubSub.Subscription<SessionCredentialChange>,
  operation: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.raceFirst(
    operation,
    awaitSessionRevocation(sessionId, changes).pipe(Effect.andThen(Effect.interrupt)),
  );

export interface SessionRevocationHandle {
  /**
   * Transfers ownership of the pre-auth revocation subscription to `stream` so
   * the HTTP response stream terminates immediately if `sessionId` is revoked,
   * and closes the subscription scope when the stream finishes.
   */
  readonly attachToStream: <A, E, R>(
    sessionId: AuthSessionId,
    stream: Stream.Stream<A, E, R>,
  ) => Stream.Stream<A, E, R>;
}

const noopSessionRevocationHandle: SessionRevocationHandle = {
  attachToStream: (_sessionId, stream) => stream,
};

/**
 * Subscribes to `SessionStore` credential changes *before* executing `body`
 * (including authentication) so revocations during handshake or stream setup
 * are never missed. Closes the subscription scope immediately when `body`
 * fails or returns a non-streaming response, or transfers cleanup to the
 * returned stream when `attachToStream` is called.
 */
export const withSessionRevocationScope = <A, E, R>(
  sessions: SessionStore.SessionStore["Service"],
  body: (handle: SessionRevocationHandle) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const revocationScope = yield* Scope.make();
    const closeRevocationScope = Scope.close(revocationScope, Exit.void);
    let transferredToStream = false;
    return yield* Effect.gen(function* () {
      const changes = yield* Scope.provide(sessions.subscribeChanges, revocationScope);
      const attachToStream: SessionRevocationHandle["attachToStream"] = (sessionId, stream) => {
        transferredToStream = true;
        return stream.pipe(
          Stream.interruptWhen(awaitSessionRevocation(sessionId, changes)),
          Stream.ensuring(closeRevocationScope),
        );
      };
      return yield* body({ attachToStream });
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) || !transferredToStream ? closeRevocationScope : Effect.void,
      ),
    );
  });

/**
 * Variant of {@link withSessionRevocationScope} for routes whose unit test
 * fixtures may omit `SessionStore`. In production `SessionStore` is always
 * provided in context.
 */
export const withOptionalSessionRevocationScope = <A, E, R>(
  body: (handle: SessionRevocationHandle) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.serviceOption(SessionStore.SessionStore).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => body(noopSessionRevocationHandle),
        onSome: (sessions) => withSessionRevocationScope(sessions, body),
      }),
    ),
  );
