"use client";

import { type RefObject, useCallback, useEffect, useState } from "react";

export interface UseRemoteControlFullScreenOptions {
  readonly open: boolean;
  readonly showSurface: boolean;
  readonly surfaceElementRef: RefObject<HTMLDivElement | null>;
}

/**
 * Mirrors browser fullscreen state onto the remote surface element and provides
 * a CSS pseudo-fullscreen fallback for iPhone Safari, where native fullscreen is
 * restricted to `<video>` elements.
 */
export function useRemoteControlFullScreen(options: UseRemoteControlFullScreenOptions) {
  const { open, showSurface, surfaceElementRef } = options;
  const [isFullScreen, setIsFullScreen] = useState(false);
  /**
   * iPhone Safari implements the Fullscreen API for <video> only — an
   * arbitrary element cannot go fullscreen at all, so the button did nothing
   * on the one device most likely to want it. This fills the viewport with CSS
   * instead, which is what the user was asking for either way.
   */
  const [pseudoFullScreen, setPseudoFullScreen] = useState(false);

  // The exit control lives on the remote surface. If that surface disappears
  // while Safari is using our CSS fullscreen fallback, restore the normal
  // dialog chrome so the terminal/error state always retains a Close button.
  useEffect(() => {
    if (pseudoFullScreen && !showSurface) setPseudoFullScreen(false);
  }, [pseudoFullScreen, showSurface]);

  /**
   * Full screen is driven by the browser, not by us: the user can leave with
   * Escape or the system chrome without touching our button, so the flag is
   * only ever a mirror of the fullscreen element. WebKit engines that predate
   * the unprefixed API fire the prefixed event and expose the prefixed
   * element, so both spellings are mirrored.
   */
  useEffect(() => {
    const sync = () => {
      const fullscreenElement =
        document.fullscreenElement ??
        (document as { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
        null;
      setIsFullScreen(
        fullscreenElement !== null && fullscreenElement === surfaceElementRef.current,
      );
    };
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, [surfaceElementRef]);

  const toggleFullScreen = useCallback(() => {
    // The CSS fallback owns the toggle once it is on: there is no browser
    // fullscreen state to exit, so asking the document would leave it stuck.
    if (pseudoFullScreen) {
      setPseudoFullScreen(false);
      return;
    }
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => void;
    };
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      if (doc.exitFullscreen) {
        void Promise.resolve(doc.exitFullscreen()).catch(() => undefined);
      } else {
        doc.webkitExitFullscreen?.();
      }
      return;
    }
    const surface = surfaceElementRef.current as
      | (HTMLDivElement & { webkitRequestFullscreen?: () => void })
      | null;
    if (!surface) return;
    // Fallback ladder: standard element fullscreen → prefixed WebKit element
    // fullscreen → our CSS app overlay. iPhone Safari's video-only fullscreen
    // is intentionally skipped because it replaces the interactive viewer with
    // Safari's media player and drops the remote-control affordances.
    const reportUnavailable = () => {
      // iPhone Safari only offers native fullscreen for <video>, which ejects
      // the stream into Safari's player UI and loses our remote-control chrome.
      // The useful fullscreen on mobile is therefore the app-level overlay:
      // keep the live surface interactive and consume the entire dynamic
      // webpage viewport underneath Safari's unavoidable browser chrome.
      setPseudoFullScreen(true);
    };
    if (surface.requestFullscreen) {
      void Promise.resolve(surface.requestFullscreen({ navigationUI: "hide" })).catch(
        reportUnavailable,
      );
      return;
    }
    if (surface.webkitRequestFullscreen) {
      try {
        surface.webkitRequestFullscreen();
        return;
      } catch {
        // Fall through to the app-level overlay.
      }
    }
    reportUnavailable();
  }, [pseudoFullScreen, surfaceElementRef]);

  // Leaving the dialog while still full screen would strand the browser there.
  useEffect(() => {
    if (open) return;
    if (document.fullscreenElement === surfaceElementRef.current && document.fullscreenElement) {
      void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
    }
  }, [open, surfaceElementRef]);

  return {
    isFullScreen,
    pseudoFullScreen,
    setPseudoFullScreen,
    toggleFullScreen,
  };
}
