import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MOBILE_SIDEBAR_NAVIGATE_FALLBACK_MS,
  SHEET_OPEN_DISMISS_GUARD_MS,
  navigateAfterMobileSidebarClose,
  resolveSidebarState,
  shouldIgnoreSheetDismiss,
} from "./sidebarState.ts";

describe("resolveSidebarState", () => {
  it("reads the mobile sheet on a phone and the docked sidebar otherwise", () => {
    expect(resolveSidebarState({ isMobile: true, open: false, openMobile: true })).toBe("expanded");
    expect(resolveSidebarState({ isMobile: false, open: false, openMobile: true })).toBe(
      "collapsed",
    );
  });
});

describe("shouldIgnoreSheetDismiss", () => {
  const openedAtMs = 1_000_000;

  it("swallows the dismissal that arrives with the opening tap", () => {
    expect(shouldIgnoreSheetDismiss({ openedAtMs, nowMs: openedAtMs + 10 })).toBe(true);
  });

  it("lets a real close through once the gesture is over", () => {
    expect(
      shouldIgnoreSheetDismiss({ openedAtMs, nowMs: openedAtMs + SHEET_OPEN_DISMISS_GUARD_MS }),
    ).toBe(false);
    expect(shouldIgnoreSheetDismiss({ openedAtMs, nowMs: openedAtMs + 5_000 })).toBe(false);
  });

  it("never guards a sheet that has not been opened", () => {
    expect(shouldIgnoreSheetDismiss({ openedAtMs: 0, nowMs: openedAtMs })).toBe(false);
  });

  it("refuses to wedge the sheet open if the clock moves backwards", () => {
    expect(shouldIgnoreSheetDismiss({ openedAtMs, nowMs: openedAtMs - 5_000 })).toBe(false);
  });
});

describe("navigateAfterMobileSidebarClose", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("navigates synchronously on desktop without closing the mobile drawer", () => {
    const closeMobileSidebar = vi.fn();
    const navigate = vi.fn();

    navigateAfterMobileSidebarClose({
      isMobile: false,
      closeMobileSidebar,
      navigate,
    });

    expect(closeMobileSidebar).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("closes immediately and defers navigation by two animation frames on mobile", () => {
    vi.useFakeTimers();
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      callbacks.delete(id);
    });

    const closeMobileSidebar = vi.fn();
    const navigate = vi.fn();
    const startTransition = vi.fn((cb: () => void) => cb());

    navigateAfterMobileSidebarClose({
      isMobile: true,
      closeMobileSidebar,
      navigate,
      startTransition,
      reducedMotion: false,
    });

    expect(closeMobileSidebar).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();

    // Flush frame 1 -> schedules frame 2
    const frame1 = [...callbacks.entries()];
    callbacks.clear();
    for (const [, cb] of frame1) cb(16);
    expect(navigate).not.toHaveBeenCalled();

    // Flush frame 2 -> navigates inside startTransition
    const frame2 = [...callbacks.entries()];
    callbacks.clear();
    for (const [, cb] of frame2) cb(32);
    expect(startTransition).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("cancels a superseded pending mobile navigation when tapping rapidly", () => {
    vi.useFakeTimers();
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      callbacks.delete(id);
    });

    const firstNavigate = vi.fn();
    const secondNavigate = vi.fn();

    navigateAfterMobileSidebarClose({
      isMobile: true,
      closeMobileSidebar: vi.fn(),
      navigate: firstNavigate,
      reducedMotion: false,
    });
    navigateAfterMobileSidebarClose({
      isMobile: true,
      closeMobileSidebar: vi.fn(),
      navigate: secondNavigate,
      reducedMotion: false,
    });

    vi.advanceTimersByTime(MOBILE_SIDEBAR_NAVIGATE_FALLBACK_MS);

    expect(firstNavigate).not.toHaveBeenCalled();
    expect(secondNavigate).toHaveBeenCalledTimes(1);
  });

  it("navigates immediately on mobile when reduced motion is enabled", () => {
    const closeMobileSidebar = vi.fn();
    const navigate = vi.fn();

    navigateAfterMobileSidebarClose({
      isMobile: true,
      closeMobileSidebar,
      navigate,
      reducedMotion: true,
    });

    expect(closeMobileSidebar).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
