import { describe, expect, it, vi } from "vite-plus/test";
import {
  scheduleTaskCompletionChime,
  type CompletionAudioContextLike,
} from "./taskCompletionSound";

function makeFakeAudioContext() {
  const frequencies: number[] = [];
  const endFrequencies: number[] = [];
  const filterFrequencies: number[] = [];
  const masterGains: number[] = [];
  const oscCount = { value: 0 };

  const context: CompletionAudioContextLike = {
    currentTime: 10,
    destination: { kind: "destination" },
    createOscillator: () => {
      oscCount.value += 1;
      return {
        type: "sine",
        frequency: {
          setValueAtTime: (value) => {
            frequencies.push(value);
          },
          exponentialRampToValueAtTime: (value) => {
            endFrequencies.push(value);
          },
        },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      };
    },
    createGain: () => {
      let firstCall = true;
      return {
        gain: {
          setValueAtTime: (value) => {
            if (firstCall && masterGains.length === 0) {
              masterGains.push(value);
            }
            firstCall = false;
          },
          linearRampToValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
      };
    },
    createBiquadFilter: () => ({
      type: "lowpass",
      frequency: {
        setValueAtTime: (value) => {
          filterFrequencies.push(value);
        },
      },
      Q: {
        setValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    }),
  };

  return { context, frequencies, endFrequencies, filterFrequencies, masterGains, oscCount };
}

describe("scheduleTaskCompletionChime", () => {
  it("skips scheduling when volume is zero", () => {
    const fake = makeFakeAudioContext();
    expect(scheduleTaskCompletionChime(fake.context, 0)).toBe(false);
    expect(fake.oscCount.value).toBe(0);
  });

  it("schedules a crisp low-passed two-stage tactile detent click", () => {
    const fake = makeFakeAudioContext();
    expect(scheduleTaskCompletionChime(fake.context, 75)).toBe(true);
    expect(fake.oscCount.value).toBe(4);
    expect(fake.frequencies).toEqual([2_350, 940, 3_100, 1_480]);
    expect(fake.endFrequencies).toEqual([620, 480, 1_180, 1_318.5]);
    expect(fake.filterFrequencies).toEqual([4_200]);
    expect(fake.masterGains[0]).toBeGreaterThan(0);
    expect(fake.masterGains[0]).toBeLessThan(0.12);
  });
});
