import type { VibeItem } from "@t3tools/contracts";
import { vibeItemHoldsBoard } from "@t3tools/shared/vibe";
import { AlertTriangleIcon } from "lucide-react";

import { cn } from "../../lib/utils";

export type VibeBlockerKind = "merge" | "deploy";

/** What the card, the details and the board's banner call a ticket that holds the board. */
export const VIBE_BLOCKER_LABEL = {
  merge: "Merge blocker",
  deploy: "Deploy blocker",
} as const satisfies Record<VibeBlockerKind, string>;

/** Which blocker this ticket is, or `null` while it does not hold the board. */
export function vibeBlockerKind(
  item: Pick<VibeItem, "status" | "mergePriority" | "mergeAfter" | "deployRecovery">,
): VibeBlockerKind | null {
  if (!vibeItemHoldsBoard(item)) return null;
  return item.deployRecovery ? "deploy" : "merge";
}

/** Marks the ticket that holds the board, beside its status. `className` sets the pill's size. */
export function VibeBlockerTag({
  item,
  className,
}: {
  readonly item: VibeItem;
  readonly className: string;
}) {
  const kind = vibeBlockerKind(item);
  if (kind === null) return null;
  const label = VIBE_BLOCKER_LABEL[kind];
  const effect = "other work on this board waits for this ticket";
  return (
    <span
      data-testid={`vibe-item-blocker-${item.itemId}`}
      title={`${label}: ${effect}`}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full border border-rose-500/35 bg-rose-500/12 text-micro font-semibold text-rose-700 dark:text-rose-300",
        className,
      )}
    >
      <AlertTriangleIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span>{label}</span>
      <span className="sr-only">: {effect}</span>
    </span>
  );
}
