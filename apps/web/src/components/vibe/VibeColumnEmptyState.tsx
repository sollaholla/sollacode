import type { ReactNode } from "react";

/** What a board lane shows in place of cards. */
export function ColumnEmptyState({
  icon,
  title,
  description,
  action,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-border/70 px-4 py-8 text-center">
      <div className="mb-2 flex size-8 items-center justify-center rounded-full bg-muted/70 text-muted-foreground/80">
        {icon}
      </div>
      <div className="max-w-full wrap-anywhere text-xs font-medium text-foreground/85">{title}</div>
      <p className="mt-1 max-w-[15rem] text-caption leading-relaxed text-muted-foreground">
        {description}
      </p>
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}
