import {
  RemoteControlCapabilityDeniedError,
  RemoteControlInvalidTransitionError,
  RemoteControlNoHostError,
  RemoteControlSessionAccessDeniedError,
  RemoteControlSessionNotFoundError,
  type RemoteControlCapability,
  type RemoteControlControllerStreamEvent,
  type RemoteControlSession,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type { SessionLifecycle } from "./lifecycle.ts";
import {
  REMOTE_CONTROL_HOST_QUEUE_CAPACITY,
  REMOTE_CONTROL_VIDEO_CHUNK_CAPACITY,
  isTerminalStatus,
  remoteControlMediaTopic,
  requesterLabel,
  type RemoteControlBrokerRuntime,
  type RemoteControlBrokerService,
  type RemoteControlBrokerState,
  type RemoteControlCancelResult,
  type RemoteControlInputResult,
  type RemoteControlSessionRecord,
} from "./types.ts";

export function makeControllerOperations(
  runtime: RemoteControlBrokerRuntime,
  lifecycle: SessionLifecycle,
) {
  const { crypto, mediaRelay, state, legacyWatchersBySession } = runtime;
  const {
    announceVideoDemand,
    expireStalePendingSessions,
    pruneTerminalSessions,
    publishSession,
    requireScreen,
  } = lifecycle;

  const requestAccess: RemoteControlBrokerService["requestAccess"] = Effect.fn(
    "RemoteControlBroker.requestAccess",
  )(function* (input, requester) {
    // A new request is exactly when a stale one should go: two live prompts
    // for the same machine is how the owner ends up staring at one they can no
    // longer answer.
    yield* expireStalePendingSessions();
    yield* expireStalePendingSessions();
    yield* pruneTerminalSessions();
    const host = (yield* SynchronizedRef.get(state)).host;
    if (!host) return yield* new RemoteControlNoHostError();

    const now = DateTime.formatIso(yield* DateTime.now);
    const sessionId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
    const requestId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
    const changes = yield* PubSub.bounded<RemoteControlControllerStreamEvent>(16);
    const frames = yield* PubSub.sliding<RemoteControlControllerStreamEvent>(2);
    const videoChunks = yield* PubSub.bounded<RemoteControlControllerStreamEvent>(
      REMOTE_CONTROL_VIDEO_CHUNK_CAPACITY,
    );
    const deliveryLock = yield* Semaphore.make(1);
    const session: RemoteControlSession = {
      sessionId,
      status: "waiting-for-host-approval",
      requester: {
        deviceId: requester.sessionId,
        label: requesterLabel(requester),
        deviceType: requester.client.deviceType,
        ...(requester.client.os ? { os: requester.client.os } : {}),
      },
      requestedCapabilities: [...new Set(input.requestedCapabilities)],
      grantedCapabilities: [],
      createdAt: now,
      updatedAt: now,
    };
    const record: RemoteControlSessionRecord = {
      session,
      controllerSessionId: requester.sessionId,
      hostConnectionId: host.connectionId,
      hostQueue: host.queue,
      requestId,
      changes,
      frames,
      videoChunks,
      deliveryLock,
      lastFrameSequence: -1,
      lastFramePublishedAt: 0,
      lastInputSequence: -1,
      pendingInputAcknowledgements: new Set(),
      lastChunkSequence: -1,
      videoInitChunk: null,
    };
    yield* host.deliveryLock.withPermit(
      Effect.uninterruptibleMask((restore) => {
        let delivered = false;
        const rollback = SynchronizedRef.update(state, (current) => {
          if (delivered || current.sessions.get(sessionId) !== record) return current;
          const sessions = new Map(current.sessions);
          sessions.delete(sessionId);
          return { ...current, sessions };
        });
        return Effect.gen(function* () {
          const registered = yield* SynchronizedRef.modify(state, (current) => {
            if (
              current.host?.connectionId !== host.connectionId ||
              current.host.queue !== host.queue
            ) {
              return [false, current] as const;
            }
            const sessions = new Map(current.sessions);
            sessions.set(sessionId, record);
            return [true, { ...current, sessions }] as const;
          });
          if (!registered) return yield* new RemoteControlNoHostError();

          const offered = yield* restore(
            Queue.offer(host.queue, {
              type: "access-requested",
              connectionId: host.connectionId,
              requestId,
              session,
            }),
          );
          if (!offered) return yield* new RemoteControlNoHostError();
          delivered = true;
        }).pipe(Effect.ensuring(rollback));
      }),
    );
    return session;
  });

  const sendInput: RemoteControlBrokerService["sendInput"] = Effect.fn(
    "RemoteControlBroker.sendInput",
  )(function* (input, controllerSessionId) {
    // Receipts exist for a click (did it land) and a copy (what it copied).
    const acknowledge =
      input.acknowledge === true &&
      ((input.input.type === "pointer" && input.input.action === "down") ||
        input.input.type === "copy-selection");
    // Retargeting capture is a screen concern, not an input one, so a
    // view-only grant can still switch monitors without gaining pointer rights.
    // A copy is a key chord on the host, so it needs what typing needs.
    const requiredCapability: RemoteControlCapability =
      input.input.type === "key" ||
      input.input.type === "text" ||
      input.input.type === "copy-selection"
        ? "keyboard"
        : input.input.type === "select-display" || input.input.type === "request-image-fallback"
          ? "screen"
          : "pointer";
    const initialRecord = (yield* SynchronizedRef.get(state)).sessions.get(input.sessionId);
    if (!initialRecord) {
      return yield* new RemoteControlSessionNotFoundError({ sessionId: input.sessionId });
    }
    return yield* initialRecord.deliveryLock.withPermit(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* SynchronizedRef.modify(
            state,
            (current): readonly [RemoteControlInputResult, RemoteControlBrokerState] => {
              const record = current.sessions.get(input.sessionId);
              if (!record) return [{ _tag: "NotFound" }, current];
              if (record.controllerSessionId !== controllerSessionId) {
                return [{ _tag: "Denied" }, current];
              }
              if (record.session.status !== "approved") {
                return [{ _tag: "Invalid", session: record.session }, current];
              }
              if (!record.session.grantedCapabilities.includes(requiredCapability)) {
                return [
                  {
                    _tag: "CapabilityDenied",
                    session: record.session,
                    requiredCapability,
                  },
                  current,
                ];
              }
              if (input.sequence <= record.lastInputSequence) {
                return [{ _tag: "Dropped" }, current];
              }
              return [{ _tag: "Forward", record }, current];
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
            case "CapabilityDenied":
              return yield* new RemoteControlCapabilityDeniedError({
                sessionId: input.sessionId,
                requiredCapability: result.requiredCapability,
              });
            case "Dropped":
              return;
            case "Forward": {
              const offered = yield* restore(
                Queue.offer(result.record.hostQueue, {
                  type: "input",
                  connectionId: result.record.hostConnectionId,
                  sessionId: input.sessionId,
                  sequence: input.sequence,
                  input: input.input,
                  ...(acknowledge ? { acknowledge: true } : {}),
                }),
              );
              if (!offered) return yield* new RemoteControlNoHostError();
              yield* SynchronizedRef.update(state, (current) => {
                const record = current.sessions.get(input.sessionId);
                if (
                  !record ||
                  record.deliveryLock !== result.record.deliveryLock ||
                  record.session.status !== "approved"
                ) {
                  return current;
                }
                const sessions = new Map(current.sessions);
                const pending = new Set(record.pendingInputAcknowledgements);
                if (acknowledge) pending.add(input.sequence);
                // Receipts are transient UI feedback, never durable history.
                if (pending.size > REMOTE_CONTROL_HOST_QUEUE_CAPACITY) {
                  const oldest = pending.values().next().value;
                  if (oldest !== undefined) pending.delete(oldest);
                }
                sessions.set(input.sessionId, {
                  ...record,
                  lastInputSequence: input.sequence,
                  pendingInputAcknowledgements: pending,
                });
                return { ...current, sessions };
              });
            }
          }
        }),
      ),
    );
  });

  const watch: RemoteControlBrokerService["watch"] = Effect.fn("RemoteControlBroker.watch")(
    (input, controllerSessionId) =>
      Effect.gen(function* () {
        const initialRecord = (yield* SynchronizedRef.get(state)).sessions.get(input.sessionId);
        if (!initialRecord) {
          return yield* new RemoteControlSessionNotFoundError({
            sessionId: input.sessionId,
          });
        }
        if (initialRecord.controllerSessionId !== controllerSessionId) {
          return yield* new RemoteControlSessionAccessDeniedError({
            sessionId: input.sessionId,
          });
        }
        const sessionKey = String(initialRecord.session.sessionId);
        const adjustLegacyWatchers = (delta: number) =>
          Effect.gen(function* () {
            yield* Ref.update(legacyWatchersBySession, (current) => {
              const next = new Map(current);
              const count = Math.max(0, (next.get(sessionKey) ?? 0) + delta);
              if (count === 0) next.delete(sessionKey);
              else next.set(sessionKey, count);
              return next;
            });
            const latest = (yield* SynchronizedRef.get(state)).sessions.get(sessionKey);
            if (latest) yield* announceVideoDemand(latest);
          });
        return Stream.unwrap(
          Effect.gen(function* () {
            const changes = yield* PubSub.subscribe(initialRecord.changes);
            if (input.mediaChannel === true) {
              // The picture arrives over the media channel; this stream only
              // carries session, pointer, status and input receipts.
              return Stream.concat(
                Stream.make({ type: "session-updated" as const, session: initialRecord.session }),
                Stream.fromSubscription(changes),
              );
            }
            const frames = yield* PubSub.subscribe(initialRecord.frames);
            const videoChunks = yield* PubSub.subscribe(initialRecord.videoChunks);
            yield* Effect.acquireRelease(adjustLegacyWatchers(1), () => adjustLegacyWatchers(-1));
            // A subscriber joining an ALREADY-approved session lands in the
            // middle of a WebM container, and Chromium's demuxer hard-fails
            // on the discontinuity (replaying just the retained init segment
            // is not enough — the bytes in between are gone). Ask the host to
            // restart its encoder so a fresh init segment and a contiguous
            // stream begin at this subscription. Ordered after the PubSub
            // subscriptions above so the restarted stream cannot be missed.
            // Best-effort: a full host queue only means a restart request is
            // already in flight.
            if (initialRecord.session.status === "approved") {
              yield* Queue.offer(initialRecord.hostQueue, {
                type: "video-restart-requested",
                connectionId: initialRecord.hostConnectionId,
                sessionId: initialRecord.session.sessionId,
              }).pipe(Effect.ignore);
            }
            // Replay the retained init segment so a controller joining an
            // already-running video stream can decode what follows.
            const preamble: ReadonlyArray<RemoteControlControllerStreamEvent> = [
              { type: "session-updated" as const, session: initialRecord.session },
              ...(initialRecord.videoInitChunk
                ? [{ type: "video-chunk" as const, chunk: initialRecord.videoInitChunk }]
                : []),
            ];
            return Stream.concat(
              Stream.fromIterable(preamble),
              Stream.merge(
                Stream.merge(Stream.fromSubscription(changes), Stream.fromSubscription(frames)),
                Stream.fromSubscription(videoChunks),
              ),
            );
          }),
        );
      }),
  );

  const issueMediaTicket: RemoteControlBrokerService["issueMediaTicket"] = Effect.fn(
    "RemoteControlBroker.issueMediaTicket",
  )(function* (input, controllerSessionId) {
    const record = (yield* SynchronizedRef.get(state)).sessions.get(input.sessionId);
    if (!record) {
      return yield* new RemoteControlSessionNotFoundError({ sessionId: input.sessionId });
    }
    if (record.controllerSessionId !== controllerSessionId) {
      return yield* new RemoteControlSessionAccessDeniedError({ sessionId: input.sessionId });
    }
    yield* requireScreen(record);
    return yield* mediaRelay.issueTicket({
      topic: remoteControlMediaTopic(record.session.sessionId),
      role: "subscribe",
      isActive: () =>
        SynchronizedRef.getUnsafe(state).sessions.get(input.sessionId)?.session.status ===
        "approved",
    });
  });

  const cancel: RemoteControlBrokerService["cancel"] = Effect.fn("RemoteControlBroker.cancel")(
    function* (input, controllerSessionId) {
      const initialRecord = (yield* SynchronizedRef.get(state)).sessions.get(input.sessionId);
      if (!initialRecord) {
        return yield* new RemoteControlSessionNotFoundError({ sessionId: input.sessionId });
      }
      return yield* initialRecord.deliveryLock.withPermit(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            const result = yield* SynchronizedRef.modify(
              state,
              (current): readonly [RemoteControlCancelResult, RemoteControlBrokerState] => {
                const record = current.sessions.get(input.sessionId);
                if (!record) return [{ _tag: "NotFound" }, current];
                if (record.controllerSessionId !== controllerSessionId) {
                  return [{ _tag: "Denied" }, current];
                }
                if (isTerminalStatus(record.session.status)) {
                  return [{ _tag: "Invalid", session: record.session }, current];
                }
                return [
                  {
                    _tag: "Updated",
                    record: {
                      ...record,
                      videoInitChunk: null,
                      session: {
                        ...record.session,
                        status: "cancelled",
                        updatedAt: now,
                      },
                    },
                  },
                  current,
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
              case "Updated": {
                const offered = yield* restore(
                  Queue.offer(result.record.hostQueue, {
                    type: "session-ended",
                    connectionId: result.record.hostConnectionId,
                    session: result.record.session,
                  }),
                );
                if (!offered) return yield* new RemoteControlNoHostError();
                yield* SynchronizedRef.update(state, (current) => {
                  const record = current.sessions.get(input.sessionId);
                  if (record?.deliveryLock !== result.record.deliveryLock) return current;
                  const sessions = new Map(current.sessions);
                  sessions.set(input.sessionId, result.record);
                  return { ...current, sessions };
                });
                yield* publishSession(result.record);
                yield* expireStalePendingSessions();
                yield* pruneTerminalSessions();
                return result.record.session;
              }
            }
          }),
        ),
      );
    },
  );

  return {
    requestAccess,
    sendInput,
    watch,
    issueMediaTicket,
    cancel,
  };
}
