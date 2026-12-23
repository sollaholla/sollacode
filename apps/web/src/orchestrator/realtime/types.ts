import type { OrchestratorAuthority, OrchestratorVoiceProvider } from "@t3tools/contracts";

import type { LiveVoiceUsage } from "../liveUsageStore";
import type { RealtimeFunctionTool, RecentConversationEntry } from "../realtimeProtocol";
import type { RealtimeUsage } from "../usageTracking";
import type { VoiceCuePolicy } from "../voiceCues";

/** How often the silence watch checks; well under any sensible timeout. */
export const IDLE_POLL_INTERVAL_MS = 2_000;

/**
 * How often the microphone's half-duplex gate is reconciled off the clock.
 *
 * Deliberately slow. This is a backstop for the frames that never arrive while
 * the page is hidden, not a second echo guard — timers are throttled in the
 * background anyway, so anything faster would be a promise the platform does
 * not keep.
 */
export const FLOOR_RECONCILE_INTERVAL_MS = 2_000;

/** Mic level that counts as "not silence" for the idle watch. */
export const IDLE_ACTIVE_LEVEL = 0.08;

/**
 * Output level at which the assistant counts as audibly speaking.
 *
 * A measurement rather than a server event on purpose. Everything protecting the
 * user from the assistant's own echo keys off "is it speaking right now", and
 * knowing that from `output_audio_buffer.started` alone means a browser that
 * never delivers those events silently disables all of it. The remote track is
 * already being metered for the orb, so this reads the answer off the audio.
 */
export const ASSISTANT_AUDIBLE_LEVEL = 0.04;

/**
 * How long after the last audible frame the assistant is still treated as
 * speaking. Covers the gaps between words without stretching so far that a real
 * reply gets caught — the server needs a sustained pause before it starts one,
 * which is far longer than this.
 */
export const ASSISTANT_AUDIO_GRACE_MS = 600;

/**
 * Whether the assistant can currently be heard.
 *
 * Prefers the server's output-buffer events and falls back to when the remote
 * track was last measurably audible. Split out from the session so the fallback
 * is testable: it exists precisely for the case where those events never
 * arrive, which is the hardest thing to reproduce and the easiest to break.
 *
 * `lastAudibleAt` of 0 means the track has never been audible — with no
 * metering attached this reduces to the buffer event alone.
 */
export function isAssistantAudible(input: {
  readonly bufferPlaying: boolean;
  readonly lastAudibleAt: number;
  readonly nowMs: number;
  readonly graceMs?: number;
}): boolean {
  if (input.bufferPlaying) return true;
  if (input.lastAudibleAt === 0) return false;
  return input.nowMs - input.lastAudibleAt < (input.graceMs ?? ASSISTANT_AUDIO_GRACE_MS);
}

/**
 * Slack over the audio still queued before playback is declared broken.
 *
 * The session leaves "speaking" when every scheduled buffer reports `ended`.
 * That event comes from the audio hardware, and on a phone it simply stops
 * arriving: locking the screen, taking a call, or switching output route
 * suspends the AudioContext, and buffers scheduled into a suspended context
 * never reach their end time. Nothing else re-opens the microphone, so the
 * session sits on "Speaking" — deaf, with the reply already finished — until
 * it is stopped and started again.
 *
 * The deadline is computed from the queue rather than fixed, because we know
 * exactly how much audio is scheduled; this is only the margin on top.
 */
export const PLAYBACK_DRAIN_GRACE_MS = 2_000;

/**
 * Longest playback may continue after the server says the response is done.
 *
 * For the WebRTC transport the audio is on a media track we do not schedule,
 * so there is no queue length to compute a deadline from — only the knowledge
 * that whatever is still buffered when generation completes is measured in
 * seconds. Generous on purpose: firing early reopens the microphone into the
 * assistant's own voice, which is the failure this whole path exists to avoid.
 */
export const TRACK_DRAIN_LIMIT_MS = 30_000;

/**
 * How long to wait for `session.updated` before opening the microphone anyway.
 * Long enough that the ack always wins on a working connection, short enough
 * that a server which stops sending it costs a pause rather than a dead mic.
 */
