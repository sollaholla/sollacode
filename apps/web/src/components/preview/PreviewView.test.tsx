import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_tabId: string, _url: string): Promise<void> => undefined),
  rememberPreviewUrl: vi.fn(),
  readPreparedConnection: vi.fn(() => ({ httpBaseUrl: "http://172.25.85.75:3773" })),
  submittedUrl: null as ((url: string) => void) | null,
  emptyStateUrl: null as ((url: string) => void) | null,
  togglePictureInPicture: null as (() => void) | null,
  toggleNativePictureInPicture: null as (() => void) | null,
  pictureInPicturePressed: false,
  miniPlayerTabId: null as string | null,
  openMiniPlayer: vi.fn(),
  closeMiniPlayer: vi.fn(),
  closeRightPanel: vi.fn(),
  openPictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  closePictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  openDevTools: vi.fn(async (_tabId: string): Promise<void> => undefined),
  toggleDevTools: undefined as ((tabId: string) => Promise<void>) | undefined,
  setColorScheme: vi.fn(async (_tabId: string, _scheme: string): Promise<void> => undefined),
  chromeRowProps: null as Record<string, unknown> | null,
  pictureInPicture: false,
  showEmptyState: false,
  loadFailed: false,
  tabController: undefined as "agent" | "user" | undefined,
  surfaceProps: [] as Array<Record<string, unknown>>,
  remoteFrameProps: [] as Array<Record<string, unknown>>,
  environmentTargetTag: "PrimaryConnectionTarget",
  reportActivity: vi.fn(async () => ({ _tag: "Success" as const })),
  remoteInput: vi.fn(async () => ({
    _tag: "Success" as const,
    value: { deliveredAt: "2026-09-08T00:00:00.000Z" },
  })),
}));

vi.mock("~/state/session", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  return {
    environmentSession: {
      initialConfigValueAtom: () => Atom.make(null),
    },
    readPreparedConnection: mocks.readPreparedConnection,
  };
});

vi.mock("~/composerDraftStore", () => ({
  useComposerDraftStore: (
    select: (store: { addPreviewAnnotation: () => void; addImage: () => void }) => unknown,
  ) => select({ addPreviewAnnotation: vi.fn(), addImage: vi.fn() }),
}));

vi.mock("~/lib/previewAnnotation", () => ({
  previewAnnotationScreenshotFile: vi.fn(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: vi.fn(),
}));

vi.mock("~/previewStateStore", () => ({
  rememberPreviewUrl: mocks.rememberPreviewUrl,
  updatePreviewServerSnapshot: vi.fn(),
  useThreadPreviewState: () => ({
    activeTabId: "tab-1",
    desktopByTabId: {
      "tab-1": {
        hasWebContents: true,
        canGoBack: false,
        canGoForward: false,
        loading: false,
        zoomFactor: 1,
        pictureInPicture: mocks.pictureInPicture,
        colorScheme: "system",
        controller: "none",
      },
    },
    recentlySeenUrls: [],
    sessions: mocks.showEmptyState
      ? {}
      : {
          "tab-1": {
            threadId: "thread-1",
            tabId: "tab-1",
            navStatus: mocks.loadFailed
              ? {
                  _tag: "LoadFailed",
                  url: "https://example.com/",
                  code: -105,
                  description: "ERR_NAME_NOT_RESOLVED",
                  title: "Example",
                }
              : {
                  _tag: "Success",
                  url: "http://example.com/",
                  title: "Example",
                },
            canGoBack: false,
            canGoForward: false,
            updatedAt: "2026-07-13T00:00:00.000Z",
            ...(mocks.tabController === undefined
              ? {}
              : {
                  controller: mocks.tabController,
                  userControlUntil: "2026-07-13T00:00:30.000Z",
                }),
          },
        },
  }),
}));

vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({
    label: "WSL",
    entry: {
      target:
        mocks.environmentTargetTag === "PrimaryConnectionTarget"
          ? { _tag: "PrimaryConnectionTarget" }
          : { _tag: "BearerConnectionTarget", connectionId: "remote:mac" },
    },
  }),
  useEnvironmentHttpBaseUrl: () => "http://172.25.85.75:3773",
}));

vi.mock("~/state/preview", () => ({
  previewEnvironment: {
    open: "open",
    resize: "resize",
    remoteInput: "remoteInput",
    reportActivity: "reportActivity",
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    if (command === "remoteInput") return mocks.remoteInput;
    if (command === "reportActivity") return mocks.reportActivity;
    return vi.fn();
  },
}));

