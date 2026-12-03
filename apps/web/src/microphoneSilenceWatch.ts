/**
 * Notices a microphone that sends nothing while a voice recording runs.
 *
 * A device that is unplugged, muted in hardware, or not really the system's
 * input still "records": the browser delivers samples that are all exactly 0.
 * Speech models then invent words from the silence ("you, you know"), and the
 * person only finds out after talking for minutes. A live microphone never
 * sends exact zeros, even in a silent room, so no loudness threshold is
 * involved and quiet speech is never mistaken for a dead device.
 */

/** True when every sample in the frame is exactly zero. */
export function isDigitalSilence(samples: Float32Array): boolean {
  for (const sample of samples) {
    if (sample !== 0) return false;
  }
  return true;
}

export interface SilentMicrophoneWatchOptions {
  /** How long the microphone must send only zeros before `onSilent` runs. */
  readonly afterMs?: number;
  /** How often the samples are read. */
  readonly intervalMs?: number;
}

/**
 * Calls `onSilent` once when `stream` has sent only digital silence for
 * `afterMs`, at the start of a recording or after it went dead partway. Reads
 * on a timer rather than per frame, and never plays the microphone back.
 * Returns the stop function; the recorder keeps owning the tracks.
 */
export function watchForSilentMicrophone(
  stream: MediaStream,
  onSilent: () => void,
  options: SilentMicrophoneWatchOptions = {},
): () => void {
  const afterMs = options.afterMs ?? 3_000;
  const intervalMs = options.intervalMs ?? 250;
  const AudioContextConstructor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextConstructor) return () => undefined;

  const audioContext = new AudioContextConstructor();
  void audioContext.resume().catch(() => undefined);
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 2048;
  const source = audioContext.createMediaStreamSource(stream);
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let lastSoundAt = Date.now();
  let warned = false;

  const timer = window.setInterval(() => {
    // A suspended context reads as zeros too; that says nothing about the microphone.
    if (audioContext.state !== "running") {
      lastSoundAt = Date.now();
      return;
    }
    analyser.getFloatTimeDomainData(samples);
    if (!isDigitalSilence(samples)) {
      lastSoundAt = Date.now();
      warned = false;
      return;
    }
    if (!warned && Date.now() - lastSoundAt >= afterMs) {
      warned = true;
      onSilent();
    }
  }, intervalMs);

  return () => {
    window.clearInterval(timer);
    source.disconnect();
    void audioContext.close().catch(() => undefined);
  };
}

/** The microphone's name for the warning, when the browser gives one. */
export function microphoneLabel(stream: MediaStream): string | null {
  const label = stream.getAudioTracks()[0]?.label.trim();
  return label ? label : null;
}
