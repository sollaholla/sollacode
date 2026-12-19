import { type ReactNode, useEffect } from "react";

import { cn } from "../../lib/utils";
import { useFirstRunActiveStore } from "./welcomeTourStore";

/**
 * First-run takes the whole window: one thing to look at and no way to wander off
 * into an empty app. Dialogs such as provider sign-in (z-50) still open above it.
 */
export function FirstRunSurface({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const setActive = useFirstRunActiveStore((state) => state.setActive);
  useEffect(() => {
    setActive(true);
    return () => setActive(false);
  }, [setActive]);
  return (
    <div
      className={cn(
        "fixed inset-0 z-45 flex flex-col overflow-x-hidden overflow-y-auto overscroll-contain bg-background text-foreground",
        className,
      )}
      data-testid="first-run-surface"
    >
      <div
        aria-hidden
        className="pointer-events-none fixed inset-x-0 top-0 h-72 bg-[radial-gradient(ellipse_at_top,color-mix(in_oklab,var(--color-gold-500)_11%,transparent),transparent_65%)] dark:bg-[radial-gradient(ellipse_at_top,color-mix(in_oklab,var(--color-gold-500)_9%,transparent),transparent_65%)]"
      />
      <div className="drag-region relative z-10 flex h-13 shrink-0 items-center justify-center gap-2 border-b border-border/45 bg-background/75 px-4 pt-[env(safe-area-inset-top)] backdrop-blur-md box-content">
        <img alt="" aria-hidden className="size-5 object-contain" src="/solla-code-mark-96.png" />
        <span className="text-sm font-semibold tracking-tight text-foreground">Solla Code</span>
      </div>
      <div className="relative z-10 flex min-h-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