vi.mock("~/browser/browserRecording", () => ({
  findActiveBrowserRecordingRuntimeTabId: vi.fn(() => null),
  startBrowserRecording: vi.fn(),
  stopBrowserRecording: vi.fn(),
  useActiveBrowserRecordingTabIds: () => new Set(),
}));

vi.mock("~/browser/browserSurfaceStore", () => ({
  useBrowserSurfaceStore: (
    select: (state: { byTabId: Record<string, { rect?: unknown }> }) => unknown,
  ) => select({ byTabId: {} }),
}));

vi.mock("~/previewMiniPlayerStore", () => {
  const usePreviewMiniPlayerStore = Object.assign(
    (select: (state: unknown) => unknown) =>
      select({
        byThreadKey: mocks.miniPlayerTabId
          ? {
              "environment-1:thread-1": {
                tabId: mocks.miniPlayerTabId,
                position: null,
              },
            }
          : {},
      }),
    {
      getState: () => ({
        open: mocks.openMiniPlayer,
        close: mocks.closeMiniPlayer,
      }),
    },
  );
  return {
    selectThreadPreviewMiniPlayer: (
      byThreadKey: Record<string, { tabId: string; position: null }>,
    ) => byThreadKey["environment-1:thread-1"] ?? null,
    usePreviewMiniPlayerStore,
  };
});

vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({ close: mocks.closeRightPanel }),
  },
}));

vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: vi.fn(),
  toastManager: { add: vi.fn() },
}));

vi.mock("./previewBridge", () => ({
  previewBridge: {
    navigate: mocks.navigate,
    openDevTools: mocks.openDevTools,
    get toggleDevTools() {
      return mocks.toggleDevTools;
    },
    setColorScheme: mocks.setColorScheme,
    pictureInPicture: {
      open: mocks.openPictureInPicture,
      close: mocks.closePictureInPicture,
    },
  },
}));

vi.mock("./PreviewChromeRow", () => ({
  PreviewChromeRow: (props: {
    onSubmit: (url: string) => void;
    onPictureInPicture?: () => void;
    pictureInPicture?: boolean;
    onToggleDevTools?: () => void;
    onCycleColorScheme?: () => void;
    onToggleDiagnostics?: () => void;
    diagnosticsDisabled?: boolean;
    trailingActions?: {
      props: { onNativePictureInPicture?: () => void };
    };
  }) => {
    mocks.chromeRowProps = props as unknown as Record<string, unknown>;
    mocks.submittedUrl = props.onSubmit;
    mocks.togglePictureInPicture = props.onPictureInPicture ?? null;
    mocks.toggleNativePictureInPicture =
      props.trailingActions?.props.onNativePictureInPicture ?? null;
    mocks.pictureInPicturePressed = props.pictureInPicture ?? false;
    return null;
  },
}));

vi.mock("./PreviewEmptyState", () => ({
  PreviewEmptyState: (props: { onOpenUrl: (url: string) => void }) => {
    mocks.emptyStateUrl = props.onOpenUrl;
    return null;
  },
}));
vi.mock("./PreviewMoreMenu", () => ({
  PreviewMoreMenu: (props: { onNativePictureInPicture: () => void }) => {
    mocks.toggleNativePictureInPicture = props.onNativePictureInPicture;
    return null;
  },
}));
vi.mock("./ZoomIndicator", () => ({ ZoomIndicator: () => null }));
vi.mock("./AgentBrowserCursor", () => ({ AgentBrowserCursor: () => null }));
vi.mock("~/browser/BrowserSurfaceSlot", () => ({
  BrowserSurfaceSlot: (props: Record<string, unknown>) => {
    mocks.surfaceProps.push(props);
    return null;
  },
}));
// These tests exercise the Electron-embedded surface (audio grants, slot
// presentation). Non-Electron clients render RemoteBrowserFrame instead.
vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("./RemoteBrowserFrame", () => ({
  RemoteBrowserFrame: (props: Record<string, unknown>) => {
    mocks.remoteFrameProps.push(props);
    return null;
  },
}));
vi.mock("./useLoadingProgress", () => ({ useLoadingProgress: () => 0 }));
vi.mock("./usePreviewSession", () => ({ usePreviewSession: vi.fn() }));

import { PreviewView } from "./PreviewView";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";

const TEST_THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;
const TEST_RUNTIME_TAB_ID = previewRuntimeTabId(TEST_THREAD_REF, null, "tab-1");