export const SESSION_CONFIGURE_TIMEOUT_MS = 3_000;

/**
 * Longest the waiting tone may sound before the wait is treated as broken.
 *
 * The tone means "the assistant has the floor, hold on". Every path that ends a
 * wait is an event from somewhere else — the server finishing a response, a
 * tool returning, the user starting to speak — so any one of them going missing
 * leaves it pulsing with nothing behind it. Reported as beeping "for minutes"
 * with no reply and no way back except stopping and restarting the session.
 *
 * The commonest cause is not a logic error at all: a phone that locks or takes
 * a call has its microphone muted by the operating system, so the user goes on
 * talking and the server hears silence — no speech-started event, so nothing
 * ever clears the wait. Output audio keeps playing throughout, which is why the
 * tone is audible while nothing else is.
 *
 * Comfortably above `TOOL_CALL_TIMEOUT_MS` so a slow-but-working tool call
 * always finishes first: this is a backstop, never part of normal timing.
 */
export const WORKING_TONE_LIMIT_MS = 45_000;

/**
 * How long the capture track must stay muted before it is reported.
 * Long enough to ride out a device or route change, short enough that someone
 * talking into a dead microphone finds out while they are still talking.
 */
export const MIC_SUSPEND_REPORT_MS = 1_200;

/**
 * Whether the first-word `heard` click is trustworthy on a provider.
 *
 * The click's entire value is consistency: it either reliably means "your
 * words are getting through" or it teaches nothing. OpenAI orders events so a
 * first delta before `speech_stopped` is dependable. Grok often delivers the
 * first delta *after* `speech_stopped`, which made the click fire on a coin
 * flip of event ordering — intermittent feedback is worse than none, so it is
 * off there entirely; `accepted` and the working pulse still confirm the turn.
 */
export const HEARD_CUE_BY_PROVIDER: Record<OrchestratorVoiceProvider, "first-delta" | "off"> = {
  openai: "first-delta",
  xai: "off",
};

/**
 * Ceiling on one tool call. Generous — a thread read over a slow link is
 * legitimately slow — but finite, because the session now waits on these.
 */
export const TOOL_CALL_TIMEOUT_MS = 30_000;

/**
 * How long events are gathered before any of them is spoken.
 *
 * Short enough that a single event still feels immediate, long enough that a
 * cluster arriving together becomes one sentence rather than one interruption
 * each.
 */
export const ANNOUNCEMENT_BATCH_MS = 1_200;

/**
 * Maximum distinct notices handed to the voice model in one batch.
 *
 * A reconnect or projection catch-up can legitimately produce dozens of
 * transitions at once. Reading every one is notification spam, and putting all
 * of them into one instruction still floods the model even though it produces
 * only one spoken response. Keep a useful sample and summarize the overflow.
 */
export const MAX_ANNOUNCEMENTS_PER_BATCH = 8;

/** Bound the call-id ledger for a voice session that stays open all day. */
export const MAX_HANDLED_TOOL_CALL_IDS = 256;

/** Initial PCM reserve used to absorb ordinary WebSocket delivery jitter. */
export const PCM_PLAYBACK_JITTER_RESERVE_MS = 60;

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

export type VoiceSessionState = "idle" | "connecting" | "listening" | "speaking" | "error";

export interface VoiceSessionLevels {
  /** Instantaneous microphone level, 0..1. */
  readonly mic: number;
  /** Instantaneous orchestrator playback level, 0..1. */
  readonly assistant: number;
}

