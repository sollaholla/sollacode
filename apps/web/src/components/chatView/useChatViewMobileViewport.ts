import { useEffect, useLayoutEffect, useState } from "react";

import {
  composerViewportBottomInset,
  resolvePhoneComposerFocus,
  resolvePhoneKeyboardInset,
  resolveVisualViewportTopInRectSpace,
} from "../chat/mobileComposerViewport";
import { TYPE_TO_FOCUS_EDITABLE_SELECTOR } from "../chat/typeToFocus";

export interface UseChatViewMobileViewportOptions {
  readonly isPhonePortraitViewport: boolean;
}

/**
 * Measures the floating composer overlay and tracks phone portrait focus and
 * iOS visualViewport keyboard insets so the timeline clears the composer and
 * on-screen keyboard cleanly.
 */
export function useChatViewMobileViewport(options: UseChatViewMobileViewportOptions) {
  const { isPhonePortraitViewport } = options;

  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(0);
  const [phoneComposerFocused, setPhoneComposerFocused] = useState(false);
  const [phoneVisualViewportBottomInset, setPhoneVisualViewportBottomInset] = useState(0);
  const floatingFooterBottomInset = composerViewportBottomInset({
    composerHeight: composerOverlayHeight,
    keyboardInset: phoneVisualViewportBottomInset,
  });

  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = () => {
      const nextHeight = Math.ceil(composerOverlayElement.getBoundingClientRect().height);
      if (nextHeight <= 0) return;
      setComposerOverlayHeight((currentHeight) =>
        currentHeight === nextHeight ? currentHeight : nextHeight,
      );
    };

    updateHeight();
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(updateHeight);
    observer.observe(composerOverlayElement);
    return () => observer.disconnect();
  }, [composerOverlayElement]);

  useEffect(() => {
    if (!isPhonePortraitViewport || !composerOverlayElement) {
      setPhoneComposerFocused(false);
      return;
    }

    let blurFrame: number | null = null;
    const syncFocus = () => {
      const activeElement = document.activeElement;
      setPhoneComposerFocused((previouslyFocused) =>
        resolvePhoneComposerFocus({
          withinComposer:
            activeElement instanceof Element && composerOverlayElement.contains(activeElement),
          editable:
            activeElement instanceof Element &&
            activeElement.matches(TYPE_TO_FOCUS_EDITABLE_SELECTOR),
          previouslyFocused,
        }),
      );
    };
    const onFocusIn = () => {
      if (blurFrame !== null) window.cancelAnimationFrame(blurFrame);
      syncFocus();
    };
    const onFocusOut = () => {
      if (blurFrame !== null) window.cancelAnimationFrame(blurFrame);
      blurFrame = window.requestAnimationFrame(() => {
        blurFrame = null;
        syncFocus();
      });
    };

    composerOverlayElement.addEventListener("focusin", onFocusIn);
    composerOverlayElement.addEventListener("focusout", onFocusOut);
    syncFocus();
    return () => {
      if (blurFrame !== null) window.cancelAnimationFrame(blurFrame);
      composerOverlayElement.removeEventListener("focusin", onFocusIn);
      composerOverlayElement.removeEventListener("focusout", onFocusOut);
    };
  }, [composerOverlayElement, isPhonePortraitViewport]);

  useLayoutEffect(() => {
    if (!isPhonePortraitViewport || !composerOverlayElement) {
      setPhoneVisualViewportBottomInset(0);
      return;
    }

    const visualViewport = window.visualViewport;
    let pendingFrame: number | null = null;
    let lastResetOffsetTop = 0;
    const applyInset = () => {
      pendingFrame = null;
      const paneBottom =
        composerOverlayElement.parentElement?.getBoundingClientRect().bottom ?? window.innerHeight;
      setPhoneVisualViewportBottomInset((currentInset) =>
        visualViewport
          ? resolvePhoneKeyboardInset({
              paneBottom,
              visualViewportHeight: visualViewport.height,
              visualViewportOffsetTop: resolveVisualViewportTopInRectSpace({
                visualViewportOffsetTop: visualViewport.offsetTop,
                documentTop: document.documentElement.getBoundingClientRect().top,
                scrollY: window.scrollY,
              }),
              composerFocused: phoneComposerFocused,
              currentInset,
            })
          : 0,
      );
    };
    const scheduleInsetUpdate = () => {
      // Typing in a focused contentEditable on iOS Safari transiently pans
      // visualViewport.offsetTop even though the app shell is fixed-height
      // (100dvh overflow-hidden) and the composer is already lifted above the
      // keyboard. Resetting scrollY=0 before reading the inset on the next
      // animation frame stops the marginBottom <-> visualViewport tug-of-war.
      if (visualViewport) {
        if (visualViewport.offsetTop <= 0.5) {
          lastResetOffsetTop = 0;
        } else if (
          phoneComposerFocused &&
          !composerOverlayElement.querySelector('[data-chat-composer-pending-surface="true"]') &&
          visualViewport.scale <= 1.01 &&
          visualViewport.offsetTop !== lastResetOffsetTop &&
          document.documentElement.scrollHeight <= window.innerHeight + 1
        ) {
          lastResetOffsetTop = visualViewport.offsetTop;
          window.scrollTo(0, 0);
        }
      }
      if (pendingFrame !== null) return;
      pendingFrame = window.requestAnimationFrame(applyInset);
    };

    applyInset();
    visualViewport?.addEventListener("resize", scheduleInsetUpdate);
    visualViewport?.addEventListener("scroll", scheduleInsetUpdate);
    window.addEventListener("resize", scheduleInsetUpdate);
    return () => {
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      visualViewport?.removeEventListener("resize", scheduleInsetUpdate);
      visualViewport?.removeEventListener("scroll", scheduleInsetUpdate);
      window.removeEventListener("resize", scheduleInsetUpdate);
    };
  }, [composerOverlayElement, isPhonePortraitViewport, phoneComposerFocused]);

  return {
    composerOverlayElement,
    setComposerOverlayElement,
    composerOverlayHeight,
    setComposerOverlayHeight,
    phoneComposerFocused,
    setPhoneComposerFocused,
    phoneVisualViewportBottomInset,
    setPhoneVisualViewportBottomInset,
    floatingFooterBottomInset,
  };
}
