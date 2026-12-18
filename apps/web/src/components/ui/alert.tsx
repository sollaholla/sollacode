import { cva, type VariantProps } from "class-variance-authority";
import { Children, isValidElement } from "react";
import type * as React from "react";

import { cn } from "~/lib/utils";

const alertVariants = cva("relative rounded-xl border px-3.5 py-3 text-card-foreground text-sm", {
  defaultVariants: {
    variant: "default",
  },
  variants: {
    variant: {
      default: "bg-transparent dark:bg-input/32 [&_svg]:text-muted-foreground",
      error:
        "border-destructive/32 bg-destructive/4 text-destructive-foreground [&_[data-slot=alert-description]]:text-destructive-foreground/80 [&_svg]:text-destructive",
      info: "border-info/32 bg-info/4 [&_svg]:text-info",
      success: "border-success/32 bg-success/4 [&_svg]:text-success-foreground",
      warning: "border-warning/32 bg-warning/4 [&_svg]:text-warning",
    },
  },
});

function alertChildSlot(child: React.ReactElement): string | undefined {
  const propsSlot = (child.props as Record<string, string | undefined>)["data-slot"];
  if (propsSlot) {
    return propsSlot;
  }

  const type = child.type as { displayName?: string; name?: string };
  switch (type.displayName ?? type.name) {
    case "AlertAction":
      return "alert-action";
    case "AlertTitle":
      return "alert-title";
    case "AlertDescription":
      return "alert-description";
    default:
      return undefined;
  }
}

function Alert({
  actionLayout = "header",
  className,
  variant,
  children,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof alertVariants> & {
    /**
     * Controls how actions lay out on a title+description alert: `"header"`
     * keeps compact actions on a single non-wrapping row beside the title,
     * while `"footer-on-narrow"` drops multi-button action bars below the
     * description under 28rem so the title stays readable.
     */
    readonly actionLayout?: "header" | "footer-on-narrow";
  }) {
  const icon: React.ReactNode[] = [];
  const title: React.ReactNode[] = [];
  const description: React.ReactNode[] = [];
  const action: React.ReactNode[] = [];

  Children.forEach(children, (child) => {
    if (!isValidElement(child)) {
      description.push(child);
      return;
    }
    const slot = alertChildSlot(child);
    if (slot === "alert-action") {
      action.push(child);
    } else if (slot === "alert-title") {
      title.push(child);
    } else if (slot === "alert-description") {
      description.push(child);
    } else {
      icon.push(child);
    }
  });

  const hasHeaderAndBody = title.length > 0 && description.length > 0;
  const content = [...title, ...description];
  const footerOnNarrow = actionLayout === "footer-on-narrow" && action.length > 0;

  return (
    <div
      className={cn(
        alertVariants({ variant }),
        // Only opt into inline-size containment when container queries are
        // actually needed; putting `container-type: inline-size` on every
        // Alert collapses shrink-to-fit (`w-fit`) wrappers to 0px content width.
        hasHeaderAndBody && footerOnNarrow && "@container/alert w-full",
        className,
      )}
      data-slot="alert"
      role="alert"
      {...props}
    >
      {hasHeaderAndBody ? (
        footerOnNarrow ? (
          // Multi-button banners keep actions on the header row when wide, and
          // move them to a footer row below the description when narrow so
          // buttons never float in a gap between the title and its body copy.
          <div className="grid grid-cols-1 gap-y-1.5 @[28rem]/alert:grid-cols-[minmax(0,1fr)_auto] @[28rem]/alert:items-center @[28rem]/alert:gap-x-3 @[28rem]/alert:gap-y-1">
            <div className="flex min-w-0 items-center gap-2" data-slot="alert-header">
              {icon.length > 0 && (
                <div className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-full">
                  {icon}
                </div>
              )}
              <div className="min-w-0 flex-1">{title}</div>
            </div>
            <div
              className={cn(
                "flex min-w-0 flex-col gap-0.5 @[28rem]/alert:col-span-2 @[28rem]/alert:row-start-2",
                icon.length > 0 ? "ps-6" : undefined,
              )}
            >
              {description}
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 pt-0.5 @[28rem]/alert:col-start-2 @[28rem]/alert:row-start-1 @[28rem]/alert:pt-0">
              {action}
            </div>
          </div>
        ) : (
          // Compact header actions stay on one non-wrapping row beside the
          // icon and title, with full-width description directly underneath.
          <div className="flex flex-col gap-1">
            <div
              className="flex min-w-0 items-center justify-between gap-2"
              data-slot="alert-header"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {icon.length > 0 && (
                  <div className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-full">
                    {icon}
                  </div>
                )}
                <div className="min-w-0 flex-1">{title}</div>
              </div>
              {action.length > 0 && (
                <div className="flex shrink-0 items-center gap-1">{action}</div>
              )}
            </div>
            <div
              className={cn("flex min-w-0 flex-col gap-0.5", icon.length > 0 ? "ps-6" : undefined)}
            >
              {description}
            </div>
          </div>
        )
      ) : (
        /*
          Wraps rather than holding one row. The actions are `shrink-0`, so on a
          phone two buttons took their full width and left the message a column
          barely wider than a word — the title broke one word per line and the
          banner grew taller than the composer. Giving the message a basis wide
          enough to be readable pushes the actions onto their own line instead,
          while anything with room to spare stays on a single row.
        */
        <div className="flex flex-wrap items-start gap-x-2.5 gap-y-2">
          <div className="flex min-w-0 flex-1 basis-52 items-start gap-2">
            {icon.length > 0 && (
              <div className="mt-0.5 flex size-4 shrink-0 items-center justify-center [&>svg]:size-full">
                {icon}
              </div>
            )}
            {content.length > 0 && (
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">{content}</div>
            )}
          </div>
          {action.length > 0 && (
            <div className="ml-auto flex shrink-0 items-center justify-end gap-1">{action}</div>
          )}
        </div>
      )}
    </div>
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("font-medium", className)} data-slot="alert-title" {...props} />;
}

function AlertDescription({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2.5 text-muted-foreground", className)}
      data-slot="alert-description"
      {...props}
    />
  );
}

function AlertAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div className={cn("flex items-center gap-1", className)} data-slot="alert-action" {...props} />
  );
}

AlertTitle.displayName = "AlertTitle";
AlertDescription.displayName = "AlertDescription";
AlertAction.displayName = "AlertAction";

export { Alert, AlertTitle, AlertDescription, AlertAction };
