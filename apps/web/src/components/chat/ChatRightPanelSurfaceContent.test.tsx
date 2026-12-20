// @vitest-environment happy-dom
import { useRightPanelStore, selectThreadRightPanelState } from "../../rightPanelStore";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type PanelBehavior = "suspend" | "throw" | "render";

let diffBehavior: PanelBehavior = "render";
let previewBehavior: PanelBehavior = "render";
const neverResolve = new Promise<never>(() => {});

vi.mock("../DiffPanel", () => ({
  default: function MockDiffPanel() {
    if (diffBehavior === "suspend") throw neverResolve;
    if (diffBehavior === "throw") throw new Error("diff chunk crash");
    return <div data-testid="diff-loaded">Diff ready</div>;
  },
}));

vi.mock("../preview/PreviewPanel", () => ({
  PreviewPanel: function MockPreviewPanel() {
    if (previewBehavior === "suspend") throw neverResolve;
    if (previewBehavior === "throw") throw new Error("preview chunk crash");
    return <div data-testid="preview-loaded">Preview ready</div>;
  },
}));

import {
  ChatRightPanelSurfaceContent,
  type ChatRightPanelSurfaceContentProps,
} from "./ChatRightPanelSurfaceContent";

function baseProps(
  surface: ChatRightPanelSurfaceContentProps["surface"],
): ChatRightPanelSurfaceContentProps {
  const threadRef = {
    environmentId: "env-1" as EnvironmentId,
    threadId: "thread-1" as ThreadId,
  };
  return {
    surface,
    pane: "primary",
    activeThreadRef: threadRef,
    activeThreadKey: "env-1:thread-1",
    activeProject: null,
    activeWorkspaceRoot: undefined,
    environmentId: threadRef.environmentId,
    composerDraftTarget: threadRef,
    keybindings: [],
    availableEditors: [],
    configuredPreviewUrls: [],
    promotingSideChatThreadId: null,
    activeTerminalLaunchContext: null,
    terminalFocusRequestId: 0,
    newTerminalShortcutLabel: null,
    closeTerminalShortcutLabel: null,
    diffPanelGitStatusResolutionKey: "git-1",
    initialDiffPanelGitScope: "unstaged",
    taskList: null,
    panelProposedPlan: null,
    planSidebarLabel: "Plan",
    gitCwd: null,
    timestampFormat: "24-hour",
    shouldUsePlanSidebarSheet: false,
    planSidebarOpen: false,
    codeSurfaceSaveControlRef: { current: null },
    onCloseSurface: () => {},
    onPromoteSideChat: () => {},
    renderEmbeddedSideChat: () => null,
    onAddTerminalContext: () => {},
    onNewTerminal: () => {},
    onActiveTerminalChange: () => {},
    onCloseTerminal: () => {},
    onCodePendingChange: () => {},
    onClosePlanSidebar: () => {},
    onClosePreviewPanel: () => {},
    onOpenFileSurface: () => {},
    onOpenFileInCodeSurface: () => {},
    onFilePendingChange: () => {},
  };
}

describe("ChatRightPanelSurfaceContent lazy boundaries", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    diffBehavior = "render";
    previewBehavior = "render";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns to the main chat without losing a shared deployment tab", async () => {
    const id = "vibe-deploy:shared:run";
    const props = baseProps({
      id: `side-chat:${id}`,
      kind: "side-chat",
      resourceId: id,
      title: "Shared deployment",
    });
    const ref = props.activeThreadRef!;
    const store = useRightPanelStore.getState();
    store.openSideChat(ref, id, "Shared deployment");
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ChatRightPanelSurfaceContent
            {...props}
            renderEmbeddedSideChat={(surface) => <span>{surface.resourceId}</span>}
          />,
        ),
      );
      expect(container.textContent).toContain(id);
      const back = container.querySelector("button")!;
      expect(back.textContent).toBe("Back to main chat");
      await act(async () => back.click());
      const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
      expect(panel.isOpen).toBe(false);
      expect(panel.surfaces.map((surface) => surface.id)).toContain(`side-chat:${id}`);
    } finally {
      await act(async () => root.unmount());
      store.closeSurface(ref, `side-chat:${id}`);
    }
  });
  it("renders accessible status fallbacks while Diff and Preview panels suspend", async () => {
    diffBehavior = "suspend";
    previewBehavior = "suspend";
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatRightPanelSurfaceContent {...baseProps({ id: "diff", kind: "diff" })} />);
      });
      const diffStatus = container.querySelector('[role="status"]');
      expect(diffStatus).not.toBeNull();
      expect(diffStatus?.getAttribute("aria-label")).toBe("Loading diff");

      await act(async () => {
        root.render(
          <ChatRightPanelSurfaceContent
            {...baseProps({ id: "browser:tab-1", kind: "preview", resourceId: "tab-1" })}
          />,
        );
      });
      const previewStatus = container.querySelector('[role="status"]');
      expect(previewStatus).not.toBeNull();
      expect(previewStatus?.getAttribute("aria-label")).toBe("Loading preview");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("isolates Diff and Preview render errors behind RenderErrorBoundary and recovers on tab/thread switch", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    diffBehavior = "throw";
    previewBehavior = "throw";
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatRightPanelSurfaceContent {...baseProps({ id: "diff", kind: "diff" })} />);
      });
      expect(container.textContent).toContain("Couldn’t load the diff surface");
      expect(errorSpy).toHaveBeenCalledWith(
        "[RenderErrorBoundary] Caught surface render error",
        expect.any(Error),
        expect.any(String),
      );

      // Switching threads must clear the caught error boundary and render the healthy Diff panel.
      diffBehavior = "render";
      await act(async () => {
        root.render(
          <ChatRightPanelSurfaceContent
            {...baseProps({ id: "diff", kind: "diff" })}
            activeThreadKey="env-1:thread-2"
          />,
        );
      });
      expect(container.querySelector('[data-testid="diff-loaded"]')?.textContent).toBe(
        "Diff ready",
      );

      await act(async () => {
        root.render(
          <ChatRightPanelSurfaceContent
            {...baseProps({ id: "browser:tab-1", kind: "preview", resourceId: "tab-1" })}
          />,
        );
      });
      expect(container.textContent).toContain("Couldn’t load the preview surface");

      // Switching to another preview tab must recover instead of staying stuck on the prior error.
      previewBehavior = "render";
      await act(async () => {
        root.render(
          <ChatRightPanelSurfaceContent
            {...baseProps({ id: "browser:tab-2", kind: "preview", resourceId: "tab-2" })}
          />,
        );
      });
      expect(container.querySelector('[data-testid="preview-loaded"]')?.textContent).toBe(
        "Preview ready",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
