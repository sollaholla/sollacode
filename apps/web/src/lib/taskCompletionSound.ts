/**
 * Signature tactile precision click ("Solla detent") played when a thread
 * finishes a turn.
 *
 * Crafted to feel unmistakable, clean, and physical rather than a generic
 * notification ding: a crisp machined micro-transient at t=0ms followed 38ms
 * later by a taut, dry ceramic-brass lock-in detent. Total duration stays
 * under 105ms with zero lingering ring, distinct from the voice cues in
 * `orchestrator/voiceCues.ts` (660/880 Hz).
 */

/** Peak master gain at 100% slider volume — crisp and present without harshness. */
const MAX_COMPLETION_CLICK_GAIN = 0.14;

interface DetentPulseSpec {
  readonly startHz: number;
  readonly endHz: number;
  readonly delaySeconds: number;
  readonly attackSeconds: number;
  readonly pitchDecaySeconds: number;
  readonly decaySeconds: number;
  readonly level: number;
  readonly type: OscillatorType;
}

/**
 * Two-stage precision mechanical switch detent:
 * 1. Initial crisp tick (fast downward pitch transient + high-pass snap)
 * 2. Settling lock-in click 38ms later (slightly brighter ceramic body)
 */
const COMPLETION_DETENT_PULSES: ReadonlyArray<DetentPulseSpec> = [
  {
    // Stage 1: sharp tactile release transient
    startHz: 2_350,
    endHz: 620,
    delaySeconds: 0,
    attackSeconds: 0.0015,
    pitchDecaySeconds: 0.012,
    decaySeconds: 0.022,
    level: 0.72,
    type: "triangle",
  },
  {
    // Stage 1 subtle woody body
    startHz: 940,
    endHz: 480,
    delaySeconds: 0.001,
    attackSeconds: 0.002,
    pitchDecaySeconds: 0.018,
    decaySeconds: 0.032,
    level: 0.45,
    type: "sine",
  },
  {
    // Stage 2: clean lock-in micro-click (38ms after stage 1)
    startHz: 3_100,
    endHz: 1_180,
    delaySeconds: 0.038,
    attackSeconds: 0.0012,
    pitchDecaySeconds: 0.014,
    decaySeconds: 0.028,
    level: 0.85,
    type: "triangle",
  },
  {
    // Stage 2 dry ceramic-gold resonant confirm tail (fast 55ms decay)
    startHz: 1_480,
    endHz: 1_318.5,
    delaySeconds: 0.038,
    attackSeconds: 0.0025,
    pitchDecaySeconds: 0.036,
    decaySeconds: 0.058,
    level: 0.56,
    type: "sine",
  },
];

export interface CompletionAudioContextLike {
  readonly currentTime: number;
  readonly sampleRate?: number;
  readonly state?: string;
  readonly destination: unknown;
  createOscillator(): {
    type?: OscillatorType;
    frequency: {
      setValueAtTime(value: number, when: number): void;
      exponentialRampToValueAtTime?(value: number, when: number): void;
    };
    connect(destination: unknown): void;
    start(when: number): void;
    stop(when: number): void;
  };
  createGain(): {
    gain: {
      setValueAtTime(value: number, when: number): void;
      linearRampToValueAtTime(value: number, when: number): void;
      exponentialRampToValueAtTime(value: number, when: number): void;
    };
    connect(destination: unknown): void;
  };
  createBiquadFilter?(): {
    type: BiquadFilterType;
    frequency: { setValueAtTime(value: number, when: number): void };
    Q: { setValueAtTime(value: number, when: number): void };
    connect(destination: unknown): void;
  };
  createBuffer?(
    channels: number,
    length: number,
    sampleRate: number,
  ): {
    getChannelData(channel: number): Float32Array;
  };
  createBufferSource?(): {
    buffer: unknown;
    connect(destination: unknown): void;
    start(when: number): void;
    stop(when: number): void;
  };
  resume?(): Promise<void>;
}

let sharedAudioContext: AudioContext | null = null;

function getSharedAudioContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") {
    return null;
  }
  if (sharedAudioContext !== null && sharedAudioContext.state !== "closed") {
    return sharedAudioContext;
  }
  try {
    sharedAudioContext = new AudioContext();
    return sharedAudioContext;
  } catch {
    return null;
  }
}

/**
 * Unlocks the shared Web Audio context during a user gesture so completion
 * clicks that arrive later play reliably without hitting autoplay restrictions.
 */
export function unlockTaskCompletionAudio(): void {
  const context = getSharedAudioContext();
  if (context !== null && context.state === "suspended") {
    void context.resume().catch(() => undefined);
  }
}

