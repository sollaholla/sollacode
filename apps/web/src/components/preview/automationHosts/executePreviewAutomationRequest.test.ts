import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  PreviewAutomationWaitForDownloadResult,
  PreviewTabId,
  ThreadId,
  type PreviewAutomationRequest,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import type { ThreadPreviewState } from "~/previewStateStore";

const environmentId = EnvironmentId.make("6e0f84a4-7d9a-4d13-99da-d824bbd64a2f");
const threadId = ThreadId.make("vibe-item:11111111-2222-4333-8444-555555555555:deadbeef");
const publicTabId = PreviewTabId.make("tab_f6081bc1-1fdb-4fc8-9441-183bdea7e152");
const serverEpoch = "epoch-1";

const threadRef = { environmentId, threadId } as const;
const expectedRuntimeTabId = previewRuntimeTabId(threadRef, serverEpoch, publicTabId);

const sessionSnapshot: PreviewSessionSnapshot = {
  threadId,
  tabId: publicTabId,
  navStatus: { _tag: "Success", url: "https://example.com/files", title: "Files" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-08-27T00:00:00.000Z",
};

const threadPreviewState: ThreadPreviewState = {
  snapshot: sessionSnapshot,
  sessions: { [publicTabId]: sessionSnapshot },
  hostedSessions: { [publicTabId]: sessionSnapshot },
  suppressedTabIds: new Set<string>(),
  activeTabId: publicTabId,
  desktopOverlay: null,
  desktopByTabId: {
    [publicTabId]: {
      hasWebContents: true,
      canGoBack: false,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system",
      controller: "agent",
      agentActive: true,
      downloads: [],
      pendingDownloadApprovals: [],
    },
  },
  recentlySeenUrls: [],
  serverEpoch,
  serverRevision: 1,
  hostSyncGeneration: 1,
};

const activeSessionsByThreadKey: Record<string, ThreadPreviewState> = {
  [scopedThreadKey(threadRef)]: threadPreviewState,
};
const stateByThreadKey: Record<string, ThreadPreviewState> = {
  [scopedThreadKey(threadRef)]: threadPreviewState,
};

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  waitForDownload: vi.fn(),
  evaluate: vi.fn(),
}));

vi.mock("../previewBridge", () => ({
  previewBridge: {
    automation: {
      status: mocks.status,
      waitForDownload: mocks.waitForDownload,
      evaluate: mocks.evaluate,
    },
  },
}));

