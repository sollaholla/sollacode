const PHONE_KEYBOARD_MINIMUM_INSET = 80;

export function visualViewportBottomInset(input: {
  readonly layoutViewportBottom: number;
  readonly visualViewportHeight: number;
  readonly visualViewportOffsetTop: number;
}): number {
  return Math.max(
    0,
    Math.round(
      input.layoutViewportBottom - (input.visualViewportOffsetTop + input.visualViewportHeight),
    ),
  );
}

export function resolvePhoneKeyboardInset(input: {
  readonly paneBottom: number;
  readonly visualViewportHeight: number;
  readonly visualViewportOffsetTop: number;
  readonly composerFocused: boolean;
  readonly currentInset: number;
}): number {
  if (!input.composerFocused) {
    return 0;
  }

  // Test the keyboard's own coverage (layout bottom minus visual height) so a
  // transient visualViewport.offsetTop scroll while typing on iOS Safari never
  // collapses marginBottom from ~330px straight to 0 under the keyboard.
  const rawKeyboardHeight = Math.max(0, Math.round(input.paneBottom - input.visualViewportHeight));
  if (rawKeyboardHeight < PHONE_KEYBOARD_MINIMUM_INSET) {
    return 0;
  }

  const inset = visualViewportBottomInset({
    layoutViewportBottom: input.paneBottom,
    visualViewportHeight: input.visualViewportHeight,
    visualViewportOffsetTop: input.visualViewportOffsetTop,
  });
  if (input.currentInset > 0 && Math.abs(inset - input.currentInset) <= 2) {
    return input.currentInset;
  }
  return inset;
}

export function composerViewportBottomInset(input: {
  readonly composerHeight: number;
  readonly keyboardInset: number;
}): number {
  // Floating overlays such as the preview mini-player still need the complete
  // footer stack plus the keyboard edge. The timeline itself does not use this
  // value because the active-chat footer participates in flex layout.
  return Math.max(0, input.composerHeight) + Math.max(0, input.keyboardInset);
}

export interface PaneSiblingLayoutBox {
  readonly height: number;
  readonly marginTop?: number;
  readonly marginBottom?: number;
  readonly isFlexible: boolean;
  readonly isOutOfFlow: boolean;
  readonly isFooter: boolean;
}

/**
 * Sums the vertical space reserved by non-flexible in-flow siblings above the
 * composer (such as notification highlights or header usage rows) inside the
 * main chat pane so the pending approval/input surface can never overflow past
 * the bottom edge of the viewport.
 */
export function sumPaneTopChromeHeights(siblings: ReadonlyArray<PaneSiblingLayoutBox>): number {
  let total = 0;
  for (const child of siblings) {
    if (child.isFooter || child.isFlexible || child.isOutOfFlow) continue;
    total +=
      Math.max(0, child.height) +
      Math.max(0, child.marginTop ?? 0) +
      Math.max(0, child.marginBottom ?? 0);
  }
  return total;
}

/**
 * Translates `visualViewport.offsetTop` into the same coordinate space as
 * `Element.getBoundingClientRect()`.
 *
 * Standard browsers report `getBoundingClientRect()` relative to the layout
 * viewport (`documentTop === -scrollY`), so the visual viewport starts at
 * `visualViewport.offsetTop`. WebKit on iOS standalone PWAs and Safari can
 * shift `getBoundingClientRect()` by `visualViewport.offsetTop` already
 * (`documentTop === -(scrollY + visualViewport.offsetTop)`). Passing raw
 * `offsetTop` in that mode double-subtracts the keyboard pan and collapses
 * `--phone-pending-composer-max-height` to `0px`.
 */
export function resolveVisualViewportTopInRectSpace(input: {
  readonly visualViewportOffsetTop: number;
  readonly documentTop: number;
  readonly scrollY: number;
}): number {
  const offsetTop = Math.max(0, input.visualViewportOffsetTop);
  if (offsetTop === 0) return 0;
  const visualShiftAlreadyInRects = Math.max(0, -(input.documentTop + input.scrollY));
  return Math.max(0, offsetTop - visualShiftAlreadyInRects);
}