describe("PreviewView navigation", () => {
  beforeEach(() => {
    mocks.navigate.mockClear();
    mocks.rememberPreviewUrl.mockClear();
    mocks.readPreparedConnection.mockClear();
    mocks.submittedUrl = null;
    mocks.emptyStateUrl = null;
    mocks.togglePictureInPicture = null;
    mocks.toggleNativePictureInPicture = null;
    mocks.pictureInPicturePressed = false;
    mocks.miniPlayerTabId = null;
    mocks.openMiniPlayer.mockClear();
    mocks.closeMiniPlayer.mockClear();
    mocks.closeRightPanel.mockClear();
    mocks.openPictureInPicture.mockClear();
    mocks.closePictureInPicture.mockClear();
    mocks.openDevTools.mockClear();
    mocks.toggleDevTools = undefined;
    mocks.setColorScheme.mockClear();
    mocks.chromeRowProps = null;
    mocks.pictureInPicture = false;
    mocks.showEmptyState = false;
    mocks.tabController = undefined;
    mocks.surfaceProps.length = 0;
    mocks.remoteFrameProps.length = 0;
    mocks.environmentTargetTag = "PrimaryConnectionTarget";
    mocks.remoteInput.mockClear();
  });

  it.each([
    [
      "https://localhost:8000/dashboard?mode=test#top",
      "https://localhost:8000/dashboard?mode=test#top",
    ],
    ["localhost:5173/app", "http://localhost:5173/app"],
  ])("preserves a direct localhost URL in a WSL environment", async (submitted, expected) => {
    renderToStaticMarkup(
      <PreviewView
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        tabId="tab-1"
        visible
      />,
    );

    expect(mocks.submittedUrl).not.toBeNull();
    mocks.submittedUrl?.(submitted);

    await vi.waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID, expected),
    );
    expect(mocks.rememberPreviewUrl).toHaveBeenCalledWith(
      {
        environmentId: "environment-1",
        threadId: "thread-1",
      },
      expected,
    );
  });

  it("maps an empty-state localhost server onto the WSL host", async () => {
    mocks.showEmptyState = true;
    renderToStaticMarkup(
      <PreviewView
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        tabId="tab-1"
        visible
      />,
    );

    expect(mocks.emptyStateUrl).not.toBeNull();
    mocks.emptyStateUrl?.("http://localhost:5173/app?mode=test#top");

    await vi.waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith(
        TEST_RUNTIME_TAB_ID,
        "http://172.25.85.75:5173/app?mode=test#top",
      ),
    );
    expect(mocks.rememberPreviewUrl).toHaveBeenCalledWith(
      {
        environmentId: "environment-1",
        threadId: "thread-1",
      },
      "http://172.25.85.75:5173/app?mode=test#top",
    );
  });

  it("opens and closes a thread-scoped floating preview for the active tab", async () => {
    const props = {
      threadRef: {
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
      },
      tabId: "tab-1",
      visible: true,
    } as const;

    renderToStaticMarkup(<PreviewView {...props} />);
    expect(mocks.pictureInPicturePressed).toBe(false);
    mocks.togglePictureInPicture?.();
    expect(mocks.openMiniPlayer).toHaveBeenCalledWith(props.threadRef, "tab-1");
    expect(mocks.closeRightPanel).toHaveBeenCalledWith(props.threadRef);

    mocks.miniPlayerTabId = "tab-1";
    renderToStaticMarkup(<PreviewView {...props} />);
    expect(mocks.pictureInPicturePressed).toBe(true);
    mocks.togglePictureInPicture?.();
    expect(mocks.closeMiniPlayer).toHaveBeenCalledWith(props.threadRef);
  });

  it("keeps the native preview window as a secondary action", async () => {
    const props = {
      threadRef: {
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
      },
      tabId: "tab-1",
      visible: true,
    } as const;

    renderToStaticMarkup(<PreviewView {...props} />);
    mocks.toggleNativePictureInPicture?.();
    await vi.waitFor(() =>
      expect(mocks.openPictureInPicture).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID),
    );

    mocks.pictureInPicture = true;
    renderToStaticMarkup(<PreviewView {...props} />);
    mocks.toggleNativePictureInPicture?.();
    await vi.waitFor(() =>
      expect(mocks.closePictureInPicture).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID),
    );
  });

  it("grants audio only while this browser is the visible sidebar surface", () => {
    renderToStaticMarkup(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible={false} />);
    expect(mocks.surfaceProps.at(-1)?.audible).toBe(false);

    renderToStaticMarkup(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);
    expect(mocks.surfaceProps.at(-1)?.audible).toBe(true);
  });

  it("mirrors a remote environment owner's live frame instead of mounting a local guest", async () => {
    mocks.environmentTargetTag = "BearerConnectionTarget";
    renderToStaticMarkup(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);

    expect(mocks.surfaceProps).toHaveLength(0);
    expect(mocks.remoteFrameProps.at(-1)).toMatchObject({
      threadRef: TEST_THREAD_REF,
      tabId: "tab-1",
      visible: true,
    });

    mocks.submittedUrl?.("https://example.com/account");
    await vi.waitFor(() =>
      expect(mocks.remoteInput).toHaveBeenCalledWith({
        environmentId: "environment-1",
        input: {
          threadId: "thread-1",
          tabId: "tab-1",
          action: { kind: "navigate", url: "https://example.com/account" },
        },
      }),
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});

describe("PreviewView tab control", () => {
  beforeEach(() => {
    mocks.environmentTargetTag = "PrimaryConnectionTarget";
    mocks.remoteFrameProps.length = 0;
    mocks.loadFailed = false;
    mocks.tabController = undefined;
    mocks.reportActivity.mockClear();
    mocks.remoteInput.mockClear();
  });

  const render = () =>
    renderToStaticMarkup(
      <PreviewView
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        tabId="tab-1"
        visible
      />,
    );

  it("covers a page an agent controls with the take-over affordance", () => {
    mocks.tabController = "agent";
    const markup = render();
    expect(markup).toContain("data-preview-agent-control-cover");
    expect(markup).toContain("Click to take over");
    expect(markup).not.toContain("Give back");
  });

  it("shows the person they are in control, and how to give it back", () => {
    mocks.tabController = "user";
    const markup = render();
    expect(markup).not.toContain("data-preview-agent-control-cover");
    expect(markup).toContain("You&#x27;re in control");
    expect(markup).toContain("Give back");
  });

  it("leaves the person's own tab alone", () => {
    mocks.tabController = undefined;
    const markup = render();
    expect(markup).not.toContain("data-preview-agent-control-cover");
    expect(markup).not.toContain("Give back");
  });

  it("hands the chip to a remote view's page area, clear of its control strip", () => {
    mocks.environmentTargetTag = "BearerConnectionTarget";
    mocks.tabController = "user";
    const markup = render();
    expect(markup).not.toContain("data-preview-control-chip");
    const overlay = renderToStaticMarkup(
      mocks.remoteFrameProps.at(-1)?.pageOverlay as ReactElement,
    );
    expect(overlay).toContain('data-preview-control-chip="user"');
    expect(overlay).toContain("Give back");
  });

  it.each(["PrimaryConnectionTarget", "BearerConnectionTarget"])(
    "keeps agent ownership visible without covering recovery controls on %s",
    (target) => {
      mocks.environmentTargetTag = target;
      mocks.loadFailed = true;
      mocks.tabController = "agent";
      const markup = render();
      expect(markup).toContain("Details");
      expect(markup).toContain("Reload");
      expect(markup).toContain('data-preview-control-placement="bar"');
      expect(markup).toContain("border-blue-400");
      expect(markup).toContain("Take over");
      expect(markup).not.toContain("data-preview-agent-control-cover");
      expect(mocks.remoteFrameProps).toHaveLength(0);
    },
  );

  it("lets the person reload the failed remote page while the agent holds it", () => {
    mocks.environmentTargetTag = "BearerConnectionTarget";
    mocks.loadFailed = true;
    mocks.tabController = "agent";
    render();
    const onRefresh = mocks.chromeRowProps?.onRefresh;
    if (typeof onRefresh !== "function") throw new Error("Missing remote reload action");
    onRefresh();
    expect(mocks.reportActivity).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ requestControl: "user" }) }),
    );
    expect(mocks.remoteInput).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: { kind: "history", action: "reload" } }),
      }),
    );
  });

  it("falls back to openDevTools on older desktop hosts and cycles color scheme from chrome row", async () => {
    render();
    const toggleDevToolsProp = mocks.chromeRowProps?.onToggleDevTools as (() => void) | undefined;
    const cycleColorSchemeProp = mocks.chromeRowProps?.onCycleColorScheme as
      | (() => void)
      | undefined;

    expect(toggleDevToolsProp).toBeTypeOf("function");
    expect(cycleColorSchemeProp).toBeTypeOf("function");
    expect(mocks.chromeRowProps?.diagnosticsDisabled).toBe(false);

    toggleDevToolsProp?.();
    await vi.waitFor(() => expect(mocks.openDevTools).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID));

    const modernToggle = vi.fn(async (_tabId: string) => undefined);
    mocks.toggleDevTools = modernToggle;
    render();
    (mocks.chromeRowProps?.onToggleDevTools as (() => void) | undefined)?.();
    await vi.waitFor(() => expect(modernToggle).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID));

    cycleColorSchemeProp?.();
    await vi.waitFor(() =>
      expect(mocks.setColorScheme).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID, "light"),
    );
  });
});
