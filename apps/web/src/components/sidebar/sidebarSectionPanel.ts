/**
 * How a sidebar section's body opens and closes: the height eases while the
 * rows fade, so a section never snaps shut. It clips only vertically, which
 * keeps a row's focus ring whole at the sides.
 */
export const SIDEBAR_SECTION_PANEL_CLASS_NAME =
  "overflow-x-visible overflow-y-clip transition-[height,opacity] ease-out data-ending-style:opacity-0 data-starting-style:opacity-0";
