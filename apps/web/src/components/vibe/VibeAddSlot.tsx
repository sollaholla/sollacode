import { VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD } from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";

import { MenuItem, MenuSeparator } from "../ui/menu";

/** "Add a slot and start", as offered beside the items a full board could swap out. */
export interface VibeAddSlotOffer {
  /** The agent count shown to the owner; the server refuses the start if it has changed. */
  readonly from: number;
  readonly label: string;
  /** Why another slot cannot be added now, or `null` when it can. */
  readonly blockedReason: string | null;
}

/** `null` when the board has a free slot, or runs in a plain folder, which takes one item at a time. */
export function vibeAddSlotOffer(board: {
  readonly usesWorktrees: boolean;
  readonly maxConcurrentAgents: number;
  readonly activeAgents: number;
}): VibeAddSlotOffer | null {
  const from = board.maxConcurrentAgents;
  if (!board.usesWorktrees || board.activeAgents < from) return null;
  const blockedReason =
    from >= VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD
      ? `Already at the maximum of ${VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD} agents.`
      : board.activeAgents > from
        ? `${board.activeAgents} agents are running, so one more slot is not enough.`
        : null;
  return {
    from,
    label:
      blockedReason === null
        ? `Add a slot and start (${from} \u2192 ${from + 1})`
        : "Add a slot and start",
    blockedReason,
  };
}

/** Last entry of a slots-full Start menu, separated from the items to swap with. */
export function VibeAddSlotMenuItem({
  offer,
  disabled,
  onSelect,
}: {
  readonly offer: VibeAddSlotOffer;
  readonly disabled: boolean | undefined;
  readonly onSelect: () => void;
}) {
  return (
    <>
      <MenuSeparator />
      <MenuItem disabled={disabled || offer.blockedReason !== null} onClick={onSelect}>
        <PlusIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          {offer.label}
          {offer.blockedReason ? (
            <span className="block text-caption text-muted-foreground">{offer.blockedReason}</span>
          ) : null}
        </span>
      </MenuItem>
    </>
  );
}
