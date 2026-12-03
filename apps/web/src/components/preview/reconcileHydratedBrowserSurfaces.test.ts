import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  readThreadPreviewState,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
} from "~/previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { reconcileHydratedBrowserSurfaces } from "./reconcileHydratedBrowserSurfaces";

const threadRef = scopeThreadRef(EnvironmentId.make("environment-1"), ThreadId.make("thread-1"));

beforeEach(() => {
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {}, pendingSideChatSpawnsByThreadKey: {} });
});

const surfaceIds = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces.map(
    (surface) => surface.id,
  );

describe("reconcileHydratedBrowserSurfaces", () => {
  it("keeps restored Browser surfaces while the initial preview list is unresolved", () => {
    useRightPanelStore.getState().openBrowser(threadRef, "tab_1");

    reconcileHydratedBrowserSurfaces(threadRef, { serverEpoch: null, sessions: {} });

    expect(surfaceIds()).toEqual(["browser:tab_1"]);
  });

  it("reconciles Browser surfaces after the server list becomes authoritative", () => {
    useRightPanelStore.getState().openBrowser(threadRef, "stale_tab");

    reconcileHydratedBrowserSurfaces(threadRef, {
      serverEpoch: "server-after-restart",
      sessions: {
        tab_1: {
          threadId: threadRef.threadId,
          tabId: "tab_1",
          navStatus: { _tag: "Success", url: "https://example.com", title: "Restored" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-08-23T20:00:00.000Z",
        },
      },
    });

    expect(surfaceIds()).toEqual(["browser:tab_1"]);
  });

  it("separates simulator sessions into Simulator surfaces without creating phantom Browser tabs", () => {
    useRightPanelStore.getState().openSimulator(threadRef, null);

    reconcileHydratedBrowserSurfaces(threadRef, {
      serverEpoch: "server-sim",
      sessions: {
        tab_web: {
          threadId: threadRef.threadId,
          tabId: "tab_web",
          navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-08-23T20:00:00.000Z",
        },
        tab_sim: {
          threadId: threadRef.threadId,
          tabId: "tab_sim",
          navStatus: { _tag: "Success", url: "http://127.0.0.1:41234/", title: "serve-sim" },
          canGoBack: false,
          canGoForward: false,
          simulator: {
            platform: "ios",
            deviceId: "SIM-1",
            deviceName: "iPhone 17 Pro",
            deviceKind: "phone",
          },
          updatedAt: "2026-08-23T20:00:01.000Z",
        },
      },
    });

    expect(surfaceIds()).toEqual(["simulator:tab_sim", "browser:tab_web"]);
  });

  it("never duplicates a locally-owned simulator tab into Browser even when an older server omits snapshot.simulator", () => {
    const pixelMeta = {
      platform: "android" as const,
      deviceId: "Pixel_9",
      deviceName: "Pixel 9",
      deviceKind: "phone" as const,
    };
    useRightPanelStore.getState().openSimulator(threadRef, {
      tabId: "tab_legacy_sim",
      simulator: pixelMeta,
    });

    // Simulate reload: previewStateStore starts empty and hydrates from an older server
    // whose preview.list omits `snapshot.simulator`.
    reconcilePreviewServerSessions(threadRef, {
      serverEpoch: "server-legacy",
      revision: 1,
      sessions: [
        {
          threadId: threadRef.threadId,
          tabId: "tab_legacy_sim",
          navStatus: { _tag: "Success", url: "http://127.0.0.1:42000/", title: "serve-sim" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-08-23T20:00:00.000Z",
        },
        {
          threadId: threadRef.threadId,
          tabId: "tab_web",
          navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-08-23T20:00:01.000Z",
        },
      ],
    });

    reconcileHydratedBrowserSurfaces(threadRef, readThreadPreviewState(threadRef));

    expect(surfaceIds()).toEqual(["simulator:tab_legacy_sim", "browser:tab_web"]);
    // Recovered simulator metadata is backfilled into previewStateStore too.
    const hydratedPreview = readThreadPreviewState(threadRef);
    expect(hydratedPreview.sessions["tab_legacy_sim"]?.simulator).toEqual(pixelMeta);
    expect(hydratedPreview.activeTabId).toBe("tab_web");
    expect(hydratedPreview.recentlySeenUrls).toEqual(["https://example.com"]);

    // When the older server closes that simulator session, it is dropped cleanly.
    reconcileHydratedBrowserSurfaces(threadRef, {
      serverEpoch: "server-legacy",
      sessions: {
        tab_web: {
          threadId: threadRef.threadId,
          tabId: "tab_web",
          navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-08-23T20:00:02.000Z",
        },
      },
    });

    expect(surfaceIds()).toEqual(["browser:tab_web"]);
  });

  it("preserves user tab order across Simulator and Browser reconciles without ping-ponging state", () => {
    const simMeta = {
      platform: "ios" as const,
      deviceId: "SIM-1",
      deviceName: "iPhone 17 Pro",
      deviceKind: "phone" as const,
    };
    useRightPanelStore
      .getState()
      .openSimulator(threadRef, { tabId: "tab_sim", simulator: simMeta });
    useRightPanelStore.getState().open(threadRef, "code");
    useRightPanelStore.getState().openBrowser(threadRef, "tab_web");

    const beforePanel = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    reconcileHydratedBrowserSurfaces(threadRef, {
      serverEpoch: "server-1",
      sessions: {
        tab_sim: {
          threadId: threadRef.threadId,
          tabId: "tab_sim",
          navStatus: { _tag: "Success", url: "http://127.0.0.1:41234/", title: "serve-sim" },
          canGoBack: false,
          canGoForward: false,
          simulator: simMeta,
          updatedAt: "2026-08-23T20:00:00.000Z",
        },
        tab_web: {
          threadId: threadRef.threadId,
          tabId: "tab_web",
          navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-08-23T20:00:01.000Z",
        },
      },
    });

    const afterPanel = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    expect(surfaceIds()).toEqual(["simulator:tab_sim", "code", "browser:tab_web"]);
    expect(afterPanel).toBe(beforePanel);
  });
});
