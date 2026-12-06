import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AgentAvatarMood } from "./agentAppearance.ts";
import {
  AGENT_AVATAR_DRIFT,
  AGENT_AVATAR_PULSE,
  AGENT_AVATAR_SHAKE,
  AGENT_AVATAR_SURGE,
  AGENT_AVATAR_SWIRL,
  agentAvatarMoodGesture,
  hasAgentAvatarRestingMotion,
  isAgentAvatarMovingMood,
  scheduleAgentAvatarMotion,
  type AgentAvatarGesture,
} from "./agentAvatarMotion.ts";

const MOODS: ReadonlyArray<AgentAvatarMood> = [
  "idle",
  "working",
  "waiting",
  "blocked",
  "happy",
  "speaking",
  "sleeping",
];

describe("orb gestures", () => {
  it("uses the swirling galaxy motion for working and speaking, and distinct gestures for attention, blocked, and done", () => {
    expect(agentAvatarMoodGesture("working")).toBe(AGENT_AVATAR_SWIRL);
    expect(agentAvatarMoodGesture("speaking")).toBe(AGENT_AVATAR_SWIRL);
    expect(agentAvatarMoodGesture("waiting")).toBe(AGENT_AVATAR_PULSE);
    expect(agentAvatarMoodGesture("blocked")).toBe(AGENT_AVATAR_SHAKE);
    expect(agentAvatarMoodGesture("happy")).toBe(AGENT_AVATAR_SURGE);
    expect(isAgentAvatarMovingMood("working")).toBe(true);
    expect(isAgentAvatarMovingMood("speaking")).toBe(true);
    for (const mood of ["idle", "waiting", "blocked", "happy", "sleeping"] as const) {
      expect(isAgentAvatarMovingMood(mood)).toBe(false);
    }
  });

  it("turn the gas and the stars opposite ways, for depth", () => {
    for (const gesture of [AGENT_AVATAR_DRIFT, AGENT_AVATAR_SWIRL]) {
      expect(gesture.turn?.deep).toBeGreaterThan(0);
      expect(gesture.turn?.dust).toBeLessThan(0);
    }
    expect(AGENT_AVATAR_SWIRL.turn!.deep).toBeGreaterThan(AGENT_AVATAR_DRIFT.turn!.deep);
  });

  it("use transforms only, stay short and end where they began", () => {
    for (const mood of MOODS) {
      const gesture = agentAvatarMoodGesture(mood);
      if (!gesture) continue;
      expect(gesture.duration).toBeLessThanOrEqual(2_500);
      if (gesture.root) expect(gesture.root.at(-1)?.transform).toBe(gesture.root[0]?.transform);
    }
  });

  it("leave rest and sleep without an entrance", () => {
    expect(agentAvatarMoodGesture("idle")).toBeNull();
    expect(agentAvatarMoodGesture("sleeping")).toBeNull();
  });
});

describe("the avatar director", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const stage = (played: Array<AgentAvatarGesture> = []) => ({
    play: (gesture: AgentAvatarGesture) => void played.push(gesture),
    rest: vi.fn(),
  });

  it("runs one timer however many active avatars are showing, and none once they leave or rest", () => {
    const idleCancels = Array.from({ length: 10 }, (_, index) =>
      scheduleAgentAvatarMotion(`idle-${index}`, stage()),
    );
    expect(vi.getTimerCount()).toBe(0);
    for (const cancel of idleCancels) cancel();

    const cancels = Array.from({ length: 40 }, (_, index) =>
      scheduleAgentAvatarMotion(`agent-${index}`, stage(), { mood: () => "waiting" }),
    );
    expect(vi.getTimerCount()).toBe(1);
    for (const cancel of cancels) cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("spends the same motion budget for two hundred active avatars as for two", () => {
    const played: Array<AgentAvatarGesture> = [];
    const cancels = Array.from({ length: 200 }, (_, index) =>
      scheduleAgentAvatarMotion(`agent-${index}`, stage(played), { mood: () => "waiting" }),
    );
    vi.advanceTimersByTime(60_000);
    expect(played.length).toBeGreaterThan(0);
    expect(played.length).toBeLessThanOrEqual(25);
    for (const cancel of cancels) cancel();
  });

  it("keeps every orb still most of the time, however busy they are", () => {
    // Motion redraws the window at the display's rate; a move every 2.5 s kept
    // it redrawing ~96% of the time with just two agents online.
    const played: Array<AgentAvatarGesture> = [];
    const cancels = Array.from({ length: 6 }, (_, index) =>
      scheduleAgentAvatarMotion(`agent-${index}`, stage(played), { mood: () => "working" }),
    );
    vi.advanceTimersByTime(120_000);
    const movingMs = played.reduce((total, gesture) => total + gesture.duration, 0);
    expect(movingMs / 120_000).toBeLessThan(0.3);
    expect(played.length).toBeGreaterThan(0);
    for (const cancel of cancels) cancel();
  });

  it("keeps idle and happy orbs completely still, swirls while busy, and asks for attention when waiting", () => {
    const seen = (mood: AgentAvatarMood) => {
      const played: Array<AgentAvatarGesture> = [];
      const cancel = scheduleAgentAvatarMotion("agent", stage(played), { mood: () => mood });
      vi.advanceTimersByTime(30_000);
      cancel();
      return new Set(played.map((gesture) => gesture.name));
    };
    expect(hasAgentAvatarRestingMotion("idle")).toBe(false);
    expect(hasAgentAvatarRestingMotion("happy")).toBe(false);
    expect(hasAgentAvatarRestingMotion("sleeping")).toBe(false);
    expect(hasAgentAvatarRestingMotion("working")).toBe(true);
    expect(hasAgentAvatarRestingMotion("waiting")).toBe(true);
    expect(seen("idle")).toEqual(new Set());
    expect(seen("happy")).toEqual(new Set());
    expect(seen("working")).toEqual(new Set([AGENT_AVATAR_SWIRL.name]));
    expect(seen("waiting")).toEqual(new Set([AGENT_AVATAR_PULSE.name]));
  });

  it("leaves a sleeping orb still", () => {
    const played: Array<AgentAvatarGesture> = [];
    const cancel = scheduleAgentAvatarMotion("agent", stage(played), { mood: () => "sleeping" });
    vi.advanceTimersByTime(60_000);
    cancel();
    expect(played).toEqual([]);
  });

  it("returns to rest when cancelled", () => {
    const watching = stage();
    scheduleAgentAvatarMotion("agent", watching)();
    expect(watching.rest).toHaveBeenCalledOnce();
  });
});
