export const MENU_MARGIN = 12;

/** Keep both edges inside the overlay, including split-screen windows narrower than the menu. */
export function androidMenuBounds(viewportWidth: number, anchorX: number, anchorWidth: number) {
  const margin = Math.min(MENU_MARGIN, viewportWidth / 2);
  const width = Math.min(250, viewportWidth - 2 * margin);
  const preferred =
    anchorX + anchorWidth / 2 <= viewportWidth / 2 ? anchorX : anchorX + anchorWidth - width;
  return { width, left: Math.max(margin, Math.min(preferred, viewportWidth - margin - width)) };
}
