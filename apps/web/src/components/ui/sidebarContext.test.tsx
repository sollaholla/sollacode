// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SidebarProvider, useSidebar } from "./sidebarContext";

function SidebarToggleHarness() {
  const { open, toggleSidebar } = useSidebar();
  return (
    <button type="button" data-open={String(open)} onClick={toggleSidebar}>
      Toggle
    </button>
  );
}

describe("SidebarProvider", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("cookieStore", undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("toggles cleanly on plain-HTTP origins where window.cookieStore is unavailable", async () => {
    await act(async () => {
      root.render(
        <SidebarProvider defaultOpen>
          <SidebarToggleHarness />
        </SidebarProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>("button")!;
    expect(button.dataset.open).toBe("true");

    await act(async () => {
      button.click();
    });

    expect(button.dataset.open).toBe("false");

    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(
        <SidebarProvider open onOpenChange={onOpenChange}>
          <SidebarToggleHarness />
        </SidebarProvider>,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
