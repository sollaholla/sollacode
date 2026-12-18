import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import type { ComposerPromptEditorHandle } from "../../ComposerPromptEditor";
import { isInsideComposerFloatingLayer } from "./composerTypes";

export interface UseComposerMobileFocusParams {
  readonly isMobileViewport: boolean;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly composerSurfaceRef: RefObject<HTMLDivElement | null>;
  readonly expandMobileComposerRef: RefObject<() => void>;
  readonly setIsComposerFocused: Dispatch<SetStateAction<boolean>>;
  readonly onClearSwipeDismiss: () => void;
}

export interface ComposerMobileFocusController {
  readonly composerBlurFrameRef: RefObject<number | null>;
  readonly expandMobileComposer: () => void;
  readonly scheduleComposerCollapseCheck: () => void;
  readonly cancelPendingBlurFrame: () => void;
}

/**
 * Coordinates animation-frame expansion focus and blur-reconciliation for the
 * collapsible mobile composer surface.
 */
export function useComposerMobileFocus(
  params: UseComposerMobileFocusParams,
): ComposerMobileFocusController {
  const {
    isMobileViewport,
    composerEditorRef,
    composerSurfaceRef,
    expandMobileComposerRef,
    setIsComposerFocused,
    onClearSwipeDismiss,
  } = params;

  const composerBlurFrameRef = useRef<number | null>(null);
  const mobileComposerExpandFrameRef = useRef<number | null>(null);
  const mobileComposerExpandReleaseFrameRef = useRef<number | null>(null);
  const mobileComposerExpandInFlightRef = useRef(false);

  const cancelPendingBlurFrame = useCallback(() => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
  }, []);

  const expandMobileComposer = useCallback(() => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileComposerExpandFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
    }
    if (mobileComposerExpandReleaseFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
    }
    mobileComposerExpandInFlightRef.current = true;
    onClearSwipeDismiss();
    setIsComposerFocused(true);
    mobileComposerExpandFrameRef.current = window.requestAnimationFrame(() => {
      mobileComposerExpandFrameRef.current = null;
      composerEditorRef.current?.focusAtEnd();
      mobileComposerExpandReleaseFrameRef.current = window.requestAnimationFrame(() => {
        mobileComposerExpandReleaseFrameRef.current = null;
        mobileComposerExpandInFlightRef.current = false;
      });
    });
  }, [composerEditorRef, onClearSwipeDismiss, setIsComposerFocused]);

  useLayoutEffect(() => {
    expandMobileComposerRef.current = expandMobileComposer;
  }, [expandMobileComposer, expandMobileComposerRef]);

  const scheduleComposerCollapseCheck = useCallback(() => {
    if (!isMobileViewport) {
      return;
    }
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
    }
    const reconcileFocus = () => {
      composerBlurFrameRef.current = null;
      if (mobileComposerExpandInFlightRef.current) {
        // Expansion protects its own scheduled focus, but must not discard a
        // real blur that arrives before the release frame finishes.
        composerBlurFrameRef.current = window.requestAnimationFrame(reconcileFocus);
        return;
      }
      const composerSurface = composerSurfaceRef.current;
      const activeElement = document.activeElement;
      if (activeElement instanceof Element && isInsideComposerFloatingLayer(activeElement)) {
        return;
      }
      if (
        composerSurface &&
        activeElement instanceof Node &&
        composerSurface.contains(activeElement)
      ) {
        return;
      }
      setIsComposerFocused(false);
    };
    composerBlurFrameRef.current = window.requestAnimationFrame(reconcileFocus);
  }, [composerSurfaceRef, isMobileViewport, setIsComposerFocused]);

  useEffect(() => {
    return () => {
      if (composerBlurFrameRef.current !== null) {
        window.cancelAnimationFrame(composerBlurFrameRef.current);
      }
      if (mobileComposerExpandFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
      }
      if (mobileComposerExpandReleaseFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
      }
    };
  }, []);

  return {
    composerBlurFrameRef,
    expandMobileComposer,
    scheduleComposerCollapseCheck,
    cancelPendingBlurFrame,
  };
}
