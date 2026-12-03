import * as Schema from "effect/Schema";

import { ApprovalRequestId, IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { OrchestratorLiveHistoryEntry } from "./orchestratorLive.ts";
import { VmAgentBlockerId, VmAgentId } from "./vm.ts";

/**
 * Agent calls: a voice call between a person and one custom agent, on GPT-Live
 * or, for an agent given a Grok voice, on Grok Voice.
 *
 * Either side can start one. The person places a call from the agent's
 * workspace (`outgoing`); an agent rings the person when it raises a blocker,
 * waits on a question or approval, or asks to talk (`incoming`). A call is an
 * ephemeral server record broadcast to every device of the host, so whichever
 * device answers first takes it and the others stop ringing. On GPT-Live the
 * server creates each session with the OpenAI key from Settings → Orchestrator,
 * so browsers never hold a credential; on Grok Voice it mints a short-lived
 * xAI client secret for the device's WebSocket. What the person
 * says is forwarded into the agent's own chat as real messages, and the
 * agent's replies are spoken back.
 */

/** How long an unanswered ring lasts before it becomes `missed`. */
export const AGENT_CALL_RING_SECONDS = 45;
/** Answer or start: claims the call and returns the GPT-Live SDP answer. */
export const AGENT_CALL_SESSION_PATH = "/api/agents/call/session";
/**
 * Answer or start a call on Grok Voice: claims the call and returns a
 * short-lived xAI client secret plus the voice's instructions. Body
 * `AgentCallGrokSessionStartInput`; result `AgentCallGrokSessionStartResult`.
 * Delegation, heartbeat and release are the same as GPT-Live's.
 */
export const AGENT_CALL_GROK_SESSION_PATH = "/api/agents/call/session/grok";
/**
 * The function tool a Grok Voice call delegates through: GPT-Live delegates
 * on its own, Grok calls this. It returns at once; the chat's replies are
 * spoken as they arrive.
 */
export const AGENT_CALL_GROK_DELEGATE_TOOL = "start_work";
/** `${AGENT_CALL_SESSION_PATH}/release` frees the server session; body `{ sessionId }`. */
export const AGENT_CALL_SESSION_RELEASE_PATH = "/api/agents/call/session/release";
/**
 * GPT-Live client delegation: forwards what was said since the last delegation
 * into the agent's chat and streams NDJSON `OrchestratorLiveWorkEvent`s until
 * the agent's reply (or question, approval request, failure) arrives. The body
 * is an `OrchestratorLiveDelegationInput`.
 */
export const AGENT_CALL_DELEGATION_PATH = "/api/agents/call/delegation";
/**
 * Runs one read-only lookup for a live call (`AgentCallLookupInput`), answering
 * with JSON text for the voice. Lookups never reach the agent's chat.
 */
export const AGENT_CALL_LOOKUP_PATH = "/api/agents/call/lookup";
/**
 * Keeps an active call's lease: the device holding the call POSTs `{ sessionId }`
 * every `AGENT_CALL_HEARTBEAT_SECONDS`. The host ends an active call whose lease
 * lapses (`AGENT_CALL_LEASE_SECONDS`), so a crashed tab or killed app can't
 * leave a call open. Delegation requests renew the lease too.
 */
export const AGENT_CALL_SESSION_HEARTBEAT_PATH = "/api/agents/call/session/heartbeat";
export const AGENT_CALL_HEARTBEAT_SECONDS = 15;
export const AGENT_CALL_LEASE_SECONDS = 50;

/**
 * Messages the call page posts to the phone app that hosts it in a WebView
 * (`window.ReactNativeWebView.postMessage(JSON.stringify(message))`). The
 * native screen trusts these, not touches, to know which calls this phone
 * holds: `held` when the page places or answers a call, `connected` once the
 * host accepted this page's claim (the call is live on this phone), `released`
 * when it hangs up or the call ends, `failed` with the reason when voice
 * couldn't start or dropped. A `released` for a call hung up to transfer the
 * person carries `transfer:<vmAgentId>` in `detail` (see
 * `@t3tools/shared/agentCallBridge`): the screen then follows the page's next
 * call instead of closing.
 * `open-request` asks the phone to open the durable card linked to the call.
 */
export const AGENT_CALL_NATIVE_MESSAGE_TYPE = "solla-agent-call";
export type AgentCallNativeMessage = {
  readonly type: typeof AGENT_CALL_NATIVE_MESSAGE_TYPE;
  readonly event: "held" | "connected" | "released" | "failed" | "open-request";
  readonly callId: string;
  readonly detail?: string;
};

/** Web route a notification or the phone app opens to answer or join a call. */
export const agentCallRoutePath = (environmentId: string, callId: string) =>
  `/call/${encodeURIComponent(environmentId)}/${encodeURIComponent(callId)}`;

export const AgentCallId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("AgentCallId"),
);
export type AgentCallId = typeof AgentCallId.Type;

