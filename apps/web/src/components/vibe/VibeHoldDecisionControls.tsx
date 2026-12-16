import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  VibeHoldDecision,
  VibeItem,
  VibeItemHoldDecisionResult,
  VibeItemId,
} from "@t3tools/contracts";
import { vibeHoldDecisionRefusal, vibeItemHoldVetoed } from "@t3tools/shared/vibe";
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
  /** The deploy-recovery item whose board hold the owner is deciding on. */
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
): ReadonlyArray<string> {
  const title = `“${item.title}”`;
  const capacityHold = item.deployRecovery?.capacityHold === true;
  switch (decision) {
    case "escalate":
      return [
        `Starts ${title} now, ahead of everything else on the board.`,
        ...(item.status === "needs-you" && item.attention?.kind === "review-cap"
          ? ["It stopped at its review limit, so it gets more review rounds."]
          : item.status === "needs-you"
            ? ["It retries from where it stopped."]
            : []),
        ...(vetoed ? ["This lifts your veto: the hold is back in force until it lands."] : []),
      ];
    case "cancel":
      return capacityHold
        ? [
            `Removes ${title} from the board, so it no longer holds other work.`,
            "The failed deploys stay in Release History for you to retry or acknowledge.",
          ]
        : [
            `${title} stops being a deploy recovery and no longer holds the board. It becomes an ordinary item at the end of the queue.`,
            "Its worktree, chat and review history are kept. The failed deploy stays in Release History; delete the item afterwards if you do not want it to run.",
          ];
    case "veto":
      return [
        `Other items can start, accept and ship while ${title} stays on the board, marked Hold vetoed.`,
        "Nothing starts it automatically until you escalate or reinstate it. A newer failure of this deploy brings the hold back.",
      ];
    case "reinstate":
      return [
        `${title} holds the board again: new work waits until it is resolved.`,
        "Items already running carry on.",
      ];
  }
}

/**
 * Escalate, Cancel blocker, Veto hold and Reinstate for a deploy-recovery item
 * that holds (or held) the board. Each asks for confirmation that states the
 * consequence, and submits at most once.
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
  if (!recovery) return null;
  const vetoed = vibeItemHoldVetoed(item);
  const refusal = vibeHoldDecisionRefusal(item, "veto");
  // Items that never held the board get no hold controls at all.
  if (!item.mergePriority && !vetoed) return null;
  if (refusal !== null && variant === "banner") return null;
  const canEscalate = refusal === null && vibeHoldDecisionRefusal(item, "escalate") === null;
  const decisions: ReadonlyArray<VibeHoldDecision> =
    refusal !== null
      ? []
      : [
          ...(canEscalate ? (["escalate"] as const) : []),
          ...(vetoed ? (["reinstate"] as const) : (["veto"] as const)),
          "cancel",
        ];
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
          expectedFailedAt: recovery.failedAt,
          ...(needsSwap && replaceItemId !== null ? { replaceItemId } : {}),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error && failure.message.trim().length > 0
            ? failure.message
            : `Could not ${DECISION_LABEL[decision].toLowerCase()}. Try again.`,
        );
        return;
      }
      const value: VibeItemHoldDecisionResult = result.value;
      setConfirming(null);
      toastManager.add({
        type: "success",
        title: DECISION_TOAST[decision],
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
        {DECISION_LABEL[decision]}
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
                  ? "Escalate this recovery?"
                  : confirming === "cancel"
                    ? recovery.capacityHold
                      ? "Remove this capacity hold?"
                      : "Cancel this blocker?"
                    : confirming === "veto"
                      ? "Veto this hold?"
                      : "Reinstate this hold?"}
              </DialogTitle>
              <DialogDescription className="text-xs leading-relaxed">
                {decisionConsequence(confirming, item, vetoed).join(" ")}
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
                {submitting ? DECISION_PENDING_LABEL[confirming] : DECISION_LABEL[confirming]}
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
      {vetoed && recovery.holdVetoedAt ? (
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
            <time dateTime={recovery.holdVetoedAt}>
              {vetoTimeFormat.format(new Date(recovery.holdVetoedAt))}
            </time>
            . Other work continues; nothing starts this item until you escalate or reinstate it.
          </span>
        </p>
      ) : null}
      {refusal !== null ? (
        <p className="text-xs leading-relaxed text-muted-foreground">Hold decisions: {refusal}</p>
      ) : (
        <div
          role="group"
          aria-label="Board hold decisions"
          className={cn("flex flex-wrap items-center gap-1.5")}
        >
          {buttons}
        </div>
      )}
      {dialog}
    </div>
  );
}
