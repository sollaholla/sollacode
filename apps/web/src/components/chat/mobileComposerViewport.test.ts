// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import {
  composerViewportBottomInset,
  pendingComposerMaxHeight,
  resolveChatFooterLayout,
  resolvePhoneComposerFocus,
  resolvePhoneKeyboardInset,
  resolveVisualViewportTopInRectSpace,
  shouldDockPhoneDraftComposer,
  shouldDismissMobileKeyboardOnSubmit,
  shouldFollowTimelineEndAfterFooterResize,
  sumPaneTopChromeHeights,
  visualViewportBottomInset,
} from "./mobileComposerViewport";

describe("phone portrait composer viewport", () => {
  it("reserves the visible pane above the keyboard for an approval and its status rows", () => {
    expect(
      pendingComposerMaxHeight({
        paneTop: 98,
        paneBottom: 810,
        viewportTop: 130,
        viewportBottom: 515,
        footerChromeHeight: 64.5,
      }),
    ).toBe(320);
    expect(
      pendingComposerMaxHeight({
        paneTop: 98,
        paneBottom: 810,
        viewportTop: 0,
        viewportBottom: 900,
        footerChromeHeight: 65,
      }),
    ).toBe(647);
  });

  it("subtracts top notification and chrome siblings so the approval submit row can never go off screen", () => {
    const topChrome = sumPaneTopChromeHeights([
      // Out-of-flow status banner overlay does not consume flex column height.
      { height: 48, isFlexible: false, isOutOfFlow: true, isFooter: false },
      // Notification highlight card above the timeline (with my-2 margins).
      {
        height: 112,
        marginTop: 8,
        marginBottom: 8,
        isFlexible: false,
        isOutOfFlow: false,
        isFooter: false,
      },
      // Flexible timeline wrapper can shrink to 0px when a tall approval card is open.
      { height: 400, isFlexible: true, isOutOfFlow: false, isFooter: false },
      // Composer overlay footer itself is excluded from top chrome.
      { height: 520, isFlexible: false, isOutOfFlow: false, isFooter: true },
    ]);
    expect(topChrome).toBe(128);

    // Exhaustive viewport scenarios: phone portrait with notification, phone with
    // notification + keyboard, small phone (SE), phone landscape, and tall banner stack.
    const scenarios = [
      {
        name: "phone portrait with notification above approval card (keyboard closed)",
        paneTop: 96,
        paneBottom: 844,
        viewportTop: 0,
        viewportBottom: 844,
        paneTopChromeHeight: 128,
        footerChromeHeight: 58,
      },
      {
        name: "phone portrait with notification + quota bar + keyboard open",
        paneTop: 96,
        paneBottom: 844,
        viewportTop: 0,
        viewportBottom: 508,
        paneTopChromeHeight: 128,
        footerChromeHeight: 58,
      },
      {
        name: "compact iPhone SE with notification + banner + keyboard open",
        paneTop: 56,
        paneBottom: 667,
        viewportTop: 0,
        viewportBottom: 407,
        paneTopChromeHeight: 120,
        footerChromeHeight: 84,
      },
      {
        name: "phone landscape with notification above approval card",
        paneTop: 48,
        paneBottom: 390,
        viewportTop: 0,
        viewportBottom: 390,
        paneTopChromeHeight: 110,
        footerChromeHeight: 52,
      },
      {
        name: "extreme stacked chrome never returns negative or overflows viewport",
        paneTop: 96,
        paneBottom: 400,
        viewportTop: 0,
        viewportBottom: 360,
        paneTopChromeHeight: 220,
        footerChromeHeight: 90,
      },
    ] as const;

    for (const scenario of scenarios) {
      const maxSurfaceHeight = pendingComposerMaxHeight(scenario);
      expect(maxSurfaceHeight, scenario.name).toBeGreaterThanOrEqual(0);
      const visibleTop = Math.max(scenario.paneTop, scenario.viewportTop);
      const visibleBottom = Math.min(scenario.paneBottom, scenario.viewportBottom);
      const availableForSurface =
        visibleBottom - visibleTop - scenario.paneTopChromeHeight - scenario.footerChromeHeight;
      if (availableForSurface > 0) {
        const bottomEdgeOfSubmitRow =
          visibleTop +
          scenario.paneTopChromeHeight +
          scenario.footerChromeHeight +
          maxSurfaceHeight;
        expect(bottomEdgeOfSubmitRow, scenario.name).toBeLessThanOrEqual(visibleBottom);
      } else {
        expect(maxSurfaceHeight, scenario.name).toBe(0);
      }
    }

    // CSS rule must bind pending surfaces directly to the computed pixel budget
    // without a larger min-height floor that could push actions past the viewport.
    const indexCss = NodeFS.readFileSync(new URL("../../index.css", import.meta.url), "utf8");
    expect(indexCss).toContain('[data-chat-composer-pending-surface="true"]');
    expect(indexCss).toContain("max-height: var(--phone-pending-composer-max-height, 60dvh);");
  });

  it("does not collapse pending request inputs to 0px when WebKit shifts getBoundingClientRect with visualViewport.offsetTop", () => {
    // Standard browser: getBoundingClientRect stays in layout-viewport coordinates.
    const standardViewportTop = resolveVisualViewportTopInRectSpace({
      visualViewportOffsetTop: 384,
      documentTop: 0,
      scrollY: 0,
    });
    expect(standardViewportTop).toBe(384);
    expect(
      pendingComposerMaxHeight({
        paneTop: 104,
        paneBottom: 852,
        viewportTop: standardViewportTop,
        viewportBottom: standardViewportTop + 468,
        paneTopChromeHeight: 80,
        footerChromeHeight: 136,
      }),
    ).toBe(332);

    // WebKit iOS standalone PWA: getBoundingClientRect is already shifted by
    // -visualViewport.offsetTop while visualViewport.offsetTop remains +384.
    const webkitViewportTop = resolveVisualViewportTopInRectSpace({
      visualViewportOffsetTop: 384,
      documentTop: -384,
      scrollY: 0,
    });
    expect(webkitViewportTop).toBe(0);
    expect(
      pendingComposerMaxHeight({
        paneTop: -280,
        paneBottom: 468,
        viewportTop: webkitViewportTop,
        viewportBottom: webkitViewportTop + 468,
        paneTopChromeHeight: 80,
        footerChromeHeight: 136,
      }),
    ).toBe(332);
  });

  it("reserves space for the question and focused answer when iOS pans the pane under its chrome", () => {
    const pannedPane = {
      paneTop: 100,
      paneBottom: 290,
      viewportTop: 0,
      viewportBottom: 300,
      paneTopChromeHeight: 110,
      footerChromeHeight: 85,
    };
    expect(pendingComposerMaxHeight(pannedPane)).toBe(0);
    expect(pendingComposerMaxHeight({ ...pannedPane, prioritizeFocusedAnswer: true })).toBe(195);
  });

  it("does not dock on a status-chip tap but stays docked when moving from typing to Send", () => {
    let focused = resolvePhoneComposerFocus({
      withinComposer: true,
      editable: false,
      previouslyFocused: false,
    });
    expect(focused).toBe(false);
    focused = resolvePhoneComposerFocus({
      withinComposer: true,
      editable: true,
      previouslyFocused: focused,
    });
    expect(focused).toBe(true);
    focused = resolvePhoneComposerFocus({
      withinComposer: true,
      editable: false,
      previouslyFocused: focused,
    });
    expect(focused).toBe(true);
    focused = resolvePhoneComposerFocus({
      withinComposer: false,
      editable: false,
      previouslyFocused: focused,
    });
    expect(focused).toBe(false);
  });

  it("leaves an untouched new-chat hero unfocused and undocked", () => {
    expect(
      shouldDockPhoneDraftComposer({
        isDraftHeroState: true,
        isPhonePortrait: true,
        isComposerFocused: false,
      }),
    ).toBe(false);
  });

  it("docks the draft composer after explicit focus", () => {
    expect(
      shouldDockPhoneDraftComposer({
        isDraftHeroState: true,
        isPhonePortrait: true,
        isComposerFocused: true,
      }),
    ).toBe(true);
  });

  it("tracks the keyboard edge including visual viewport offset", () => {
    expect(
      visualViewportBottomInset({
        layoutViewportBottom: 844,
        visualViewportHeight: 500,
        visualViewportOffsetTop: 0,
      }),
    ).toBe(344);
    expect(
      visualViewportBottomInset({
        layoutViewportBottom: 844,
        visualViewportHeight: 480,
        visualViewportOffsetTop: 24,
      }),
    ).toBe(340);
  });

  it("never returns a negative settled inset", () => {
    expect(
      visualViewportBottomInset({
        layoutViewportBottom: 500,
        visualViewportHeight: 520,
        visualViewportOffsetTop: 0,
      }),
    ).toBe(0);
  });

  it("does not double-offset a pane that already ends at the visible keyboard edge", () => {
    expect(
      resolvePhoneKeyboardInset({
        paneBottom: 500,
        visualViewportHeight: 500,
        visualViewportOffsetTop: 0,
        composerFocused: true,
        currentInset: 0,
      }),
    ).toBe(0);
  });

  it("does not collapse marginBottom to 0 when iOS Safari pans visualViewport.offsetTop while typing", () => {
    expect(
      resolvePhoneKeyboardInset({
        paneBottom: 844,
        visualViewportHeight: 508,
        visualViewportOffsetTop: 280,
        composerFocused: true,
        currentInset: 336,
      }),
    ).toBe(56);
    // Tiny 1-2px wobbles while the keyboard is open keep the settled inset steady.
    expect(
      resolvePhoneKeyboardInset({
        paneBottom: 844,
        visualViewportHeight: 507,
        visualViewportOffsetTop: 0,
        composerFocused: true,
        currentInset: 336,
      }),
    ).toBe(336);
    // Browser chrome alone without an open keyboard still resolves to 0.
    expect(
      resolvePhoneKeyboardInset({
        paneBottom: 844,
        visualViewportHeight: 800,
        visualViewportOffsetTop: 0,
        composerFocused: true,
        currentInset: 0,
      }),
    ).toBe(0);
  });

  it("clears keyboard reservation immediately after composer blur", () => {
    expect(
      resolvePhoneKeyboardInset({
        paneBottom: 844,
        visualViewportHeight: 500,
        visualViewportOffsetTop: 0,
        composerFocused: false,
        currentInset: 344,
      }),
    ).toBe(0);
    expect(
      resolvePhoneKeyboardInset({
        paneBottom: 844,
        visualViewportHeight: 800,
        visualViewportOffsetTop: 0,
        composerFocused: false,
        currentInset: 344,
      }),
    ).toBe(0);
    expect(
      resolvePhoneKeyboardInset({
        paneBottom: 844,
        visualViewportHeight: 800,
        visualViewportOffsetTop: 0,
        composerFocused: false,
        currentInset: 0,
      }),
    ).toBe(0);
  });

  it("reserves the keyboard and composer together for floating overlays", () => {
    expect(
      composerViewportBottomInset({
        composerHeight: 132,
        keyboardInset: 344,
      }),
    ).toBe(476);
    expect(
      composerViewportBottomInset({
        composerHeight: 132,
        keyboardInset: 0,
      }),
    ).toBe(132);
  });

  it("adds the complete measured footer stack to the keyboard exactly once", () => {
    const providerUsageHeight = 54;
    const providerUsageGap = 4;
    const composerAndSafeAreaHeight = 132;

    expect(
      composerViewportBottomInset({
        composerHeight: providerUsageHeight + providerUsageGap + composerAndSafeAreaHeight,
        keyboardInset: 344,
      }),
    ).toBe(534);
  });

  it("keeps active-chat footer sizing in flow with no synthetic timeline inset", () => {
    expect(
      resolveChatFooterLayout({
        isDraftHeroState: false,
        dockPhoneDraftComposer: true,
        keyboardInset: 344,
      }),
    ).toEqual({
      mode: "flow",
      timelineEndInset: 0,
      bottomOffset: 0,
      marginBottom: 344,
    });
  });

  it("docks a focused phone draft at the keyboard edge and keeps the unfocused hero in flow", () => {
    expect(
      resolveChatFooterLayout({
        isDraftHeroState: true,
        dockPhoneDraftComposer: true,
        keyboardInset: 344,
      }),
    ).toEqual({
      mode: "draft-docked-overlay",
      timelineEndInset: 0,
      bottomOffset: 344,
      marginBottom: 0,
    });
    expect(
      resolveChatFooterLayout({
        isDraftHeroState: true,
        dockPhoneDraftComposer: false,
        keyboardInset: 344,
      }),
    ).toEqual({
      mode: "draft-hero-flow",
      timelineEndInset: 0,
      bottomOffset: 0,
      marginBottom: 0,
    });
  });

  it("does not retain or duplicate footer reservation across repeated height transitions", () => {
    const footerHeights = [132, 236, 236, 148, 132, 212, 132];
    const keyboardInsets = [0, 344, 0, 0, 280, 0, 0];

    const occupiedHeights = footerHeights.map((footerHeight, index) => {
      const layout = resolveChatFooterLayout({
        isDraftHeroState: false,
        dockPhoneDraftComposer: true,
        keyboardInset: keyboardInsets[index] ?? 0,
      });
      expect(layout.timelineEndInset).toBe(0);
      expect(layout.bottomOffset).toBe(0);
      return footerHeight + layout.marginBottom;
    });

    expect(occupiedHeights).toEqual([132, 580, 236, 148, 412, 212, 132]);
  });

  it("follows a resized flow footer only while timeline live-follow remains enabled", () => {
    expect(
      shouldFollowTimelineEndAfterFooterResize({
        layoutMode: "flow",
        liveFollowEnabled: true,
        previousOccupiedHeight: 132,
        nextOccupiedHeight: 476,
      }),
    ).toBe(true);
    expect(
      shouldFollowTimelineEndAfterFooterResize({
        layoutMode: "flow",
        liveFollowEnabled: false,
        previousOccupiedHeight: 132,
        nextOccupiedHeight: 476,
      }),
    ).toBe(false);
  });

  it("does not scroll for the initial measurement, unchanged height, or draft overlays", () => {
    expect(
      shouldFollowTimelineEndAfterFooterResize({
        layoutMode: "flow",
        liveFollowEnabled: true,
        previousOccupiedHeight: null,
        nextOccupiedHeight: 132,
      }),
    ).toBe(false);
    expect(
      shouldFollowTimelineEndAfterFooterResize({
        layoutMode: "flow",
        liveFollowEnabled: true,
        previousOccupiedHeight: 132,
        nextOccupiedHeight: 132,
      }),
    ).toBe(false);
    expect(
      shouldFollowTimelineEndAfterFooterResize({
        layoutMode: "draft-docked-overlay",
        liveFollowEnabled: true,
        previousOccupiedHeight: 132,
        nextOccupiedHeight: 476,
      }),
    ).toBe(false);
  });

  it("dismisses the mobile keyboard only for a valid submit action", () => {
    expect(
      shouldDismissMobileKeyboardOnSubmit({
        isMobileViewport: true,
        submitBlocked: false,
        hasSubmitAction: true,
      }),
    ).toBe(true);
    expect(
      shouldDismissMobileKeyboardOnSubmit({
        isMobileViewport: false,
        submitBlocked: false,
        hasSubmitAction: true,
      }),
    ).toBe(false);
    expect(
      shouldDismissMobileKeyboardOnSubmit({
        isMobileViewport: true,
        submitBlocked: true,
        hasSubmitAction: true,
      }),
    ).toBe(false);
  });
});
