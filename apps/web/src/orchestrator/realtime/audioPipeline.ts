import type { OrchestratorVoiceProvider } from "@t3tools/contracts";

import { openMicrophoneStream } from "../microphones";
import {
  REALTIME_PCM_SAMPLE_RATE,
  createStreamingLinearResampler,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
  resampleLinear,
} from "../pcmAudio";
import { createVoiceCuePlayer, mayPlayCue, type VoiceCue, type VoiceCuePlayer } from "../voiceCues";
import { applyVoiceIsolation } from "../voiceIsolation";

import {
  ASSISTANT_AUDIBLE_LEVEL,
  IDLE_ACTIVE_LEVEL,
  MIC_SUSPEND_REPORT_MS,
  PCM_PLAYBACK_JITTER_RESERVE_MS,
  PLAYBACK_DRAIN_GRACE_MS,
  type VoiceSessionCallbacks,
  type VoiceSessionOptions,
} from "./types";

/** RMS of a time-domain byte buffer, scaled into a UI-friendly 0..1. */
function readLevel(analyser: AnalyserNode, buffer: Uint8Array<ArrayBuffer>): number {
  if (buffer.length === 0) return 0;
  analyser.getByteTimeDomainData(buffer);
  let sumOfSquares = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    const centered = ((buffer[index] ?? 128) - 128) / 128;
    sumOfSquares += centered * centered;
  }
  const rms = Math.sqrt(sumOfSquares / buffer.length);
  // Speech RMS rarely exceeds ~0.4; stretch so normal speech reads near 1.
  return Math.min(1, rms * 2.8);
}

export interface AudioPipelineHooks {
  readonly isStopped: () => boolean;
  readonly isConfigured: () => boolean;
  readonly isHalfDuplex: () => boolean;
  readonly getVoiceProvider: () => OrchestratorVoiceProvider;
  readonly isAudioPlaying: () => boolean;
  readonly isUserSpeaking: () => boolean;
  readonly isAssistantAudible: () => boolean;
  readonly sendFrame: (frame: Record<string, unknown>) => void;
  readonly noteActivity: () => void;
  readonly reconcileMicrophoneFloor: () => void;
  readonly onPlaybackDrained: () => void;
  readonly onBargeInSample: (sample: { readonly mic: number; readonly assistant: number }) => void;
  readonly onMicrophoneSuspended: () => void;
  readonly onMicrophoneResumed: () => void;
}

export interface AcquiredMicrophone {
  readonly micStream: MediaStream;
  readonly sentStream: MediaStream;
}

export interface AudioPipeline {
  createAudioElement(): void;
  clearAudioElement(): void;
  attachRemoteStream(stream: MediaStream): void;
  acquireMicrophone(): Promise<AcquiredMicrophone | null>;
  getCaptureStream(): MediaStream;
  setMicrophoneEnabled(enabled: boolean): void;
  setMuted(next: boolean): void;
  setMicrophone(deviceId: string | null): void;
  startPcmCapture(stream: MediaStream): void;
  attachMicMeter(stream: MediaStream): void;
  getLastAssistantAudioAt(): number;
  markAudioGenerating(): void;
  playAudioDelta(base64: string): void;
  stopPlayback(): void;
  stopXaiPlayback(): void;
  finishAudioGeneration(): void;
  queuedPlaybackMs(): number;
  clearPlaybackWatchdog(): void;
  armPlaybackWatchdog(limitMs: number): void;
  ensureCuePlayer(): void;
  playCue(cue: VoiceCue): void;
  setThinkingCue(waiting: boolean): void;
  stopCaptureAndPlayback(): void;
  releaseStreams(): void;
  clearMicSuspendTimer(): void;
  releaseAudioGraph(): void;
}

/**
 * Owns WebAudio capture, PCM playback, microphone gating and isolation,
 * level metering, detached WebRTC audio playback, and cue synthesis for one
 * voice session.
 */
