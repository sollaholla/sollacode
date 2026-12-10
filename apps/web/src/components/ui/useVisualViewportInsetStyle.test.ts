import { describe, expect, it } from "vite-plus/test";
import { computeVisualViewportOverlayStyle } from "./useVisualViewportInsetStyle";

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
    });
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
