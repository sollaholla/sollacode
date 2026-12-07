import { Undo2Icon } from "lucide-react";
import { type ComponentPropsWithoutRef, type ReactNode, useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { settingsRowAnchor } from "./settingsSearchIndex";

/** Re-render every `intervalMs` while enabled; return a stable timestamp snapshot for render-time relative labels. */
export function useRelativeTimeTick(intervalMs = 1_000, enabled = true) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [enabled, intervalMs]);
  return nowMs;
}

export function SettingsSection({
  title,
  icon,
  headerAction,
  children,
  className,
  ...sectionProps
}: ComponentPropsWithoutRef<"section"> & {
  title: string;
  icon?: ReactNode;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section {...sectionProps} className={cn("space-y-2.5", className)}>
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-1">
        <h2 className="flex shrink-0 items-center gap-2 text-[15px] font-semibold tracking-[-0.02em] text-foreground [&>svg]:size-4 [&>svg]:text-gold-600 dark:[&>svg]:text-gold-400">
          {icon}
          {title}
        </h2>
        {headerAction ? (
          <div className="flex min-h-7 flex-wrap items-center justify-end gap-y-1">
            {headerAction}
          </div>
        ) : null}
      </div>
      <div className="settings-section-body relative overflow-visible text-foreground">
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  title,
  description,
  status,
  resetAction,
  control,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  title: ReactNode;
  description: ReactNode;
  status?: ReactNode;
  resetAction?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div
      // Search deep-links land on this id; rows with JSX titles pass one explicitly.
      id={typeof title === "string" ? settingsRowAnchor(title) : undefined}
      {...rowProps}
      className={cn("settings-row px-3.5 sm:px-4", children ? "pt-3 pb-2" : "py-3", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 sm:grid sm:grid-cols-[minmax(0,1fr)_minmax(10rem,auto)] sm:items-center sm:gap-6">
        <div className="min-w-[min(12rem,100%)] flex-1 space-y-0.5">
          <div className="flex min-h-6 items-center gap-1.5">
            <h3 className="text-[13.5px] font-medium leading-snug tracking-[-0.005em] text-foreground">
              {title}
            </h3>
            {resetAction ? (
              <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center">
                {resetAction}
              </span>
            ) : null}
          </div>
          <p className="max-w-xl text-[12.5px] leading-[1.45] text-muted-foreground">
            {description}
          </p>
          {status ? <div className="pt-1 text-xs text-muted-foreground">{status}</div> : null}
        </div>
        {control ? (
          <div className="flex shrink-0 items-center gap-2 max-sm:has-[[data-slot=select-trigger]]:w-full sm:w-auto sm:justify-end">
            {control}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function SettingResetButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Reset ${label} to default`}
            className="size-6 max-md:size-11 max-md:-m-2.5 pointer-coarse:size-11 pointer-coarse:-m-2.5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">Reset to default</TooltipPopup>
    </Tooltip>
  );
}

export function SettingsPageContainer({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className="settings-page-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto px-4 pt-5 pb-8 sm:px-7 sm:pt-6 sm:pb-10">
      <div className={cn("mx-auto flex w-full max-w-4xl flex-col gap-7", className)}>
        {children}
      </div>
    </div>
  );
}
