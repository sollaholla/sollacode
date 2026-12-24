import type { VibeDeployRecovery, VibeMergeResolution } from "@t3tools/contracts";

import type { VibeItemRecord } from "../persistence/Services/VibeStore.ts";

/**
 * Record transforms for the owner's decisions on a board hold: a deploy
 * recovery or a merge resolution (a reviewed item finishing its merge).
 *
 * The hold itself is `mergePriority`: every activation gate requires it. A veto
 * clears it and stamps `holdVetoedAt` on the recovery or resolution, so the
 * invariant is "vetoed ⇒ not a merge priority". Nothing but an explicit owner
 * decision sets the stamp; a newer deploy failure or Release Agent kickback
 * rebuilds the record without it.
 */

export const VETOED_HOLD_REFUSAL =
  "The owner vetoed this item's board hold. Escalate or reinstate it first.";

export const STALE_HOLD_REFUSAL = "A newer deploy failure updated this hold. Review it first.";
export const STALE_MERGE_HOLD_REFUSAL =
  "This merge was sent back again since you looked. Review it first.";

export const withoutHoldVeto = <T extends VibeDeployRecovery | VibeMergeResolution>(hold: T): T => {
  const { holdVetoedAt: _vetoed, ...rest } = hold;
  return rest as T;
};

/** Which hold an item carries; a deploy recovery wins when both are present. */
export type VibeHoldKind = "deploy-recovery" | "merge-resolution";

export const holdKindOf = (
  item: Pick<VibeItemRecord, "deployRecovery" | "mergeResolution">,
): VibeHoldKind | null =>
  item.deployRecovery ? "deploy-recovery" : item.mergeResolution ? "merge-resolution" : null;

/** Keeps the item, its attention, status and deploy-hold rows; only the board hold lifts. */
export const vetoHold = (item: VibeItemRecord, now: string): VibeItemRecord => ({
  ...item,
  mergePriority: false,
  ...(item.deployRecovery
    ? { deployRecovery: { ...item.deployRecovery, holdVetoedAt: now } }
    : item.mergeResolution
      ? { mergeResolution: { ...item.mergeResolution, holdVetoedAt: now } }
      : {}),
  updatedAt: now,
});

/** Restores the hold. Running work is left alone; new starts wait behind it again. */
export const reinstateHold = (item: VibeItemRecord, now: string): VibeItemRecord => ({
  ...item,
  mergePriority: true,
  ...(item.deployRecovery
    ? { deployRecovery: withoutHoldVeto(item.deployRecovery) }
    : item.mergeResolution
      ? { mergeResolution: withoutHoldVeto(item.mergeResolution) }
      : {}),
  updatedAt: now,
});

/** Who made the decision, for the item's notes. */
export const holdDecisionNote = (
  decision: "escalate" | "cancel" | "veto" | "reinstate",
  actor: string,
  kind: VibeHoldKind = "deploy-recovery",
): string => {
  if (kind === "merge-resolution") {
    switch (decision) {
      case "veto":
        return `${actor} vetoed this merge-priority hold. Other board work may start, accept and ship while it stays here; Reinstate restores the hold.`;
      case "reinstate":
        return `${actor} reinstated this merge-priority hold. New work waits behind it again.`;
      case "escalate":
        return `${actor} escalated this merge to resume now.`;
      case "cancel":
        return `${actor} cancelled this merge-priority hold. It is now an ordinary item at the end of the queue; the Release Agent's earlier verdict no longer applies.`;
    }
  }
  switch (decision) {
    case "veto":
      return `${actor} vetoed this deploy-recovery hold. New items may start, accept and ship while it stays here, and running items carry on; Reinstate restores the hold.`;
    case "reinstate":
      return `${actor} reinstated this deploy-recovery hold. New starts and merges wait behind it again; running items carry on.`;
    case "escalate":
      return `${actor} escalated this deploy recovery to start now. New starts and merges still wait until it finishes.`;
    case "cancel":
      return `${actor} cancelled this deploy-recovery hold. It is now an ordinary item, and new starts and merges can go ahead; the failed deploy stays in Release History.`;
  }
};