export interface VoiceSessionCallbacks {
  readonly onStateChange?: (state: VoiceSessionState) => void;
  readonly onTranscript?: (entry: { role: "user" | "assistant"; text: string }) => void;
  readonly onError?: (message: string) => void;
  /**
   * Streamed at animation-frame rate while the session is live. Consumers that
   * forward this anywhere (IPC, state) must throttle it themselves.
   */
  readonly onLevels?: (levels: VoiceSessionLevels) => void;
  /** Executes a tool call and resolves with the JSON-serializable result. */
  readonly onToolCall: (call: { name: string; args: Record<string, unknown> }) => Promise<unknown>;
  /**
   * Reports what the server actually minted. Settings are read at mint time, so
   * this — not the settings value — is the model the session is really running,
   * and the two diverge whenever settings are edited mid-session.
   */
  readonly onSessionReady?: (info: { readonly model: string; readonly voice: string }) => void;
  /** A possible barge-in that turned out to be noise, and was not acted on. */
  readonly onNoiseIgnored?: () => void;
  /**
   * Whether the assistant holds the floor while making no sound — a tool call
   * between sentences, or the gap between the user's turn closing and the
   * answer starting.
   *
   * Deliberately not folded into {@link VoiceSessionState}: every other
   * consumer treats that as the session's mode, and "listening" is still true
   * of the session here. This is a presentation signal for surfaces that tell
   * the user whether they may speak — the floating orb showed an open
   * microphone through this entire window.
   */
  readonly onWorkingChange?: (working: boolean) => void;
  /** GPT-Live: the person asked something, or has now heard the first thing back. */
  readonly onAwaitingAnswer?: (awaiting: boolean) => void;
  /** GPT-Live: whether the person wants news of other chats on this call. */
  readonly onOtherNews?: (wanted: boolean) => void;
  /** The session closed itself after the configured silence. */
  readonly onIdleTimeout?: () => void;
  /**
   * The transport went away — Wi-Fi dropped, or the peer failed. The session
   * is already torn down by the time this fires; the owner decides whether to
   * reconnect.
   */
  readonly onConnectionLost?: () => void;
  /** The user asked, out loud, for the session to end. */
  readonly onEndedByVoice?: () => void;
  /** Tokens a completed response consumed, straight from the API. */
  readonly onUsage?: (usage: RealtimeUsage) => void;
  /** GPT-Live reports cumulative seconds, separately from backend/token usage. */
  readonly onLiveUsage?: (usage: LiveVoiceUsage) => void;
  /**
   * A leased GPT-Live session (`LiveSessionRoutes.heartbeat`) the host no
   * longer holds: it refused a heartbeat or a delegation with 409 because it
   * ended the session or restarted. The session is already torn down.
   */
  readonly onSessionGone?: () => void;
  /**
   * A leased GPT-Live session whose start the host refused with 409: another
   * device took the call first, or the host had already settled it. `detail`
   * is the host's reason ("Answered on Mac"). The session is already torn
   * down. Without this callback the refusal fails the start like any error.
   */
  readonly onStartRefused?: (detail: string) => void;
}

export interface VoiceSessionOptions {
  /** Base URL of the environment server that holds the API key. */
  readonly httpBaseUrl: string;
  /** Bearer token for remote environments; null uses the session cookie. */
  readonly bearerToken: string | null;
  readonly model?: string;
  readonly authority: OrchestratorAuthority;
  readonly confirmDestructiveActions: boolean;
  /** ISO-639-1 code pinned into instructions and input transcription. */
  readonly language: string;
  /** Recent thread exchanges folded into the opening instructions. */
  readonly recentHistory?: ReadonlyArray<RecentConversationEntry>;
  /**
   * Close the session after this many seconds with no speech from either side.
   * Omitted or zero leaves the microphone open indefinitely.
   */
  readonly silenceTimeoutSeconds?: number;
  /**
   * Whether speech over the top of the orchestrator cuts it off. Defaults to
   * true; false makes it always finish what it is saying.
   */
  readonly interruptWhileSpeaking?: boolean;
  /**
   * Runs the microphone through the noise gate before it is sent. Off unless
   * the user has turned it on — it sits in the outgoing audio path, so a fault
   * costs them their voice rather than merely degrading it.
   */
  readonly voiceIsolation?: boolean;
  /** The microphone to open; null or omitted opens the system default. */
  readonly microphoneId?: string | null;
  /**
   * Whether cues sound, and how loud, consulted at each play. Omitted means
   * always on at designed volume — the setting is a client concern and this
   * module must keep working without one.
   */
  readonly cuePolicy?: () => VoiceCuePolicy;
  /**
   * GPT-Live only: the routes the session talks to and what else its start
   * request carries. Omitted means the orchestrator's own routes.
   */
  readonly live?: LiveSessionRoutes;
  /**
   * Grok Voice agent calls: the session starts from the call's host instead of
   * the orchestrator's token route and runs the call's own instructions and
   * tools. A rejected start fails the session with its message.
   */
  readonly realtimeCall?: {
    readonly start: () => Promise<RealtimeCallStart>;
    /** Where the voice plays (the phone line); the speakers when omitted. */
    readonly playbackDestination?: (context: AudioContext) => AudioNode;
    /**
     * What the voice is told when it answers after a tool call, in place of
     * the orchestrator's "you already have the result" (a call's tool only
     * hands words to its chat).
     */
    readonly toolReplyInstructions?: string;
  };
  /**
   * GPT-Live only, for agent calls: the voice plays down a phone line, and
   * while delegated work runs and the voice is quiet, desk sounds (typing,
   * clicks) play down the same line at the cue volume (`cuePolicy`).
   */
  readonly phoneLine?: boolean;
}