vi.mock("~/previewStateStore", () => ({
  readActivePreviewSessions: () => activeSessionsByThreadKey,
  readThreadPreviewState: (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => stateByThreadKey[scopedThreadKey(ref)] ?? threadPreviewState,
  reconcilePreviewServerSessions: vi.fn(),
}));

vi.mock("~/browser/browserSurfaceStore", () => ({
  useBrowserSurfaceStore: {
    getState: () => ({ byTabId: {} }),
  },
}));

vi.mock("../previewHumanVerification", () => ({
  getPreviewHumanVerification: () => null,
  inspectPreviewHumanVerification: vi.fn(async () => null),
  reinspectPreviewHumanVerificationForAutomation: vi.fn(async () => null),
}));

import { executePreviewAutomationRequest } from "./executePreviewAutomationRequest";

const decodeWaitForDownloadResult = Schema.decodeUnknownSync(
  PreviewAutomationWaitForDownloadResult,
);

const stubCommands = {
  registry: { refresh: vi.fn() },
  listPreviews: vi.fn(),
  openPreview: vi.fn(),
  closePreview: vi.fn(),
  resizePreview: vi.fn(),
} as never;

describe("executePreviewAutomationRequest waitForDownload", () => {
  afterEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(activeSessionsByThreadKey)) {
      if (key !== scopedThreadKey(threadRef)) delete activeSessionsByThreadKey[key];
    }
    for (const key of Object.keys(stateByThreadKey)) {
      if (key !== scopedThreadKey(threadRef)) delete stateByThreadKey[key];
    }
  });

  it("remaps composite runtimeTabId back to public tabId for Vibe worker threads", async () => {
    expect(expectedRuntimeTabId.length).toBeGreaterThan(128);
    mocks.status.mockResolvedValue({
      available: true,
      visible: false,
      tabId: expectedRuntimeTabId,
      url: "https://example.com/files",
      title: "Files",
      loading: false,
    });
    mocks.waitForDownload.mockResolvedValue({
      tabId: expectedRuntimeTabId,
      settled: true,
      outcome: "downloaded",
      downloads: [
        {
          fileName: "report.pdf",
          path: "/Users/me/workspace/downloads/report.pdf",
          completedAt: "2026-08-27T00:00:00.000Z",
          succeeded: true,
        },
      ],
      pendingDownloadApprovals: [],
    });

    const request: PreviewAutomationRequest = {
      requestId: "req-wait-download-1",
      threadId,
      tabId: publicTabId,
      tabIdExplicit: true,
      operation: "waitForDownload",
      input: { tabId: publicTabId, timeoutMs: 5_000 },
      timeoutMs: 15_000,
      expiresAt: Date.now() + 60_000,
    };

    const result = await executePreviewAutomationRequest({
      environmentId,
      request,
      browserProfiles: {},
      commands: stubCommands,
    });

    expect(mocks.waitForDownload).toHaveBeenCalledWith(expectedRuntimeTabId, {
      tabId: publicTabId,
      timeoutMs: 5_000,
    });
    const decoded = decodeWaitForDownloadResult(result);
    expect(decoded).toEqual({
      tabId: publicTabId,
      settled: true,
      outcome: "downloaded",
      downloads: [
        {
          fileName: "report.pdf",
          path: "/Users/me/workspace/downloads/report.pdf",
          completedAt: "2026-08-27T00:00:00.000Z",
          succeeded: true,
        },
      ],
      pendingDownloadApprovals: [],
    });
  });

  it("preserves waiting message and pendingDownloadApprovals while remapping tabId", async () => {
    mocks.status.mockResolvedValue({
      available: true,
      visible: false,
      tabId: expectedRuntimeTabId,
      url: "https://example.com/files",
      title: "Files",
      loading: false,
    });
    mocks.waitForDownload.mockResolvedValue({
      tabId: expectedRuntimeTabId,
      settled: false,
      outcome: "waiting",
      message: "The user still has to Allow or Deny this download.",
      downloads: [],
      pendingDownloadApprovals: [
        { id: "approval-1", domain: "example.com", fileName: "archive.bin" },
      ],
    });

    const request: PreviewAutomationRequest = {
      requestId: "req-wait-download-2",
      threadId,
      tabId: publicTabId,
      tabIdExplicit: true,
      operation: "waitForDownload",
      input: { timeoutMs: 1_000 },
      timeoutMs: 15_000,
      expiresAt: Date.now() + 60_000,
    };

    const result = await executePreviewAutomationRequest({
      environmentId,
      request,
      browserProfiles: {},
      commands: stubCommands,
    });

    const decoded = decodeWaitForDownloadResult(result);
    expect(decoded.tabId).toBe(publicTabId);
    expect(decoded.settled).toBe(false);
    expect(decoded.outcome).toBe("waiting");
    expect(decoded.message).toBe("The user still has to Allow or Deny this download.");
    expect(decoded.pendingDownloadApprovals).toEqual([
      { id: "approval-1", domain: "example.com", fileName: "archive.bin" },
    ]);
  });

  it("remaps composite runtimeTabId back to public tabId even when runtimeTabId fits in 128 chars", async () => {
    const shortThreadId = ThreadId.make("ce4c14c6-6784-4244-a64c-9317eadc61b2");
    const shortTabId = PreviewTabId.make("tab_a1111111-2222-4333-8444-555555555555");
    const shortThreadRef = { environmentId, threadId: shortThreadId } as const;
    const shortRuntimeTabId = previewRuntimeTabId(shortThreadRef, serverEpoch, shortTabId);
    expect(shortRuntimeTabId.length).toBeLessThanOrEqual(128);
    const shortSession: PreviewSessionSnapshot = {
      ...sessionSnapshot,
      threadId: shortThreadId,
      tabId: shortTabId,
    };
    const shortState: ThreadPreviewState = {
      ...threadPreviewState,
      snapshot: shortSession,
      sessions: { [shortTabId]: shortSession },
      hostedSessions: { [shortTabId]: shortSession },
      activeTabId: shortTabId,
      desktopByTabId: {
        [shortTabId]: threadPreviewState.desktopByTabId[publicTabId]!,
      },
    };
    activeSessionsByThreadKey[scopedThreadKey(shortThreadRef)] = shortState;
    stateByThreadKey[scopedThreadKey(shortThreadRef)] = shortState;

    mocks.status.mockResolvedValue({
      available: true,
      visible: false,
      tabId: shortRuntimeTabId,
      url: "https://example.com/files",
      title: "Files",
      loading: false,
    });
    mocks.waitForDownload.mockResolvedValue({
      tabId: shortRuntimeTabId,
      settled: true,
      outcome: "denied",
      downloads: [],
      pendingDownloadApprovals: [],
    });

    const result = await executePreviewAutomationRequest({
      environmentId,
      request: {
        requestId: "req-wait-download-3",
        threadId: shortThreadId,
        tabId: shortTabId,
        tabIdExplicit: true,
        operation: "waitForDownload",
        input: { timeoutMs: 1_000 },
        timeoutMs: 15_000,
        expiresAt: Date.now() + 60_000,
      },
      browserProfiles: {},
      commands: stubCommands,
    });

    expect(mocks.waitForDownload).toHaveBeenCalledWith(shortRuntimeTabId, { timeoutMs: 1_000 });
    expect(decodeWaitForDownloadResult(result)).toEqual({
      tabId: shortTabId,
      settled: true,
      outcome: "denied",
      downloads: [],
      pendingDownloadApprovals: [],
    });
  });
});
