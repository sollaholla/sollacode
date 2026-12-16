import type { ComponentProps } from "react";

import { cn } from "~/lib/utils";
import { Button } from "./button";
import { GroupSeparator } from "./group";

/*
 * Header action labels (Terminal, project actions, Open, Git, Remote) show
 * only once the `header-actions` container reaches `5xl`. With every label
 * showing, the actions row needs roughly 600px plus the project crumb, so an
 * earlier breakpoint squeezed the thread title to its minimum. Below it the
 * controls stay icon-only and the title keeps the room. These three classes
 * move together: a label that shows on a still-square control gets clipped.
 */

/** A header control's text label: announced always, visible from `5xl`. */
export const HEADER_ACTION_LABEL =
  "sr-only @5xl/header-actions:not-sr-only @5xl/header-actions:ml-0.5";

/** The divider inside a labelled split header control, shown with the label. */
export const HEADER_ACTION_LABEL_SEPARATOR = "hidden @5xl/header-actions:block";

/** Square, like the panel toggle, until the control's label shows. */
export const TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL =
  "@max-5xl/header-actions:w-7 @max-5xl/header-actions:px-0 max-sm:w-8";

/** Compact project menus and the terminal own a single outline on the trigger. */
export const COMPACT_PROJECT_TRIGGER =
  "max-md:size-7 max-md:min-h-7 max-md:min-w-7 max-md:rounded-[8px] max-md:px-0 max-sm:size-7 max-sm:min-w-7 max-md:pointer-coarse:min-h-7 max-md:pointer-coarse:min-w-7";

/**
 * Shared 1px outlined surface for compact header controls (buttons, selects,
 * and split-action groups) so borders and hover/focus states stay uniform in
 * both light and dark themes.
 */
export const TOOLBAR_CONTROL_OUTLINE_SURFACE =
  "border-[var(--line-strong)] bg-transparent text-foreground shadow-none transition-[background-color,border-color,color] duration-150 before:hidden hover:border-foreground/60 [:hover,[data-pressed]]:bg-accent/50 data-pressed:border-foreground/60 data-pressed:bg-accent/50 aria-disabled:hover:border-[var(--line-strong)] aria-disabled:[:hover,[data-pressed]]:bg-transparent focus-visible:ring-gold-500/40 dark:bg-transparent dark:[:hover,[data-pressed]]:bg-accent/50 dark:aria-disabled:[:hover,[data-pressed]]:bg-transparent";

/** Compact header actions share the agent glyph's rounded, outlined surface. */
export function ToolbarControl({
  className,
  size = "xs",
  ...props
}: Omit<ComponentProps<typeof Button>, "variant">) {
  return (
    <Button
      {...props}
      variant="ghost"
      size={size}
      data-toolbar-control
      className={cn(
        "h-7 min-w-7 gap-1.5 rounded-[10px] px-2.5 text-xs disabled:opacity-60 max-md:h-8 max-md:min-w-8 max-sm:h-8 max-sm:min-w-8 max-md:pointer-coarse:min-h-8 max-md:pointer-coarse:min-w-8 sm:h-7 sm:text-xs [&_svg]:mx-0 [&_svg:not([class*='text-'])]:text-current [&_svg:not([class*='opacity-'])]:opacity-100",
        TOOLBAR_CONTROL_OUTLINE_SURFACE,
        size === "icon-xs" && "w-7 px-0 max-md:w-8 max-sm:w-8 sm:w-7",
        className,
      )}
    />
  );
}

/** Match split-action dividers to their shared outside border. */
export function ToolbarControlSeparator({
  className,
  ...props
}: ComponentProps<typeof GroupSeparator>) {
  return (
    <GroupSeparator {...props} className={cn("bg-[var(--line-strong)] before:hidden", className)} />
  );
}