/** `outgoing`: the person called the agent. `incoming`: the agent called the person. */
export const AgentCallDirection = Schema.Literals(["outgoing", "incoming"]);
export type AgentCallDirection = typeof AgentCallDirection.Type;

/**
 * Why the call exists. `user` for calls the person placed; for incoming calls
 * the agent raised a `blocker`, its chat is waiting on a `question` or an
 * `approval`, or the agent asked to talk with agent_workspace `call_user`
 * (`request`).
 */
export const AgentCallReason = Schema.Literals([
  "user",
  "blocker",
  "question",
  "approval",
  "request",
]);
export type AgentCallReason = typeof AgentCallReason.Type;

/**
 * `ringing` until a device claims it (outgoing calls ring only on the device
 * that placed them), then `active`. Terminal: `declined`, `missed` (an incoming
 * ring nobody answered), `ended`, `failed` (voice could not start).
 */
export const AgentCallStatus = Schema.Literals([
  "ringing",
  "active",
  "declined",
  "missed",
  "ended",
  "failed",
]);
export type AgentCallStatus = typeof AgentCallStatus.Type;

/** How many chats besides the agent called can be on one call. */
export const AGENT_CALL_MAX_PARTICIPANTS = 4;

/**
 * A chat on a call besides the agent called: another agent's main chat or a
 * regular chat. The call keeps one voice, the called agent's; what the person
 * says reaches a participant's chat when they name it or address everyone,
 * and its reply is spoken back with its name.
 */
export const AgentCallParticipant = Schema.Struct({
  threadId: ThreadId,
  /** The agent's name, or the chat's title. */
  title: Schema.String.check(Schema.isMaxLength(200)),
  /** The agent whose main chat this is; null for a regular chat. */
  vmAgentId: Schema.NullOr(VmAgentId),
});
export type AgentCallParticipant = typeof AgentCallParticipant.Type;

/** Longest full reason a call carries beside its topic. */
export const AGENT_CALL_CONTEXT_MAX_CHARS = 4_000;
/** Longest written reply to a call. */
export const AGENT_CALL_REPLY_MAX_CHARS = 2_000;

/** The usual reasons not to pick up, one tap each. */
export const AGENT_CALL_QUICK_REPLIES = [
  "Can't talk right now. Write it in the chat and I'll read it.",
  "Go ahead, use your best judgement.",
  "Hold off for now. I'll get back to you.",
  "I'll call you back shortly.",
] as const;

/** A written call reply saved as a draft for one question in a multi-question request. */
export const AGENT_CALL_REPLY_DRAFT_ACTIVITY_KIND = "user-input.call-reply";

/** The durable card that caused an incoming call. */
export const AgentCallRequestTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("blocker"),
    threadId: ThreadId,
    blockerId: VmAgentBlockerId,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  }),
  Schema.Struct({
    kind: Schema.Literal("input"),
    threadId: ThreadId,
    requestId: ApprovalRequestId,
  }),
]);
export type AgentCallRequestTarget = typeof AgentCallRequestTarget.Type;

export const AgentCall = Schema.Struct({
  callId: AgentCallId,
  vmAgentId: VmAgentId,
  direction: AgentCallDirection,
  reason: AgentCallReason,
  /** What the agent wants to talk about; it opens an incoming call with this. */
  topic: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  /**
   * The whole reason when the topic is cut short: a blocker's full detail, a
   * question's full text. The ringing screen shows it so the person can judge
   * the call without answering. Absent from older hosts.
   */
  context: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(AGENT_CALL_CONTEXT_MAX_CHARS))),
  ),
  requestTarget: Schema.optionalKey(AgentCallRequestTarget),
  /** A direct call offered quietly in this thread's composer. */
  composerThreadId: Schema.optionalKey(ThreadId),
  status: AgentCallStatus,
  /** Label of the device that answered or placed the call. */
  answeredBy: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
  createdAt: IsoDateTime,
  answeredAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
  /** When a `ringing` call stops ringing; null once answered or ended. */
  expiresAt: Schema.NullOr(IsoDateTime),
  /** Chats added to the call, oldest first. Absent from hosts before merged calls. */
  participants: Schema.optionalKey(Schema.Array(AgentCallParticipant)),
  /**
   * The voice the caller speaks with, when it is not one of the host's agents:
   * set for the orchestrator, whose voice is a setting rather than an agent's.
   * Devices pick the voice engine from it.
   */
  callerVoice: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
});
export type AgentCall = typeof AgentCall.Type;