/** Schedules a subtle 4ms bandpass-filtered micro-impulse for physical switch realism. */
function scheduleMechanicalSnap(
  context: CompletionAudioContextLike,
  destination: unknown,
  when: number,
  level: number,
  centerHz: number,
): void {
  if (
    typeof context.createBuffer !== "function" ||
    typeof context.createBufferSource !== "function"
  ) {
    return;
  }
  const sampleRate = context.sampleRate ?? 44_100;
  const length = Math.max(16, Math.round(sampleRate * 0.005));
  const buffer = context.createBuffer(1, length, sampleRate);
  const channel = buffer.getChannelData(0);
  // Deterministic sculpted micro-impulse (no Math.random jitter between plays).
  for (let i = 0; i < length; i += 1) {
    const t = i / length;
    const envelope = Math.pow(1 - t, 3.2);
    const grain = Math.sin(i * 1.91) * 0.55 + Math.cos(i * 4.37) * 0.45;
    channel[i] = grain * envelope;
  }
  const source = context.createBufferSource();
  source.buffer = buffer;

  const env = context.createGain();
  env.gain.setValueAtTime(0.0001, when);
  env.gain.linearRampToValueAtTime(level, when + 0.0008);
  env.gain.exponentialRampToValueAtTime(0.0001, when + 0.005);

  if (typeof context.createBiquadFilter === "function") {
    const bandpass = context.createBiquadFilter();
    bandpass.type = "bandpass";
    bandpass.frequency.setValueAtTime(centerHz, when);
    bandpass.Q.setValueAtTime(1.8, when);
    source.connect(bandpass);
    bandpass.connect(env);
  } else {
    source.connect(env);
  }
  env.connect(destination);
  source.start(when);
  source.stop(when + 0.006);
}

/** Schedules the signature tactile detent click on a given audio context. */
export function scheduleTaskCompletionChime(
  context: CompletionAudioContextLike,
  volumePercent: number,
): boolean {
  const normalizedVolume = Math.min(Math.max(volumePercent / 100, 0), 1);
  if (normalizedVolume <= 0) {
    return false;
  }

  const start = context.currentTime + 0.004;
  const masterGain = context.createGain();
  masterGain.gain.setValueAtTime(MAX_COMPLETION_CLICK_GAIN * normalizedVolume, start);

  let voiceTarget: unknown = masterGain;
  if (typeof context.createBiquadFilter === "function") {
    // High-shelf tame / warm lowpass keeps the click silky on laptop speakers.
    const filter = context.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(4_200, start);
    filter.Q.setValueAtTime(0.7, start);
    filter.connect(masterGain);
    voiceTarget = filter;
  }
  masterGain.connect(context.destination);

  // Subtle physical switch transients paired with the two detent pulses.
  scheduleMechanicalSnap(context, voiceTarget, start, 0.34, 2_800);
  scheduleMechanicalSnap(context, voiceTarget, start + 0.038, 0.42, 3_600);

  for (const pulse of COMPLETION_DETENT_PULSES) {
    const noteStart = start + pulse.delaySeconds;
    const peakTime = noteStart + pulse.attackSeconds;
    const endTime = noteStart + pulse.decaySeconds;

    const osc = context.createOscillator();
    osc.type = pulse.type;
    osc.frequency.setValueAtTime(pulse.startHz, noteStart);
    osc.frequency.exponentialRampToValueAtTime?.(pulse.endHz, noteStart + pulse.pitchDecaySeconds);

    const env = context.createGain();
    env.gain.setValueAtTime(0.0001, noteStart);
    env.gain.linearRampToValueAtTime(pulse.level, peakTime);
    env.gain.exponentialRampToValueAtTime(0.0001, endTime);

    osc.connect(env);
    env.connect(voiceTarget);
    osc.start(noteStart);
    osc.stop(endTime + 0.006);
  }

  return true;
}

/**
 * Plays the tactile task-completion click on the shared audio context.
 * Best-effort: never throws if audio output is unavailable or blocked.
 */
export function playTaskCompletionChime(volumePercent: number): void {
  if (volumePercent <= 0) {
    return;
  }
  const context = getSharedAudioContext();
  if (context === null) {
    return;
  }
  const playNow = () => {
    try {
      scheduleTaskCompletionChime(context, volumePercent);
    } catch {
      // Never let sound playback disrupt the workspace.
    }
  };
  if (context.state === "suspended") {
    void context
      .resume()
      .then(playNow)
      .catch(() => undefined);
    return;
  }
  playNow();
}
