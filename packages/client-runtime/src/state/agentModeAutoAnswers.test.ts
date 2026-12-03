import { ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  autoAnswerCountdownFor,
  autoAnswerCountdownLabel,
  createAutoAnswerHolder,
  formatAutoAnswerCountdown,
  shouldHoldAutoAnswer,
} from "./agentModeAutoAnswers.ts";

const view = (remainingMs: number, held: boolean) => ({
  receivedAt: 1_000,
  entries: [
    {
      threadId: ThreadId.make("thread-1"),
      requestId: "request-1",
      answerAt: held ? null : "2026-01-01T00:00:30.000Z",
      remainingMs,
      held,
    },
  ],
});

describe("Agent mode countdowns", () => {
  it("counts down from when the snapshot arrived, not by the server's clock", () => {
    const countdown = autoAnswerCountdownFor(view(30_000, false), "request-1")!;
    expect(autoAnswerCountdownLabel(countdown, 1_000)).toBe(
      "Answering with the recommended choice in 0:30",
    );
    expect(autoAnswerCountdownLabel(countdown, 3_500)).toBe(
      "Answering with the recommended choice in 0:28",
    );
    expect(autoAnswerCountdownFor(view(30_000, false), "other")).toBeNull();
  });

  it("shows a held countdown as paused", () => {
    const countdown = autoAnswerCountdownFor(view(12_000, true), "request-1")!;
    expect(countdown.deadline).toBeNull();
    expect(autoAnswerCountdownLabel(countdown, 99_000)).toBe("Paused while you're on it");
  });

  it("formats minutes and rounds seconds up", () => {
    expect(formatAutoAnswerCountdown(0)).toBe("0:00");
    expect(formatAutoAnswerCountdown(9_001)).toBe("0:10");
    expect(formatAutoAnswerCountdown(65_000)).toBe("1:05");
  });
});

describe("Agent mode countdown holder", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("repeats a hold while held and releases once", () => {
    const sent: Array<boolean> = [];
    const holder = createAutoAnswerHolder({ send: (held) => sent.push(held), heartbeatMs: 3_000 });
    holder.setHeld(true);
    holder.setHeld(true);
    vi.advanceTimersByTime(7_000);
    expect(sent).toEqual([true, true, true]);
    holder.setHeld(false);
    vi.advanceTimersByTime(7_000);
    expect(sent).toEqual([true, true, true, false]);
    holder.dispose();
    expect(sent).toEqual([true, true, true, false]);
  });

  it("releases when disposed while held", () => {
    const sent: Array<boolean> = [];
    const holder = createAutoAnswerHolder({ send: (held) => sent.push(held) });
    holder.setHeld(true);
    holder.dispose();
    expect(sent).toEqual([true, false]);
  });
});

describe("when to hold a countdown", () => {
  const base = { counting: true, attentive: true, pointerInside: false, recentlyActive: false };
  it("holds while the pointer is over the card or the person was just active on it", () => {
    expect(shouldHoldAutoAnswer(base)).toBe(false);
    expect(shouldHoldAutoAnswer({ ...base, pointerInside: true })).toBe(true);
    expect(shouldHoldAutoAnswer({ ...base, recentlyActive: true })).toBe(true);
  });
  it("never holds from a window in the background or with no countdown", () => {
    expect(shouldHoldAutoAnswer({ ...base, pointerInside: true, attentive: false })).toBe(false);
    expect(shouldHoldAutoAnswer({ ...base, pointerInside: true, counting: false })).toBe(false);
  });
});
