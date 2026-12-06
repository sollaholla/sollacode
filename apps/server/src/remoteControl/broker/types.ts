import type {
  AuthClientMetadata,
  AuthSessionId,
  MediaChannelTicket,
  RemoteControlCancelInput,
  RemoteControlCapability,
  RemoteControlCapabilityDeniedError,
  RemoteControlControllerStreamEvent,
  RemoteControlHost,
  RemoteControlHostAcknowledgeInputInput,
  RemoteControlHostEndInput,
  RemoteControlHostMediaTicketInput,
  RemoteControlHostPublishFrameInput,
  RemoteControlHostPublishVideoChunkInput,
  RemoteControlHostReportPointerInput,
  RemoteControlHostReportStatusInput,
  RemoteControlHostRespondInput,
  RemoteControlHostStreamEvent,
  RemoteControlInvalidTransitionError,
  RemoteControlMediaTicketInput,
  RemoteControlNoHostError,
  RemoteControlRequestAccessInput,
  RemoteControlRequestNotFoundError,
  RemoteControlSendInputInput,
  RemoteControlSession,
  RemoteControlSessionAccessDeniedError,
  RemoteControlSessionId,
  RemoteControlSessionNotFoundError,
  RemoteControlVideoChunk,
  RemoteControlWatchInput,
} from "@t3tools/contracts";
import type * as Crypto from "effect/Crypto";
import type * as Effect from "effect/Effect";
import type * as PubSub from "effect/PubSub";
import type * as Queue from "effect/Queue";
import type * as Ref from "effect/Ref";
import type * as Semaphore from "effect/Semaphore";
import type * as Stream from "effect/Stream";
import type * as SynchronizedRef from "effect/SynchronizedRef";

import type * as MediaRelay from "../../media/MediaRelay.ts";

export interface RemoteControlHostConnection {
  readonly host: RemoteControlHost;
  readonly sessionId: AuthSessionId;
  readonly connectionId: string;
  readonly queue: Queue.Queue<RemoteControlHostStreamEvent>;
  readonly deliveryLock: Semaphore.Semaphore;
}

export interface RemoteControlSessionRecord {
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

export const REMOTE_CONTROL_HOST_QUEUE_CAPACITY = 256;
// Each chunk is schema-capped at 4,000,000 base64 characters, so this bounds
// an individual controller's queued video payload to roughly 32 MB while
// preserving the continuous stream through producer backpressure.
export const REMOTE_CONTROL_VIDEO_CHUNK_CAPACITY = 8;
export const REMOTE_CONTROL_MAX_RETAINED_TERMINAL_SESSIONS = 128;
export const REMOTE_CONTROL_TERMINAL_RETENTION_MS = 10 * 60 * 1_000;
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
export const REMOTE_CONTROL_PENDING_EXPIRY_MS = 5 * 60 * 1_000;

export interface RemoteControlBrokerState {
  readonly host: RemoteControlHostConnection | null;
  readonly sessions: ReadonlyMap<string, RemoteControlSessionRecord>;
}

export type RemoteControlHostResponseResult =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Denied"; readonly sessionId: RemoteControlSessionId }
  | { readonly _tag: "Invalid"; readonly session: RemoteControlSession }
  | { readonly _tag: "Updated"; readonly record: RemoteControlSessionRecord };

export type RemoteControlCancelResult =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Denied" }
  | { readonly _tag: "Invalid"; readonly session: RemoteControlSession }
  | { readonly _tag: "Updated"; readonly record: RemoteControlSessionRecord };

export type RemoteControlFramePublishResult =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Denied" }
  | { readonly _tag: "Invalid"; readonly session: RemoteControlSession }
  | { readonly _tag: "Dropped" }
  | { readonly _tag: "Published"; readonly record: RemoteControlSessionRecord };

export type RemoteControlInputResult =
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

export type RemoteControlBrokerError =
  | RemoteControlNoHostError
  | RemoteControlRequestNotFoundError
  | RemoteControlSessionNotFoundError
  | RemoteControlSessionAccessDeniedError
  | RemoteControlInvalidTransitionError
  | RemoteControlCapabilityDeniedError;

export interface RemoteControlBrokerService {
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

export interface RemoteControlBrokerRuntime {
  readonly crypto: Crypto.Crypto;
  readonly mediaRelay: MediaRelay.MediaRelay["Service"];
  readonly state: SynchronizedRef.SynchronizedRef<RemoteControlBrokerState>;
  readonly pointerLockBySession: Ref.Ref<Map<string, boolean>>;
  readonly hostStatusBySession: Ref.Ref<Map<string, string>>;
  readonly cursorShapeBySession: Ref.Ref<Map<string, string>>;
  readonly legacyWatchersBySession: Ref.Ref<Map<string, number>>;
}

/** The media-channel topic carrying one session's picture. */
export function remoteControlMediaTopic(sessionId: string): string {
  return `remote-control/${sessionId}`;
}

export function isTerminalStatus(status: RemoteControlSession["status"]): boolean {
  return (
    status === "declined" || status === "cancelled" || status === "ended" || status === "failed"
  );
}

export function requesterLabel(requester: RemoteControlRequesterContext): string {
  return requester.client.label?.trim() || requester.subject.trim() || "Connected device";
}

export function intersectCapabilities(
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
