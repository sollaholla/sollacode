import { describe, expect, it } from "vite-plus/test";

import {
  adjustTokenContrast,
  compositeCssColors,
  compositeRgba,
  contrastRatioRgb,
  createTokenContrastCache,
  ensureTokenContrast,
  parseCssColor,
  rgbToHex,
} from "./colorContrast.ts";

describe("colorContrast", () => {
  it("parses 3, 4, 6, and 8-digit hex and rgb/rgba CSS colors", () => {
    expect(parseCssColor("#f80")).toEqual({ r: 255, g: 136, b: 0, a: 1 });
    expect(parseCssColor("#f808")).toEqual({
      r: 255,
      g: 136,
      b: 0,
      a: 0x88 / 255,
    });
    expect(parseCssColor("#112233")).toEqual({ r: 0x11, g: 0x22, b: 0x33, a: 1 });
    expect(parseCssColor("#11223380")).toEqual({
      r: 0x11,
      g: 0x22,
      b: 0x33,
      a: 0x80 / 255,
    });
    expect(parseCssColor("rgb(12, 34, 56)")).toEqual({ r: 12, g: 34, b: 56, a: 1 });
    expect(parseCssColor("rgba(12, 34, 56, 0.5)")).toEqual({ r: 12, g: 34, b: 56, a: 0.5 });
    expect(parseCssColor("rgba(300, 0, 12, 2)")).toEqual({ r: 255, g: 0, b: 12, a: 1 });
    expect(parseCssColor("#12345")).toBeNull();
    expect(parseCssColor("not-a-color")).toBeNull();
  });

  it("alpha-composites translucent layers bottom-to-top", () => {
    expect(compositeRgba({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 255, g: 255, b: 255 })).toEqual({
      r: 128,
      g: 128,
      b: 128,
      a: 1,
    });
    expect(compositeCssColors("#ffffff", ["rgba(0, 0, 0, 0.5)", "invalid"])).toBe("#808080");
    expect(rgbToHex({ r: 255, g: 127.6, b: -5 })).toBe("#ff8000");
  });

  it("adjusts low-contrast foregrounds (including translucent hex) to >= 4.5:1", () => {
    expect(adjustTokenContrast("#000000", "#ffffff")).toBeNull();
    expect(adjustTokenContrast("not-a-color", "#ffffff")).toBeNull();

    const lightComment = adjustTokenContrast("#84848a", "#f2f2f7");
    expect(lightComment).not.toBeNull();
    expect(
      contrastRatioRgb(parseCssColor(lightComment!)!, parseCssColor("#f2f2f7")!),
    ).toBeGreaterThanOrEqual(4.5);

    const translucentDark = adjustTokenContrast("#ffffff66", "#111111");
    expect(translucentDark).not.toBeNull();
    expect(
      contrastRatioRgb(parseCssColor(translucentDark!)!, parseCssColor("#111111")!),
    ).toBeGreaterThanOrEqual(4.5);

    // Mid-luminance background forces picking the higher-contrast extreme when preferred fails.
    const midBg = adjustTokenContrast("#808080", "#777777");
    expect(midBg).not.toBeNull();
    expect(
      contrastRatioRgb(parseCssColor(midBg!)!, parseCssColor("#777777")!),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("normalizes compliant colors and composites compliant translucent inputs in ensureTokenContrast", () => {
    expect(ensureTokenContrast(null, "#ffffff")).toBeUndefined();
    expect(ensureTokenContrast("var(--token)", "#ffffff")).toBe("var(--token)");
    expect(ensureTokenContrast("#000", "#ffffff")).toBe("#000000");
    expect(ensureTokenContrast("rgba(255, 255, 255, 0.9)", "#000000")).toBe("#e6e6e6");
  });

  it("memoizes results and evicts the oldest entry when createTokenContrastCache fills", () => {
    const cached = createTokenContrastCache(2);
    expect(cached(undefined, "#ffffff")).toBeUndefined();
    const first = cached("#84848a", "#f2f2f7");
    expect(cached("#84848a", "#f2f2f7")).toBe(first);
    expect(cached("#79797f", "#0e0e0e")).toBeDefined();
    expect(cached("#199f43", "#e5f8f5")).toBeDefined();
    // Recomputing after eviction still returns the exact same compliant color.
    expect(cached("#84848a", "#f2f2f7")).toBe(first);
  });
});
