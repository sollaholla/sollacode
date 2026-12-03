import type { PreviewOpenInput, PreviewSessionSnapshot, ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  applyPreviewServerEvent,
  readThreadPreviewState,
  resetPreviewStateForTests,
} from "~/previewStateStore";

import { openPreviewSession } from "./openPreviewSession";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "tab-1",
  navStatus: {
    _tag: "Loading",
    url: "https://t3.chat/",
    title: "",
  },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-06-11T23:00:00.000Z",
};

beforeEach(resetPreviewStateForTests);

describe("openPreviewSession", () => {
  it("creates an idle tab without recording a recently visited URL", async () => {
    const idleSnapshot: PreviewSessionSnapshot = {
      ...snapshot,
      tabId: "tab-blank",
      navStatus: { _tag: "Idle" },
    };
    const open = vi.fn(async (_input: PreviewOpenInput) => AsyncResult.success(idleSnapshot));

    await openPreviewSession({
      openPreview: ({ input }) => open(input),
      threadRef,
    });

    expect(open).toHaveBeenCalledWith({ threadId: "thread-1" });
    expect(readThreadPreviewState(threadRef).snapshot).toEqual(idleSnapshot);
    expect(readThreadPreviewState(threadRef).recentlySeenUrls).toEqual([]);
  });

  it("applies the RPC response without waiting for a preview event", async () => {
    const open = vi.fn(async (_input: PreviewOpenInput) => AsyncResult.success(snapshot));

    await openPreviewSession({
      openPreview: ({ input }) => open(input),
      threadRef,
      url: "t3.chat",
    });

    expect(open).toHaveBeenCalledWith({ threadId: "thread-1", url: "t3.chat" });
    expect(readThreadPreviewState(threadRef).snapshot).toEqual(snapshot);
    expect(readThreadPreviewState(threadRef).recentlySeenUrls).toEqual(["https://t3.chat/"]);
  });

  it("returns failures without mutating preview state", async () => {
    const failure = new Error("preview unavailable");

    const result = await openPreviewSession({
      openPreview: async () => AsyncResult.failure(Cause.fail(failure)),
      threadRef,
      url: "t3.chat",
    });

    expect(result._tag).toBe("Failure");
    expect(readThreadPreviewState(threadRef).snapshot).toBeNull();
    expect(readThreadPreviewState(threadRef).recentlySeenUrls).toEqual([]);
  });

  it("keeps simulator backing sessions out of Browser activeTabId and recentlySeenUrls", async () => {
    const simMeta = {
      platform: "ios" as const,
      deviceId: "SIM-1",
      deviceName: "iPhone 17 Pro",
      deviceKind: "phone" as const,
    };
    const simSnapshot: PreviewSessionSnapshot = {
      ...snapshot,
      tabId: "tab-sim",
      navStatus: {
        _tag: "Loading",
        url: "http://127.0.0.1:41234/",
        title: "",
      },
      simulator: simMeta,
    };
    const open = vi.fn(async (_input: PreviewOpenInput) => AsyncResult.success(simSnapshot));

    await openPreviewSession({
      openPreview: ({ input }) => open(input),
      threadRef,
      url: "http://127.0.0.1:41234/",
      simulator: simMeta,
    });

    expect(open).toHaveBeenCalledWith({
      threadId: "thread-1",
      url: "http://127.0.0.1:41234/",
      simulator: simMeta,
    });
    const state = readThreadPreviewState(threadRef);
    expect(state.sessions["tab-sim"]).toEqual(simSnapshot);
    expect(state.hostedSessions["tab-sim"]).toEqual(simSnapshot);
    expect(state.activeTabId).toBeNull();
    expect(state.snapshot).toBeNull();
    expect(state.recentlySeenUrls).toEqual([]);
  });

  it("preserves local simulator metadata when an older server omits snapshot.simulator", async () => {
    const simMeta = {
      platform: "ios" as const,
      deviceId: "SIM-LEGACY",
      deviceName: "iPhone 16",
      deviceKind: "phone" as const,
    };
    const legacySnapshot: PreviewSessionSnapshot = {
      ...snapshot,
      tabId: "tab-legacy-sim",
      navStatus: {
        _tag: "Loading",
        url: "http://127.0.0.1:41999/",
        title: "",
      },
    };
    const open = vi.fn(async (_input: PreviewOpenInput) => AsyncResult.success(legacySnapshot));

    const outcome = await openPreviewSession({
      openPreview: ({ input }) => open(input),
      threadRef,
      url: "http://127.0.0.1:41999/",
      simulator: simMeta,
    });

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.value.simulator).toEqual(simMeta);
    }
    const afterOpen = readThreadPreviewState(threadRef);
    expect(afterOpen.sessions["tab-legacy-sim"]?.simulator).toEqual(simMeta);
    expect(afterOpen.activeTabId).toBeNull();
    expect(afterOpen.snapshot).toBeNull();
    expect(afterOpen.recentlySeenUrls).toEqual([]);

    // Subsequent events from the older server without `simulator` keep the local tag.
    applyPreviewServerEvent(threadRef, {
      type: "navigated",
      serverEpoch: "epoch-legacy",
      revision: 1,
      threadId: threadRef.threadId,
      tabId: "tab-legacy-sim",
      snapshot: {
        ...legacySnapshot,
        navStatus: {
          _tag: "Success",
          url: "http://127.0.0.1:41999/",
          title: "serve-sim",
        },
        updatedAt: "2026-06-11T23:00:05.000Z",
      },
      createdAt: "2026-06-11T23:00:05.000Z",
    });

    const afterEvent = readThreadPreviewState(threadRef);
    expect(afterEvent.sessions["tab-legacy-sim"]?.simulator).toEqual(simMeta);
    expect(afterEvent.activeTabId).toBeNull();
    expect(afterEvent.recentlySeenUrls).toEqual([]);
  });

  it("scrubs loopback URL and restores Browser activeTabId if an older server's WS opened event beats RPC", async () => {
    const simMeta = {
      platform: "ios" as const,
      deviceId: "SIM-RACE",
      deviceName: "iPhone 17 Pro",
      deviceKind: "phone" as const,
    };
    const legacyOpenedSnapshot: PreviewSessionSnapshot = {
      ...snapshot,
      tabId: "tab-legacy-race",
      navStatus: {
        _tag: "Loading",
        url: "http://127.0.0.1:42555/",
        title: "",
      },
    };
    const open = vi.fn(async (_input: PreviewOpenInput) => {
      // Simulate older server broadcasting WS "opened" and a redirected "navigated"
      // without `simulator` before the `openPreview` RPC settles.
      applyPreviewServerEvent(threadRef, {
        type: "opened",
        serverEpoch: "epoch-legacy",
        revision: 1,
        threadId: threadRef.threadId,
        tabId: "tab-legacy-race",
        snapshot: legacyOpenedSnapshot,
        createdAt: legacyOpenedSnapshot.updatedAt,
      });
      applyPreviewServerEvent(threadRef, {
        type: "navigated",
        serverEpoch: "epoch-legacy",
        revision: 2,
        threadId: threadRef.threadId,
        tabId: "tab-legacy-race",
        snapshot: {
          ...legacyOpenedSnapshot,
          navStatus: {
            _tag: "Success",
            url: "http://127.0.0.1:42555/stream",
            title: "serve-sim",
          },
          updatedAt: "2026-06-11T23:00:05.000Z",
        },
        createdAt: "2026-06-11T23:00:05.000Z",
      });
      return AsyncResult.success(legacyOpenedSnapshot);
    });

    await openPreviewSession({
      openPreview: ({ input }) => open(input),
      threadRef,
      url: "http://127.0.0.1:42555/",
      simulator: simMeta,
    });

    const state = readThreadPreviewState(threadRef);
    expect(state.sessions["tab-legacy-race"]?.simulator).toEqual(simMeta);
    expect(state.activeTabId).toBeNull();
    expect(state.snapshot).toBeNull();
    expect(state.recentlySeenUrls).toEqual([]);
  });
});
