import { EventId, type OrchestrationThreadActivity, TurnId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { digestProviderUsage, type LedgerTurn, MAX_LEDGER_TURNS } from "./providerUsageLedger";

const KEY = "solla:provider-usage-ledger:v1";
const START = Date.parse("2026-09-01T12:00:00.000Z");

function activity(id: number, cost?: number): OrchestrationThreadActivity {
  const kind = cost === undefined ? "context-window.updated" : "turn.completed";
  return {
    id: EventId.make(`${kind}-${id}`),
    turnId: TurnId.make(String(id)),
    tone: "info",
    kind,
    summary: kind,
    createdAt: new Date(START + id).toISOString(),
    payload:
      cost === undefined ? { lastInputTokens: id, lastOutputTokens: 2 } : { totalCostUsd: cost },
  };
}

function savedTurn(id: number): LedgerTurn {
  return {
    driver: "codex",
    at: new Date(START + id).toISOString(),
    inputTokens: id,
    cachedInputTokens: 0,
    outputTokens: 2,
    reasoningTokens: 0,
    costUsd: null,
  };
}

function installStorage(turns: Record<string, LedgerTurn> = {}) {
  const entries = new Map([
    ["draft", "unsent"],
    ["settings", "dark"],
    ["pairing", "paired"],
    [KEY, JSON.stringify({ state: { ledger: { version: 1, turns } }, version: 0 })],
  ]);
  const storage = {
    entries,
    maxChars: Infinity,
    getItem: vi.fn((key: string) => entries.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      if (value.length > storage.maxChars) {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      }
      entries.set(key, value);
    }),
    removeItem: vi.fn((key: string) => entries.delete(key)),
    clear: vi.fn(() => entries.clear()),
  };
  vi.stubGlobal("localStorage", storage);
  return storage;
}

