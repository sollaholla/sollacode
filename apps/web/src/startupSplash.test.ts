import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  markStartupChatMounted,
  resetStartupChatMountForTest,
  startupRouteShowsChatView,
  waitForStartupChatMount,
} from "./startupSplash";

describe("startupRouteShowsChatView", () => {
  it("waits for the chat view on conversation and landing pages", () => {
    expect(startupRouteShowsChatView("/")).toBe(true);
    expect(startupRouteShowsChatView("/env-1/thread-1")).toBe(true);
    expect(startupRouteShowsChatView("/draft/draft-1")).toBe(true);
  });

  it("does not wait for it where the first screen is something else", () => {
    expect(startupRouteShowsChatView("/settings")).toBe(false);
    expect(startupRouteShowsChatView("/settings/general")).toBe(false);
    expect(startupRouteShowsChatView("/agents/agent-1")).toBe(false);
    expect(startupRouteShowsChatView("/pair")).toBe(false);
    expect(startupRouteShowsChatView("/orchestrator")).toBe(false);
    // A thread whose id merely starts with a reserved word is still a thread.
    expect(startupRouteShowsChatView("/settings-env/thread-1")).toBe(true);
  });
});

describe("startupChatMount coordination", () => {
  afterEach(() => {
    resetStartupChatMountForTest();
    vi.useRealTimers();
  });

  it("resolves immediately once the chat screen has already mounted", async () => {
    markStartupChatMounted();
    await expect(waitForStartupChatMount(500)).resolves.toBeUndefined();
  });

  it("waits until markStartupChatMounted fires", async () => {
    let resolved = false;
    const waiting = waitForStartupChatMount(500).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    markStartupChatMounted();
    await waiting;
    expect(resolved).toBe(true);
  });

  it("falls back after the bounded timeout so the splash can never hang", async () => {
    vi.useFakeTimers();
    let resolved = false;
    const waiting = waitForStartupChatMount(800).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(799);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(resolved).toBe(true);
  });
});
