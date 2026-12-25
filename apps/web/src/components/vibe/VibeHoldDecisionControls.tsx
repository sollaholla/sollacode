import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  VibeHoldDecision,
  VibeItem,
  VibeItemHoldDecisionResult,
  VibeItemId,
} from "@t3tools/contracts";
import {
  isVibeContainedUnreviewedBroken,
  vibeHoldDecisionRefusal,
  vibeHoldStaleToken,
  vibeItemHoldVetoed,
  vibeItemHoldVetoedAt,
} from "@t3tools/shared/vibe";
import { ArrowUpToLineIcon, BanIcon, ShieldOffIcon, UndoIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { toastManager } from "../ui/toast";

export interface VibeHoldSwapOption {
  readonly itemId: VibeItemId;
  readonly title: string;
}

export interface VibeHoldDecisionControlsProps {
  readonly environmentId: EnvironmentId;
  /** The deploy-recovery or merge-priority item whose board hold the owner is deciding on. */
  readonly item: VibeItem;
  /** Agent slots are full, so Escalate must pause one of `swappableActiveItems`. */
  readonly slotsFull: boolean;
  readonly swappableActiveItems: ReadonlyArray<VibeHoldSwapOption>;
  /** `banner` sits in the queue-hold banner; `panel` adds the vetoed state and any refusal. */
  readonly variant: "banner" | "panel";
  readonly buttonClassName?: string | undefined;
}

const DECISION_LABEL: Record<VibeHoldDecision, string> = {
  escalate: "Escalate",
  cancel: "Cancel blocker",
  veto: "Veto hold",
  reinstate: "Reinstate hold",
};

const DECISION_PENDING_LABEL: Record<VibeHoldDecision, string> = {
  escalate: "Escalating…",
  cancel: "Cancelling…",
  veto: "Vetoing…",
  reinstate: "Reinstating…",
};

const DECISION_TOAST: Record<VibeHoldDecision, string> = {
  escalate: "Recovery escalated",
  cancel: "Blocker cancelled",
  veto: "Hold vetoed",
  reinstate: "Hold reinstated",
};

const vetoTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function decisionConsequence(
  decision: VibeHoldDecision,
  item: VibeItem,
  vetoed: boolean,
  /** Escalate has to pause a running item the owner picks. */
  swaps: boolean,
): ReadonlyArray<string> {
  const title = `“${item.title}”`;
  const capacityHold = item.deployRecovery?.capacityHold === true;
  if (!item.deployRecovery && !item.mergePriority && !vetoed) {
    return [
      `${title} stops finishing only its merge and goes back to a normal build round at the end of the queue.`,
      "Its worktree, chat and review history are kept; the Release Agent's verdict and its release approval are dropped.",
    ];
  }
  if (!item.deployRecovery) {
    switch (decision) {
      case "escalate":
        return [
          `Resumes ${title}'s merge now, ahead of everything else on the board.`,
          ...(item.status === "needs-you" &&
          item.attention?.kind === "merge-blocked" &&
          !isVibeContainedUnreviewedBroken(item)
            ? ["It retries the merge directly."]
            : item.status === "needs-you"
              ? ["Its Builder only finishes the merge; it does not start the item again."]
              : []),
          ...(vetoed ? ["This lifts your veto: the hold is back in force until it lands."] : []),
        ];
      case "cancel":
        return [
          `${title} stops being a priority merge and no longer holds the board. It becomes an ordinary item at the end of the queue.`,
          "Its worktree, chat and review history are kept, but the Release Agent's verdict is dropped, so it goes through a normal build round. Delete the item afterwards if you do not want it to run.",
        ];
      case "veto":
        return [
          `Other items can start, accept and ship while ${title} stays on the board, marked Hold vetoed.`,
          "Nothing starts it automatically until you escalate or reinstate it. A newer Release Agent send-back brings the hold back.",
        ];
      case "reinstate":
        return [
          `${title} holds the board again: new work waits until it lands.`,
          "Items already running carry on.",
        ];
    }
  }
  switch (decision) {
    case "escalate":
      return [
        `Starts ${title} now, ahead of everything else on the board.`,
        ...(item.status === "needs-you" && item.attention?.kind === "review-cap"
          ? ["It stopped at its review limit, so it gets more review rounds."]
          : item.status === "needs-you"
            ? ["It retries from where it stopped."]
            : []),
        swaps
          ? "Only the item you pick is paused; other running items carry on. New starts and merges wait until it finishes."
          : "Running items carry on; new starts and merges wait until it finishes.",
        ...(vetoed ? ["This lifts your veto: the hold is back in force until it lands."] : []),
      ];
    case "cancel":
      return capacityHold
        ? [
            `Removes ${title} from the board, so new starts and merges can go ahead. Running items carry on.`,
            "The failed deploys stay in Release History for you to retry or acknowledge.",
          ]
        : [
            `${title} stops being a deploy recovery and no longer holds the board. It becomes an ordinary item at the end of the queue.`,
            "New starts and merges can go ahead, and running items carry on.",
            "Its worktree, chat and review history are kept. The failed deploy stays in Release History; delete the item afterwards if you do not want it to run.",
          ];
    case "veto":
      return [
        `Other items can start, accept and ship while ${title} stays on the board, marked Hold vetoed. Running items carry on.`,
        "Nothing starts it automatically until you escalate or reinstate it. A newer failure of this deploy brings the hold back.",
      ];
    case "reinstate":
      return [
        `${title} holds the board again: new starts and merges wait until it is resolved.`,
        "Items already running carry on.",
      ];
  }
}

/**
 * Escalate, Cancel blocker, Veto hold and Reinstate for a deploy-recovery or
 * merge-priority item that holds (or held) the board. Each asks for
 * confirmation that states the consequence, and submits at most once.
 */
export function VibeHoldDecisionControls({
  environmentId,
  item,
  slotsFull,
  swappableActiveItems,
  variant,
  buttonClassName,
}: VibeHoldDecisionControlsProps) {
  const decideHold = useAtomCommand(vibeEnvironment.decideHold, { reportFailure: false });
  const [confirming, setConfirming] = useState<VibeHoldDecision | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replaceItemId, setReplaceItemId] = useState<VibeItemId | null>(null);
  const inFlight = useRef(false);
  const swapLabelId = useId();

  const recovery = item.deployRecovery;
  const staleToken = vibeHoldStaleToken(item);
  if (staleToken === null) return null;
  const vetoed = vibeItemHoldVetoed(item);
  const vetoedAt = vibeItemHoldVetoedAt(item);
  // A merge resolution that never held the board only offers its way back to a
  // normal build round; a deploy recovery that never held it offers nothing.
  const resolutionOnly = !recovery && !item.mergePriority && !vetoed;
  if (!item.mergePriority && !vetoed && !resolutionOnly) return null;
  const refusal = vibeHoldDecisionRefusal(item, resolutionOnly ? "cancel" : "veto");
  // The banner only shows board holds; a resolution's way out appears once it is queued or stopped.
  if (variant === "banner" && (refusal !== null || resolutionOnly)) return null;
  if (resolutionOnly && refusal !== null) return null;
  const canEscalate = refusal === null && vibeHoldDecisionRefusal(item, "escalate") === null;
  const decisions: ReadonlyArray<VibeHoldDecision> =
    refusal !== null
      ? []
      : resolutionOnly
        ? ["cancel"]
        : [
            ...(canEscalate ? (["escalate"] as const) : []),
            ...(vetoed ? (["reinstate"] as const) : (["veto"] as const)),
            "cancel",
          ];
  const label = (decision: VibeHoldDecision) =>
    resolutionOnly && decision === "cancel" ? "Back to a build round" : DECISION_LABEL[decision];
  const needsSwap = confirming === "escalate" && slotsFull;
  const swapUnavailable = needsSwap && swappableActiveItems.length === 0;

  const open = (decision: VibeHoldDecision) => {
    if (inFlight.current) return;
    setError(null);
    setReplaceItemId(null);
    setConfirming(decision);
  };

  const submit = async () => {
    if (confirming === null || inFlight.current) return;
    if (needsSwap && replaceItemId === null) {
      setError("Choose which running item to pause.");
      return;
    }
    const decision = confirming;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = await decideHold({
        environmentId,
        input: {
          itemId: item.itemId,
          decision,
          expectedFailedAt: staleToken,
          ...(needsSwap && replaceItemId !== null ? { replaceItemId } : {}),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error && failure.message.trim().length > 0
            ? failure.message
            : `Could not ${label(decision).toLowerCase()}. Try again.`,
        );
        return;
      }
      const value: VibeItemHoldDecisionResult = result.value;
      setConfirming(null);
      toastManager.add({
        type: "success",
        title:
          decision === "escalate" && !recovery
            ? "Merge escalated"
            : resolutionOnly
              ? "Back to a build round"
              : DECISION_TOAST[decision],
        description: value.detail,
      });
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const buttons = decisions.map((decision) => {
    const Icon =
      decision === "escalate"
        ? ArrowUpToLineIcon
        : decision === "cancel"
          ? BanIcon
          : decision === "veto"
            ? ShieldOffIcon
            : UndoIcon;
    return (
      <Button
        key={decision}
        type="button"
        size="xs"
        variant={variant === "banner" ? "outline" : "secondary"}
        className={buttonClassName}
        disabled={submitting}
        data-testid={`vibe-hold-${decision}-${item.itemId}`}
        onClick={() => open(decision)}
      >
        <Icon className="size-3" aria-hidden="true" />
        {label(decision)}
      </Button>
    );
  });

  const dialog = (
    <Dialog
      open={confirming !== null}
      onOpenChange={(next) => {
        if (!next && !inFlight.current) setConfirming(null);
      }}
    >
      <DialogContent className="sm:max-w-md">
        {confirming !== null ? (
          <>
            <DialogHeader>
              <DialogTitle className="pr-8 text-base">
                {confirming === "escalate"
                  ? recovery
                    ? "Escalate this recovery?"
                    : "Escalate this merge?"
                  : confirming === "cancel"
                    ? recovery?.capacityHold
                      ? "Remove this capacity hold?"
                      : resolutionOnly
                        ? "Return to a build round?"
                        : "Cancel this blocker?"
                    : confirming === "veto"
                      ? "Veto this hold?"
                      : "Reinstate this hold?"}
              </DialogTitle>
              <DialogDescription className="text-xs leading-relaxed">
                {decisionConsequence(confirming, item, vetoed, needsSwap && !swapUnavailable).join(
                  " ",
                )}
              </DialogDescription>
            </DialogHeader>
            {needsSwap || error ? (
              <DialogPanel className="flex flex-col gap-3 text-xs">
                {needsSwap ? (
                  swapUnavailable ? (
                    <p className="leading-relaxed text-muted-foreground">
                      Every agent slot is busy with work that cannot be paused. Escalate once a slot
                      frees up.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <p id={swapLabelId} className="font-medium">
                        All agent slots are busy. Pause one and return it to the front of the queue:
                      </p>
                      <RadioGroup
                        aria-labelledby={swapLabelId}
                        value={replaceItemId ?? ""}
                        onValueChange={(value) => setReplaceItemId(value as VibeItemId)}
                        className="gap-2"
                      >
                        {swappableActiveItems.map((option) => (
                          <label
                            key={option.itemId}
                            className="flex min-w-0 cursor-pointer items-center gap-2"
                          >
                            <Radio value={option.itemId} disabled={submitting} />
                            <span className="min-w-0 truncate">{option.title}</span>
                          </label>
                        ))}
                      </RadioGroup>
                    </div>
                  )
                ) : null}
                {error ? (
                  <p role="alert" className="leading-relaxed text-destructive">
                    {error}
                  </p>
                ) : null}
              </DialogPanel>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={submitting}
                onClick={() => setConfirming(null)}
              >
                Keep as is
              </Button>
              <Button
                type="button"
                size="sm"
                variant={confirming === "cancel" ? "destructive" : "default"}
                disabled={submitting || swapUnavailable}
                aria-busy={submitting}
                data-testid="vibe-hold-confirm"
                onClick={() => void submit()}
              >
                {submitting ? DECISION_PENDING_LABEL[confirming] : label(confirming)}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );

  if (variant === "banner") {
    return (
      <>
        {buttons}
        {dialog}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-2" data-testid={`vibe-hold-controls-${item.itemId}`}>
      {vetoed && vetoedAt ? (
        <p
          role="status"
          className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground"
        >
          <ShieldOffIcon
            className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <span className="min-w-0">
            <span className="font-medium text-foreground">Hold vetoed by owner</span>
            {" · "}
            <time dateTime={vetoedAt}>{vetoTimeFormat.format(new Date(vetoedAt))}</time>. Other work
            continues; nothing starts this item until you escalate or reinstate it.
          </span>
        </p>
      ) : null}
      {refusal !== null ? (
        <p className="text-xs leading-relaxed text-muted-foreground">Hold decisions: {refusal}</p>
      ) : (
        <div
          role="group"
          aria-label={resolutionOnly ? "Merge resolution decisions" : "Board hold decisions"}
          className={cn("flex flex-wrap items-center gap-1.5")}
        >
          {buttons}
        </div>
      )}
      {dialog}
    </div>
  );
}
