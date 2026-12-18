// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { PanelLayoutControls, RightPanelMaximizeControl } from "./PanelLayoutControls";

describe("PanelLayoutControls & RightPanelMaximizeControl", () => {
  it("renders unified compact ghost buttons with accessible states and without 44px visible chrome bloat", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onToggleRightPanel = vi.fn();
    const onToggleMaximized = vi.fn();

    try {
      await act(async () => {
        root.render(
          <div data-right-panel-layout-controls>
            <RightPanelMaximizeControl maximized={false} onToggle={onToggleMaximized} />
            <PanelLayoutControls
              rightPanelAvailable
              rightPanelOpen
              rightPanelShortcutLabel="⌘."
              onToggleRightPanel={onToggleRightPanel}
            />
          </div>,
        );
      });

      const toggleButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      );
      const maximizeButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Maximize panel"]',
      );
      expect(toggleButton).not.toBeNull();
      expect(maximizeButton).not.toBeNull();
      expect(toggleButton?.getAttribute("aria-pressed")).toBe("true");
      expect(maximizeButton?.getAttribute("aria-pressed")).toBe("false");

      // Both controls share compact non-bloating chrome (no visible 44px size-11/h-11 tokens).
      for (const button of [toggleButton, maximizeButton]) {
        const tokens = (button?.className ?? "").split(/\s+/);
        expect(tokens).toContain("size-[var(--workspace-titlebar-control-size)]");
        expect(tokens).not.toContain("size-11");
        expect(tokens).not.toContain("h-11");
        expect(tokens).not.toContain("min-h-11");
        expect(tokens).not.toContain("max-md:size-11");
        expect(tokens).toContain("[-webkit-app-region:no-drag]");
      }

      // Uniform icon sizing across both controls.
      expect(toggleButton?.querySelector("svg")?.getAttribute("class")).toContain("size-3.5");
      expect(maximizeButton?.querySelector("svg")?.getAttribute("class")).toContain("size-3.5");

      await act(async () => {
        toggleButton?.click();
        maximizeButton?.click();
      });
      expect(onToggleRightPanel).toHaveBeenCalledTimes(1);
      expect(onToggleMaximized).toHaveBeenCalledTimes(1);

      // Sheet-close mode renders an explicit close button without aria-pressed.
      await act(async () => {
        root.render(
          <PanelLayoutControls
            mode="sheet-close"
            rightPanelAvailable
            rightPanelOpen
            rightPanelShortcutLabel={null}
            onToggleRightPanel={onToggleRightPanel}
          />,
        );
      });
      const closeButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Close workspace panel"]',
      );
      expect(closeButton).not.toBeNull();
      expect(closeButton?.getAttribute("aria-pressed")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
