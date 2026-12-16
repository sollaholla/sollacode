import type { VibeDeployRecovery } from "@t3tools/contracts";

import type { VibeItemRecord } from "../persistence/Services/VibeStore.ts";

/**
 * Record transforms for the owner's decisions on a deploy-recovery board hold.
 *
 * The hold itself is `mergePriority`: every activation gate requires it. A veto
 * clears it and stamps `deployRecovery.holdVetoedAt`, so the invariant is
 * "vetoed ⇒ not a merge priority". Nothing but an explicit owner decision sets
 * the stamp; a newer deploy failure rebuilds `deployRecovery` without it.
 */

export const VETOED_HOLD_REFUSAL =
  "The owner vetoed this item's board hold. Escalate or reinstate it first.";

export const STALE_HOLD_REFUSAL = "A newer deploy failure updated this hold. Review it first.";

export const withoutHoldVeto = (recovery: VibeDeployRecovery): VibeDeployRecovery => {
  const { holdVetoedAt: _vetoed, ...rest } = recovery;
  return rest;
};

/** Keeps the item, its attention, status and deploy-hold rows; only the board hold lifts. */
export const vetoHold = (
  item: VibeItemRecord & { readonly deployRecovery: VibeDeployRecovery },
  now: string,
): VibeItemRecord => ({
  ...item,
  mergePriority: false,
  deployRecovery: { ...item.deployRecovery, holdVetoedAt: now },
  updatedAt: now,
});

/** Restores the hold. Running work is left alone; new starts wait behind it again. */
export const reinstateHold = (
  item: VibeItemRecord & { readonly deployRecovery: VibeDeployRecovery },
  now: string,
): VibeItemRecord => ({
  ...item,
  mergePriority: true,
  deployRecovery: withoutHoldVeto(item.deployRecovery),
  updatedAt: now,
});

/** Who made the decision, for the item's notes. */
export const holdDecisionNote = (
  decision: "escalate" | "cancel" | "veto" | "reinstate",
  actor: string,
): string => {
  switch (decision) {
    case "veto":
      return `${actor} vetoed this deploy-recovery hold. Other board work may start, accept and ship while it stays here; Reinstate restores the hold.`;
    case "reinstate":
      return `${actor} reinstated this deploy-recovery hold. New work waits behind it again.`;
    case "escalate":
      return `${actor} escalated this deploy recovery to start now.`;
    case "cancel":
      return `${actor} cancelled this deploy-recovery hold. It is now an ordinary item; the failed deploy stays in Release History.`;
  }
};
