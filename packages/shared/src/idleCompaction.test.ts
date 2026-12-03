import { describe, expect, it } from "vite-plus/test";

import {
  IDLE_COMPACTION_LEAD_MS,
  compactsBeforeNextMessage,
  idleCompactionDueAtMs,
  idleCompactionReasonOf,
  latestIdleCompactionReading,
  type IdleCompactionReading,
} from "./idleCompaction.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A reading taken at `atMs`, of a request that began there and whose cache lasts `ttlMs`. */
const reading = (usedTokens: number, atMs: number, ttlMs?: number): IdleCompactionReading => ({
  usedTokens,
  atMs,
  ...(ttlMs !== undefined ? { cacheExpiresAtMs: atMs + ttlMs } : {}),
});
const claude = { driver: "claudeAgent", mode: "onReturn", exempt: false } as const;

describe("compacting before the next message", () => {
  it("compacts a large thread once its cache has lapsed", () => {
    const big = reading(512_000, 0, HOUR);
    expect(compactsBeforeNextMessage({ ...claude, reading: big, nowMs: 59 * MINUTE })).toBe(false);
    expect(compactsBeforeNextMessage({ ...claude, reading: big, nowMs: HOUR })).toBe(true);
  });

  it("counts the cache from the start of the last request, not from the reading", () => {
    // A ten-minute reply: the cache was last refreshed when it began.
    const slowReply: IdleCompactionReading = {
      usedTokens: 512_000,
      atMs: 10 * MINUTE,
      cacheExpiresAtMs: HOUR,
    };
    expect(compactsBeforeNextMessage({ ...claude, reading: slowReply, nowMs: HOUR })).toBe(true);
    expect(
      idleCompactionDueAtMs({ ...claude, mode: "beforeCacheExpires", reading: slowReply }),
    ).toBe(HOUR - IDLE_COMPACTION_LEAD_MS);
  });

  it("goes by the lifetime the provider reported, or an hour when it reported none", () => {
    expect(
      compactsBeforeNextMessage({
        ...claude,
        reading: reading(512_000, 0, 5 * MINUTE),
        nowMs: 6 * MINUTE,
      }),
    ).toBe(true);
    const unknown = reading(512_000, 0);
    expect(compactsBeforeNextMessage({ ...claude, reading: unknown, nowMs: 30 * MINUTE })).toBe(
      false,
    );
    expect(compactsBeforeNextMessage({ ...claude, reading: unknown, nowMs: 2 * HOUR })).toBe(true);
  });

  it("leaves small threads, other providers, kept threads and the off setting alone", () => {
    const stale = { reading: reading(512_000, 0, HOUR), nowMs: 3 * HOUR };
    expect(
      compactsBeforeNextMessage({ ...claude, reading: reading(150_000, 0, HOUR), nowMs: 3 * HOUR }),
    ).toBe(false);
    expect(compactsBeforeNextMessage({ ...claude, ...stale, driver: "codex" })).toBe(false);
    expect(compactsBeforeNextMessage({ ...claude, ...stale, exempt: true })).toBe(false);
    expect(compactsBeforeNextMessage({ ...claude, ...stale, mode: "off" })).toBe(false);
    expect(compactsBeforeNextMessage({ ...claude, reading: null, nowMs: 3 * HOUR })).toBe(false);
    // The ahead-of-expiry mode still compacts on return when it missed its chance.
    expect(compactsBeforeNextMessage({ ...claude, ...stale, mode: "beforeCacheExpires" })).toBe(
      true,
    );
  });
});

describe("compacting ahead of expiry", () => {
  const ahead = { ...claude, mode: "beforeCacheExpires" } as const;

  it("starts a few minutes before an hour-long cache lapses", () => {
    expect(idleCompactionDueAtMs({ ...ahead, reading: reading(512_000, 1_000, HOUR) })).toBe(
      1_000 + HOUR - IDLE_COMPACTION_LEAD_MS,
    );
  });

  it("does nothing for a short cache, an unknown one, or another mode", () => {
    expect(
      idleCompactionDueAtMs({ ...ahead, reading: reading(512_000, 0, 5 * MINUTE) }),
    ).toBeNull();
    expect(idleCompactionDueAtMs({ ...ahead, reading: reading(512_000, 0) })).toBeNull();
    expect(idleCompactionDueAtMs({ ...claude, reading: reading(512_000, 0, HOUR) })).toBeNull();
    expect(idleCompactionDueAtMs({ ...ahead, reading: reading(90_000, 0, HOUR) })).toBeNull();
    expect(
      idleCompactionDueAtMs({ ...ahead, exempt: true, reading: reading(512_000, 0, HOUR) }),
    ).toBeNull();
  });
});

describe("reading a thread's context size", () => {
  const row = (createdAt: string, payload: unknown, kind = "context-window.updated") => ({
    kind,
    payload,
    createdAt,
  });

  it("takes the newest reading and its cache lifetime", () => {
    expect(
      latestIdleCompactionReading([
        row("2026-11-10T10:00:00.000Z", { usedTokens: 100_000 }),
        row("2026-11-10T11:00:00.000Z", {
          usedTokens: 420_000,
          promptCacheExpiresAt: "2026-11-10T11:58:30.000Z",
        }),
        row("2026-11-10T11:00:05.000Z", { text: "done" }, "tool.completed"),
      ]),
    ).toEqual({
      usedTokens: 420_000,
      atMs: Date.parse("2026-11-10T11:00:00.000Z"),
      cacheExpiresAtMs: Date.parse("2026-11-10T11:58:30.000Z"),
    });
  });

  it("skips a subagent's own usage and rows it cannot read", () => {
    expect(
      latestIdleCompactionReading([
        row("2026-11-10T10:00:00.000Z", { usedTokens: 300_000 }),
        row("2026-11-10T10:05:00.000Z", { usedTokens: 900_000, toolUses: 4 }),
        row("not a date", { usedTokens: 1 }),
      ]),
    ).toEqual({ usedTokens: 300_000, atMs: Date.parse("2026-11-10T10:00:00.000Z") });
    expect(latestIdleCompactionReading([])).toBeNull();
  });
});

describe("why a compaction ran", () => {
  it("reads the reason from a compaction row", () => {
    expect(idleCompactionReasonOf({ idleCompaction: "onReturn" })).toBe("onReturn");
    expect(idleCompactionReasonOf({ idleCompaction: "beforeCacheExpires" })).toBe(
      "beforeCacheExpires",
    );
    expect(idleCompactionReasonOf({ compact_metadata: { trigger: "auto" } })).toBeUndefined();
    expect(idleCompactionReasonOf(undefined)).toBeUndefined();
  });
});
