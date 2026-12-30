import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";
import { VIBE_DETAIL_ACTION_CONTROL_CLASS } from "./vibeCardControls";

export type VibeBoardStripTone = "sky" | "rose" | "amber" | "emerald";

/** Color alone tells one strip's severity from another's. */
const STRIP_TONES: Record<
  VibeBoardStripTone,
  { readonly root: string; readonly icon: string; readonly detail: string; readonly action: string }
> = {
  sky: {
    root: "border-sky-500/35 bg-sky-500/10 text-sky-950 dark:text-sky-100",
    icon: "text-sky-600 dark:text-sky-400",
    detail: "text-sky-900/80 dark:text-sky-200/85",
    action: "border-sky-500/40",
  },
  rose: {
    root: "border-rose-500/35 bg-rose-500/10 text-rose-950 dark:text-rose-100",
    icon: "text-rose-600 dark:text-rose-400",
    detail: "text-rose-900/80 dark:text-rose-200/85",
    action: "border-rose-500/40",
  },
  amber: {
    root: "border-amber-500/35 bg-amber-500/10 text-amber-950 dark:text-amber-100",
    icon: "text-amber-600 dark:text-amber-400",
    detail: "text-amber-900/80 dark:text-amber-200/85",
    action: "border-amber-500/40",
  },
  emerald: {
    root: "border-emerald-500/35 bg-emerald-500/10 text-emerald-950 dark:text-emerald-100",
    icon: "text-emerald-600 dark:text-emerald-400",
    detail: "text-emerald-900/80 dark:text-emerald-200/85",
    action: "border-emerald-500/40",
  },
};

/** Classes for an outline `<Button size="xs">` in a strip's `actions`. Its icons are `size-3`. */
export function vibeBoardStripActionClass(tone: VibeBoardStripTone): string {
  return cn(VIBE_DETAIL_ACTION_CONTROL_CLASS, "bg-background/80", STRIP_TONES[tone].action);
}

/**
 * One of the full-width strips stacked at the top of the Vibe board: steering, a stuck
 * scheduler, a queue hold, items needing attention, and work ready to ship.
 *
 * The detail sits beside the title only when each of its sentences fits there on one line, and
 * below it otherwise. A detail that may be cut short stays beside the title down to 18rem.
 * The actions drop below the text rather than take more than half the strip from it.
 */
export function VibeBoardStrip({
  tone,
  icon,
  title,
  titleProps,
  detail,
  detailFullText,
  statusLabel,
  actions,
  children,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  readonly tone: VibeBoardStripTone;
  /** A `size-4` icon. */
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly titleProps?: ComponentProps<"div"> & { readonly "data-testid"?: string };
  readonly detail?: ReactNode;
  /** Set for a detail that may be cut short: clamps it and shows this text on hover. */
  readonly detailFullText?: string | undefined;
  /** Announces the title and detail as a status region with this name. */
  readonly statusLabel?: string;
  readonly actions?: ReactNode;
  /** Extra rows under the text, outside the status region. */
  readonly children?: ReactNode;
}) {
  const colors = STRIP_TONES[tone];
  return (
    <div
      {...props}
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs md:px-5",
        colors.root,
        className,
      )}
    >
      <div className="flex min-w-0 max-w-full flex-[1_1_max(14rem,50%)] flex-col gap-1.5">
        <div
          className="flex min-w-0 items-start gap-2"
          {...(statusLabel === undefined ? {} : { role: "status", "aria-label": statusLabel })}
        >
          <span className={cn("shrink-0", colors.icon)}>{icon}</span>
          <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-2 gap-y-0.5">
            <div
              data-slot="vibe-board-strip-title"
              {...titleProps}
              className={cn(
                "min-w-0 max-w-full font-semibold wrap-anywhere",
                titleProps?.className,
              )}
            >
              {title}
            </div>
            {detail ? (
              <div
                data-slot="vibe-board-strip-detail"
                title={detailFullText}
                className={cn(
                  "min-w-0 wrap-anywhere",
                  detailFullText === undefined
                    ? "flex-auto"
                    : "line-clamp-2 flex-[1_1_18rem] md:line-clamp-1",
                  colors.detail,
                )}
              >
                {detail}
              </div>
            ) : null}
          </div>
        </div>
        {children}
      </div>
      {actions}
    </div>
  );
}

/** Right-aligned buttons of a `VibeBoardStrip`. They keep that edge when they wrap. */
export function VibeBoardStripActions({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="vibe-board-strip-actions"
      {...props}
      className={cn(
        "ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5",
        className,
      )}
    />
  );
}