/** Where a GPT-Live session is created, released and delegates work. */
export interface LiveSessionRoutes {
  /** Creates the session; the body carries the SDP offer and opening history. */
  readonly sessionPath: string;
  /** Frees the server session; body `{ sessionId }`. */
  readonly releasePath: string;
  /** Client delegations; answers with an NDJSON stream of work events. */
  readonly delegationPath: string;
  /**
   * Takes what the person adds to a delegation still being worked on; body
   * `{ sessionId, delegationId, context }`. Omitted for agent calls, where words
   * may be for someone else on the call or answer an approval.
   */
  readonly speechPath?: string;
  /** Host lookups a Grok call's tools run; body `{ sessionId, name, args }`. */
  readonly lookupPath?: string;
  /**
   * Extra fields merged over the start request body. Called as the session
   * starts and awaited only just before the offer is sent, so a caller can
   * start from a tap (which unlocks audio) before it knows them — a call id
   * still being placed, history still loading. A rejection fails the start.
   */
  readonly startBody?: () =>
    | Readonly<Record<string, unknown>>
    | Promise<Readonly<Record<string, unknown>>>;
  /**
   * Keeps a leased session alive: `{ sessionId }` is POSTed to `path` every
   * `everySeconds` once the host has created the session. A 409 from it, or
   * from a delegation, means the host no longer holds the session, which ends
   * with `onSessionGone`. Omitted (the orchestrator) sends no heartbeat.
   */
  readonly heartbeat?: { readonly path: string; readonly everySeconds: number };
}

export interface VoiceSession {
  start(): Promise<void>;
  stop(): void;
  /**
   * Makes the orchestrator speak up unprompted.
   *
   * Returns whether the text was accepted — false while not connected, so a
   * caller with something the user must hear can queue it for the next
   * session instead of treating a silent drop as delivery.
   */
  announce(text: string): boolean;
  /**
   * Closes the session once the reply in flight has been spoken.
   *
   * Saying "that's all, thanks" and having the microphone die mid-goodbye reads
   * as a crash rather than a clean end, so the farewell is allowed to finish.
   * Falls back to closing immediately when nothing is being spoken.
   */
  endAfterReply(): void;
  /** Cuts off whatever is being said right now, and keeps listening. */
  hush(): void;
  /**
   * Stops (or resumes) sending the microphone without ending the session.
   * Only transports that support it implement this.
   */
  setMuted?(muted: boolean): void;
  /**
   * Moves the session to another microphone (null: the system default, which
   * it then follows) without dropping it. Only transports that support it
   * implement this.
   */
  setMicrophone?(deviceId: string | null): void;
  /**
   * Tells the voice something it should know without saying anything now
   * (someone joined or left an agent call). Only transports that support
   * silent instructions implement this.
   */
  instruct?(text: string): void;
  readonly state: VoiceSessionState;
}

/** What an agent call's host hands its Grok Voice session. */
export interface RealtimeCallStart {
  /** Short-lived xAI client secret. */
  readonly value: string;
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
  readonly tools: ReadonlyArray<RealtimeFunctionTool>;
}

export interface RealtimeTokenResponse {
  readonly value: string;
  readonly model: string;
  readonly voice: string;
  readonly provider?: OrchestratorVoiceProvider;
  readonly transport?: "webrtc" | "websocket";
  readonly realtimeUrl?: string;
}
