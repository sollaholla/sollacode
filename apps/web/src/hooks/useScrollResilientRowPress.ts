import { useCallback, useEffect, useRef } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";

/** Pointer travel above this counts as a drag/scroll/swipe, not a click/tap. */
const ROW_PRESS_MAX_TRAVEL_PX = 10;
/** Window after a fallback activation in which a late synthetic click is ignored. */
const DUPLICATE_CLICK_SUPPRESSION_MS = 300;

export interface RowPressActivationEvent {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly detail: number;
  preventDefault: () => void;
  stopPropagation: () => void;
}

interface PendingRowPress {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly targetWindow: Window;
  readonly cleanupListeners: () => void;
}

function isNestedInteractiveTarget(
  target: EventTarget | null,
  currentTarget: EventTarget,
): boolean {
  if (!(target instanceof Element)) return false;
  const interactive = target.closest(
    "button, a, input, textarea, select, [role='button'], [data-no-row-activate]",
  );
  return interactive !== null && interactive !== currentTarget;
}

/**
 * Ensures clicking or tapping a row inside an inertially scrolling sidebar works
 * on the first try.
 *
 * When a list glides under a stationary cursor between `pointerdown` and
 * `pointerup`, the row scrolls out from underneath the pointer; the browser
 * shows `:active` press feedback on the original row, then dispatches `click` on
 * the list ancestor instead of the row itself (or on iOS Safari, stops momentum
 * without firing `click` at all).
 *
 * We observe `pointerup` on `window` for a stationary primary press (`<= 10px`
 * pointer travel). If the browser's own `click` arrives synchronously, nothing
 * extra runs; if `click` was swallowed by inertial scrolling, the next macrotask
 * activates the row once and suppresses any late duplicate click.
 */
export function useScrollResilientRowPress(options: {
  readonly disabled?: boolean;
  readonly shouldSuppressFallback?: () => boolean;
  readonly onFallbackActivate: (event: RowPressActivationEvent) => void;
}) {
  const disabledRef = useRef(options.disabled ?? false);
  disabledRef.current = options.disabled ?? false;
  const shouldSuppressFallbackRef = useRef(options.shouldSuppressFallback);
  shouldSuppressFallbackRef.current = options.shouldSuppressFallback;
  const onFallbackActivateRef = useRef(options.onFallbackActivate);
  onFallbackActivateRef.current = options.onFallbackActivate;

  const pendingRef = useRef<PendingRowPress | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const lastFallbackAtRef = useRef<number | null>(null);

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      globalThis.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const clearPendingPress = useCallback(() => {
    const pending = pendingRef.current;
    if (pending === null) return;
    pendingRef.current = null;
    pending.cleanupListeners();
  }, []);

  const cancel = useCallback(() => {
    clearPendingPress();
    clearFallbackTimer();
  }, [clearFallbackTimer, clearPendingPress]);

  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      cancel();
      if (disabledRef.current) return;
      if (!event.isPrimary || event.button !== 0) return;
      if (isNestedInteractiveTarget(event.target, event.currentTarget)) return;

      const targetWindow =
        event.currentTarget instanceof Element
          ? (event.currentTarget.ownerDocument.defaultView ?? window)
          : window;

      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startY = event.clientY;
      const metaKey = event.metaKey;
      const ctrlKey = event.ctrlKey;
      const shiftKey = event.shiftKey;
      const altKey = event.altKey;

      const onWindowPointerMove = (moveEvent: PointerEvent) => {
        const current = pendingRef.current;
        if (current === null || moveEvent.pointerId !== current.pointerId) return;
        const moved = Math.hypot(
          moveEvent.clientX - current.startX,
          moveEvent.clientY - current.startY,
        );
        if (moved > ROW_PRESS_MAX_TRAVEL_PX) {
          clearPendingPress();
        }
      };

      const onWindowPointerCancel = (cancelEvent: PointerEvent) => {
        const current = pendingRef.current;
        if (current === null || cancelEvent.pointerId !== current.pointerId) return;
        clearPendingPress();
      };

      const onWindowPointerUp = (upEvent: PointerEvent) => {
        const current = pendingRef.current;
        if (current === null || upEvent.pointerId !== current.pointerId) return;
        const moved = Math.hypot(
          upEvent.clientX - current.startX,
          upEvent.clientY - current.startY,
        );
        clearPendingPress();
        if (moved > ROW_PRESS_MAX_TRAVEL_PX || disabledRef.current) return;
        clearFallbackTimer();
        // Wait one macrotask so a normal synchronous browser `click` wins first.
        fallbackTimerRef.current = globalThis.setTimeout(() => {
          fallbackTimerRef.current = null;
          if (disabledRef.current) return;
          if (shouldSuppressFallbackRef.current?.() === true) return;
          lastFallbackAtRef.current = Date.now();
          onFallbackActivateRef.current({
            metaKey: upEvent.metaKey || current.metaKey,
            ctrlKey: upEvent.ctrlKey || current.ctrlKey,
            shiftKey: upEvent.shiftKey || current.shiftKey,
            altKey: upEvent.altKey || current.altKey,
            detail: 1,
            preventDefault() {},
            stopPropagation() {},
          });
        }, 0);
      };

      targetWindow.addEventListener("pointermove", onWindowPointerMove, {
        capture: true,
        passive: true,
      });
      targetWindow.addEventListener("pointerup", onWindowPointerUp, {
        capture: true,
        passive: true,
      });
      targetWindow.addEventListener("pointercancel", onWindowPointerCancel, {
        capture: true,
        passive: true,
      });

      pendingRef.current = {
        pointerId,
        startX,
        startY,
        metaKey,
        ctrlKey,
        shiftKey,
        altKey,
        targetWindow,
        cleanupListeners: () => {
          targetWindow.removeEventListener("pointermove", onWindowPointerMove, true);
          targetWindow.removeEventListener("pointerup", onWindowPointerUp, true);
          targetWindow.removeEventListener("pointercancel", onWindowPointerCancel, true);
        },
      };
    },
    [cancel, clearFallbackTimer, clearPendingPress],
  );

  /**
   * Call at the start of the row's native `onClick`. Cancels any queued fallback
   * and returns `true` if a fallback already handled this press moments ago.
   */
  const consumeNativeClick = useCallback(
    (event?: ReactMouseEvent): boolean => {
      clearFallbackTimer();
      const lastFallbackAt = lastFallbackAtRef.current;
      if (
        lastFallbackAt !== null &&
        Date.now() - lastFallbackAt <= DUPLICATE_CLICK_SUPPRESSION_MS
      ) {
        lastFallbackAtRef.current = null;
        event?.preventDefault();
        event?.stopPropagation();
        return true;
      }
      lastFallbackAtRef.current = null;
      return false;
    },
    [clearFallbackTimer],
  );

  return {
    onPointerDown,
    consumeNativeClick,
    cancel,
  };
}
