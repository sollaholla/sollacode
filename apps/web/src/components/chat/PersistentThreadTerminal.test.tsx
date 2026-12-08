// @vitest-environment happy-dom
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type PanelBehavior = "suspend" | "throw" | "render";

let terminalBehavior: PanelBehavior = "render";
let previewBehavior: PanelBehavior = "render";
const neverResolve = new Promise<never>(() => {});

vi.mock("../ThreadTerminalDrawer", () => ({
  default: function MockThreadTerminalDrawer() {
    if (terminalBehavior === "suspend") throw neverResolve;
    if (terminalBehavior === "throw") throw new Error("terminal chunk crash");
    return <div data-testid="terminal-loaded">Terminal ready</div>;
  },
}));

vi.mock("../preview/PreviewPanel", () => ({
  PreviewPanel: function MockPreviewPanel() {
    if (previewBehavior === "suspend") throw neverResolve;
    if (previewBehavior === "throw") throw new Error("preview chunk crash");
    return <div data-testid="preview-loaded">Preview ready</div>;
  },
}));

import { EmbeddedPreviewPaneMount, ThreadTerminalDrawerMount } from "./PersistentThreadTerminal";

function terminalProps(
  threadId: ThreadId,
  environmentId: EnvironmentId = "env-1" as EnvironmentId,
  activeTerminalGroupId = "group-1",
): ComponentProps<typeof ThreadTerminalDrawerMount> {
  return {
    threadId,
    threadRef: { environmentId, threadId },
    activeTerminalGroupId,
  } as unknown as ComponentProps<typeof ThreadTerminalDrawerMount>;
}

describe("PersistentThreadTerminal lazy boundaries", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    terminalBehavior = "render";
    previewBehavior = "render";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders accessible status fallbacks while terminal and embedded preview chunks suspend", async () => {
    terminalBehavior = "suspend";
    previewBehavior = "suspend";
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ThreadTerminalDrawerMount {...terminalProps("thread-1" as ThreadId)} />);
      });
      const terminalStatus = container.querySelector('[role="status"]');
      expect(terminalStatus?.getAttribute("aria-label")).toBe("Loading terminal");

      await act(async () => {
        root.render(
          <EmbeddedPreviewPaneMount
            threadRef={{
              environmentId: "env-1" as EnvironmentId,
              threadId: "thread-1" as ThreadId,
            }}
            visible
          />,
        );
      });
      const previewStatus = container.querySelector('[role="status"]');
      expect(previewStatus?.getAttribute("aria-label")).toBe("Loading preview");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("isolates terminal and preview chunk crashes and recovers when the thread or environment changes", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      terminalBehavior = "throw";
      await act(async () => {
        root.render(<ThreadTerminalDrawerMount {...terminalProps("thread-1" as ThreadId)} />);
      });
      expect(container.textContent).toContain("Couldn’t load the terminal.");

      terminalBehavior = "render";
      await act(async () => {
        root.render(
          <ThreadTerminalDrawerMount
            {...terminalProps("thread-1" as ThreadId, "env-2" as EnvironmentId)}
          />,
        );
      });
      expect(container.querySelector('[data-testid="terminal-loaded"]')?.textContent).toBe(
        "Terminal ready",
      );

      previewBehavior = "throw";
      await act(async () => {
        root.render(
          <EmbeddedPreviewPaneMount
            threadRef={{
              environmentId: "env-1" as EnvironmentId,
              threadId: "thread-1" as ThreadId,
            }}
            visible
          />,
        );
      });
      expect(container.textContent).toContain("Couldn’t load the preview pane.");

      previewBehavior = "render";
      await act(async () => {
        root.render(
          <EmbeddedPreviewPaneMount
            threadRef={{
              environmentId: "env-1" as EnvironmentId,
              threadId: "thread-2" as ThreadId,
            }}
            visible
          />,
        );
      });
      expect(container.querySelector('[data-testid="preview-loaded"]')?.textContent).toBe(
        "Preview ready",
      );
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
