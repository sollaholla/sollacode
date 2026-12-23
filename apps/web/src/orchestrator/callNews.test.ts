import { ORCHESTRATOR_THREAD_ID } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createCallNews, isWorkOfCall, QUIET_MS, QUIET_WHILE_WORKING_MS } from "./callNews";
import type { OrchestratorEventKind, ThreadSnapshot } from "./events";

const news = (title: string, kind: OrchestratorEventKind = "thread-finished") => ({
  kind,
  title,
  threadKey: `env:${title}`,
  outcome: "completed" as const,
});

function call(options: { connected?: boolean; stillTrue?: (title: string) => boolean } = {}) {
  const said: Array<string> = [];
  const state = { connected: options.connected ?? true };
  const callNews = createCallNews({
    say: (text) => {
      if (state.connected) said.push(text);
      return state.connected;
    },
    stillTrue: ({ title }) => options.stillTrue?.(title) ?? true,
  });
  callNews.begin();
  return { callNews, said, state };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createCallNews", () => {
  it("says news at once in a quiet call", () => {
    const { callNews } = call();
    vi.advanceTimersByTime(QUIET_MS);
    expect(callNews.take(news("Terrain tiles"), false)).toBe("say");
  });

  it("holds it while the person waits, then offers it in one sentence", () => {
    const { callNews, said } = call();
    callNews.setAwaitingAnswer(true);
    callNews.setWorking(true);
    expect(callNews.take(news("Terrain tiles"), false)).toBe("hold");
    expect(callNews.take(news("Pricing page", "approval-needed"), false)).toBe("hold");
    expect(callNews.take(news("Flights"), false)).toBe("hold");
    expect(callNews.take(news("Release notes"), false)).toBe("hold");
    vi.advanceTimersByTime(10 * 60_000);
    expect(said).toEqual([]);

    // The answer arrives and is read out.
    callNews.setAwaitingAnswer(false);
    callNews.setWorking(false);
    callNews.setSpeaking(true);
    vi.advanceTimersByTime(20_000);
    expect(said).toEqual([]);
    callNews.setSpeaking(false);
    vi.advanceTimersByTime(QUIET_MS - 1);
    expect(said).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(said).toHaveLength(1);
    // What needs the person comes first, and the rest is only counted.
    expect(said[0]).toContain(
      '"Pricing page" needs an approval, "Terrain tiles" finished and 2 other chats have news.',
    );
    expect(said[0]).toContain("ask whether they want to hear more");
    vi.advanceTimersByTime(60 * 60_000);
    expect(said).toHaveLength(1);
  });

  it("starts the wait again whenever someone speaks", () => {
    const { callNews, said } = call();
    callNews.take(news("Terrain tiles"), false);
    vi.advanceTimersByTime(QUIET_MS - 1);
    callNews.heard();
    vi.advanceTimersByTime(QUIET_MS - 1);
    expect(said).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(said).toHaveLength(1);
  });

  it("leaves a long job more room once its first answer is given", () => {
    const { callNews, said } = call();
    callNews.setWorking(true);
    callNews.take(news("Terrain tiles"), false);
    vi.advanceTimersByTime(QUIET_WHILE_WORKING_MS - 1);
    expect(said).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(said).toHaveLength(1);
  });

  it("never holds what the person asked for on this call", () => {
    const { callNews } = call();
    callNews.setAwaitingAnswer(true);
    callNews.setWanted(false);
    expect(callNews.take(news("My game", "input-needed"), true)).toBe("say");
  });

  it("says no other news for the rest of the call once the person asks, even after a reconnect", () => {
    const { callNews, said } = call();
    callNews.setAwaitingAnswer(true);
    callNews.take(news("Terrain tiles"), false);
    callNews.setWanted(false);
    callNews.setAwaitingAnswer(false);
    callNews.begin();
    expect(callNews.take(news("Flights"), false)).toBe("drop");
    vi.advanceTimersByTime(10 * 60_000);
    expect(said).toEqual([]);
    // The next call starts with it on again.
    callNews.end();
    callNews.begin();
    expect(callNews.take(news("Flights"), false)).toBe("hold");
  });

  it("drops news that is no longer true, and keeps the latest of each chat", () => {
    const { callNews, said } = call({ stillTrue: (title) => title !== "Pricing page" });
    callNews.take(news("Pricing page", "approval-needed"), false);
    callNews.take(news("Flights", "input-needed"), false);
    callNews.take(news("Flights"), false);
    vi.advanceTimersByTime(QUIET_MS);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('other chats: "Flights" finished.');
  });

  it("keeps held news through a dropped connection", () => {
    const { callNews, said, state } = call({ connected: false });
    callNews.take(news("Terrain tiles"), false);
    vi.advanceTimersByTime(QUIET_MS);
    expect(said).toEqual([]);
    state.connected = true;
    callNews.begin();
    vi.advanceTimersByTime(QUIET_MS);
    expect(said).toHaveLength(1);
  });

  it("says nothing more once the call has ended", () => {
    const { callNews, said } = call();
    callNews.take(news("Terrain tiles"), false);
    callNews.end();
    vi.advanceTimersByTime(10 * 60_000);
    expect(said).toEqual([]);
  });
});

describe("isWorkOfCall", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString();
  const started = Date.parse(at(10));
  const thread = (threadId: string, over: Partial<ThreadSnapshot>) =>
    [
      `env:${threadId}`,
      {
        environmentId: "env",
        threadId,
        createdAt: at(11),
        startedByThreadId: null,
        sideChatParentThreadId: null,
        ...over,
      } as ThreadSnapshot,
    ] as const;
  const world = new Map([
    thread("game", { startedByThreadId: ORCHESTRATOR_THREAD_ID }),
    thread("side", { sideChatParentThreadId: ORCHESTRATOR_THREAD_ID, createdAt: at(1) }),
    thread("from-side", { startedByThreadId: "side" }),
    thread("older", { startedByThreadId: ORCHESTRATOR_THREAD_ID, createdAt: at(9) }),
    thread("person", {}),
    thread("elsewhere", { startedByThreadId: "person" }),
  ]);
  const ofCall = (id: string) => isWorkOfCall(world, `env:${id}`, started);

  it("is what the orchestrator or its side chats started since the call began", () => {
    expect(["game", "from-side"].map(ofCall)).toEqual([true, true]);
    expect(["side", "older", "person", "elsewhere", "missing"].map(ofCall)).toEqual(
      Array.from({ length: 5 }, () => false),
    );
    expect(isWorkOfCall(world, "env:game", null)).toBe(false);
  });
});
