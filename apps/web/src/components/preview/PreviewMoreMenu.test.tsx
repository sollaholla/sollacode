// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./previewBridge", () => ({
  previewBridge: {
    zoomIn: vi.fn(async () => undefined),
    zoomOut: vi.fn(async () => undefined),
    resetZoom: vi.fn(async () => undefined),
    setColorScheme: vi.fn(async () => undefined),
    openDevTools: vi.fn(async () => undefined),
    passkeys: {
      snapshot: vi.fn(async () => ({ sites: [] })),
      setSiteEnabled: vi.fn(async () => undefined),
    },
  },
}));

vi.mock("./PreviewCredentialDialog", () => ({
  PreviewCredentialDialog: () => null,
}));

import { PreviewMoreMenu } from "./PreviewMoreMenu";

describe("PreviewMoreMenu accessibility", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("exposes Zoom out, Zoom in, and Reset zoom as sibling menuitems with zero nested interactive controls", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <PreviewMoreMenu
            tabId="tab-1"
            url="https://example.com"
            hasWebContents
            zoomFactor={1}
            colorScheme="system"
            deviceToolbarVisible={false}
            onToggleDeviceToolbar={() => undefined}
            nativePictureInPicture={false}
            onNativePictureInPicture={() => undefined}
          />,
        );
      });

      const trigger = container.querySelector<HTMLElement>('[aria-label="Preview menu"]');
      expect(trigger).not.toBeNull();
      await act(async () => trigger?.click());

      const menuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      expect(menuItems.length).toBeGreaterThanOrEqual(4);
      for (const item of menuItems) {
        expect(
          item.querySelectorAll('button, a, input, [role="button"], [role="menuitem"]').length,
        ).toBe(0);
      }

      for (const label of ["Zoom out", "Zoom in", "Reset zoom"]) {
        const control = document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
        expect(control, label).not.toBeNull();
        expect(control?.getAttribute("role"), label).toBe("menuitem");
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
