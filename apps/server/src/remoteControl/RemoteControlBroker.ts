import {
  RemoteControlCapabilityDeniedError,
  RemoteControlInvalidTransitionError,
  RemoteControlNoHostError,
  RemoteControlRequestNotFoundError,
  RemoteControlSessionAccessDeniedError,
  RemoteControlSessionNotFoundError,
  type AuthClientMetadata,
  type AuthSessionId,
  type RemoteControlCancelInput,
  type RemoteControlCapability,
  type RemoteControlControllerStreamEvent,
  type RemoteControlHost,
  type RemoteControlHostEndInput,
  type RemoteControlHostPublishFrameInput,
  type RemoteControlHostReportStatusInput,
  type RemoteControlHostAcknowledgeInputInput,
  type RemoteControlHostMediaTicketInput,
  type RemoteControlHostPublishVideoChunkInput,
  type RemoteControlHostReportPointerInput,
  type RemoteControlMediaTicketInput,
  type MediaChannelTicket,
  type RemoteControlVideoChunk,
  type RemoteControlHostRespondInput,
  type RemoteControlHostStreamEvent,
  type RemoteControlRequestAccessInput,
  type RemoteControlSendInputInput,
  type RemoteControlSession,
  type RemoteControlSessionId,
  type RemoteControlWatchInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as MediaRelay from "../media/MediaRelay.ts";

interface RemoteControlHostConnection {
  readonly host: RemoteControlHost;
  readonly sessionId: AuthSessionId;
  readonly connectionId: string;
  readonly queue: Queue.Queue<RemoteControlHostStreamEvent>;
  readonly deliveryLock: Semaphore.Semaphore;
}

interface RemoteControlSessionRecord {
  readonly session: RemoteControlSession;
  readonly controllerSessionId: AuthSessionId;
  readonly hostConnectionId: string;
  readonly hostQueue: RemoteControlHostConnection["queue"];
  readonly requestId: string;
  readonly changes: PubSub.PubSub<RemoteControlControllerStreamEvent>;
  readonly frames: PubSub.PubSub<RemoteControlControllerStreamEvent>;
  readonly videoChunks: PubSub.PubSub<RemoteControlControllerStreamEvent>;
  readonly deliveryLock: Semaphore.Semaphore;
  readonly lastFrameSequence: number;
  readonly lastFramePublishedAt: number;
  readonly lastInputSequence: number;
  readonly pendingInputAcknowledgements: ReadonlySet<number>;
  readonly lastChunkSequence: number;
  // Retained so a controller that subscribes mid-stream can be handed the
  // container header it needs before any media chunk makes sense.
  readonly videoInitChunk: RemoteControlVideoChunk | null;
}

const REMOTE_CONTROL_HOST_QUEUE_CAPACITY = 256;
// Each chunk is schema-capped at 4,000,000 base64 characters, so this bounds
// an individual controller's queued video payload to roughly 32 MB while
// preserving the continuous stream through producer backpressure.
const REMOTE_CONTROL_VIDEO_CHUNK_CAPACITY = 8;
const REMOTE_CONTROL_MAX_RETAINED_TERMINAL_SESSIONS = 128;
const REMOTE_CONTROL_TERMINAL_RETENTION_MS = 10 * 60 * 1_000;
/**
 * How long an unanswered request may sit before it cancels itself.
 *
 * A pending session is NOT terminal, so nothing used to retire it: a controller
 * that vanished without ending its session - a closed tab, a dropped network, a
 * quit app - left the request alive forever, and with it the host's approval
 * dialog, which has no close button. The owner was locked out of their own app
 * by a device that was no longer there.
 *
 * Long enough to walk back to the machine and answer deliberately; short enough
 * that an abandoned request does not outlive the session that made it.
 */
const REMOTE_CONTROL_PENDING_EXPIRY_MS = 5 * 60 * 1_000;

interface RemoteControlBrokerState {
  readonly host: RemoteControlHostConnection | null;
  readonly sessions: ReadonlyMap<string, RemoteControlSessionRecord>;
}

type RemoteControlHostResponseResult =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Denied"; readonly sessionId: RemoteControlSessionId }
  | { readonly _tag: "Invalid"; readonly session: RemoteControlSession }
  | { readonly _tag: "Updated"; readonly record: RemoteControlSessionRecord };

type RemoteControlCancelResult =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Denied" }
  | { readonly _tag: "Invalid"; readonly session: RemoteControlSession }
  | { readonly _tag: "Updated"; readonly record: RemoteControlSessionRecord };

type RemoteControlFramePublishResult =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Denied" }
  | { readonly _tag: "Invalid"; readonly session: RemoteControlSession }
  | { readonly _tag: "Dropped" }
  | { readonly _tag: "Published"; readonly record: RemoteControlSessionRecord };

type RemoteControlInputResult =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Denied" }
  | { readonly _tag: "Invalid"; readonly session: RemoteControlSession }
  | {
      readonly _tag: "CapabilityDenied";
      readonly session: RemoteControlSession;
      readonly requiredCapability: RemoteControlCapability;
    }
  | { readonly _tag: "Dropped" }
  | { readonly _tag: "Forward"; readonly record: RemoteControlSessionRecord };

export interface RemoteControlRequesterContext {
  readonly sessionId: AuthSessionId;
  readonly client: AuthClientMetadata;
  readonly subject: string;
}

type RemoteControlBrokerError =
  | RemoteControlNoHostError
  | RemoteControlRequestNotFoundError
  | RemoteControlSessionNotFoundError
  | RemoteControlSessionAccessDeniedError
  | RemoteControlInvalidTransitionError
  | RemoteControlCapabilityDeniedError;

export class RemoteControlBroker extends Context.Service<
  RemoteControlBroker,
  {
    readonly connectHost: (
      host: RemoteControlHost,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<Stream.Stream<RemoteControlHostStreamEvent>>;
    readonly requestAccess: (
      input: RemoteControlRequestAccessInput,
      requester: RemoteControlRequesterContext,
    ) => Effect.Effect<RemoteControlSession, RemoteControlNoHostError>;
    readonly respondToRequest: (
      input: RemoteControlHostRespondInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<RemoteControlSession, RemoteControlBrokerError>;
    readonly publishFrame: (
      input: RemoteControlHostPublishFrameInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<void, RemoteControlBrokerError>;
    readonly publishVideoChunk: (
      input: RemoteControlHostPublishVideoChunkInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<void, RemoteControlBrokerError>;
    readonly acknowledgeInput: (
      input: RemoteControlHostAcknowledgeInputInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<void, RemoteControlBrokerError>;
    readonly reportHostStatus: (
      input: RemoteControlHostReportStatusInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<void, RemoteControlBrokerError>;
    readonly endByHost: (
      input: RemoteControlHostEndInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<RemoteControlSession, RemoteControlBrokerError>;
    readonly watch: (
      input: RemoteControlWatchInput,
      controllerSessionId: AuthSessionId,
    ) => Effect.Effect<Stream.Stream<RemoteControlControllerStreamEvent>, RemoteControlBrokerError>;
    readonly sendInput: (
      input: RemoteControlSendInputInput,
      controllerSessionId: AuthSessionId,
    ) => Effect.Effect<void, RemoteControlBrokerError>;
    readonly cancel: (
      input: RemoteControlCancelInput,
      controllerSessionId: AuthSessionId,
    ) => Effect.Effect<RemoteControlSession, RemoteControlBrokerError>;
    /** A controller's ticket to subscribe to its session's media topic. */
    readonly issueMediaTicket: (
      input: RemoteControlMediaTicketInput,
      controllerSessionId: AuthSessionId,
    ) => Effect.Effect<MediaChannelTicket, RemoteControlBrokerError>;
    /** The host's ticket to publish a session's picture. */
    readonly issueHostMediaTicket: (
      input: RemoteControlHostMediaTicketInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<MediaChannelTicket, RemoteControlBrokerError>;
    readonly reportPointer: (
      input: RemoteControlHostReportPointerInput,
      hostSessionId: AuthSessionId,
    ) => Effect.Effect<void, RemoteControlBrokerError>;
  }
>()("t3/remoteControl/RemoteControlBroker") {}

/** The media-channel topic carrying one session's picture. */
export function remoteControlMediaTopic(sessionId: string): string {
  return `remote-control/${sessionId}`;
}

function isTerminalStatus(status: RemoteControlSession["status"]): boolean {
  return (
    status === "declined" || status === "cancelled" || status === "ended" || status === "failed"
  );
}

function requesterLabel(requester: RemoteControlRequesterContext): string {
  return requester.client.label?.trim() || requester.subject.trim() || "Connected device";
}

function intersectCapabilities(
  requested: ReadonlyArray<RemoteControlCapability>,
  supported: ReadonlyArray<RemoteControlCapability>,
  granted: ReadonlyArray<RemoteControlCapability> | undefined,
): RemoteControlCapability[] {
  const supportedSet = new Set(supported);
  const grantedSet = granted ? new Set(granted) : null;
  return [...new Set(requested)].filter(
    (capability) => supportedSet.has(capability) && (!grantedSet || grantedSet.has(capability)),
  );
}

export const make = Effect.gen(function* RemoteControlBrokerMake() {
  const crypto = yield* Crypto.Crypto;
  const mediaRelay = yield* MediaRelay.MediaRelay;
  const state = yield* SynchronizedRef.make<RemoteControlBrokerState>({
    host: null,
    sessions: new Map(),
  });

  /**
   * Last pointer-lock state broadcast per session.
   *
   * The host stamps its current state on every frame it publishes, which is
   * tens of times a second. Only the transitions are interesting to the
   * controller, so this collapses that stream into edges — otherwise the
   * changes PubSub would carry a redundant event per frame and evict real
   * session updates out of its bounded buffer.
   */
  const pointerLockBySession = yield* Ref.make(new Map<string, boolean>());

  /**
   * Last host-status signature broadcast per session, for the same reason: the
   * host re-reports on every failed input, and only the edges are interesting.
   */
  const hostStatusBySession = yield* Ref.make(new Map<string, string>());

  /** Last cursor shape broadcast per session — same edge collapsing again. */
  const cursorShapeBySession = yield* Ref.make(new Map<string, string>());

  /**
   * Watchers per session that take the picture from the watch stream itself
   * (MediaRecorder chunks or JPEG frames) rather than the media channel. The
   * host runs its legacy encoder only while this is above zero, so a session
   * watched over the media channel never pays for a second encode.
   */
  const legacyWatchersBySession = yield* Ref.make(new Map<string, number>());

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
      yield* Ref.update(legacyWatchersBySession, (current) => {
        if (!current.has(String(record.session.sessionId))) return current;
        const next = new Map(current);
        next.delete(String(record.session.sessionId));
        return next;
      });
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

  const connectHost: RemoteControlBroker["Service"]["connectHost"] = Effect.fn(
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

  const requestAccess: RemoteControlBroker["Service"]["requestAccess"] = Effect.fn(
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

  const respondToRequest: RemoteControlBroker["Service"]["respondToRequest"] = Effect.fn(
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

  const publishFrame: RemoteControlBroker["Service"]["publishFrame"] = Effect.fn(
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
  const publishVideoChunk: RemoteControlBroker["Service"]["publishVideoChunk"] = Effect.fn(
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
  const reportHostStatus: RemoteControlBroker["Service"]["reportHostStatus"] = Effect.fn(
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
  const acknowledgeInput: RemoteControlBroker["Service"]["acknowledgeInput"] = Effect.fn(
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

  const endByHostUnlocked: RemoteControlBroker["Service"]["endByHost"] = Effect.fn(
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

  const endByHost: RemoteControlBroker["Service"]["endByHost"] = (input, hostSessionId) =>
    Effect.gen(function* () {
      const record = (yield* SynchronizedRef.get(state)).sessions.get(input.sessionId);
      if (!record) {
        return yield* new RemoteControlSessionNotFoundError({ sessionId: input.sessionId });
      }
      return yield* record.deliveryLock.withPermit(endByHostUnlocked(input, hostSessionId));
    });

  const sendInput: RemoteControlBroker["Service"]["sendInput"] = Effect.fn(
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

  const watch: RemoteControlBroker["Service"]["watch"] = Effect.fn("RemoteControlBroker.watch")(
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

  const issueMediaTicket: RemoteControlBroker["Service"]["issueMediaTicket"] = Effect.fn(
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

  const issueHostMediaTicket: RemoteControlBroker["Service"]["issueHostMediaTicket"] = Effect.fn(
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

  const reportPointer: RemoteControlBroker["Service"]["reportPointer"] = Effect.fn(
    "RemoteControlBroker.reportPointer",
  )(function* (input, hostSessionId) {
    const record = yield* authorizeHostSession(input, hostSessionId);
    if (record.session.status !== "approved") return;
    yield* publishPointerLockIfChanged(record, input.pointerLocked);
    yield* publishCursorShapeIfChanged(record, input.cursorShape);
  });

  const cancel: RemoteControlBroker["Service"]["cancel"] = Effect.fn("RemoteControlBroker.cancel")(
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

  return RemoteControlBroker.of({
    connectHost,
    requestAccess,
    respondToRequest,
    publishFrame,
    publishVideoChunk,
    endByHost,
    reportHostStatus,
    acknowledgeInput,
    watch,
    sendInput,
    cancel,
    issueMediaTicket,
    issueHostMediaTicket,
    reportPointer,
  });
}).pipe(Effect.withSpan("RemoteControlBroker.make"));

export const layer = Layer.effect(RemoteControlBroker, make);
