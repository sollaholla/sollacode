import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { isDigitalSilence, watchForSilentMicrophone } from "./microphoneSilenceWatch";

let nextFrame: (samples: Float32Array) => void = () => undefined;

class FakeAudioContext {
  state = "running";
  resume = () => Promise.resolve();
  close = vi.fn(() => Promise.resolve());
  createAnalyser = () => ({
    fftSize: 0,
    getFloatTimeDomainData: (samples: Float32Array) => nextFrame(samples),
  });
  createMediaStreamSource = () => ({ connect: () => undefined, disconnect: () => undefined });
}

const silent = (samples: Float32Array) => samples.fill(0);
const sound = (samples: Float32Array) => samples.fill(0.001);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("AudioContext", FakeAudioContext);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("isDigitalSilence", () => {
  it("is true only when every sample is exactly zero", () => {
    expect(isDigitalSilence(new Float32Array(8))).toBe(true);
    const faint = new Float32Array(8);
    faint[3] = 1 / 32768;
    expect(isDigitalSilence(faint)).toBe(false);
  });
});

describe("watchForSilentMicrophone", () => {
  const stream = {} as MediaStream;

  it("warns once when the microphone sends only zeros", () => {
    nextFrame = silent;
    const onSilent = vi.fn();
    const stop = watchForSilentMicrophone(stream, onSilent);
    vi.advanceTimersByTime(2_750);
    expect(onSilent).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(onSilent).toHaveBeenCalledTimes(1);
    stop();
  });

  it("warns when a working microphone goes dead partway", () => {
    nextFrame = sound;
    const onSilent = vi.fn();
    const stop = watchForSilentMicrophone(stream, onSilent);
    vi.advanceTimersByTime(20_000);
    expect(onSilent).not.toHaveBeenCalled();
    nextFrame = silent;
    vi.advanceTimersByTime(3_250);
    expect(onSilent).toHaveBeenCalledTimes(1);
    stop();
  });

  it("never warns for quiet but live sound", () => {
    nextFrame = (samples) => {
      samples.fill(0);
      samples[0] = 1 / 32768;
    };
    const onSilent = vi.fn();
    const stop = watchForSilentMicrophone(stream, onSilent);
    vi.advanceTimersByTime(60_000);
    expect(onSilent).not.toHaveBeenCalled();
    stop();
  });
});