async function loadStore() {
  vi.resetModules();
  return (await import("./providerUsageLedgerStore")).useProviderUsageLedgerStore;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("provider usage persistence", () => {
  it("skips writes and notifications when a full ledger evicts only the replayed turn", async () => {
    const storage = installStorage();
    const store = await loadStore();
    const { recordActivities } = store.getState();
    const subscriber = vi.fn();
    const unsubscribe = store.subscribe(subscriber);
    recordActivities(
      "codex",
      Array.from({ length: MAX_LEDGER_TURNS }, (_, i) => activity(i + 1)),
    );
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(subscriber).toHaveBeenCalledTimes(1);

    recordActivities("codex", [activity(0)]);
    unsubscribe();
    expect.soft(storage.setItem).toHaveBeenCalledTimes(1);
    expect.soft(subscriber).toHaveBeenCalledTimes(1);
  });

  it("keeps recording and clearing in memory, then saves the latest state on an unchanged replay", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const storage = installStorage({
      "codex:1": { ...savedTurn(1), costUsd: 0.25 },
      "grok:1": { ...savedTurn(1), driver: "grok" },
    });
    const original = new Map(storage.entries);
    storage.maxChars = 0;
    const store = await loadStore();
    const { recordActivities, clearDriver } = store.getState();
    const usage = () => digestProviderUsage(store.getState().ledger, "codex").allTime;
    expect(usage()).toMatchObject({ turns: 1, inputTokens: 1, costUsd: 0.25 });

    const turns = [activity(2), activity(2, 0), activity(3, 0.5)];
    recordActivities("codex", turns);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    for (let id = 4; id <= 30; id++) {
      recordActivities("codex", turns);
      recordActivities("codex", [activity(id)]);
    }
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    expect(usage()).toMatchObject({ turns: 30, inputTokens: 462, outputTokens: 58, costUsd: 0.75 });

    vi.setSystemTime(Date.now() + 30_000);
    clearDriver("grok");
    expect(storage.setItem).toHaveBeenCalledTimes(4);
    expect(store.getState().ledger.turns["grok:1"]).toBeUndefined();
    expect(store.getState().ledger.turns["codex:1"]?.costUsd).toBe(0.25);
    expect(storage.entries).toEqual(original);

    storage.maxChars = Infinity;
    recordActivities("codex", [activity(31)]);
    vi.setSystemTime(Date.now() + 29_999);
    recordActivities("codex", turns);
    expect(storage.setItem).toHaveBeenCalledTimes(4);
    const subscriber = vi.fn();
    const unsubscribe = store.subscribe(subscriber);
    vi.setSystemTime(Date.now() + 1);
    recordActivities("codex", turns);
    clearDriver("grok");
    recordActivities("codex", turns);
    expect(subscriber).not.toHaveBeenCalled();
    unsubscribe();
    expect(storage.setItem).toHaveBeenCalledTimes(5);
    expect(storage.setItem.mock.calls.every(([key]) => key === KEY)).toBe(true);
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.clear).not.toHaveBeenCalled();
    expect(storage.entries.get(KEY)).not.toEqual(original.get(KEY));

    const restored = await loadStore();
    expect(restored.getState().ledger).toEqual(store.getState().ledger);
    restored.getState().recordActivities("codex", turns);
    expect(storage.setItem).toHaveBeenCalledTimes(5);
    restored.getState().recordActivities("codex", [activity(3)]);
    expect(storage.setItem).toHaveBeenCalledTimes(6);
    const { ledger } = restored.getState();
    expect(ledger.turns["codex:2"]).toEqual({ ...savedTurn(2), costUsd: 0 });
    expect(ledger.turns["codex:3"]).toEqual({ ...savedTurn(3), costUsd: 0.5 });
    expect(digestProviderUsage(ledger, "codex").allTime).toEqual({
      turns: 31,
      inputTokens: 496,
      cachedInputTokens: 0,
      outputTokens: 62,
      reasoningTokens: 0,
      costUsd: 0.75,
    });
  });

  it("retries with the newest whole turns and restores more history when space returns", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const storage = installStorage();
    storage.maxChars = 500;
    const store = await loadStore();
    const activities = [
      activity(4, 0),
      activity(5, 0.5),
      activity(2),
      activity(4),
      activity(1),
      activity(3),
    ];
    store.getState().recordActivities("codex", activities);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    const live = store.getState().ledger.turns;
    expect(Object.keys(live)).toHaveLength(5);
    expect(live["codex:4"]).toEqual({ ...savedTurn(4), costUsd: 0 });
    expect(live["codex:5"]).toMatchObject({ inputTokens: 0, costUsd: 0.5 });
    const limited = await loadStore();
    expect(limited.getState().ledger.turns).toEqual({
      "codex:5": live["codex:5"],
      "codex:4": live["codex:4"],
    });

    store.getState().recordActivities("codex", [activity(6)]);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    storage.maxChars = Infinity;
    vi.setSystemTime(Date.now() + 30_000);
    store.getState().recordActivities("codex", activities);
    expect(storage.setItem).toHaveBeenCalledTimes(3);
    expect((await loadStore()).getState().ledger).toEqual(store.getState().ledger);
  });

  it("reads a full legacy ledger but caps the saved copy at 512 KiB in UTF-16", async () => {
    const turns = Array.from(
      { length: MAX_LEDGER_TURNS },
      (_, id) => [`codex:${id}`, savedTurn(id)] as const,
    );
    const storage = installStorage(Object.fromEntries(turns));
    const store = await loadStore();
    expect(Object.keys(store.getState().ledger.turns)).toHaveLength(MAX_LEDGER_TURNS);
    store.getState().recordActivities("codex", [activity(MAX_LEDGER_TURNS)]);
    expect(Object.keys(store.getState().ledger.turns)).toHaveLength(MAX_LEDGER_TURNS);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(storage.entries.get(KEY)!.length * 2).toBeLessThanOrEqual(512 * 1024);
    const restored = (await loadStore()).getState().ledger.turns;
    const count = Object.keys(restored).length;
    expect(count).toBeGreaterThan(1);
    expect(count).toBeLessThan(MAX_LEDGER_TURNS);
    const newest = Object.entries(store.getState().ledger.turns).slice(-count);
    expect(restored).toEqual(Object.fromEntries(newest));
  });

  it("skips serialization during cooldown and retries even an empty ledger after a failed clear", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const storage = installStorage({ "codex:1": savedTurn(1) });
    storage.maxChars = 0;
    const store = await loadStore();
    const { clearDriver, recordActivities } = store.getState();
    clearDriver("codex");
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const next = activity(2);
    const serialize = vi.spyOn(JSON, "stringify");
    recordActivities("codex", [next]);
    clearDriver("codex");
    expect(serialize).not.toHaveBeenCalled();
    serialize.mockRestore();
    expect(store.getState().ledger.turns).toEqual({});
    storage.maxChars = Infinity;
    vi.setSystemTime(Date.now() + 30_000);
    clearDriver("codex");
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    expect((await loadStore()).getState().ledger.turns).toEqual({});
  });

  it("treats invalid history and denied storage access as unavailable", async () => {
    const storage = installStorage();
    storage.entries.set(KEY, '{"version":0,"state":{"ledger":{"version":1,"turns":{"bad":null}}}}');
    expect((await loadStore()).getState().ledger.turns).toEqual({});
    const denied = () => {
      throw new DOMException("Access denied", "SecurityError");
    };
    storage.getItem.mockImplementation(denied);
    storage.setItem.mockImplementation(denied);
    storage.removeItem.mockImplementation(denied);
    const store = await loadStore();
    store.getState().recordActivities("codex", [activity(1), activity(2)]);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(store.getState().ledger.turns["codex:2"]).toEqual(savedTurn(2));
    store.persist.clearStorage();
    expect(storage.removeItem).toHaveBeenCalledWith(KEY);
  });
});
