import { afterEach, describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  createTaskCompletionTrackerState,
  markThreadManuallyStopped,
  markThreadUserMessageSent,
  resetManualStopSuppressions,
  stepTaskCompletionTracker,
  TASK_COMPLETION_CHECKMARK_DWELL_MS,
  type TaskCompletionThreadSnapshot,
} from "./taskCompletionSound.ts";

afterEach(resetManualStopSuppressions);

const baseMs = Date.parse("2026-11-20T20:00:00.000Z");
const dwell = TASK_COMPLETION_CHECKMARK_DWELL_MS;
const isoAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(baseMs + at));
const running: TaskCompletionThreadSnapshot = {
  threadKey: "env-1:thread-1",
  environmentId: "env-1",
  archivedAt: null,
  hasCompletionCheckmark: false,
  sessionStatus: "running",
  latestTurn: { turnId: "turn-1", state: "running", completedAt: null },
};

function completed(at: number, turnId = "turn-1"): TaskCompletionThreadSnapshot {
  return {
    ...running,
    hasCompletionCheckmark: true,
    sessionStatus: "ready",
    latestTurn: { turnId, state: "completed", completedAt: isoAt(at) },
  };
}

type StepSettings = Partial<
  Pick<
    Parameters<typeof stepTaskCompletionTracker>[0],
    "bootstrapped" | "enabled" | "when" | "focusedThreadKey" | "isWindowVisible"
  >
>;

function tracker(settings?: StepSettings) {
  let state = createTaskCompletionTrackerState();
  return (
    at: number,
    threads: readonly TaskCompletionThreadSnapshot[],
    overrides?: StepSettings,
  ) => {
    const result = stepTaskCompletionTracker({
      state,
      threads,
      bootstrapped: true,
      enabled: true,
      when: "always",
      focusedThreadKey: null,
      isWindowVisible: true,
      nowMs: baseMs + at,
      ...settings,
      ...overrides,
    });
    state = result.nextState;
    return result;
  };
}

