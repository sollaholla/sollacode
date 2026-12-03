import { describe, expect, it } from "vite-plus/test";

import {
  CODE_MOBILE_ACCESSORY_KEYS,
  computeMobileKeyboardInset,
  resolveCodeSurfaceLayoutMode,
  resolveEffectiveBlameEnabled,
  resolveEffectiveCodeWordWrap,
} from "./codeLayoutMode";

describe("codeLayoutMode", () => {
  it("selects mobile-portrait strictly by width so virtual keyboard height changes never oscillate", () => {
    expect(
      resolveCodeSurfaceLayoutMode({
        isNarrowViewport: true,
        containerWidth: 390,
      }),
    ).toBe("mobile-portrait");

    // Narrow right-panel drawer on desktop falls back cleanly so sidebar never crushes editor
    expect(
      resolveCodeSurfaceLayoutMode({
        isNarrowViewport: false,
        containerWidth: 460,
      }),
    ).toBe("mobile-portrait");
  });

  it("keeps desktop IDE layout for normal desktop and wide viewports", () => {
    expect(
      resolveCodeSurfaceLayoutMode({
        isNarrowViewport: false,
        containerWidth: 760,
      }),
    ).toBe("desktop");

    expect(
      resolveCodeSurfaceLayoutMode({
        isNarrowViewport: false,
        containerWidth: null,
      }),
    ).toBe("desktop");

    expect(
      resolveCodeSurfaceLayoutMode({
        isNarrowViewport: false,
        containerWidth: 540,
      }),
    ).toBe("desktop");
  });

  it("defaults word wrap on in mobile-portrait and respects explicit user overrides", () => {
    expect(
      resolveEffectiveCodeWordWrap({ layoutMode: "mobile-portrait", userOverride: null }),
    ).toBe(true);
    expect(resolveEffectiveCodeWordWrap({ layoutMode: "desktop", userOverride: null })).toBe(false);
    expect(
      resolveEffectiveCodeWordWrap({ layoutMode: "mobile-portrait", userOverride: false }),
    ).toBe(false);
    expect(resolveEffectiveCodeWordWrap({ layoutMode: "desktop", userOverride: true })).toBe(true);
  });

  it("hides inline git blame by default on mobile-portrait while preserving opt-in and desktop state", () => {
    expect(
      resolveEffectiveBlameEnabled({
        layoutMode: "mobile-portrait",
        blameEnabled: true,
        mobileBlameOverride: null,
      }),
    ).toBe(false);
    expect(
      resolveEffectiveBlameEnabled({
        layoutMode: "mobile-portrait",
        blameEnabled: false,
        mobileBlameOverride: true,
      }),
    ).toBe(true);
    expect(
      resolveEffectiveBlameEnabled({
        layoutMode: "desktop",
        blameEnabled: true,
        mobileBlameOverride: false,
      }),
    ).toBe(true);
  });

  it("computes keyboard inset from paneBottom without double-counting pb-safe or reacting to unfocused/zoomed viewports", () => {
    // Pane already ends above 34px pb-safe (paneBottom = 810 on 844px iPhone), keyboard covers down to 508px -> inset is 302px, not 336px
    expect(
      computeMobileKeyboardInset({
        paneTop: 44,
        paneBottom: 810,
        visualViewportHeight: 508,
        visualViewportOffsetTop: 0,
        visualViewportScale: 1,
        hasFocusWithin: true,
        isTouch: true,
      }),
    ).toBe(302);

    // Small browser chrome oscillation (< 60px) ignored
    expect(
      computeMobileKeyboardInset({
        paneTop: 44,
        paneBottom: 810,
        visualViewportHeight: 780,
        visualViewportOffsetTop: 0,
        hasFocusWithin: true,
        isTouch: true,
      }),
    ).toBe(0);

    // Unfocused pane (e.g. narrow inline drawer while chat composer owns keyboard) gets 0
    expect(
      computeMobileKeyboardInset({
        paneTop: 44,
        paneBottom: 810,
        visualViewportHeight: 508,
        visualViewportOffsetTop: 0,
        hasFocusWithin: false,
        isTouch: true,
      }),
    ).toBe(0);

    // Pinch-zoomed viewport ignored
    expect(
      computeMobileKeyboardInset({
        paneTop: 44,
        paneBottom: 810,
        visualViewportHeight: 400,
        visualViewportOffsetTop: 0,
        visualViewportScale: 1.5,
        hasFocusWithin: true,
        isTouch: true,
      }),
    ).toBe(0);
  });

  it("exposes practical remote-coding quick keys", () => {
    const labels = CODE_MOBILE_ACCESSORY_KEYS.map((key) => key.label);
    expect(labels).toContain("{");
    expect(labels).toContain("}");
    expect(labels).toContain("=>");
    expect(labels).toContain(";");
  });
});
