import type { VibeBoardBlockerKind, VibeItem } from "@t3tools/contracts";
import { vibeItemHoldsBoard } from "@t3tools/shared/vibe";
import { AlertTriangleIcon } from "lucide-react";

import { cn } from "../../lib/utils";

/** What the card, the details, the banner and the device pool call a ticket that holds its board. */
export const VIBE_BLOCKER_LABEL = {
  merge: "Merge blocker",
  deploy: "Deploy blocker",
} as const satisfies Record<VibeBoardBlockerKind, string>;

/** Which blocker this ticket is, or `null` while it does not hold the board. */
export function vibeBlockerKind(
  item: Pick<VibeItem, "status" | "mergePriority" | "mergeAfter" | "deployRecovery">,
): VibeBoardBlockerKind | null {
  if (!vibeItemHoldsBoard(item)) return null;
  return item.deployRecovery ? "deploy" : "merge";
}

/** The pill that marks a blocker. `effect` says what that means here; `className` sets its size. */
export function VibeBlockerBadge({
  kind,
  effect,
  className,
  ...props
}: {
  readonly kind: VibeBoardBlockerKind;
  readonly effect: string;
  readonly className: string;
  readonly "data-testid"?: string;
}) {
  const label = VIBE_BLOCKER_LABEL[kind];
  return (
    <span
      {...props}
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
  return (
    <VibeBlockerBadge
      kind={kind}
      effect="other work on this board waits for this ticket"
      className={className}
      data-testid={`vibe-item-blocker-${item.itemId}`}
    />
  );
}
