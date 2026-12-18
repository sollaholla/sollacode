import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  computeVisualViewportOverlayStyle,
  isCoarsePointerDevice,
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
