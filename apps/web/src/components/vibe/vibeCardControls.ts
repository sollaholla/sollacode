import { cn } from "../../lib/utils";

/**
 * Shared compact typography and sizing tokens for Vibe board card pills,
 * metadata badges, model chips, workflow chat links, and action controls.
 *
 * Explicit `sm:` overrides replace `Button`'s own `size="xs"` text size and
 * height at that breakpoint so sibling `<Button>`, `<Link>`,
 * `<MenuTrigger>`, and passive metadata spans align cleanly on every viewport.
 */

/** Shared sizing, typography, and icon rhythm for interactive 24px card controls. */
export const VIBE_CARD_INTERACTIVE_CONTROL_CLASS =
  "h-6 sm:h-6 gap-1 rounded-md px-2 text-caption leading-none font-medium sm:text-caption sm:leading-none whitespace-nowrap [&_svg]:mx-0";

/** Full base chrome for non-`<Button>` interactive card links and menu triggers. */
export const VIBE_CARD_LINK_CONTROL_CLASS = cn(
  "relative inline-flex max-w-full shrink-0 items-center border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9",
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
);

/** Passive sans-serif metadata pill aligned to the 24px card footer control grid. */
export const VIBE_CARD_META_PILL_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-muted/65 px-1.5 text-caption leading-none font-normal tabular-nums text-muted-foreground";

/**
 * Passive monospace metadata pill (branch name, compact grade) optically scaled
 * to match neighboring 11px sans-serif controls while sharing the 24px row height.
 */
export const VIBE_CARD_MONO_META_PILL_CLASS =
  "inline-flex h-6 items-center gap-1 rounded-md bg-muted/55 px-1.5 font-mono text-[10.5px] leading-none font-normal text-muted-foreground";

/** Compact 20px status, schedule, grade, and release pills in the card header. */
export const VIBE_CARD_STATUS_BADGE_CLASS =
  "inline-flex h-5 items-center gap-1 rounded-full px-2 text-micro leading-none font-medium";

/** Compact 18px tag, priority, and type pills in the card tag row. */
export const VIBE_CARD_TAG_PILL_CLASS =
  "inline-flex h-4.5 max-w-full items-center rounded-full border px-1.5 text-micro leading-none";

/** Shared sizing and typography for controls in the Vibe item detail action strip and the board's top strips. */
export const VIBE_DETAIL_ACTION_CONTROL_CLASS =
  "h-7 sm:h-6 gap-1.5 rounded-md px-2.5 text-xs leading-none font-medium sm:text-xs sm:leading-none [&_svg]:mx-0";