export function pendingComposerMaxHeight(input: {
  readonly paneTop: number;
  readonly paneBottom: number;
  readonly viewportTop: number;
  readonly viewportBottom: number;
  readonly paneTopChromeHeight?: number;
  readonly footerChromeHeight: number;
  readonly prioritizeFocusedAnswer?: boolean;
}): number {
  const topChrome = Math.max(0, input.paneTopChromeHeight ?? 0);
  const footerChrome = Math.max(0, input.footerChromeHeight);
  // Top chrome sits at the top of the pane; once the visual viewport has
  // scrolled past it, it no longer consumes height inside the visible band.
  const top = Math.max(input.paneTop + topChrome, input.viewportTop);
  const bottom = Math.min(input.paneBottom, input.viewportBottom);
  const available = Math.floor(bottom - top - footerChrome);
  if (!input.prioritizeFocusedAnswer) return Math.max(0, available);

  // On iOS the viewport can pan while the answer gains focus. Chrome measured
  // during that frame must not squeeze the focused card down to its border.
  const visibleHeight = Math.max(0, Math.floor(input.viewportBottom - input.viewportTop));
  const answerBudget = Math.min(216, Math.floor(visibleHeight * 0.65));
  return Math.min(visibleHeight, Math.max(answerBudget, available));
}

export type ChatFooterLayoutMode = "draft-hero-flow" | "draft-docked-overlay" | "flow";

export interface ChatFooterLayout {
  readonly mode: ChatFooterLayoutMode;
  readonly timelineEndInset: 0;
  readonly bottomOffset: number;
  readonly marginBottom: number;
}

export function resolveChatFooterLayout(input: {
  readonly isDraftHeroState: boolean;
  readonly dockPhoneDraftComposer: boolean;
  readonly keyboardInset: number;
}): ChatFooterLayout {
  const keyboardInset = Math.max(0, input.keyboardInset);
  if (!input.isDraftHeroState) {
    return {
      mode: "flow",
      timelineEndInset: 0,
      bottomOffset: 0,
      marginBottom: keyboardInset,
    };
  }

  if (input.dockPhoneDraftComposer) {
    return {
      mode: "draft-docked-overlay",
      timelineEndInset: 0,
      bottomOffset: keyboardInset,
      marginBottom: 0,
    };
  }

  return {
    mode: "draft-hero-flow",
    timelineEndInset: 0,
    bottomOffset: 0,
    marginBottom: 0,
  };
}

export function shouldFollowTimelineEndAfterFooterResize(input: {
  readonly layoutMode: ChatFooterLayoutMode;
  readonly liveFollowEnabled: boolean;
  readonly previousOccupiedHeight: number | null;
  readonly nextOccupiedHeight: number;
}): boolean {
  return (
    input.layoutMode === "flow" &&
    input.liveFollowEnabled &&
    input.previousOccupiedHeight !== null &&
    input.previousOccupiedHeight !== input.nextOccupiedHeight
  );
}

export function shouldDismissMobileKeyboardOnSubmit(input: {
  readonly isMobileViewport: boolean;
  readonly submitBlocked: boolean;
  readonly hasSubmitAction: boolean;
}): boolean {
  return input.isMobileViewport && !input.submitBlocked && input.hasSubmitAction;
}

export function shouldDockPhoneDraftComposer(input: {
  readonly isDraftHeroState: boolean;
  readonly isPhonePortrait: boolean;
  readonly isComposerFocused: boolean;
}): boolean {
  return !input.isDraftHeroState || (input.isPhonePortrait && input.isComposerFocused);
}

/** Once typing starts, keep the composer still while focus moves to Send or its other controls. */
export function resolvePhoneComposerFocus(input: {
  readonly withinComposer: boolean;
  readonly editable: boolean;
  readonly previouslyFocused: boolean;
}): boolean {
  return input.withinComposer && (input.editable || input.previouslyFocused);
}
