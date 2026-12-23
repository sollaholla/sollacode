import { useEffect, useState, type CSSProperties } from "react";

/** Minimum delta between layout and visual viewport height to treat a software keyboard as open. */
export const KEYBOARD_OPEN_THRESHOLD_PX = 80;

export interface VisualViewportSnapshot {
  readonly height: number;
  readonly offsetTop: number;
  readonly scale?: number;
  readonly innerHeight: number;
}

type VisualViewportOverlayStyle = CSSProperties & {
  readonly "--overlay-bottom-offset": string;
};

/**
 * Computes fixed-overlay geometry pinned to the visible viewport above a mobile
 * software keyboard. Returns `undefined` when no keyboard is open so desktop
 * and idle mobile layouts pay zero inline-style overhead.
 */
export function computeVisualViewportOverlayStyle(
  snapshot: VisualViewportSnapshot,
): VisualViewportOverlayStyle | undefined {
  if (
    !Number.isFinite(snapshot.height) ||
    !Number.isFinite(snapshot.offsetTop) ||
    snapshot.height <= 0 ||
    (snapshot.scale !== undefined && snapshot.scale > 1.05)
  ) {
    return undefined;
  }
  const offsetTop = Math.max(0, Math.round(snapshot.offsetTop));
  const height = Math.round(snapshot.height);
  const keyboardOpen = snapshot.innerHeight - height > KEYBOARD_OPEN_THRESHOLD_PX || offsetTop > 2;
  if (!keyboardOpen) return undefined;
  return {
    top: `${offsetTop}px`,
    height: `${height}px`,
    bottom: "auto",
    "--overlay-bottom-offset": `${Math.max(0, snapshot.innerHeight - offsetTop - height)}px`,
  };
}

/** Returns true on touch-primary devices where autoFocus would unexpectedly open the soft keyboard. */
export function isCoarsePointerDevice(): boolean {
  if (typeof window === "undefined") return false;
  if (window.matchMedia?.("(pointer: coarse)")?.matches === true) return true;
  return (
    window.matchMedia?.("(hover: none)")?.matches === true &&
    typeof navigator !== "undefined" &&
    navigator.maxTouchPoints > 0
  );
}

/**
 * Tracks `window.visualViewport` while a modal/sheet viewport is mounted so
 * fixed overlays lift cleanly above the iOS/Android virtual keyboard instead of
 * letting the keyboard cover footer action buttons.
 */
export function useVisualViewportOverlayStyle(): {
  readonly style: VisualViewportOverlayStyle | undefined;
  readonly keyboardOpen: boolean;
} {
  const [style, setStyle] = useState<VisualViewportOverlayStyle | undefined>(() => {
    if (typeof window === "undefined" || !window.visualViewport) return undefined;
    return computeVisualViewportOverlayStyle({
      height: window.visualViewport.height,
      offsetTop: window.visualViewport.offsetTop,
      scale: window.visualViewport.scale,
      innerHeight: window.innerHeight,
    });
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const viewport = window.visualViewport;
    if (!viewport) return;

    let rafId: number | null = null;
    const update = () => {
      rafId = null;
      const next = computeVisualViewportOverlayStyle({
        height: viewport.height,
        offsetTop: viewport.offsetTop,
        scale: viewport.scale,
        innerHeight: window.innerHeight,
      });
      setStyle((prev) => {
        if (prev === undefined && next === undefined) return prev;
        if (
          prev !== undefined &&
          next !== undefined &&
          prev.top === next.top &&
          prev.height === next.height &&
          prev["--overlay-bottom-offset"] === next["--overlay-bottom-offset"]
        ) {
          return prev;
        }
        return next;
      });
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(update);
    };

    update();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return { style, keyboardOpen: style !== undefined };
}
