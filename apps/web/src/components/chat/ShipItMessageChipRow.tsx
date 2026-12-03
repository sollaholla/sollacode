import type { MessageId } from "@t3tools/contracts";
import { RocketIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/**
 * Right-aligned collapsed pill chip for a CTA-launched "Ship it" message,
 * matching `EditedMessageChipRow` with a rocket accent and expandable body.
 */
export function ShipItMessageChipRow(props: {
  readonly messageId: MessageId;
  readonly label: string;
  readonly isHighlighted: boolean;
  readonly expanded: boolean;
  readonly animateRocket?: boolean;
  readonly onToggleExpanded: () => void;
  readonly renderBody: ReactNode;
  readonly collapsedMeta: ReactNode;
  readonly expandedFooter: ReactNode;
  readonly deliveryNotice: ReactNode;
}) {
  return (
    <div className="group flex flex-col items-end gap-1" data-ship-it-message-row={props.messageId}>
      <button
        type="button"
        className={cn(
          "inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/12 px-3 py-1 text-xs font-semibold text-amber-800 shadow-[0_0_12px_rgba(245,158,11,0.18)] transition-[background-color,box-shadow] hover:bg-amber-500/20 dark:text-amber-200",
          !props.expanded &&
            props.isHighlighted &&
            "ring-2 ring-ring/70 ring-offset-1 ring-offset-background",
        )}
        aria-expanded={props.expanded}
        data-ship-it-message-chip="true"
        onClick={props.onToggleExpanded}
      >
        <RocketIcon
          className={cn(
            "size-3.5 shrink-0 text-amber-600 dark:text-amber-300",
            props.animateRocket && "ship-it-chip-rocket",
          )}
          aria-hidden
        />
        <span>{props.label}</span>
      </button>

      {props.expanded ? (
        <>
          <div
            className={cn(
              "relative max-w-[80%] rounded-[14px] rounded-tr-[5px] bg-accent px-3.5 py-2.5 transition-shadow",
              props.isHighlighted && "ring-2 ring-ring/70 ring-offset-1 ring-offset-background",
            )}
            data-ship-it-message-expanded="true"
          >
            {props.renderBody}
          </div>
          {props.expandedFooter}
        </>
      ) : (
        props.collapsedMeta
      )}

      {props.deliveryNotice}
    </div>
  );
}
