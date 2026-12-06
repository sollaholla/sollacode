import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { ScrollArea } from "../ui/scroll-area";

/**
 * Scrollable pane for an active list without its own sub-header (Simple mode's
 * active threads). Shares available vertical space evenly with any expanded
 * sibling dropdowns (`flex-1 min-h-0 max-h-fit`) and shrinks to fit short lists.
 * When `scrollable` is false (mobile full-sidebar scroll), renders natural height
 * without a nested scroll area.
 */
export function SidebarV2ScrollPane(props: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly testId?: string;
  readonly scrollable?: boolean;
}) {
  const scrollable = props.scrollable ?? true;
  if (!scrollable) {
    return (
      <div
        data-testid={props.testId}
        className={cn("flex min-w-0 shrink-0 flex-col", props.className)}
      >
        {props.children}
      </div>
    );
  }
  return (
    <div
      data-testid={props.testId}
      className={cn("flex min-h-0 flex-1 max-h-fit flex-col", props.className)}
    >
      <ScrollArea scrollFade className="h-auto min-h-0 flex-1">
        {props.children}
      </ScrollArea>
    </div>
  );
}

/**
 * Collapsible sidebar dropdown with a pinned header and optional localized scroll area.
 *
 * On desktop (`scrollable = true`), expanded dropdowns share vertical space evenly
 * when filled (`flex-1 min-h-0 max-h-fit`) so neither pushes the other's header
 * off-screen, while short lists shrink to their natural height without leaving
 * empty gaps. On mobile (`scrollable = false`), expanded dropdowns render at
 * natural height inside the outer full-sidebar scroll container.
 */
export function SidebarV2DropdownSection(props: {
  readonly label: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly quiet?: boolean;
  readonly scrollable?: boolean;
  readonly toggleTestId: string;
  readonly sectionTestId?: string;
  readonly isFirst?: boolean;
  readonly trailingAction?: ReactNode;
  /** Rendered inside the localized scroll area (or directly when `scrollable` is false) while expanded. */
  readonly children: ReactNode;
  /** Optional single pinned row (e.g. the currently open thread) kept visible while collapsed. */
  readonly pinnedCollapsedContent?: ReactNode;
}) {
  const scrollable = props.scrollable ?? true;
  const labelTone = props.quiet ? "text-muted-foreground" : "text-sidebar-muted-foreground";
  const chevronTone = props.quiet ? "text-muted-foreground" : "text-sidebar-muted-foreground";

  return (
    <section
      data-testid={props.sectionTestId}
      data-thread-selection-safe
      className={cn(
        "flex min-w-0 flex-col",
        props.expanded && scrollable ? "min-h-0 flex-1 max-h-fit" : "shrink-0",
      )}
    >
      {/* Toggle and optional trailing action are siblings, never nested buttons. */}
      <div
        className={cn(
          "mb-1 flex w-full shrink-0 items-center gap-2 px-2.5",
          props.isFirst ? "mt-1" : "mt-2",
        )}
      >
        <button
          type="button"
          onClick={props.onToggle}
          aria-expanded={props.expanded}
          data-testid={props.toggleTestId}
          className="group/splitter relative flex min-h-6 max-md:min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            className={cn(
              "inline-flex items-center gap-1.5 text-xs font-medium transition-colors group-hover/splitter:text-sidebar-foreground",
              labelTone,
            )}
          >
            <span>{props.expanded ? props.label : `${props.label} (${props.count})`}</span>
            {props.expanded ? (
              <span className="text-[11px] font-normal tabular-nums">{props.count}</span>
            ) : null}
          </span>
          <span className="h-px flex-1 bg-sidebar-border/60" />
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 transition-transform group-hover/splitter:text-sidebar-foreground",
              chevronTone,
              !props.expanded && "-rotate-90",
            )}
          />
        </button>
        {props.trailingAction}
      </div>

      {props.expanded ? (
        scrollable ? (
          <ScrollArea scrollFade className="h-auto min-h-0 flex-1">
            {props.children}
          </ScrollArea>
        ) : (
          <div className="min-w-0 shrink-0">{props.children}</div>
        )
      ) : props.pinnedCollapsedContent ? (
        <div className="shrink-0">{props.pinnedCollapsedContent}</div>
      ) : null}
    </section>
  );
}
