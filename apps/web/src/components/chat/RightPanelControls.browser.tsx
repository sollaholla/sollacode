import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../index.css";

import type { RightPanelSurface } from "../../rightPanelStore";
import { RightPanelSplitLayout } from "../RightPanelSplitLayout";
import { RightPanelTabs } from "../RightPanelTabs";
import { TooltipProvider } from "../ui/tooltip";
import { PanelLayoutControls, RightPanelMaximizeControl } from "./PanelLayoutControls";

const SAMPLE_SURFACES: readonly RightPanelSurface[] = [
  { id: "diff", kind: "diff" },
  {
    id: "terminal:default",
    kind: "terminal",
    resourceId: "default",
    terminalIds: ["default"],
    activeTerminalId: "default",
  },
  { id: "files", kind: "files" },
];

describe("Right sidebar controls browser geometry", () => {
  it("renders uniform compact desktop buttons in light and dark themes without overlap or 44px bloat", async () => {
    await page.viewport(1280, 720);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    container.className = "flex h-[680px] w-[1240px] bg-background text-foreground p-4";
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderScene = async (dark: boolean, empty = false) => {
      document.documentElement.classList.toggle("dark", dark);
      await act(async () => {
        root.render(
          <TooltipProvider>
            <div className="relative flex h-full w-full overflow-hidden rounded-lg border border-border bg-background">
              <div className="flex flex-1 flex-col border-r border-border p-4">
                <div className="text-sm font-medium text-foreground">Chat Workspace</div>
                <div className="mt-2 text-xs text-muted-foreground">
                  {dark ? "Dark theme" : "Light theme"} verification
                </div>
              </div>
              <div className="relative flex w-[680px] flex-col">
                <RightPanelTabs
                  mode="inline"
                  open
                  layoutControls={
                    <div
                      className="workspace-titlebar-controls z-50 gap-1"
                      data-right-panel-layout-controls
                    >
                      <RightPanelMaximizeControl maximized={false} onToggle={vi.fn()} />
                      <PanelLayoutControls
                        rightPanelAvailable
                        rightPanelOpen
                        rightPanelShortcutLabel="⌘."
                        onToggleRightPanel={vi.fn()}
                      />
                    </div>
                  }
                  surfaces={empty ? [] : SAMPLE_SURFACES}
                  activeSurfaceId={empty ? null : "diff"}
                  secondarySurfaceId={empty ? null : "terminal:default"}
                  pendingSurfaceIds={new Set()}
                  previewSessions={{}}
                  floatingPreviewTabIds={new Set()}
                  terminalLabelsById={new Map([["default", "Terminal 1"]])}
                  sideChatStatusByThreadId={new Map()}
                  onActivate={vi.fn()}
                  onToggleSplit={vi.fn()}
                  onCloseSurface={vi.fn()}
                  onCloseOtherSurfaces={vi.fn()}
                  onCloseSurfacesToRight={vi.fn()}
                  onCloseAllSurfaces={vi.fn()}
                  onRenameSurface={vi.fn()}
                  onReorderSurface={vi.fn()}
                  onCopyFilePath={vi.fn()}
                  onCopySideChatId={vi.fn()}
                  onAddBrowser={vi.fn()}
                  onAddTerminal={vi.fn()}
                  onAddDiff={vi.fn()}
                  onAddFiles={vi.fn()}
                  onAddSideChat={vi.fn()}
                  browserAvailable
                  diffAvailable
                  filesAvailable
                  sideChatAvailable
                >
                  <RightPanelSplitLayout
                    isSplit
                    direction="horizontal"
                    ratio={0.5}
                    primaryContent={
                      <div className="p-4 text-xs text-muted-foreground">Diff view</div>
                    }
                    secondaryContent={
                      <div className="p-4 text-xs text-muted-foreground">Terminal pane</div>
                    }
                    secondarySurfaceId="terminal:default"
                    availableSurfaces={SAMPLE_SURFACES.map((surface) => ({
                      id: surface.id,
                      title:
                        surface.kind === "diff"
                          ? "Diff"
                          : surface.kind === "terminal"
                            ? "Terminal"
                            : "Files",
                      isPrimary: surface.id === "diff",
                    }))}
                    onRatioChange={vi.fn()}
                    onSelectSecondarySurface={vi.fn()}
                    onToggleDirection={vi.fn()}
                    onSwapPanes={vi.fn()}
                    onCloseSplit={vi.fn()}
                  />
                </RightPanelTabs>
              </div>
            </div>
          </TooltipProvider>,
        );
      });
    };

    try {
      for (const dark of [false, true]) {
        await renderScene(dark, false);
        const addBtn = container.querySelector<HTMLElement>(
          'button[aria-label="Add panel surface"]',
        );
        const splitBtn = container.querySelector<HTMLElement>(
          'button[aria-label="Close split right panel"]',
        );
        const maxBtn = container.querySelector<HTMLElement>('button[aria-label="Maximize panel"]');
        const toggleBtn = container.querySelector<HTMLElement>(
          'button[aria-label="Toggle right panel"]',
        );
        const buttons = [addBtn, splitBtn, maxBtn, toggleBtn];
        for (const button of buttons) {
          expect(button).not.toBeNull();
          const rect = button!.getBoundingClientRect();
          expect(rect.width).toBeGreaterThanOrEqual(24);
          expect(rect.width).toBeLessThanOrEqual(32);
          expect(rect.height).toBeGreaterThanOrEqual(24);
          expect(rect.height).toBeLessThanOrEqual(32);
        }
        // Controls sit left-to-right without colliding.
        const rects = buttons.map((button) => button!.getBoundingClientRect());
        for (let i = 0; i + 1 < rects.length; i += 1) {
          expect(rects[i]!.right).toBeLessThanOrEqual(rects[i + 1]!.left + 1);
        }
        if (import.meta.env.VITE_CAPTURE_RIGHT_SIDEBAR_SHOTS === "1") {
          await page.screenshot({
            path: `../../../../../.solla-cache/right-sidebar-${dark ? "dark" : "light"}.png`,
          });
        }
      }
      if (import.meta.env.VITE_CAPTURE_RIGHT_SIDEBAR_SHOTS === "1") {
        await renderScene(true, true);
        await page.screenshot({
          path: "../../../../../.solla-cache/right-sidebar-empty-dark.png",
        });
      }
    } finally {
      document.documentElement.classList.remove("dark");
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
