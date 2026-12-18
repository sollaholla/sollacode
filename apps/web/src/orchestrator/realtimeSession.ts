import type { OrchestratorVoiceProvider } from "@t3tools/contracts";

import { createLiveVoiceSession } from "./liveSession";
import { microphoneFailureMessage } from "./microphones";
import { createAudioPipeline, type AudioPipeline } from "./realtime/audioPipeline";
import { createRealtimeTransport, type RealtimeTransport } from "./realtime/transport";
import { createTurnCoordinator, type TurnCoordinator } from "./realtime/turnCoordinator";
import {
  ASSISTANT_AUDIO_GRACE_MS,
  FLOOR_RECONCILE_INTERVAL_MS,
  IDLE_POLL_INTERVAL_MS,
  PCM_PLAYBACK_JITTER_RESERVE_MS,
  PLAYBACK_DRAIN_GRACE_MS,
  SESSION_CONFIGURE_TIMEOUT_MS,
  isAssistantAudible,
  joinUrl,
  type LiveSessionRoutes,
  type RealtimeCallStart,
  type VoiceSession,
  type VoiceSessionCallbacks,
  type VoiceSessionLevels,
  type VoiceSessionOptions,
  type VoiceSessionState,
} from "./realtime/types";

export {
  ASSISTANT_AUDIO_GRACE_MS,
  isAssistantAudible,
  PLAYBACK_DRAIN_GRACE_MS,
  PCM_PLAYBACK_JITTER_RESERVE_MS,
  joinUrl,
  type VoiceSessionState,
  type VoiceSessionLevels,
  type VoiceSessionCallbacks,
  type VoiceSessionOptions,
  type LiveSessionRoutes,
  type VoiceSession,
  type RealtimeCallStart,
};

/**
 * A speech-to-speech orchestrator session.
 *
 * The browser never sees the long-lived API key: it asks this environment's
 * server for a short-lived client secret, then talks to the selected backend
 * directly. OpenAI uses WebRTC; Grok Voice uses the xAI WebSocket documented
 * in the Speech-to-Speech API. Barge-in comes from the browser's own echo
 * cancellation — the desktop's `setVoiceCaptureSystemAudioMuted` path is
 * deliberately NOT used here, because it mutes all system output and would
 * mute the orchestrator's own voice.
 */
