import type { VibeItem } from "@t3tools/contracts";
import {
  describeVibeStuckWait,
  formatVibeResourceWaitLabel,
  formatVibeStuckBadge,
  isVibeItemWaiting,
  type VibeStuckWait,
} from "@t3tools/shared/vibe";
import { GitMergeIcon, PanelRightOpenIcon, PlayIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { VIBE_CARD_STATUS_BADGE_CLASS } from "./vibeCardControls";

/** What a waiting ticket is stuck on, and what the board can do about it right now. */
export interface VibeStuckCardWait extends VibeStuckWait {
  /** Start works now. Otherwise the button opens the ticket, where every way on is offered. */
  readonly startable: boolean;
  readonly pending: boolean;
}

/** Opens or starts the ticket another one is stuck on. */
export type VibeUnblockHandler = (stuck: VibeStuckCardWait, trigger?: HTMLButtonElement) => void;

/** `null` when the ticket itself is what the card shows, so a button would lead nowhere. */
export function vibeUnblockLabel(item: VibeItem, stuck: VibeStuckCardWait): string | null {
  if (stuck.itemId === item.itemId) return null;
  return `${stuck.startable ? "Start" : "Open"} ${stuck.title}`;
}

export function VibeUnblockIcon({
  stuck,
  className,
}: {
  stuck: VibeStuckCardWait;
  className?: string;
}) {
  const Icon = stuck.startable ? PlayIcon : PanelRightOpenIcon;
  return <Icon className={className} aria-hidden="true" />;
}

export function VibeStuckBadge({
  item,
  stuck,
}: {
  readonly item: VibeItem;
  readonly stuck: VibeStuckCardWait;
}) {
  const { lead, need } = formatVibeStuckBadge(item, stuck);
  const details = [
    item.status === "waiting-resource"
      ? `${formatVibeResourceWaitLabel(item.resourceWait)}.`
      : null,
    describeVibeStuckWait(item, stuck),
    item.status === "waiting-merge" || isVibeItemWaiting(item)
      ? item.mergeWait?.reason
      : (item.mergeAfter ?? item.mergeGroup)?.reason,
  ];
  return (
    <span
      data-testid={`vibe-item-stuck-wait-${item.itemId}`}
      title={details.filter(Boolean).join(" ")}
      className={cn(
        VIBE_CARD_STATUS_BADGE_CLASS,
        "min-w-0 max-w-full border border-amber-500/35 bg-amber-500/12 font-semibold text-amber-800 dark:text-amber-200",
      )}
    >
      <GitMergeIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span className="-my-px truncate py-px">{lead}</span>
      <span className="shrink-0"> · {need}</span>
    </span>
  );
}

/** Starts or opens the ticket that `item` is stuck on. Renders nothing when that is `item` itself. */
export function VibeUnblockButton({
  item,
  stuck,
  onUnblock,
  disabled = false,
  className,
}: {
  readonly item: VibeItem;
  readonly stuck: VibeStuckCardWait;
  readonly onUnblock: VibeUnblockHandler;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}): ReactNode {
  const label = vibeUnblockLabel(item, stuck);
  if (label === null) return null;
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      data-testid={`vibe-item-unblock-${item.itemId}`}
      aria-label={`${label}, which ${item.title} is waiting on`}
      title={label}
      disabled={disabled || stuck.pending}
      className={cn("min-w-0 max-w-full shrink", className)}
      onClick={(event) => {
        event.stopPropagation();
        onUnblock(stuck, event.currentTarget);
      }}
    >
      <VibeUnblockIcon stuck={stuck} className="size-2.5 shrink-0" />
      <span className="truncate leading-4">{label}</span>
    </Button>
  );
}
