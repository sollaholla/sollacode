import {
  RemoteControlCapabilityDeniedError,
  RemoteControlInvalidTransitionError,
  RemoteControlSessionAccessDeniedError,
  RemoteControlSessionNotFoundError,
  type AuthSessionId,
  type RemoteControlControllerStreamEvent,
  type RemoteControlSessionId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  REMOTE_CONTROL_MAX_RETAINED_TERMINAL_SESSIONS,
  REMOTE_CONTROL_PENDING_EXPIRY_MS,
  REMOTE_CONTROL_TERMINAL_RETENTION_MS,
  isTerminalStatus,
  remoteControlMediaTopic,
  type RemoteControlBrokerRuntime,
  type RemoteControlSessionRecord,
} from "./types.ts";

export function makeSessionLifecycle(runtime: RemoteControlBrokerRuntime) {
  const {
    mediaRelay,
    state,
    pointerLockBySession,
    hostStatusBySession,
    cursorShapeBySession,
    legacyWatchersBySession,
  } = runtime;

  const deleteFromMapRef = <V>(
    mapRef: Ref.Ref<Map<string, V>>,
    sessionIds: ReadonlyArray<string>,
  ) =>
    Ref.update(mapRef, (current) => {
      let next: Map<string, V> | null = null;
      for (const sessionId of sessionIds) {
        if (!current.has(sessionId)) continue;
        next ??= new Map(current);
        next.delete(sessionId);
      }
      return next ?? current;
    });

  const clearSessionEphemeralState = (sessionIds: ReadonlyArray<string>) =>
    sessionIds.length === 0
      ? Effect.void
      : Effect.all(
          [
            deleteFromMapRef(legacyWatchersBySession, sessionIds),
            deleteFromMapRef(pointerLockBySession, sessionIds),
            deleteFromMapRef(hostStatusBySession, sessionIds),
            deleteFromMapRef(cursorShapeBySession, sessionIds),
          ],
          { discard: true },
        );

  const announceVideoDemand = Effect.fn("RemoteControlBroker.announceVideoDemand")(function* (
    record: RemoteControlSessionRecord,
  ) {
    if (record.session.status !== "approved") return;
    const legacyWatchers =
      (yield* Ref.get(legacyWatchersBySession)).get(String(record.session.sessionId)) ?? 0;
    // Best-effort like the restart request: a full host queue is a host
    // that is already behind, and the next change re-announces the count.
    yield* Queue.offer(record.hostQueue, {
      type: "video-demand",
      connectionId: record.hostConnectionId,
      sessionId: record.session.sessionId,
      legacyWatchers,
    }).pipe(Effect.ignore);
  });

  const publishCursorShapeIfChanged = Effect.fn("RemoteControlBroker.publishCursorShape")(
    function* (record: RemoteControlSessionRecord, shape: string | undefined) {
      // Absence means the host predates the field, not "shape unknown now".
      if (shape === undefined) return;
      const sessionId = String(record.session.sessionId);
      const seen = yield* Ref.get(cursorShapeBySession);
      if (seen.get(sessionId) === shape) return;
      yield* Ref.update(cursorShapeBySession, (current) => {
        const next = new Map(current);
        next.set(sessionId, shape);
        return next;
      });
      yield* PubSub.publish(record.changes, { type: "cursor-changed", shape });
    },
  );

  const publishPointerLockIfChanged = Effect.fn("RemoteControlBroker.publishPointerLock")(
    function* (record: RemoteControlSessionRecord, locked: boolean | undefined) {
      // A host that never reports says nothing about lock state, as opposed to
      // reporting "unlocked"; treating absence as false would fight a host that
      // is simply older than this field.
      if (locked === undefined) return;
      const sessionId = String(record.session.sessionId);
      const seen = yield* Ref.get(pointerLockBySession);
      if (seen.get(sessionId) === locked) return;
      yield* Ref.update(pointerLockBySession, (current) => {
        const next = new Map(current);
        next.set(sessionId, locked);
        return next;
      });
      yield* PubSub.publish(record.changes, { type: "pointer-lock-changed", locked });
    },
  );

  const publishSession = Effect.fn("RemoteControlBroker.publishSession")(function* (
    record: RemoteControlSessionRecord,
  ) {
    const event: RemoteControlControllerStreamEvent = {
      type: "session-updated",
      session: record.session,
    };
    // Every ending passes through here, so this is the one place the media
    // topic is closed: its sockets drop and its unredeemed tickets die.
    if (isTerminalStatus(record.session.status)) {
      yield* mediaRelay.closeTopic(
        remoteControlMediaTopic(record.session.sessionId),
        "The remote-control session ended.",
      );
      yield* clearSessionEphemeralState([String(record.session.sessionId)]);
    }
    yield* PubSub.publish(record.changes, event);
  });

  /**
   * Cancel requests nobody answered, so a pending session always resolves.
   *
   * Cancelling rather than deleting on purpose: "cancelled" is terminal, so the
   * host UI receives a normal session-updated event and closes its dialog the
   * same way it would for any other ending, and the ordinary prune reclaims the
   * record afterwards. Deleting it outright would strand the dialog on a
   * session that no longer exists.
   */
  const expireStalePendingSessions = Effect.fn("RemoteControlBroker.expireStalePendingSessions")(
    function* () {
      const nowDateTime = yield* DateTime.now;
      const now = DateTime.toEpochMillis(nowDateTime);
      const nowIso = DateTime.formatIso(nowDateTime);
      const expired = yield* SynchronizedRef.modify(state, (current) => {
        const stale = [...current.sessions.values()].filter((record) => {
          // The waiting status is named for what the session is waiting ON, not
          // "pending" - filtering on the wrong literal made this a silent no-op.
          if (record.session.status !== "waiting-for-host-approval") return false;
          const updatedAt = Date.parse(record.session.updatedAt);
          return Number.isFinite(updatedAt) && now - updatedAt >= REMOTE_CONTROL_PENDING_EXPIRY_MS;
        });
        if (stale.length === 0) return [[] as RemoteControlSessionRecord[], current] as const;
        const sessions = new Map(current.sessions);
        const updated: RemoteControlSessionRecord[] = [];
        for (const record of stale) {
          const next = {
            ...record,
            session: { ...record.session, status: "cancelled" as const, updatedAt: nowIso },
          };
          sessions.set(next.session.sessionId, next);
          updated.push(next);
        }
        return [updated, { ...current, sessions }] as const;
      });
      for (const record of expired) {
        yield* Effect.logInfo("Remote control request expired without an answer.", {
          sessionId: record.session.sessionId,
        });
        // The HOST queue is what closes the approval dialog - `publishSession`
        // reaches the controller's stream, which is not where the stuck dialog
        // lives. Notifying only the controller would have left the owner exactly
        // as locked out as before.
        yield* Queue.offer(record.hostQueue, {
          type: "session-ended",
          connectionId: record.hostConnectionId,
          session: record.session,
        }).pipe(Effect.ignore);
        yield* publishSession(record);
      }
    },
  );

  const pruneTerminalSessions = Effect.fn("RemoteControlBroker.pruneTerminalSessions")(
    function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const removed = yield* SynchronizedRef.modify(state, (current) => {
        const terminal = [...current.sessions.values()]
          .filter((record) => isTerminalStatus(record.session.status))
          .toSorted((left, right) => left.session.updatedAt.localeCompare(right.session.updatedAt));
        const excess = Math.max(0, terminal.length - REMOTE_CONTROL_MAX_RETAINED_TERMINAL_SESSIONS);
        const expiredIds = new Set(
          terminal
            .filter((record, index) => {
              const updatedAt = Date.parse(record.session.updatedAt);
              return (
                index < excess ||
                (Number.isFinite(updatedAt) &&
                  now - updatedAt >= REMOTE_CONTROL_TERMINAL_RETENTION_MS)
              );
            })
            .map((record) => record.session.sessionId),
        );
        if (expiredIds.size === 0) return [[] as RemoteControlSessionRecord[], current] as const;
        const sessions = new Map(current.sessions);
        const removed: RemoteControlSessionRecord[] = [];
        for (const sessionId of expiredIds) {
          const record = sessions.get(sessionId);
          if (!record) continue;
          sessions.delete(sessionId);
          removed.push(record);
        }
        return [removed, { ...current, sessions }] as const;
      });
      yield* clearSessionEphemeralState(removed.map((record) => String(record.session.sessionId)));
      yield* Effect.forEach(
        removed,
        (record) =>
          Effect.all([
            PubSub.shutdown(record.changes),
            PubSub.shutdown(record.frames),
            PubSub.shutdown(record.videoChunks),
          ]),
        { discard: true },
      );
    },
  );

  /** Checks shared by every host-side call that names a session. */
  const authorizeHostSession = Effect.fn("RemoteControlBroker.authorizeHostSession")(function* (
    input: {
      readonly clientId: string;
      readonly connectionId: string;
      readonly sessionId: RemoteControlSessionId;
    },
    hostSessionId: AuthSessionId,
  ) {
    const current = yield* SynchronizedRef.get(state);
    const host = current.host;
    const record = current.sessions.get(input.sessionId);
    if (!record) {
      return yield* new RemoteControlSessionNotFoundError({ sessionId: input.sessionId });
    }
    if (
      !host ||
      host.sessionId !== hostSessionId ||
      host.host.clientId !== input.clientId ||
      host.connectionId !== input.connectionId ||
      record.hostConnectionId !== input.connectionId
    ) {
      return yield* new RemoteControlSessionAccessDeniedError({ sessionId: input.sessionId });
    }
    return record;
  });

  /** Media flows only for an approved session that was granted the screen. */
  const requireScreen = Effect.fn("RemoteControlBroker.requireScreen")(function* (
    record: RemoteControlSessionRecord,
  ) {
    if (record.session.status !== "approved") {
      return yield* new RemoteControlInvalidTransitionError({
        sessionId: record.session.sessionId,
        status: record.session.status,
      });
    }
    if (!record.session.grantedCapabilities.includes("screen")) {
      return yield* new RemoteControlCapabilityDeniedError({
        sessionId: record.session.sessionId,
        requiredCapability: "screen",
      });
    }
  });

  /**
   * Immediately terminates every non-terminal remote-control session owned by
   * a revoked controller auth session (or hosted by a revoked host session),
   * notifying the host queue and closing the `/ws/media` topic & pending tickets.
   */
  const revokeAuthSession = Effect.fn("RemoteControlBroker.revokeAuthSession")(function* (
    sessionId: AuthSessionId,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const ended = yield* SynchronizedRef.modify(state, (current) => {
      const revokedHostConnectionId =
        current.host?.sessionId === sessionId ? current.host.connectionId : null;
      const matches = [...current.sessions.values()].filter(
        (record) =>
          !isTerminalStatus(record.session.status) &&
          (record.controllerSessionId === sessionId ||
            (revokedHostConnectionId !== null &&
              record.hostConnectionId === revokedHostConnectionId)),
      );
      if (matches.length === 0) return [[] as RemoteControlSessionRecord[], current] as const;
      const sessions = new Map(current.sessions);
      const updated: RemoteControlSessionRecord[] = [];
      for (const record of matches) {
        const next: RemoteControlSessionRecord = {
          ...record,
          session: {
            ...record.session,
            status: "cancelled",
            updatedAt: nowIso,
          },
        };
        sessions.set(next.session.sessionId, next);
        updated.push(next);
      }
      return [updated, { ...current, sessions }] as const;
    });
    for (const record of ended) {
      yield* Queue.offer(record.hostQueue, {
        type: "session-ended",
        connectionId: record.hostConnectionId,
        session: record.session,
      }).pipe(Effect.ignore);
      yield* publishSession(record);
    }
  });

  return {
    announceVideoDemand,
    publishCursorShapeIfChanged,
    publishPointerLockIfChanged,
    publishSession,
    expireStalePendingSessions,
    pruneTerminalSessions,
    authorizeHostSession,
    requireScreen,
    revokeAuthSession,
  };
}

export type SessionLifecycle = ReturnType<typeof makeSessionLifecycle>;
