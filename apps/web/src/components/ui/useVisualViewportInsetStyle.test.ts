// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  computeVisualViewportOverlayStyle,
  isCoarsePointerDevice,
  useVisualViewportOverlayStyle,
} from "./useVisualViewportInsetStyle";

describe("computeVisualViewportOverlayStyle", () => {
  it("returns undefined when no software keyboard is open", () => {
    expect(
      computeVisualViewportOverlayStyle({
        height: 844,
        offsetTop: 0,
        scale: 1,
        innerHeight: 844,
      }),
    ).toBeUndefined();
    expect(
      computeVisualViewportOverlayStyle({
        height: 810,
        offsetTop: 0,
        scale: 1,
        innerHeight: 844,
      }),
    ).toBeUndefined();
  });

  it("pins the overlay above the mobile keyboard when visualViewport shrinks", () => {
    expect(
      computeVisualViewportOverlayStyle({
        height: 508,
        offsetTop: 0,
        scale: 1,
        innerHeight: 844,
      }),
    ).toEqual({
      top: "0px",
      height: "508px",
      bottom: "auto",
      "--overlay-bottom-offset": "336px",
    });
  });

  it("tracks visualViewport.offsetTop when iOS pans the page with the keyboard open", () => {
    expect(
      computeVisualViewportOverlayStyle({
        height: 460,
        offsetTop: 120,
        scale: 1,
        innerHeight: 844,
      }),
    ).toEqual({
      top: "120px",
      height: "460px",
      bottom: "auto",
      "--overlay-bottom-offset": "264px",
    });
  });

  it("preserves the screen-edge inset if a panned viewport still reaches the bottom", () => {
    expect(
      computeVisualViewportOverlayStyle({
        height: 814,
        offsetTop: 30,
        scale: 1,
        innerHeight: 844,
      }),
    ).toMatchObject({ "--overlay-bottom-offset": "0px" });
  });

  it("ignores pinch-zoomed viewports", () => {
    expect(
      computeVisualViewportOverlayStyle({
        height: 400,
        offsetTop: 50,
        scale: 1.5,
        innerHeight: 844,
      }),
    ).toBeUndefined();
  });
});

describe("useVisualViewportOverlayStyle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("turns a burst of keyboard events into one update, and repeats of the same size into none", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const viewport = Object.assign(new EventTarget(), { height: 812, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    vi.stubGlobal("innerHeight", 812);
    const seen: Array<unknown> = [];
    const Overlay = () => {
      seen.push(useVisualViewportOverlayStyle().style?.height);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    const burst = () =>
      act(async () => {
        for (let event = 0; event < 20; event += 1) {
          viewport.dispatchEvent(new Event(event % 2 === 0 ? "resize" : "scroll"));
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    try {
      await act(async () => root.render(createElement(Overlay)));
      await burst();
      expect(seen).toEqual([undefined]);
      viewport.height = 512;
      await burst();
      expect(seen).toEqual([undefined, "512px"]);
      for (let repeat = 0; repeat < 5; repeat += 1) await burst();
      expect(seen.length).toBeLessThanOrEqual(3); // React may check once more before it settles.
      expect(new Set(seen)).toEqual(new Set([undefined, "512px"]));
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("isCoarsePointerDevice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const stubDevice = (queries: Record<string, boolean>, maxTouchPoints: number) => {
    vi.stubGlobal("window", {
      matchMedia: (query: string) => ({
        matches: queries[query] === true,
      }),
    });
    vi.stubGlobal("navigator", { maxTouchPoints });
  };

  it("returns true when primary pointer is coarse", () => {
    stubDevice({ "(pointer: coarse)": true }, 5);
    expect(isCoarsePointerDevice()).toBe(true);
  });

  it("returns true on hover-none touch devices even when pointer: coarse is false", () => {
    stubDevice({ "(pointer: coarse)": false, "(hover: none)": true }, 5);
    expect(isCoarsePointerDevice()).toBe(true);
  });

  it("returns false on fine-pointer desktop and touchscreen laptops with hover", () => {
    stubDevice({ "(pointer: coarse)": false, "(hover: none)": false }, 10);
    expect(isCoarsePointerDevice()).toBe(false);
  });

  it("returns false safely when matchMedia returns undefined", () => {
    vi.stubGlobal("window", {
      matchMedia: () => undefined,
    });
    vi.stubGlobal("navigator", { maxTouchPoints: 5 });
    expect(isCoarsePointerDevice()).toBe(false);
  });
});
