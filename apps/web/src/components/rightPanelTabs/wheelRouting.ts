export function resolveHorizontalTabWheelDelta(input: {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly viewportWidth: number;
}): number {
  const rawDelta = Math.abs(input.deltaX) >= Math.abs(input.deltaY) ? input.deltaX : input.deltaY;
  if (rawDelta === 0) return 0;
  if (input.deltaMode === 1) return rawDelta * 16;
  if (input.deltaMode === 2) return rawDelta * Math.max(1, input.viewportWidth);
  return rawDelta;
}

export interface HorizontalTabViewport {
  readonly clientWidth: number;
  readonly scrollWidth: number;
  scrollLeft: number;
}

export interface HorizontalTabWheelEvent {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
}

export interface HorizontalTabViewportBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface CapturedHorizontalTabWheelEvent extends HorizontalTabWheelEvent {
  composedPath: () => readonly unknown[];
  readonly clientX: number;
  readonly clientY: number;
}

/** True when the gesture's pointer sits inside the strip's own box. */
export function isPointerOverTabStrip(
  box: HorizontalTabViewportBox,
  pointer: { readonly clientX: number; readonly clientY: number },
): boolean {
  return (
    pointer.clientX >= box.left &&
    pointer.clientX <= box.right &&
    pointer.clientY >= box.top &&
    pointer.clientY <= box.bottom
  );
}

/** Routes a wheel gesture to the strip regardless of which nested control is hovered. */
export function routeHorizontalTabWheel(
  viewport: HorizontalTabViewport,
  event: HorizontalTabWheelEvent,
): boolean {
  if (viewport.scrollWidth <= viewport.clientWidth) return false;

  const delta = resolveHorizontalTabWheelDelta({
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    viewportWidth: viewport.clientWidth,
  });
  if (delta === 0) return false;

  const previousScrollLeft = viewport.scrollLeft;
  const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
  const nextScrollLeft = Math.max(0, Math.min(maxScrollLeft, previousScrollLeft + delta));
  if (nextScrollLeft === previousScrollLeft) return false;

  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  viewport.scrollLeft = nextScrollLeft;
  return true;
}

/**
 * Claims a window-captured gesture only when it is aimed at this strip.
 *
 * Window capture runs before document-level popovers and scroll locks, which
 * otherwise get the first chance to cancel a wheel event aimed at a tab child.
 *
 * Ownership is geometric as well as path-based. The composed path is the only
 * part of this router that varies with which nested control the pointer sits
 * over, so a retargeted event — a tooltip, an overlay, an SVG glyph inside the
 * close button — used to drop the gesture and stall the strip mid-scroll. The
 * pointer's position over the strip's box cannot vary that way, so either
 * signal is enough to claim the gesture.
 */
export function routeCapturedHorizontalTabWheel(
  viewport: HorizontalTabViewport,
  event: CapturedHorizontalTabWheelEvent,
  /** Read lazily: the path check covers the common case without a layout read. */
  readBox?: (() => HorizontalTabViewportBox | null) | null,
): boolean {
  if (!event.composedPath().includes(viewport)) {
    const box = readBox?.() ?? null;
    if (box === null || !isPointerOverTabStrip(box, event)) return false;
  }
  return routeHorizontalTabWheel(viewport, event);
}
