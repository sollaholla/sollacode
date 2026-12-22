import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { useLatestRef } from "~/hooks/useLatestRef";

/** How long a finger rests before a press counts as a long press. */
export const TOUCH_LONG_PRESS_MS = 500;
/** Moving further than this is a swipe (scrolling a strip), not a press. */
const TOUCH_LONG_PRESS_SLOP_PX = 10;

interface PendingPress {
  readonly pointerId: number;
  readonly start: { readonly x: number; readonly y: number };
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Turns a finger held still on an element into its right-click: iOS never
 * fires `contextmenu` on a long press, and Android does, so both paths end
 * here and the menu opens once. Mouse and pen are left to their own
 * right-click. The click that ends a long press is swallowed, so the menu is
 * not followed by an activation underneath it.
 */
export function useTouchLongPress(onLongPress: (point: { x: number; y: number }) => void) {
  const pendingRef = useRef<PendingPress | null>(null);
  const firedRef = useRef(false);
  const onLongPressRef = useLatestRef(onLongPress);

  const cancel = () => {
    const pending = pendingRef.current;
    if (pending === null) return;
    clearTimeout(pending.timer);
    pendingRef.current = null;
  };
  useEffect(() => cancel, []);

  return {
    onPointerDown: (event: PointerEvent) => {
      cancel();
      firedRef.current = false;
      if (event.pointerType !== "touch") return;
      const start = { x: event.clientX, y: event.clientY };
      pendingRef.current = {
        pointerId: event.pointerId,
        start,
        timer: setTimeout(() => {
          pendingRef.current = null;
          firedRef.current = true;
          onLongPressRef.current(start);
        }, TOUCH_LONG_PRESS_MS),
      };
    },
    onPointerMove: (event: PointerEvent) => {
      const pending = pendingRef.current;
      if (pending === null || pending.pointerId !== event.pointerId) return;
      const moved = Math.hypot(event.clientX - pending.start.x, event.clientY - pending.start.y);
      if (moved > TOUCH_LONG_PRESS_SLOP_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    /**
     * For the element's `contextmenu`: true when a long press already opened
     * the menu, so this event should only be cancelled. Otherwise a pending
     * press is dropped and the caller opens the menu itself.
     */
    claimContextMenu: (): boolean => {
      const alreadyOpened = firedRef.current;
      if (pendingRef.current !== null) {
        cancel();
        firedRef.current = true;
      }
      return alreadyOpened;
    },
    /**
     * Optional, for elements that a keyboard also activates. A menu's backdrop can
     * take the click that ends a long press, which would leave the next Enter swallowed.
     */
    onKeyDownCapture: () => {
      firedRef.current = false;
    },
    onClickCapture: (event: MouseEvent) => {
      if (!firedRef.current) return;
      firedRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