export function createAudioPipeline(
  options: VoiceSessionOptions,
  callbacks: VoiceSessionCallbacks,
  hooks: AudioPipelineHooks,
): AudioPipeline {
  let captureProcessor: ScriptProcessorNode | null = null;
  let captureSource: MediaStreamAudioSourceNode | null = null;
  /**
   * Whether PCM frames may go to Grok. Separate from `MediaStreamTrack.enabled`
   * because Chromium's `MediaStreamAudioSourceNode` stays silent for the rest
   * of the session if the track is disabled when the node is created, or is
   * disabled later and then re-enabled. Half-duplex and the config gate must
   * withhold audio here instead of muting the track.
   */
  let sendMicrophoneAudio = false;
  /** The person muted themselves (an agent call's Mute): nothing is sent. */
  let userMuted = false;
  let playbackGain: GainNode | null = null;
  let nextPlayTime = 0;
  const playbackSources: AudioBufferSourceNode[] = [];
  let audioGenerationDone = false;
  /** See {@link PLAYBACK_DRAIN_GRACE_MS}. */
  let playbackWatchdog: ReturnType<typeof setTimeout> | null = null;
  let captureResampler: ReturnType<typeof createStreamingLinearResampler> | null = null;
  let micStream: MediaStream | null = null;
  /**
   * What is actually sent — the gate's output when isolation is on, otherwise
   * `micStream` itself. Tracked separately because muting has to reach the sent
   * track, not just the captured one.
   */
  let sentStream: MediaStream | null = null;
  let releaseIsolation: (() => void) | null = null;
  let audioElement: HTMLAudioElement | null = null;
  let audioContext: AudioContext | null = null;
  let micAnalyser: AnalyserNode | null = null;
  let assistantAnalyser: AnalyserNode | null = null;
  let meterFrame: number | null = null;
  let cuePlayer: VoiceCuePlayer | null = null;
  /** Last time the remote track was actually audible; 0 until it ever is. */
  let lastAssistantAudioAt = 0;
  /** Pending `mute` report; see {@link watchMicrophoneAvailability}. */
  let micSuspendTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Opens or closes the microphone track mid-session.
   *
   * A disabled track transmits silence, so nothing reaches OpenAI at all — this
   * is the only thing that reliably stops the assistant's own voice being
   * transcribed as the user. Browser echo cancellation is requested and still
   * loses on a phone speaker, and every client-side heuristic can only judge the
   * echo *after* it has already been uploaded and acted on by the server's turn
   * detection. Not sending it is the fix; the heuristics are the fallback for
   * when the microphone has to stay open.
   */
  const setMicrophoneEnabled = (enabled: boolean) => {
    sendMicrophoneAudio = enabled;
    // Grok's PCM path must keep the capture track live. Muting it after
    // `MediaStreamAudioSourceNode` is connected leaves Chromium sending
    // silence while the orb still says "listening".
    if (hooks.getVoiceProvider() === "xai") return;
    // Both streams: silence propagates through the gate, so muting the capture
    // alone happened to work — but the track actually being sent stayed
    // `enabled: true`, which is a different thing to anything reading track
    // state, and would break the moment the graph changed.
    for (const track of micStream?.getAudioTracks() ?? []) {
      track.enabled = enabled && !userMuted;
    }
    if (sentStream !== null && sentStream !== micStream) {
      for (const track of sentStream.getAudioTracks()) {
        track.enabled = enabled && !userMuted;
      }
    }
  };

  /**
   * Reports the platform taking the microphone away, and handing it back.
   *
   * A phone locking, an incoming call, or another app claiming audio mutes the
   * capture track from underneath the page. Nothing is torn down — the peer
   * connection stays up and the assistant's audio keeps playing — so from the
   * inside the session looks healthy while the server hears pure silence. The
   * user goes on talking and gets no answer, which is the whole of the "it
   * stops responding after the first turn" report; because output still works,
   * they hear the waiting tone pulse over it.
   *
   * `deaf` and `mic-open` are by design the same cues a transport drop and a
   * reconnect play: the user's correct response — stop talking, then talk
   * again — is identical, so which subsystem failed is not worth a second
   * vocabulary.
   *
   * Debounced, because a brief mute is normal during device changes and route
   * switches; only a sustained one is worth telling anyone about.
   */
  const watchMicrophoneAvailability = (stream: MediaStream) => {
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("mute", () => {
        if (hooks.isStopped() || micSuspendTimer !== null) return;
        micSuspendTimer = setTimeout(() => {
          micSuspendTimer = null;
          if (hooks.isStopped() || !track.muted) return;
          hooks.onMicrophoneSuspended();
        }, MIC_SUSPEND_REPORT_MS);
      });
      track.addEventListener("unmute", () => {
        if (micSuspendTimer !== null) {
          clearTimeout(micSuspendTimer);
          micSuspendTimer = null;
          return;
        }
        hooks.onMicrophoneResumed();
      });
    }
  };

  const stopPlayback = () => {
    // Remove first so each source's asynchronous `onended` cannot mistake an
    // intentional cancellation for the natural drain of the playback queue.
    const sources = playbackSources.splice(0);
    for (const source of sources) {
      try {
        source.stop();
      } catch {
        // Already finished.
      }
    }
    nextPlayTime = 0;
  };

  const stopXaiPlayback = () => {
    if (hooks.getVoiceProvider() !== "xai" || !hooks.isAudioPlaying()) return;
    stopPlayback();
    audioGenerationDone = true;
    hooks.onPlaybackDrained();
  };

  /**
   * Forces the drain when the events that should have ended playback did not.
   *
   * Only ever a last resort: it stops whatever is still scheduled and takes
   * the session back to listening. Being a second early is a worse outcome
   * than being a second late, which is why the deadlines that arm it are
   * padded rather than tight.
   */
  const abandonStuckPlayback = () => {
    playbackWatchdog = null;
    if (!hooks.isAudioPlaying()) return;
    stopPlayback();
    audioGenerationDone = true;
    hooks.onPlaybackDrained();
  };

  const clearPlaybackWatchdog = () => {
    if (playbackWatchdog === null) return;
    clearTimeout(playbackWatchdog);
    playbackWatchdog = null;
  };

  /**
   * Arms the drain deadline for the audio currently scheduled.
   *
   * Re-armed from scratch on every chunk, so a reply that keeps arriving keeps
   * pushing the deadline out and only a queue that stops draining reaches it.
   */
  const armPlaybackWatchdog = (limitMs: number) => {
    clearPlaybackWatchdog();
    if (!hooks.isAudioPlaying()) return;
    playbackWatchdog = setTimeout(abandonStuckPlayback, Math.max(limitMs, 0));
  };

  /** Wall-clock milliseconds of audio still scheduled on the PCM queue. */
  const queuedPlaybackMs = () => {
    if (audioContext === null) return 0;
    return Math.max(0, (nextPlayTime - audioContext.currentTime) * 1_000);
  };

  const finishAudioGeneration = () => {
    audioGenerationDone = true;
    if (playbackSources.length === 0) {
      hooks.onPlaybackDrained();
      return;
    }
    // Nothing more will be queued, so the deadline is now final.
    armPlaybackWatchdog(queuedPlaybackMs() + PLAYBACK_DRAIN_GRACE_MS);
  };

  const startMetering = () => {
    if (callbacks.onLevels === undefined || meterFrame !== null) return;
    // Buffers are (re)allocated inside the tick: the assistant analyser does
    // not exist until the remote track arrives, so a buffer sized up front
    // would stay zero-length and read NaN forever.
    let micBuffer = new Uint8Array(0);
    let assistantBuffer = new Uint8Array(0);
    const tick = () => {
      if (micAnalyser !== null && micBuffer.length !== micAnalyser.fftSize) {
        micBuffer = new Uint8Array(micAnalyser.fftSize);
      }
      if (assistantAnalyser !== null && assistantBuffer.length !== assistantAnalyser.fftSize) {
        assistantBuffer = new Uint8Array(assistantAnalyser.fftSize);
      }
      const micLevel = micAnalyser !== null ? readLevel(micAnalyser, micBuffer) : 0;
      const assistantLevel =
        assistantAnalyser !== null ? readLevel(assistantAnalyser, assistantBuffer) : 0;
      // The same levels the orb is drawn from double as the barge-in evidence,
      // so judging an interruption costs no extra analysis. Both are needed:
      // the microphone alone cannot tell a person from the assistant's own
      // voice arriving back through the speaker.
      hooks.onBargeInSample({ mic: micLevel, assistant: assistantLevel });
      // Well below the barge-in threshold: this only has to distinguish "a room
      // with someone in it, talking" from actual silence. Deliberately still the
      // raw microphone level — holding the session open while the assistant is
      // audible is correct, and `startIdleWatch` already treats speaking as
      // activity in its own right.
      if (micLevel >= IDLE_ACTIVE_LEVEL) hooks.noteActivity();
      // Measured backstop for the echo protections. `speaking-started` is the
      // primary signal and this changes nothing when it arrives; where it never
      // does, this is what still closes the microphone before the assistant's
      // voice can be heard by it.
      if (assistantLevel >= ASSISTANT_AUDIBLE_LEVEL) {
        lastAssistantAudioAt = Date.now();
        if (hooks.isHalfDuplex() && hooks.isConfigured()) setMicrophoneEnabled(false);
      } else {
        // Quiet again, and the grace window has passed: hand the turn back.
        hooks.reconcileMicrophoneFloor();
      }
      callbacks.onLevels?.({ mic: micLevel, assistant: assistantLevel });
      meterFrame = requestAnimationFrame(tick);
    };
    meterFrame = requestAnimationFrame(tick);
  };

  const attachMicMeter = (stream: MediaStream) => {
    if (callbacks.onLevels === undefined) return;
    try {
      audioContext ??= new AudioContext();
      void audioContext.resume();
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      audioContext.createMediaStreamSource(stream).connect(analyser);
      micAnalyser = analyser;
      startMetering();
    } catch {
      // Metering is presentation only; a session without it still works.
    }
  };

  const attachAssistantMeter = (stream: MediaStream) => {
    if (callbacks.onLevels === undefined) return;
    try {
      audioContext ??= new AudioContext();
      void audioContext.resume();
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      // Analysis only — playback stays on the detached <audio> element, so
      // this node is deliberately NOT connected to the destination.
      audioContext.createMediaStreamSource(stream).connect(analyser);
      assistantAnalyser = analyser;
      startMetering();
    } catch {
      // Metering is presentation only; a session without it still works.
    }
  };

  const playAudioDelta = (base64: string) => {
    try {
      const ctx = (audioContext ??= new AudioContext({ sampleRate: REALTIME_PCM_SAMPLE_RATE }));
      void ctx.resume();
      playbackGain ??= (() => {
        const gain = ctx.createGain();
        gain.connect(options.realtimeCall?.playbackDestination?.(ctx) ?? ctx.destination);
        if (callbacks.onLevels !== undefined) {
          const dest = ctx.createMediaStreamDestination();
          gain.connect(dest);
          attachAssistantMeter(dest.stream);
        }
        return gain;
      })();
      let samples = pcm16Base64ToFloat32(base64);
      if (samples.length === 0) return;
      if (ctx.sampleRate !== REALTIME_PCM_SAMPLE_RATE) {
        samples = resampleLinear(samples, REALTIME_PCM_SAMPLE_RATE, ctx.sampleRate);
      }
      const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
      buffer.copyToChannel(samples, 0);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(playbackGain);
      source.addEventListener("ended", () => {
        const index = playbackSources.indexOf(source);
        if (index < 0) return;
        playbackSources.splice(index, 1);
        if (playbackSources.length === 0 && audioGenerationDone) hooks.onPlaybackDrained();
      });
      const now = ctx.currentTime;
      nextPlayTime = Math.max(
        nextPlayTime,
        now + (playbackSources.length === 0 ? PCM_PLAYBACK_JITTER_RESERVE_MS / 1_000 : 0),
      );
      source.start(nextPlayTime);
      nextPlayTime += buffer.duration;
      playbackSources.push(source);
    } catch {
      // A dropped chunk is better than taking the session down.
    }
  };

  const startPcmCapture = (stream: MediaStream) => {
    const ctx = (audioContext ??= new AudioContext({ sampleRate: REALTIME_PCM_SAMPLE_RATE }));
    void ctx.resume();
    captureSource = ctx.createMediaStreamSource(stream);
    captureProcessor = ctx.createScriptProcessor(2048, 1, 1);
    const silent = ctx.createGain();
    silent.gain.value = 0;
    captureSource.connect(captureProcessor);
    captureProcessor.connect(silent);
    silent.connect(ctx.destination);
    captureResampler = createStreamingLinearResampler(ctx.sampleRate, REALTIME_PCM_SAMPLE_RATE);
    captureProcessor.onaudioprocess = (event) => {
      if (hooks.isStopped() || !hooks.isConfigured() || !sendMicrophoneAudio || userMuted) return;
      let samples = event.inputBuffer.getChannelData(0);
      if (audioContext !== null && audioContext.sampleRate !== REALTIME_PCM_SAMPLE_RATE) {
        samples = captureResampler?.process(samples) ?? samples;
      }
      hooks.sendFrame({ type: "input_audio_buffer.append", audio: float32ToPcm16Base64(samples) });
    };
  };

  /**
   * Plays a state cue, but only when nobody else has the floor.
   *
   * Routed through one gate rather than checked at each call site so the rule —
   * never make a noise over the user — cannot be forgotten at a new one.
   */
  const ensureCuePlayer = () => {
    if (cuePlayer !== null) return;
    try {
      // Shares the meters' context rather than opening a second one: browsers
      // cap how many exist, and a phone that refuses the extra would lose the
      // level metering the echo protections depend on.
      audioContext ??= new AudioContext();
      cuePlayer = createVoiceCuePlayer(audioContext, options.cuePolicy);
    } catch {
      cuePlayer = createVoiceCuePlayer(null);
    }
  };

  const playCue = (cue: VoiceCue) => {
    ensureCuePlayer();
    if (cuePlayer === null) return;
    if (
      !mayPlayCue({
        cue,
        userSpeaking: hooks.isUserSpeaking(),
        assistantAudible: hooks.isAssistantAudible(),
      })
    ) {
      return;
    }
    cuePlayer.play(cue);
  };

  const setThinkingCue = (waiting: boolean) => {
    if (cuePlayer === null) return;
    if (waiting) {
      cuePlayer.startThinking();
    } else {
      cuePlayer.stopThinking();
    }
  };

  return {
    createAudioElement: () => {
      // Remote audio: attach to a detached element so playback does not depend
      // on anything being mounted in the DOM.
      audioElement = new Audio();
      audioElement.autoplay = true;
    },
    clearAudioElement: () => {
      if (audioElement) {
        audioElement.srcObject = null;
        audioElement = null;
      }
    },
    attachRemoteStream: (stream) => {
      if (audioElement) {
        audioElement.srcObject = stream;
        attachAssistantMeter(stream);
      }
    },
    acquireMicrophone: async () => {
      const acquiredMicStream = await openMicrophoneStream(options.microphoneId ?? null);
      if (hooks.isStopped()) {
        // stop() already ran and found nothing to release for this stream —
        // the microphone was granted after the fact and must not stay hot.
        for (const track of acquiredMicStream.getTracks()) {
          track.stop();
        }
        return null;
      }
      micStream = acquiredMicStream;
      watchMicrophoneAvailability(acquiredMicStream);

      // The gate sits between the microphone and the peer connection. It hands
      // back the raw stream on every failure path, so this cannot cost the user
      // their microphone — the worst case is unprocessed audio.
      ensureCuePlayer();
      const isolation = await applyVoiceIsolation({
        stream: acquiredMicStream,
        context: audioContext,
        enabled: options.voiceIsolation === true,
      });
      releaseIsolation = isolation.release;
      sentStream = isolation.stream;
      return { micStream: acquiredMicStream, sentStream: isolation.stream };
    },
    getCaptureStream: () => sentStream ?? micStream ?? new MediaStream(),
    setMicrophoneEnabled,
    setMuted: (next) => {
      if (userMuted === next) return;
      userMuted = next;
      // Grok's PCM path is gated in `startPcmCapture`; WebRTC mutes its tracks.
      if (hooks.getVoiceProvider() !== "xai") setMicrophoneEnabled(sendMicrophoneAudio);
    },
    setMicrophone: (deviceId) => {
      // Only the PCM transport can move: the media-track one has no switch yet.
      if (captureSource === null || captureProcessor === null || audioContext === null) return;
      const context = audioContext;
      void openMicrophoneStream(deviceId).then(
        (next) => {
          if (hooks.isStopped() || captureProcessor === null) {
            for (const track of next.getTracks()) track.stop();
            return;
          }
          const previous = micStream;
          captureSource?.disconnect();
          captureSource = context.createMediaStreamSource(next);
          captureSource.connect(captureProcessor);
          micStream = next;
          sentStream = next;
          watchMicrophoneAvailability(next);
          attachMicMeter(next);
          for (const track of previous?.getTracks() ?? []) track.stop();
        },
        () => {
          if (!hooks.isStopped()) callbacks.onError?.("That microphone could not be opened.");
        },
      );
    },
    startPcmCapture,
    attachMicMeter,
    getLastAssistantAudioAt: () => lastAssistantAudioAt,
    markAudioGenerating: () => {
      audioGenerationDone = false;
    },
    playAudioDelta,
    stopPlayback,
    stopXaiPlayback,
    finishAudioGeneration,
    queuedPlaybackMs,
    clearPlaybackWatchdog,
    armPlaybackWatchdog,
    ensureCuePlayer,
    playCue,
    setThinkingCue,
    stopCaptureAndPlayback: () => {
      sendMicrophoneAudio = false;
      clearPlaybackWatchdog();
      stopPlayback();
      if (captureProcessor !== null) {
        captureProcessor.disconnect();
        captureProcessor.onaudioprocess = null;
        captureProcessor = null;
      }
      captureResampler = null;
      captureSource?.disconnect();
      captureSource = null;
      playbackGain?.disconnect();
      playbackGain = null;
    },
    releaseStreams: () => {
      // Before the tracks: the gate's destination track is one of them, and
      // disposing the graph first keeps the ordering obvious rather than relying
      // on the loop below to have caught it.
      releaseIsolation?.();
      releaseIsolation = null;

      for (const track of micStream?.getTracks() ?? []) {
        track.stop();
      }
      // The gate's own output track is not part of `micStream`, so without this
      // it survives the session — one leaked track per session, held open.
      if (sentStream !== null && sentStream !== micStream) {
        for (const track of sentStream.getTracks()) {
          track.stop();
        }
      }
      micStream = null;
      sentStream = null;
    },
    clearMicSuspendTimer: () => {
      if (micSuspendTimer !== null) {
        clearTimeout(micSuspendTimer);
        micSuspendTimer = null;
      }
    },
    releaseAudioGraph: () => {
      if (meterFrame !== null) {
        cancelAnimationFrame(meterFrame);
        meterFrame = null;
      }
      micAnalyser = null;
      assistantAnalyser = null;
      // Stops the thinking loop; the context itself is closed with the rest of
      // the audio graph below, so the player must not close it here.
      cuePlayer?.stopThinking();
      cuePlayer = null;
      if (audioContext !== null) {
        void audioContext.close().catch(() => undefined);
        audioContext = null;
      }
      callbacks.onLevels?.({ mic: 0, assistant: 0 });
    },
  };
}