describe("stepTaskCompletionTracker", () => {
  it("stays silent during bootstrap and on historical completions during reconnect", () => {
    const step = tracker();
    const done = completed(0);
    expect(step(10, [done], { bootstrapped: false }).shouldPlay).toBe(false);
    expect(step(100, [done]).nextCheckAtMs).toBeNull();
    const remote = { ...done, environmentId: "env-2", threadKey: "env-2:thread-1" };
    expect(step(200, [done, remote]).nextCheckAtMs).toBeNull();
    expect(step(dwell + 200, [done, remote]).shouldPlay).toBe(false);
  });

  it("plays once after a new completion checkmark remains for five seconds", () => {
    const step = tracker();
    const done = completed(1000);
    step(0, [running]);
    expect(step(1000, [done]).nextCheckAtMs).toBe(baseMs + 1000 + dwell);
    expect(step(1000 + dwell - 1, [done]).shouldPlay).toBe(false);
    const result = step(1000 + dwell, [done]);
    expect(result.shouldPlay).toBe(true);
    expect(result.completedThreadKeys).toEqual([running.threadKey]);
    expect(step(2000 + dwell, [done]).shouldPlay).toBe(false);
  });

  it("waits for the session and checkmark before starting the dwell", () => {
    const step = tracker();
    const done = completed(1000);
    const settling = { ...done, sessionStatus: "running", hasCompletionCheckmark: false } as const;
    step(0, [running]);
    expect(step(1000, [settling]).nextCheckAtMs).toBeNull();
    expect(step(dwell + 1000, [settling]).shouldPlay).toBe(false);
    expect(step(dwell + 2000, [done]).nextCheckAtMs).toBe(baseMs + dwell * 2 + 2000);
    expect(step(dwell * 2 + 2000, [done]).shouldPlay).toBe(true);
  });

  it("stays silent if the checkmark never appears or disappears before the dwell", () => {
    const done = completed(1000);
    const read = { ...done, hasCompletionCheckmark: false };
    const neverShown = tracker();
    neverShown(0, [running]);
    expect(neverShown(1000, [read]).nextCheckAtMs).toBeNull();
    expect(neverShown(dwell + 1000, [read]).shouldPlay).toBe(false);

    const disappears = tracker();
    disappears(0, [running]);
    disappears(1000, [done]);
    expect(disappears(2000, [read]).nextCheckAtMs).toBeNull();
    expect(disappears(dwell + 2000, [done]).shouldPlay).toBe(false);
    expect(disappears(dwell * 2 + 2000, [done]).shouldPlay).toBe(false);
  });

  it("honors background-only mode and ignores disabled, archived, and orchestrator completions", () => {
    const done = completed(1000);
    for (const variant of [
      { done, settings: { when: "background", focusedThreadKey: running.threadKey } as const },
      { done, settings: { enabled: false } },
      { done: { ...done, archivedAt: isoAt(0) } },
      { done: { ...done, isOrchestrator: true } },
    ]) {
      const step = tracker(variant.settings);
      step(0, [running]);
      step(1000, [variant.done]);
      expect(step(dwell + 1000, [variant.done]).shouldPlay).toBe(false);
    }
    const background = tracker({ when: "background", focusedThreadKey: "some-other-thread" });
    background(0, [running]);
    background(1000, [done]);
    expect(background(dwell + 1000, [done]).shouldPlay).toBe(true);
  });

  it("coalesces completions that pass the dwell close together", () => {
    const step = tracker();
    const secondThreadKey = "env-1:thread-2";
    const secondRunning = { ...running, threadKey: secondThreadKey };
    const firstDone = completed(1000);
    const secondDone = { ...completed(1200), threadKey: secondThreadKey };
    step(0, [running, secondRunning]);
    step(1000, [firstDone, secondRunning]);
    step(1200, [firstDone, secondDone]);
    expect(step(dwell + 1000, [firstDone, secondDone]).shouldPlay).toBe(true);
    const coalesced = step(dwell + 1200, [firstDone, secondDone]);
    expect(coalesced.completedThreadKeys).toEqual([secondThreadKey]);
    expect(coalesced.shouldPlay).toBe(false);
  });

  it("suppresses a manual stop racing a completion and plays when a later turn finishes", () => {
    const step = tracker();
    step(0, [running]);
    markThreadManuallyStopped(running.threadKey, "turn-1", baseMs + 500);
    expect(step(1000, [completed(1000)]).nextCheckAtMs).toBeNull();
    expect(step(dwell + 1000, [completed(1000)]).shouldPlay).toBe(false);
    step(dwell + 2000, [
      { ...running, latestTurn: { turnId: "turn-2", state: "running", completedAt: null } },
    ]);
    const done = completed(dwell + 3000, "turn-2");
    step(dwell + 3000, [done]);
    expect(step(dwell * 2 + 3000, [done]).shouldPlay).toBe(true);
  });

  it("suppresses immediate or late Agent mode continuation and running background work", () => {
    const done = completed(1000);
    const queued = {
      ...done,
      pendingWork: { kind: "agent-continuation", state: "pending", since: isoAt(1000) },
    } satisfies TaskCompletionThreadSnapshot;
    const background = { ...done, hasRunningBackgroundTasks: true };
    for (const continuing of [queued, background]) {
      const immediate = tracker();
      immediate(0, [running]);
      expect(immediate(1000, [continuing]).nextCheckAtMs).toBeNull();
      expect(immediate(dwell + 1000, [done]).shouldPlay).toBe(false);

      const late = tracker();
      late(0, [running]);
      late(1000, [done]);
      expect(late(2000, [continuing]).nextCheckAtMs).toBeNull();
      expect(late(dwell + 1000, [done]).shouldPlay).toBe(false);
    }
  });

  it("suppresses a stopped provider turn that later reports completion", () => {
    const step = tracker();
    const done = completed(1000);
    step(0, [running]);
    step(1000, [{ ...done, sessionStatus: "stopped" }]);
    expect(step(2000, [done]).nextCheckAtMs).toBeNull();
    expect(step(dwell + 2000, [done]).shouldPlay).toBe(false);
  });

  it("suppresses a queued follow-up handoff while letting a later or steered turn finish", () => {
    const handoff = tracker();
    handoff(0, [running]);
    markThreadUserMessageSent(running.threadKey, baseMs + 500);
    expect(handoff(1000, [completed(1000)]).nextCheckAtMs).toBeNull();
    handoff(2000, [
      { ...running, latestTurn: { turnId: "turn-2", state: "running", completedAt: null } },
    ]);
    const followUp = completed(4000, "turn-2");
    handoff(4000, [followUp]);
    expect(handoff(dwell + 4000, [followUp]).shouldPlay).toBe(true);

    const steered = tracker();
    steered(0, [running]);
    markThreadUserMessageSent(running.threadKey, baseMs + 500);
    const done = completed(4000);
    steered(4000, [done]);
    expect(steered(dwell + 4000, [done]).shouldPlay).toBe(true);
  });
});
