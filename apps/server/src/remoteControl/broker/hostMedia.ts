import {
  RemoteControlInvalidTransitionError,
  RemoteControlSessionAccessDeniedError,
  RemoteControlSessionNotFoundError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type { SessionLifecycle } from "./lifecycle.ts";
import {
  remoteControlMediaTopic,
  type RemoteControlBrokerRuntime,
  type RemoteControlBrokerService,
  type RemoteControlBrokerState,
  type RemoteControlFramePublishResult,
  type RemoteControlSessionRecord,
} from "./types.ts";

export function makeHostMediaOperations(
  runtime: RemoteControlBrokerRuntime,
  lifecycle: SessionLifecycle,
) {
  const { mediaRelay, state, hostStatusBySession } = runtime;
  const {
    authorizeHostSession,
    publishCursorShapeIfChanged,
    publishPointerLockIfChanged,
    requireScreen,
  } = lifecycle;

  const publishFrame: RemoteControlBrokerService["publishFrame"] = Effect.fn(
    "RemoteControlBroker.publishFrame",
  )(function* (input, hostSessionId) {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const result = yield* SynchronizedRef.modify(
      state,
      (current): readonly [RemoteControlFramePublishResult, RemoteControlBrokerState] => {
        const host = current.host;
        const record = current.sessions.get(input.frame.sessionId);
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
        if (
          record.session.status !== "approved" ||
          !record.session.grantedCapabilities.includes("screen")
        ) {
          return [{ _tag: "Invalid", session: record.session }, current];
        }
        // 40ms floor (~25fps): frames are independent JPEGs, so this only
        // sheds load when a host outruns its viewers. The old 65ms floor
        // capped the fallback path at ~15fps and made it feel like slideware.
        if (
          input.frame.sequence <= record.lastFrameSequence ||
          now - record.lastFramePublishedAt < 40
        ) {
          return [{ _tag: "Dropped" }, current];
        }
        const updatedRecord: RemoteControlSessionRecord = {
          ...record,
          lastFrameSequence: input.frame.sequence,
          lastFramePublishedAt: now,
        };
        const sessions = new Map(current.sessions);
        sessions.set(input.frame.sessionId, updatedRecord);
        return [
          { _tag: "Published", record: updatedRecord },
          { ...current, sessions },
        ];
      },
    );
    switch (result._tag) {
      case "NotFound":
        return yield* new RemoteControlSessionNotFoundError({
          sessionId: input.frame.sessionId,
        });
      case "Denied":
        return yield* new RemoteControlSessionAccessDeniedError({
          sessionId: input.frame.sessionId,
        });
      case "Invalid":
        return yield* new RemoteControlInvalidTransitionError({
          sessionId: input.frame.sessionId,
          status: result.session.status,
        });
      case "Dropped":
        return;
      case "Published":
        yield* PubSub.publish(result.record.frames, {
          type: "frame",
          frame: input.frame,
        });
        yield* publishPointerLockIfChanged(result.record, input.pointerLocked);
        yield* publishCursorShapeIfChanged(result.record, input.cursorShape);
        return;
    }
  });

  /**
   * Deliberately has no time-based drop, unlike `publishFrame`. JPEG frames are
   * independent, so discarding one only costs an update; video chunks are a
   * continuous container, so dropping one corrupts every chunk after it. Pacing
   * is the encoder's job here — the broker only enforces ordering.
   */
  const publishVideoChunk: RemoteControlBrokerService["publishVideoChunk"] = Effect.fn(
    "RemoteControlBroker.publishVideoChunk",
  )(function* (input, hostSessionId) {
    const initialRecord = (yield* SynchronizedRef.get(state)).sessions.get(input.chunk.sessionId);
    if (!initialRecord) {
      return yield* new RemoteControlSessionNotFoundError({ sessionId: input.chunk.sessionId });
    }

    return yield* initialRecord.deliveryLock.withPermit(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* SynchronizedRef.modify(
            state,
            (current): readonly [RemoteControlFramePublishResult, RemoteControlBrokerState] => {
              const host = current.host;
              const record = current.sessions.get(input.chunk.sessionId);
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
              if (
                record.session.status !== "approved" ||
                !record.session.grantedCapabilities.includes("screen")
              ) {
                return [{ _tag: "Invalid", session: record.session }, current];
              }
              if (input.chunk.sequence <= record.lastChunkSequence) {
                return [{ _tag: "Dropped" }, current];
              }
              return [{ _tag: "Published", record }, current];
            },
          );
          switch (result._tag) {
            case "NotFound":
              return yield* new RemoteControlSessionNotFoundError({
                sessionId: input.chunk.sessionId,
              });
            case "Denied":
              return yield* new RemoteControlSessionAccessDeniedError({
                sessionId: input.chunk.sessionId,
              });
            case "Invalid":
              return yield* new RemoteControlInvalidTransitionError({
                sessionId: input.chunk.sessionId,
                status: result.session.status,
              });
            case "Dropped":
              return;
            case "Published": {
              const published = yield* restore(
                PubSub.publish(result.record.videoChunks, {
                  type: "video-chunk",
                  chunk: input.chunk,
                }),
              );
              if (!published) {
                return yield* new RemoteControlSessionNotFoundError({
                  sessionId: input.chunk.sessionId,
                });
              }
              // Video is the default transport, so this is the path that
              // actually carries lock state in a normal session.
              yield* publishPointerLockIfChanged(result.record, input.pointerLocked);
              yield* publishCursorShapeIfChanged(result.record, input.cursorShape);
              yield* SynchronizedRef.update(state, (current) => {
                const record = current.sessions.get(input.chunk.sessionId);
                if (
                  !record ||
                  record.deliveryLock !== result.record.deliveryLock ||
                  record.session.status !== "approved"
                ) {
                  return current;
                }
                const updatedRecord: RemoteControlSessionRecord = {
                  ...record,
                  lastChunkSequence: input.chunk.sequence,
                  ...(input.chunk.isInit ? { videoInitChunk: input.chunk } : {}),
                };
                const sessions = new Map(current.sessions);
                sessions.set(input.chunk.sessionId, updatedRecord);
                return { ...current, sessions };
              });
            }
          }
        }),
      ),
    );
  });

  /**
   * Relays a transient host condition to the controller without touching the
   * session's status.
   *
   * The host reports edges, but it can restart mid-outage — so this de-dupes
   * again here rather than trusting the caller, and stays silent on a repeat.
   * Deliberately tolerant of a session it no longer recognises: a status report
   * racing session teardown is normal, and failing it would only turn a
   * best-effort notice into an error the host has to handle.
   */
  const reportHostStatus: RemoteControlBrokerService["reportHostStatus"] = Effect.fn(
    "RemoteControlBroker.reportHostStatus",
  )(function* (input, hostSessionId) {
    const current = yield* SynchronizedRef.get(state);
    const host = current.host;
    const record = current.sessions.get(input.sessionId);
    if (!record) return;
    if (
      !host ||
      host.sessionId !== hostSessionId ||
      host.host.clientId !== input.clientId ||
      host.connectionId !== input.connectionId ||
      record.hostConnectionId !== input.connectionId
    ) {
      return yield* new RemoteControlSessionAccessDeniedError({ sessionId: input.sessionId });
    }
    if (record.session.status !== "approved") return;

    const sessionId = String(input.sessionId);
    const signature = `${input.status.state}:${input.status.reason ?? ""}`;
    const seen = yield* Ref.get(hostStatusBySession);
    if (seen.get(sessionId) === signature) return;
    yield* Ref.update(hostStatusBySession, (existing) => {
      const next = new Map(existing);
      next.set(sessionId, signature);
      return next;
    });
    yield* PubSub.publish(record.changes, { type: "host-status", status: input.status });
  });

  // The host reports only after native injection completes. Broker enqueueing
  // deliberately cannot satisfy this receipt. The delivery lock also prevents
  // a very fast host from acknowledging before sendInput records the request.
  const acknowledgeInput: RemoteControlBrokerService["acknowledgeInput"] = Effect.fn(
    "RemoteControlBroker.acknowledgeInput",
  )(function* (input, hostSessionId) {
    const initial = (yield* SynchronizedRef.get(state)).sessions.get(input.sessionId);
    if (!initial) return;
    yield* initial.deliveryLock.withPermit(
      Effect.gen(function* () {
        const current = yield* SynchronizedRef.get(state);
        const host = current.host;
        const record = current.sessions.get(input.sessionId);
        if (!record) return;
        if (
          !host ||
          host.sessionId !== hostSessionId ||
          host.host.clientId !== input.clientId ||
          host.connectionId !== input.connectionId ||
          record.hostConnectionId !== input.connectionId
        ) {
          return yield* new RemoteControlSessionAccessDeniedError({ sessionId: input.sessionId });
        }
        if (
          record.session.status !== "approved" ||
          !record.pendingInputAcknowledgements.has(input.sequence)
        )
          return;
        yield* SynchronizedRef.update(state, (current) => {
          const sessions = new Map(current.sessions);
          const latest = current.sessions.get(input.sessionId);
          if (!latest) return current;
          const pending = new Set(latest.pendingInputAcknowledgements);
          pending.delete(input.sequence);
          sessions.set(input.sessionId, { ...latest, pendingInputAcknowledgements: pending });
          return { ...current, sessions };
        });
        yield* PubSub.publish(record.changes, {
          type: "input-acknowledged",
          sessionId: input.sessionId,
          sequence: input.sequence,
          applied: input.applied,
          ...(input.clipboardText === undefined ? {} : { clipboardText: input.clipboardText }),
        });
      }),
    );
  });

  const issueHostMediaTicket: RemoteControlBrokerService["issueHostMediaTicket"] = Effect.fn(
    "RemoteControlBroker.issueHostMediaTicket",
  )(function* (input, hostSessionId) {
    const record = yield* authorizeHostSession(input, hostSessionId);
    yield* requireScreen(record);
    return yield* mediaRelay.issueTicket({
      topic: remoteControlMediaTopic(record.session.sessionId),
      role: "publish",
      isActive: () => {
        const current = SynchronizedRef.getUnsafe(state);
        return (
          current.sessions.get(input.sessionId)?.session.status === "approved" &&
          current.host?.connectionId === input.connectionId
        );
      },
    });
  });

  const reportPointer: RemoteControlBrokerService["reportPointer"] = Effect.fn(
    "RemoteControlBroker.reportPointer",
  )(function* (input, hostSessionId) {
    const record = yield* authorizeHostSession(input, hostSessionId);
    if (record.session.status !== "approved") return;
    yield* publishPointerLockIfChanged(record, input.pointerLocked);
    yield* publishCursorShapeIfChanged(record, input.cursorShape);
  });

  return {
    publishFrame,
    publishVideoChunk,
    reportHostStatus,
    acknowledgeInput,
    issueHostMediaTicket,
    reportPointer,
  };
}
