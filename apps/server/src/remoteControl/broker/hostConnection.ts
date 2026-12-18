import {
  RemoteControlInvalidTransitionError,
  RemoteControlRequestNotFoundError,
  RemoteControlSessionAccessDeniedError,
  RemoteControlSessionNotFoundError,
  type AuthSessionId,
  type RemoteControlHost,
  type RemoteControlHostStreamEvent,
  type RemoteControlSession,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type { SessionLifecycle } from "./lifecycle.ts";
import {
  REMOTE_CONTROL_HOST_QUEUE_CAPACITY,
  intersectCapabilities,
  isTerminalStatus,
  type RemoteControlBrokerRuntime,
  type RemoteControlBrokerService,
  type RemoteControlBrokerState,
  type RemoteControlCancelResult,
  type RemoteControlHostConnection,
  type RemoteControlHostResponseResult,
  type RemoteControlSessionRecord,
} from "./types.ts";

export function makeHostConnectionOperations(
  runtime: RemoteControlBrokerRuntime,
  lifecycle: SessionLifecycle,
) {
  const { crypto, state } = runtime;
  const { announceVideoDemand, expireStalePendingSessions, pruneTerminalSessions, publishSession } =
    lifecycle;

  const disconnectHost = Effect.fn("RemoteControlBroker.disconnectHost")(function* (
    connection: RemoteControlHostConnection,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const changed = yield* SynchronizedRef.modify(
      state,
      (current): readonly [ReadonlyArray<RemoteControlSessionRecord>, RemoteControlBrokerState] => {
        if (
          current.host?.connectionId !== connection.connectionId ||
          current.host.queue !== connection.queue
        ) {
          return [[], current];
        }
        const sessions = new Map(current.sessions);
        const updates: RemoteControlSessionRecord[] = [];
        for (const [sessionId, record] of sessions) {
          if (
            record.hostConnectionId !== connection.connectionId ||
            isTerminalStatus(record.session.status)
          ) {
            continue;
          }
          const updated: RemoteControlSessionRecord = {
            ...record,
            videoInitChunk: null,
            session: {
              ...record.session,
              status: record.session.status === "approved" ? "ended" : "failed",
              updatedAt: now,
              ...(record.session.status === "approved"
                ? {}
                : { failureReason: "The remote-control host disconnected." }),
            },
          };
          sessions.set(sessionId, updated);
          updates.push(updated);
        }
        return [updates, { host: null, sessions }];
      },
    );
    yield* Effect.forEach(changed, publishSession, { discard: true });
    yield* Queue.shutdown(connection.queue);
    yield* expireStalePendingSessions();
    yield* pruneTerminalSessions();
  });

  const acquireHost = Effect.fn("RemoteControlBroker.acquireHost")(function* (
    host: RemoteControlHost,
    hostSessionId: AuthSessionId,
  ) {
    const queue = yield* Queue.bounded<RemoteControlHostStreamEvent>(
      REMOTE_CONTROL_HOST_QUEUE_CAPACITY,
    );
    const deliveryLock = yield* Semaphore.make(1);
    const connectionId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
    const connection: RemoteControlHostConnection = {
      host,
      sessionId: hostSessionId,
      connectionId,
      queue,
      deliveryLock,
    };
    yield* Queue.offer(queue, { type: "connected", connectionId });
    const replacementTime = DateTime.formatIso(yield* DateTime.now);
    const registration = yield* SynchronizedRef.modify(state, (current) => {
      const previous = current.host;
      const sessions = new Map(current.sessions);
      const updates: RemoteControlSessionRecord[] = [];
      if (previous) {
        for (const [sessionId, record] of sessions) {
          if (
            record.hostConnectionId !== previous.connectionId ||
            isTerminalStatus(record.session.status)
          ) {
            continue;
          }
          const updated: RemoteControlSessionRecord = {
            ...record,
            videoInitChunk: null,
            session: {
              ...record.session,
              status: record.session.status === "approved" ? "ended" : "failed",
              updatedAt: replacementTime,
              ...(record.session.status === "approved"
                ? {}
                : { failureReason: "The remote-control host was replaced." }),
            },
          };
          sessions.set(sessionId, updated);
          updates.push(updated);
        }
      }
      return [
        { previous, updates },
        { host: connection, sessions },
      ] as const;
    });
    yield* Effect.forEach(registration.updates, publishSession, { discard: true });
    if (registration.previous) {
      yield* Queue.shutdown(registration.previous.queue);
    }
    yield* expireStalePendingSessions();
    yield* pruneTerminalSessions();
    return connection;
  });

  const connectHost: RemoteControlBrokerService["connectHost"] = Effect.fn(
    "RemoteControlBroker.connectHost",
  )((host, hostSessionId) =>
    Effect.succeed(
      Stream.unwrap(
        Effect.acquireRelease(acquireHost(host, hostSessionId), disconnectHost).pipe(
          Effect.map((connection) => Stream.fromQueue(connection.queue)),
        ),
      ),
    ),
  );

  const respondToRequest: RemoteControlBrokerService["respondToRequest"] = Effect.fn(
    "RemoteControlBroker.respondToRequest",
  )(function* (input, hostSessionId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const result = yield* SynchronizedRef.modify(
      state,
      (current): readonly [RemoteControlHostResponseResult, RemoteControlBrokerState] => {
        const host = current.host;
        const record = [...current.sessions.values()].find(
          (candidate) => candidate.requestId === input.requestId,
        );
        if (!record) return [{ _tag: "NotFound" }, current];
        if (
          !host ||
          host.sessionId !== hostSessionId ||
          host.host.clientId !== input.clientId ||
          host.connectionId !== input.connectionId ||
          record.hostConnectionId !== input.connectionId
        ) {
          return [{ _tag: "Denied", sessionId: record.session.sessionId }, current];
        }
        if (record.session.status !== "waiting-for-host-approval") {
          return [{ _tag: "Invalid", session: record.session }, current];
        }
        const grantedCapabilities =
          input.decision === "approve"
            ? intersectCapabilities(
                record.session.requestedCapabilities,
                host.host.capabilities,
                input.grantedCapabilities,
              )
            : [];
        const updatedSession: RemoteControlSession = {
          ...record.session,
          status: input.decision === "approve" ? "approved" : "declined",
          grantedCapabilities,
          updatedAt: now,
        };
        const updatedRecord = {
          ...record,
          session: updatedSession,
          ...(input.decision === "decline" ? { videoInitChunk: null } : {}),
        };
        const sessions = new Map(current.sessions);
        sessions.set(updatedSession.sessionId, updatedRecord);
        return [
          { _tag: "Updated", record: updatedRecord },
          { ...current, sessions },
        ];
      },
    );
    switch (result._tag) {
      case "NotFound":
        return yield* new RemoteControlRequestNotFoundError({
          requestId: input.requestId,
        });
      case "Denied":
        return yield* new RemoteControlSessionAccessDeniedError({
          sessionId: result.sessionId,
        });
      case "Invalid":
        return yield* new RemoteControlInvalidTransitionError({
          sessionId: result.session.sessionId,
          status: result.session.status,
        });
      case "Updated":
        yield* publishSession(result.record);
        if (isTerminalStatus(result.record.session.status)) {
          yield* expireStalePendingSessions();
          yield* pruneTerminalSessions();
        } else {
          // A watcher usually attaches while the request is still pending, so
          // approval is the first moment the host can act on its demand.
          yield* announceVideoDemand(result.record);
        }
        return result.record.session;
    }
  });

  const endByHostUnlocked: RemoteControlBrokerService["endByHost"] = Effect.fn(
    "RemoteControlBroker.endByHostUnlocked",
  )(function* (input, hostSessionId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const result = yield* SynchronizedRef.modify(
      state,
      (current): readonly [RemoteControlCancelResult, RemoteControlBrokerState] => {
        const host = current.host;
        const record = current.sessions.get(input.sessionId);
        if (!record) return [{ _tag: "NotFound" }, current];
        if (
          !host ||
          host.sessionId !== hostSessionId ||
          host.host.clientId !== input.clientId ||
          host.connectionId !== input.connectionId ||
          record.hostConnectionId !== input.connectionId
        ) {
          return [{ _tag: "Denied" }, current];
        }
        if (isTerminalStatus(record.session.status)) {
          return [{ _tag: "Invalid", session: record.session }, current];
        }
        const updatedRecord: RemoteControlSessionRecord = {
          ...record,
          videoInitChunk: null,
          session: {
            ...record.session,
            status: input.failureReason ? "failed" : "ended",
            updatedAt: now,
            ...(input.failureReason ? { failureReason: input.failureReason } : {}),
          },
        };
        const sessions = new Map(current.sessions);
        sessions.set(input.sessionId, updatedRecord);
        return [
          { _tag: "Updated", record: updatedRecord },
          { ...current, sessions },
        ];
      },
    );
    switch (result._tag) {
      case "NotFound":
        return yield* new RemoteControlSessionNotFoundError({
          sessionId: input.sessionId,
        });
      case "Denied":
        return yield* new RemoteControlSessionAccessDeniedError({
          sessionId: input.sessionId,
        });
      case "Invalid":
        return yield* new RemoteControlInvalidTransitionError({
          sessionId: input.sessionId,
          status: result.session.status,
        });
      case "Updated":
        yield* publishSession(result.record);
        yield* expireStalePendingSessions();
        yield* pruneTerminalSessions();
        return result.record.session;
    }
  });

  const endByHost: RemoteControlBrokerService["endByHost"] = (input, hostSessionId) =>
    Effect.gen(function* () {
      const record = (yield* SynchronizedRef.get(state)).sessions.get(input.sessionId);
      if (!record) {
        return yield* new RemoteControlSessionNotFoundError({ sessionId: input.sessionId });
      }
      return yield* record.deliveryLock.withPermit(endByHostUnlocked(input, hostSessionId));
    });

  return {
    connectHost,
    respondToRequest,
    endByHost,
  };
}
