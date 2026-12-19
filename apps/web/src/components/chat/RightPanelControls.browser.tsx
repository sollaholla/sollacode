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

  it("keeps the right panel tabs bar vertically pinned during pointer drag with large vertical travel while preserving horizontal reorder, switching, keyboard navigation, and close", async () => {
    await page.viewport(1280, 720);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    container.className = "flex h-[680px] w-[1240px] bg-background text-foreground p-4";
    document.body.appendChild(container);
    const root = createRoot(container);

    const onActivate = vi.fn();
    const onReorderSurface = vi.fn();
    const onCloseSurface = vi.fn();

    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <div className="relative flex h-full w-full overflow-hidden rounded-lg border border-border bg-background">
              <div className="relative flex w-[680px] flex-col">
                <RightPanelTabs
                  mode="inline"
                  surfaces={SAMPLE_SURFACES}
                  activeSurfaceId="diff"
                  pendingSurfaceIds={new Set()}
                  previewSessions={{}}
                  floatingPreviewTabIds={new Set()}
                  terminalLabelsById={new Map([["default", "Terminal 1"]])}
                  sideChatStatusByThreadId={new Map()}
                  onActivate={onActivate}
                  onCloseSurface={onCloseSurface}
                  onCloseOtherSurfaces={vi.fn()}
                  onCloseSurfacesToRight={vi.fn()}
                  onCloseAllSurfaces={vi.fn()}
                  onRenameSurface={vi.fn()}
                  onReorderSurface={onReorderSurface}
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
                  <div className="p-4 text-xs text-muted-foreground">Panel body</div>
                </RightPanelTabs>
              </div>
            </div>
          </TooltipProvider>,
        );
      });

      const tabList = container.querySelector<HTMLElement>("[data-right-panel-tab-list]")!;
      const viewport = tabList.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
      expect(getComputedStyle(viewport).overflowY).toBe("hidden");
      expect(getComputedStyle(viewport).overscrollBehaviorY).toBe("none");
      expect(getComputedStyle(viewport).touchAction).toContain("pan-x");

      const tabs = [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')];
      expect(tabs.length).toBe(3);
      const firstTab = tabs[0]!;
      const secondTab = tabs[1]!;
      const firstTabWrapper = firstTab.closest<HTMLElement>("[data-active-tab]")!;
      const initialRect = firstTabWrapper.getBoundingClientRect();
      const targetRect = secondTab.getBoundingClientRect();

      const nextFrame = () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });

      // Grab first tab and drag diagonally with large vertical travel (+140px down and -120px up).
      // MouseSensor attaches its move/up listeners to `document` after `mousedown` on the activator.
      const startX = initialRect.left + initialRect.width / 2;
      const startY = initialRect.top + initialRect.height / 2;
      const targetX = targetRect.left + targetRect.width / 2 + 12;
      await act(async () => {
        firstTab.dispatchEvent(
          new MouseEvent("mousedown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: startX,
            clientY: startY,
          }),
        );
      });
      // Cross the 6px MouseSensor activation threshold and let dnd-kit measure droppable rects.
      await act(async () => {
        document.dispatchEvent(
          new MouseEvent("mousemove", {
            bubbles: true,
            cancelable: true,
            clientX: startX + 12,
            clientY: startY + 24,
          }),
        );
        await nextFrame();
      });
      await act(async () => {
        document.dispatchEvent(
          new MouseEvent("mousemove", {
            bubbles: true,
            cancelable: true,
            clientX: targetX,
            clientY: startY + 140,
          }),
        );
        await nextFrame();
      });

      const draggedDownRect = firstTabWrapper.getBoundingClientRect();
      expect(draggedDownRect.left).toBeGreaterThan(initialRect.left + 10);
      expect(Math.abs(draggedDownRect.top - initialRect.top)).toBeLessThanOrEqual(1);
      expect(viewport.scrollTop).toBe(0);

      await act(async () => {
        document.dispatchEvent(
          new MouseEvent("mousemove", {
            bubbles: true,
            cancelable: true,
            clientX: targetX,
            clientY: startY - 120,
          }),
        );
        await nextFrame();
      });

      const draggedUpRect = firstTabWrapper.getBoundingClientRect();
      expect(draggedUpRect.left).toBeGreaterThan(initialRect.left + 10);
      expect(Math.abs(draggedUpRect.top - initialRect.top)).toBeLessThanOrEqual(1);
      expect(viewport.scrollTop).toBe(0);

      await act(async () => {
        document.dispatchEvent(
          new MouseEvent("mouseup", {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: targetX,
            clientY: startY - 120,
          }),
        );
        await nextFrame();
      });

      // Horizontal reorder still succeeded despite extreme vertical pointer travel.
      expect(onReorderSurface).toHaveBeenCalledTimes(1);
      expect(onReorderSurface).toHaveBeenCalledWith(SAMPLE_SURFACES[0], SAMPLE_SURFACES[1]!.id);

      // Tab activation, keyboard navigation, and close button still work cleanly.
      await page.getByRole("tab", { name: "Terminal" }).click();
      expect(onActivate).toHaveBeenCalledWith(SAMPLE_SURFACES[1]);

      await act(async () => {
        firstTab.focus();
        firstTab.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
      });
      expect(onActivate).toHaveBeenCalledWith(SAMPLE_SURFACES[1]);

      await page.getByRole("button", { name: "Close Diff" }).click();
      expect(onCloseSurface).toHaveBeenCalledWith(SAMPLE_SURFACES[0]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
