// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RightPanelSheet } from "./RightPanelSheet";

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