/** Every open call plus calls that ended in the last few minutes, newest first. */
export const AgentCallsSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  calls: Schema.Array(AgentCall),
});
export type AgentCallsSnapshot = typeof AgentCallsSnapshot.Type;

export const AgentCallPlaceInput = Schema.Struct({ vmAgentId: VmAgentId });
export type AgentCallPlaceInput = typeof AgentCallPlaceInput.Type;

export const AgentCallRef = Schema.Struct({ callId: AgentCallId });
export type AgentCallRef = typeof AgentCallRef.Type;

/**
 * A written answer to a recent call, ringing or ended. A reply to a linked
 * question may answer or prefill the request in the originating chat.
 */
export const AgentCallReplyInput = Schema.Struct({
  callId: AgentCallId,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(AGENT_CALL_REPLY_MAX_CHARS)),
});
export type AgentCallReplyInput = typeof AgentCallReplyInput.Type;

/**
 * Ends a call. With `ifRinging`, the host ends it only while it still rings,
 * so a device that never connected can cancel its ring without hanging up a
 * call another device answered.
 */
export const AgentCallEndInput = Schema.Struct({
  callId: AgentCallId,
  ifRinging: Schema.optionalKey(Schema.Boolean),
});
export type AgentCallEndInput = typeof AgentCallEndInput.Type;

/** Adds a chat to an active call, or takes it off. */
export const AgentCallParticipantInput = Schema.Struct({
  callId: AgentCallId,
  threadId: ThreadId,
});
export type AgentCallParticipantInput = typeof AgentCallParticipantInput.Type;

/**
 * Someone a call's voice can transfer the person to or add to the call, as
 * named in its instructions: the host's other agents and the person's recent
 * chats. The device holding the call resolves a spoken name against this
 * list, so it acts on exactly the names the voice was given.
 */
export const AgentCallRosterEntry = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(200)),
  threadId: ThreadId,
  /** Set for an agent's main chat: only agents can take a transferred call. */
  vmAgentId: Schema.NullOr(VmAgentId),
});
export type AgentCallRosterEntry = typeof AgentCallRosterEntry.Type;

/** The roster a live call's voice was given when it started. */
export const AgentCallRoster = Schema.Struct({
  entries: Schema.Array(AgentCallRosterEntry),
});
export type AgentCallRoster = typeof AgentCallRoster.Type;

/**
 * A device's one attempt at starting a call's voice, sent with every try of
 * that start. A phone's link can drop the host's answer after the host
 * already claimed the call; the same device retrying with the same attempt
 * gets a fresh session instead of "Answered on <this phone>".
 */
export const AgentCallStartAttemptId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

/** Body of `AGENT_CALL_SESSION_PATH`. The result is an `OrchestratorLiveStartResult`. */
export const AgentCallSessionStartInput = Schema.Struct({
  callId: AgentCallId,
  sdp: TrimmedNonEmptyString.check(Schema.isMaxLength(65_536)),
  history: Schema.Array(OrchestratorLiveHistoryEntry).check(Schema.isMaxLength(24)),
  attemptId: Schema.optionalKey(AgentCallStartAttemptId),
});
export type AgentCallSessionStartInput = typeof AgentCallSessionStartInput.Type;

/** Body of `AGENT_CALL_GROK_SESSION_PATH`. */
export const AgentCallLookupInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  name: Schema.String.check(Schema.isMaxLength(64)),
  args: Schema.Record(Schema.String, Schema.Unknown),
});
export type AgentCallLookupInput = typeof AgentCallLookupInput.Type;

export const AgentCallGrokSessionStartInput = Schema.Struct({
  callId: AgentCallId,
  history: Schema.Array(OrchestratorLiveHistoryEntry).check(Schema.isMaxLength(24)),
  attemptId: Schema.optionalKey(AgentCallStartAttemptId),
});
export type AgentCallGrokSessionStartInput = typeof AgentCallGrokSessionStartInput.Type;

/** What a device needs to open a call's Grok Voice WebSocket. */
export const AgentCallGrokSessionStartResult = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  /** Short-lived xAI client secret for the WebSocket; never the API key. */
  clientSecret: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  voice: TrimmedNonEmptyString,
  agentName: TrimmedNonEmptyString,
  /** The voice's instructions, sent in the session's first `session.update`. */
  instructions: TrimmedNonEmptyString,
});
export type AgentCallGrokSessionStartResult = typeof AgentCallGrokSessionStartResult.Type;

export class AgentCallError extends Schema.TaggedErrorClass<AgentCallError>()("AgentCallError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}
