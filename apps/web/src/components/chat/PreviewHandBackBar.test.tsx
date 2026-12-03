// @vitest-environment happy-dom
import { PreviewTabId, type PreviewSessionSnapshot } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { PreviewHandBackBar } from "./PreviewHandBackBar";

function makeHeldTab(id: string, title: string): PreviewSessionSnapshot {
  return {
    threadId: "thread-1",
    tabId: PreviewTabId.make(id),
    navStatus: { _tag: "Success", url: "https://example.com", title },
    canGoBack: false,
    canGoForward: false,
    controller: "user",
    updatedAt: "2026-11-29T12:00:00.000Z",
  };
}

describe("PreviewHandBackBar", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders nothing when no tabs are taken over", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<PreviewHandBackBar tabs={[]} onHandBackAll={vi.fn()} />));
      expect(container.querySelector('[data-preview-hand-back-bar="true"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows a clean single-tab hand-back bar and fires focus + hand-back callbacks", async () => {
    const onHandBackAll = vi.fn();
    const onFocusTab = vi.fn();
    const tab = makeHeldTab("tab-1", "Acme Portal");
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <PreviewHandBackBar tabs={[tab]} onHandBackAll={onHandBackAll} onFocusTab={onFocusTab} />,
        ),
      );
      expect(container.textContent).toContain("Controlling");
      expect(container.textContent).toContain("Acme Portal");
      const handBackButton = container.querySelector<HTMLButtonElement>(
        '[data-preview-hand-back-button="true"]',
      );
      expect(handBackButton?.textContent).toContain("Hand back tab");

      const focusButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open controlled tab Acme Portal"]',
      );
      await act(async () => {
        focusButton?.click();
        handBackButton?.click();
      });
      expect(onFocusTab).toHaveBeenCalledWith(tab);
      expect(onHandBackAll).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the plural count when multiple tabs are taken over", async () => {
    const onHandBackAll = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <PreviewHandBackBar
            tabs={[makeHeldTab("tab-1", "Acme Docs"), makeHeldTab("tab-2", "Acme Console")]}
            onHandBackAll={onHandBackAll}
          />,
        ),
      );
      expect(container.textContent).toContain("Controlling 2 tabs");
      expect(container.textContent).toContain("Hand back 2 tabs");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