export function createVoiceSession(
  options: VoiceSessionOptions,
  callbacks: VoiceSessionCallbacks,
): VoiceSession {
  if (options.model === "gpt-live-1") return createLiveVoiceSession(options, callbacks);

  let voiceProvider: OrchestratorVoiceProvider = "openai";
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  /** See {@link startFloorWatch}. */
  let floorTimer: ReturnType<typeof setInterval> | null = null;
  // Held while the microphone is muted waiting for `session.updated`.
  let configureTimer: ReturnType<typeof setTimeout> | null = null;
  let configured = false;
  let lastActivityAt = Date.now();
  let state: VoiceSessionState = "idle";
  // One-way latch. start() awaits a token fetch, getUserMedia, and SDP
  // negotiation; a stop() landing inside any of those windows would otherwise
  // be outrun by the continuation, which would go on to open a microphone and
  // a peer connection that nothing holds a handle to anymore.
  let stopped = false;

  const setState = (next: VoiceSessionState) => {
    if (state === next) return;
    state = next;
    callbacks.onStateChange?.(next);
  };

  const fail = (message: string) => {
    setState("error");
    callbacks.onError?.(message);
  };

  /**
   * Whether to close the microphone while the assistant talks.
   *
   * Only when the user has already said they do not want to interrupt by voice:
   * half-duplex costs barge-in, which is exactly what that setting gives up, so
   * it takes nothing extra away. With interruption on, the microphone stays open
   * and the level and transcript filters do what they can.
   */
  const isHalfDuplex = () => options.interruptWhileSpeaking === false;

  /**
   * Marks the moment as not-silent.
   *
   * Deliberately a timestamp checked on a poll, not a timer restarted by
   * events. Events are too sparse to measure silence with: a long utterance
   * produces `speech_started` and then nothing until it ends, so a countdown
   * armed on events alone expired *while the user was still talking* and closed
   * the session mid-sentence. The microphone level, sampled by the meter every
   * frame, is the only continuous signal for "someone is talking right now".
   */
  const noteActivity = () => {
    lastActivityAt = Date.now();
  };

  const assistantAudible = () =>
    isAssistantAudible({
      bufferPlaying: turns.isAudioPlaying(),
      lastAudibleAt: audio.getLastAssistantAudioAt(),
      nowMs: Date.now(),
    });

  /**
   * Reopens the microphone once nothing is audible.
   *
   * Extracted from the level meter so it is not the only caller: everything the
   * meter does stops when the page is hidden, and "the microphone reopens" is
   * not something that may quietly depend on the screen being on.
   */
  const reconcileMicrophoneFloor = () => {
    if (stopped || !configured || !isHalfDuplex()) return;
    if (assistantAudible()) return;
    audio.setMicrophoneEnabled(true);
  };

  /**
   * Keeps the microphone's reopening off the animation frame.
   *
   * The level meter is the primary path and stays that way — it is the only one
   * that can react inside a syllable. But it runs on `requestAnimationFrame`,
   * which a locked phone stops entirely, and "the microphone reopens" is not a
   * thing that may depend on the screen being on. A slow interval cannot judge
   * echo, and does not try to: it only asks the question the meter would have
   * asked, using state the data channel keeps up to date regardless.
   */
  const startFloorWatch = () => {
    if (floorTimer !== null || !isHalfDuplex()) return;
    floorTimer = setInterval(reconcileMicrophoneFloor, FLOOR_RECONCILE_INTERVAL_MS);
  };

  const startIdleWatch = () => {
    const seconds = options.silenceTimeoutSeconds ?? 0;
    if (seconds <= 0 || idleTimer !== null) return;
    noteActivity();
    idleTimer = setInterval(() => {
      // Never cut anyone off: the user speaking, or the orchestrator mid-reply,
      // both count as activity and hold the session open.
      if (turns.isResponseActive() || state === "speaking" || turns.isUserSpeaking()) {
        noteActivity();
        return;
      }
      if (Date.now() - lastActivityAt < seconds * 1_000) return;
      // A hidden page cannot produce the evidence this decision needs. Room
      // tone is measured on `requestAnimationFrame`, which stops when the phone
      // locks, and a locked phone's microphone is frequently muted by the
      // platform as well — so from here a live conversation and an abandoned
      // one look identical, and the watchdog was resolving that tie by ending
      // the session. Locking a phone mid-conversation is deliberate use, not
      // abandonment; it is the walk-with-headphones case this feature exists
      // for. The decision is deferred rather than cancelled: `lastActivityAt`
      // is left alone, so a session that really was idle ends as soon as the
      // page comes back rather than never.
      if (typeof document !== "undefined" && document.hidden) return;
      callbacks.onIdleTimeout?.();
      stop();
    }, IDLE_POLL_INTERVAL_MS);
  };

  /**
   * Opens the microphone once the session is known to be configured.
   *
   * Tracks are added to the peer connection before the data channel exists —
   * WebRTC needs them in the offer — so media starts flowing while the session
   * is still running on API defaults: no language pin, no instructions, and
   * server-side `create_response`. A word spoken into that window was
   * transcribed with no language hint and answered under default instructions,
   * which is how "hi" came back as Japanese: short audio is exactly what makes
   * a transcriber hallucinate, and nothing had told the model to speak English
   * yet. Muting until `session.updated` closes the window.
   *
   * Idempotent, and reached either by that event or by the fallback timer — a
   * server that renamed the ack must not leave the microphone dead forever.
   */
  const openMicrophone = () => {
    if (configured || stopped) return;
    configured = true;
    if (configureTimer !== null) {
      clearTimeout(configureTimer);
      configureTimer = null;
    }
    // Through `setMicrophoneEnabled`, not the raw stream: with voice isolation
    // on, the track handed to the peer connection is the gate's output, not
    // `micStream`, and it is the one that was muted at `addTrack`. Enabling
    // only the capture side left the session sending a permanently disabled
    // track — an open microphone locally and total silence at the server.
    audio.setMicrophoneEnabled(true);
    // The one moment "you may start talking" is actually true: before this the
    // track is muted and anything said is discarded. Played here, inside the
    // transition, so the cue can never drift from the state it reports — after
    // a reconnect this is the same sound, because "the socket came back" was
    // never the news; "you can talk now" is.
    audio.playCue("mic-open");
    if (state !== "error") setState("listening");
    startIdleWatch();
    startFloorWatch();
  };

  /**
   * The platform gave a suspended microphone back mid-session.
   *
   * A mute that spanned a half-duplex reply can leave the sent track disabled
   * with nothing left to turn it back on, so it is re-enabled explicitly. The
   * same `mic-open` cue as configuration, and through the same discipline: the
   * sound belongs to the transition that opens the microphone, not to whichever
   * event handler noticed it.
   */
  const reportMicrophoneOpen = () => {
    if (stopped || !configured) return;
    audio.setMicrophoneEnabled(true);
    audio.playCue("mic-open");
  };

  /** A session that was up and is now gone. Hands off to the reconnect path. */
  const reportConnectionLost = () => {
    transport.clearUnstableWatch();
    audio.playCue("deaf");
    const notify = callbacks.onConnectionLost;
    stop();
    notify?.();
  };

  const armConfigureTimeout = () => {
    configureTimer = setTimeout(openMicrophone, SESSION_CONFIGURE_TIMEOUT_MS);
  };

  const audio: AudioPipeline = createAudioPipeline(options, callbacks, {
    isStopped: () => stopped,
    isConfigured: () => configured,
    isHalfDuplex,
    getVoiceProvider: () => voiceProvider,
    isAudioPlaying: () => turns.isAudioPlaying(),
    isUserSpeaking: () => turns.isUserSpeaking(),
    isAssistantAudible: assistantAudible,
    sendFrame: (frame) => transport.send(frame),
    noteActivity,
    reconcileMicrophoneFloor,
    onPlaybackDrained: () => turns.onPlaybackDrained(),
    onBargeInSample: (sample) => turns.pushBargeInSample(sample),
    onMicrophoneSuspended: () => {
      // The wait can never end while nothing can reach the server.
      turns.abandonStuckWait();
      audio.playCue("deaf");
    },
    onMicrophoneResumed: reportMicrophoneOpen,
  });

  const transport: RealtimeTransport = createRealtimeTransport(options, {
    isStopped: () => stopped,
    isConfigured: () => configured,
    isHalfDuplex,
    getVoiceProvider: () => voiceProvider,
    setMicrophoneEnabled: (enabled) => audio.setMicrophoneEnabled(enabled),
    reconcileMicrophoneFloor,
    onConnectionLost: reportConnectionLost,
    onPeerCreated: () => audio.createAudioElement(),
    onRemoteStream: (stream) => audio.attachRemoteStream(stream),
    onMessage: (raw) => turns.handleMessage(raw),
    armConfigureTimeout,
    startPcmCapture: () => audio.startPcmCapture(audio.getCaptureStream()),
    onStoppedDuringNegotiation: () => releaseResources(),
  });

  const turns: TurnCoordinator = createTurnCoordinator(options, callbacks, {
    getState: () => state,
    setState,
    fail,
    stop: () => stop(),
    isStopped: () => stopped,
    isConfigured: () => configured,
    isHalfDuplex,
    getVoiceProvider: () => voiceProvider,
    isDataOpen: () => transport.isDataOpen(),
    sendFrame: (frame) => transport.send(frame),
    isAssistantAudible: assistantAudible,
    noteActivity,
    openMicrophone,
    setMicrophoneEnabled: (enabled) => audio.setMicrophoneEnabled(enabled),
    playCue: (cue) => audio.playCue(cue),
    setThinkingCue: (waiting) => audio.setThinkingCue(waiting),
    markAudioGenerating: () => audio.markAudioGenerating(),
    playAudioDelta: (base64) => audio.playAudioDelta(base64),
    stopPlayback: () => audio.stopPlayback(),
    stopXaiPlayback: () => audio.stopXaiPlayback(),
    finishAudioGeneration: () => audio.finishAudioGeneration(),
    queuedPlaybackMs: () => audio.queuedPlaybackMs(),
    clearPlaybackWatchdog: () => audio.clearPlaybackWatchdog(),
    armPlaybackWatchdog: (limitMs) => audio.armPlaybackWatchdog(limitMs),
  });

  const releaseResources = () => {
    turns.resetBeforeTransportClose();
    transport.resetConnectionState();
    if (idleTimer !== null) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (floorTimer !== null) {
      clearInterval(floorTimer);
      floorTimer = null;
    }
    if (configureTimer !== null) {
      clearTimeout(configureTimer);
      configureTimer = null;
    }
    configured = false;

    audio.stopCaptureAndPlayback();
    transport.closeDataChannels();
    audio.releaseStreams();

    turns.clearWorkingWatchdog();
    audio.clearMicSuspendTimer();
    transport.closePeerAndListeners();

    turns.clearAwaitingUserAnswer();
    audio.releaseAudioGraph();
    turns.resetWorkingLatch();
    audio.clearAudioElement();
  };

  const stop = () => {
    stopped = true;
    releaseResources();
    setState("idle");
  };

  const start = async () => {
    if (state !== "idle" && state !== "error") return;
    stopped = false;
    setState("connecting");

    try {
      const token = await transport.acquireToken();
      if (stopped) return;
      voiceProvider = token.provider ?? (token.transport === "websocket" ? "xai" : "openai");
      callbacks.onSessionReady?.({ model: token.model, voice: token.voice });

      transport.createPeerConnection();

      const mic = await audio.acquireMicrophone();
      if (mic === null) {
        releaseResources();
        return;
      }

      if (voiceProvider === "xai" || token.transport === "websocket") {
        transport.discardUnusedPeerConnection();
        audio.clearAudioElement();
        // Leave the capture track enabled. Audio is withheld until
        // `session.updated` by `configured` / `sendMicrophoneAudio`, not by
        // muting the track — see `startPcmCapture`.
        audio.attachMicMeter(mic.micStream);
        await transport.connectXaiWebsocket(token);
        return;
      }

      transport.attachOutgoingTracks(mic.sentStream);
      // Deliberately the *raw* stream: barge-in thresholds were tuned against
      // unprocessed levels, and metering the gated audio would move the noise
      // floor out from under them — the regression the plan for this feature
      // called the most likely one.
      audio.attachMicMeter(mic.micStream);

      await transport.connectOpenAiWebRtc(token);
    } catch (cause) {
      // An external stop() mid-start closes the peer under our feet and makes
      // the pending await throw; that is cancellation, not an error to report.
      const wasCancelled = stopped;
      stop();
      if (!wasCancelled) {
        fail(
          microphoneFailureMessage(cause) ??
            (cause instanceof Error ? cause.message : "Could not start a voice session."),
        );
      }
    }
  };

  return {
    start,
    stop,
    endAfterReply: () => turns.endAfterReply(),
    setMicrophone: (deviceId) => audio.setMicrophone(deviceId),
    hush: () => turns.hush(),
    setMuted: (next: boolean) => audio.setMuted(next),
    instruct: (text: string) => transport.instruct(text),
    announce: (text: string): boolean => turns.announce(text),
    get state() {
      return state;
    },
  };
}
