// @vitest-environment happy-dom

import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildSharedBackendPaletteItems } from "./sharedBackendPaletteItems";

const NOW = IsoDateTime.make("2026-12-15T12:00:00.000Z");

const snapshot: SharedBackendStatusSnapshot = {
  chatMode: "shared-backend",
  updatedAt: NOW,
  pools: [
    {
      poolId: SharedBackendPoolId.make("pool-1"),
      instanceId: ProviderInstanceId.make("antigravity"),
      trustBoundaryKey: "default",
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      },
      state: "active",
      maxActiveThreads: 4,
      activeThreadIds: [ThreadId.make("t1")],
      queuedThreadIds: [],
      completedTurns: 2,
      contextTokens: 20_000,
      contextLimitTokens: 300_000,
      cacheHitRate: 0.75,
      anchorCwd: "/Users/me/acme",
      activeWorktreeCount: 1,
      startedAt: NOW,
      updatedAt: NOW,
      lastError: null,
    },
  ],
  threads: [],
};

describe("buildSharedBackendPaletteItems", () => {
  it("offers switching to Shared Backend Mode when currently in Standard mode", async () => {
    const onSetChatMode = vi.fn(async () => undefined);
    const items = buildSharedBackendPaletteItems({
      settings: {
        chatMode: "standard",
        sharedBackend: DEFAULT_SERVER_SETTINGS.sharedBackend,
      },
      snapshot: null,
      onSetChatMode,
      onSetConcurrency: vi.fn(async () => undefined),
      onRotatePools: vi.fn(async () => undefined),
    });

    expect(items).toHaveLength(1);
    const enableItem = items[0]!;
    expect(enableItem.kind).toBe("action");
    expect(enableItem.title).toBe("Switch to Shared Backend Mode");
    if (enableItem.kind === "action") {
      await enableItem.run();
    }
    expect(onSetChatMode).toHaveBeenCalledWith("shared-backend");
  });

  it("offers Standard reverse-state, live concurrency submenu, and pool rotation in Shared Backend mode", async () => {
    const onSetChatMode = vi.fn(async () => undefined);
    const onSetConcurrency = vi.fn(async () => undefined);
    const onRotatePools = vi.fn(async () => undefined);

    const items = buildSharedBackendPaletteItems({
      settings: {
        chatMode: "shared-backend",
        sharedBackend: {
          ...DEFAULT_SERVER_SETTINGS.sharedBackend,
          maxActiveThreads: 4,
        },
      },
      snapshot,
      onSetChatMode,
      onSetConcurrency,
      onRotatePools,
    });

    expect(items.map((item) => item.title)).toEqual([
      "Switch to Standard Chat Mode",
      "Set Shared Backend concurrency...",
      "Rotate active Shared Backend pools",
    ]);

    const disableItem = items[0]!;
    if (disableItem.kind === "action") {
      await disableItem.run();
    }
    expect(onSetChatMode).toHaveBeenCalledWith("standard");

    const concurrencySubmenu = items[1]!;
    expect(concurrencySubmenu.kind).toBe("submenu");
    if (concurrencySubmenu.kind === "submenu") {
      const eightSlots = concurrencySubmenu.groups[0]!.items.find(
        (entry) => entry.value === "action:shared-backend:concurrency:8",
      );
      expect(eightSlots).toBeDefined();
      if (eightSlots?.kind === "action") {
        await eightSlots.run();
      }
      expect(onSetConcurrency).toHaveBeenCalledWith(8);
    }

    const rotateItem = items[2]!;
    if (rotateItem.kind === "action") {
      await rotateItem.run();
    }
    expect(onRotatePools).toHaveBeenCalledTimes(1);
  });
});
