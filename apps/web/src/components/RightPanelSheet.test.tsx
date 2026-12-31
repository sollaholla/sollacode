// @vitest-environment happy-dom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RightPanelSheet } from "./RightPanelSheet";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { Sidebar, SidebarProvider, useSidebar } from "./ui/sidebar";

function makeVisible(el: HTMLElement) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    width: 36,
    height: 36,
    top: 8,
    left: 340,
    bottom: 44,
    right: 376,
    x: 340,
    y: 8,
    toJSON: () => ({}),
  });
}

let appRoot: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  appRoot = document.createElement("div");
  appRoot.id = "root";
  document.body.append(appRoot);
  root = createRoot(appRoot);
});

afterEach(() => {
  act(() => root.unmount());
  appRoot.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("RightPanelSheet", () => {
  it("hands isolation back from the phone viewer to the panel and then to the sidebar", async () => {
    vi.useFakeTimers();
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      matchMedia(query === "(max-width: 767px)" ? "(min-width: 0px)" : query),
    );
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ width: 390, height: 844 }),
    );
    const initial = history.state;
    const originalOverflow = document.body.style.overflowY;
    function Controls() {
      const { setOpenMobile } = useSidebar();
      const [panel, setPanel] = useState(false);
      const [viewer, setViewer] = useState(false);
      return (
        <>
          <button aria-label="Toggle right panel" onClick={() => setPanel(true)}>
            Open
          </button>
          <RightPanelSheet open={panel} onClose={() => setPanel(false)}>
            <button onClick={() => setViewer(true)}>Preview</button>
            <button
              onClick={() => {
                setOpenMobile(true);
              }}
            >
              Navigation
            </button>
            <button onClick={() => setPanel(false)}>Close panel</button>
          </RightPanelSheet>
          <Sidebar>
            <button onClick={() => setOpenMobile(false)}>Close navigation</button>
          </Sidebar>
          {viewer && (
            <ExpandedImageDialog
              preview={{ images: [{ src: "/sample.png", name: "Sample" }], index: 0 }}
              fullScreenMobile
              onClose={() => setViewer(false)}
            />
          )}
        </>
      );
    }
    const flush = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(32);
      });
    const click = async (text: string) => {
      const button = [...document.querySelectorAll("button")].find(
        (el) => el.textContent === text,
      )!;
      expect(button.closest('[inert], [aria-hidden="true"]')).toBeNull();
      button.focus();
      await act(async () => button.click());
    };
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <Controls />
          </SidebarProvider>,
        ),
      );
      await click("Open");
      await flush();
      expect(appRoot.inert).toBe(true);
      expect(document.body.style.overflowY).toBe("hidden");
      await click("Close panel");
      await click("Open");
      await flush();
      await click("Preview");
      await flush();
      const viewer = document.querySelector<HTMLElement>("[data-mobile-fullscreen-image-viewer]")!;
      expect(viewer.contains(document.activeElement)).toBe(true);
      expect(viewer.closest('[inert], [aria-hidden="true"]')).toBeNull();
      expect(
        document.querySelector('[aria-label="Workspace panel"]')!.closest("[inert]"),
      ).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await flush();
      expect(appRoot.inert).toBe(true);
      expect(document.body.style.overflowY).toBe("hidden");
      expect(document.activeElement?.textContent).toBe("Preview");
      await click("Navigation");
      await flush();
      const drawer = document.querySelector('[data-mobile="true"][data-sidebar="sidebar"]');
      expect(drawer?.getAttribute("data-controlled-open")).toBe("true");
      expect(drawer?.closest('[inert], [aria-hidden="true"]')).toBeNull();
      expect(
        document.querySelector('[aria-label="Workspace panel"][data-controlled-open=true]'),
      ).toBeNull();
      expect(appRoot.inert, appRoot.outerHTML.slice(0, 180)).toBe(true);
      await click("Close navigation");
      await flush();
      expect(appRoot.inert).toBe(false);
      expect(document.activeElement?.textContent).toBe("Open");
      expect(appRoot.getAttribute("aria-hidden")).toBeNull();
      expect(document.body.style.overflowY).toBe(originalOverflow);
      expect(document.documentElement.hasAttribute("data-base-ui-scroll-locked")).toBe(false);
      expect(
        document.querySelector('[data-slot="sheet-backdrop"], [data-slot="sheet-viewport"]'),
      ).toBeNull();
    } finally {
      await act(async () => root.render(null));
      await flush();
      history.replaceState(initial, "");
      vi.useRealTimers();
    }
  });

  it("restores focus to the visible panel toggle button when mounted initially open and then closed", async () => {
    const onClose = vi.fn();

    act(() =>
      root.render(
        <div>
          <button type="button" aria-label="Toggle right panel">
            Panel
          </button>
          <RightPanelSheet open onClose={onClose}>
            <button type="button">Close panel</button>
          </RightPanelSheet>
        </div>,
      ),
    );

    const toggleButton = appRoot.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    )!;
    makeVisible(toggleButton);

    // Transition from initially-open (`open={true}`) to closed (`open={false}`)
    // with no prior recorded trigger — focus must land on the panel toggle, not BODY.
    act(() =>
      root.render(
        <div>
          <button type="button" aria-label="Toggle right panel">
            Panel
          </button>
          <RightPanelSheet open={false} onClose={onClose}>
            <button type="button">Close panel</button>
          </RightPanelSheet>
        </div>,
      ),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(toggleButton);
  });
});
