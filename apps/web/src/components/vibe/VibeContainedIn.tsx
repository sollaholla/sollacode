import type { EnvironmentId, VibeItem, VibeItemId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  formatVibeActor,
  isKnownVibeItemStatus,
  isVibeContained,
  isVibeContainedUnreviewedBroken,
  vibeContainedIn,
  vibeContainedInRefusal,
} from "@t3tools/shared/vibe";
import { PackageIcon } from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { VIBE_FIELD_ERROR_CLASS } from "./vibeFieldStyles";
import { describeVibeMergeHold, type VibeMergeHoldAction } from "./VibeMergeHold";
import { vibeUnlandedTickets, VibeTicketPicker } from "./VibeTicketPicker";

/** Whether a ticket can be marked as contained in another one. The board adds its own conditions. */
export function vibeItemCanBeContained(item: VibeItem): boolean {
  return isKnownVibeItemStatus(item.status) && vibeContainedInRefusal(item) === null;
}

/** The entries for a card's menu about its mark as contained in another ticket. */
export function vibeContainedInActions(
  item: VibeItem,
  handlers: { readonly edit: () => void; readonly undo: () => void },
): ReadonlyArray<VibeMergeHoldAction> {
  if (!isVibeContained(item)) {
    return [
      { id: "contained-in", icon: PackageIcon, label: "Contained in…", onSelect: handlers.edit },
    ];
  }
  return [
    {
      id: "contained-in",
      icon: PackageIcon,
      label: "Change “Contained in”…",
      onSelect: handlers.edit,
    },
    {
      id: "undo-contained-in",
      icon: PackageIcon,
      label: "Undo “Contained in”",
      onSelect: handlers.undo,
    },
  ];
}

/** What follows from the mark, in the words of the state the ticket is in. */
function describeOutcome(item: VibeItem): string {
  const condition = vibeContainedIn(item);
  if (!isVibeContained(item)) {
    return isVibeContainedUnreviewedBroken(item)
      ? "Retry now puts it back in the queue."
      : "Retry merge merges it as usual.";
  }
  if (condition?.landed === undefined) {
    return "When that ticket lands with all of this one's commits, this one closes by itself. If any are missing, it moves to Needs you.";
  }
  return condition.checkFailed
    ? "Nothing is closed until Git can confirm that all its commits came along. The check repeats by itself."
    : "It closes by itself once Git confirms that all its commits came along.";
}

/** The mark in a ticket's details: what contains it, who said so, and what happens next. */
export function VibeContainedInSection({
  item,
  disabled,
  onEdit,
  onUndo,
}: {
  readonly item: VibeItem;
  readonly disabled: boolean;
  /** Absent when this board's computer cannot change the mark. */
  readonly onEdit?: ((trigger: HTMLElement) => void) | undefined;
  readonly onUndo?: (() => void) | undefined;
}) {
  const { timestampFormat } = useClientSettings();
  const { mergeAfter } = item;
  if (mergeAfter == null || vibeContainedIn(item) === null) return null;
  return (
    <section
      aria-label="Contained in another ticket"
      data-testid="vibe-detail-contained-in"
      className="space-y-2 rounded-xl border border-border/75 bg-muted/30 p-3"
    >
      <div className="flex items-start gap-2">
        <PackageIcon
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="wrap-anywhere text-xs font-medium leading-relaxed text-foreground">
            {describeVibeMergeHold({ status: item.status, mergeAfter }, timestampFormat)}
          </p>
          <p className="wrap-anywhere text-caption leading-relaxed text-muted-foreground">
            {mergeAfter.setBy ? `Set by ${formatVibeActor(mergeAfter.setBy, "you")}. ` : null}
            {describeOutcome(item)}
          </p>
        </div>
      </div>
      {onEdit ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled}
            onClick={(event) => onEdit(event.currentTarget)}
          >
            Change
          </Button>
          {onUndo && isVibeContained(item) ? (
            <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onUndo}>
              Undo
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Marks a ticket as contained in another one. Mount it with a `key` per ticket while it is open. */
export function VibeContainedInDialog({
  environmentId,
  item,
  items,
  finalFocus,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: VibeItem;
  /** Every ticket on the board. */
  readonly items: ReadonlyArray<VibeItem>;
  readonly finalFocus?: (() => HTMLElement | null) | undefined;
  readonly onClose: () => void;
}) {
  const setContainedIn = useAtomCommand(vibeEnvironment.setContainedIn, { reportFailure: false });
  const guard = usePendingActionGuard();
  const marked = vibeContainedIn(item) !== null;
  const [chosen, setChosen] = useState<ReadonlySet<VibeItemId>>(() => {
    const current = vibeContainedIn(item)?.target.itemId;
    return new Set(current === undefined ? [] : [current]);
  });
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const candidates = useMemo(() => vibeUnlandedTickets(item, items), [item, items]);

  const save = () => {
    const container = candidates.find((candidate) => chosen.has(candidate.itemId));
    if (!container) {
      setError("Choose a ticket.");
      return;
    }
    void guard.run("save", async () => {
      setError(null);
      const result = await setContainedIn({
        environmentId,
        input: { itemId: item.itemId, containedInItemId: container.itemId },
      });
      if (result._tag !== "Failure") {
        onClose();
        return;
      }
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error && failure.message.trim().length > 0
          ? failure.message
          : "Could not mark this ticket. Check your connection and try again.",
      );
      errorRef.current?.scrollIntoView({ block: "nearest" });
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !guard.hasAnyPending) onClose();
      }}
    >
      <DialogPopup
        data-testid="vibe-contained-in-dialog"
        className="sm:max-w-md"
        {...(finalFocus ? { finalFocus: () => finalFocus() ?? true } : {})}
      >
        <DialogHeader>
          <DialogTitle className="text-base leading-snug">Contained in…</DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            Choose the ticket whose branch already has all the work of{" "}
            <span className="font-medium text-foreground">“{item.title}”</span>. Until that one
            lands, this one waits without using an agent slot. Then it closes by itself, but only if
            Git finds all its commits.
          </DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <DialogPanel className="flex flex-col gap-4">
            <VibeTicketPicker
              label="Ticket"
              candidates={candidates}
              chosen={chosen}
              disabled={guard.hasAnyPending}
              onChange={(next) => {
                setChosen(next);
                setError(null);
              }}
            />
            <p
              ref={errorRef}
              role="alert"
              className={cn(VIBE_FIELD_ERROR_CLASS, "wrap-anywhere empty:hidden")}
            >
              {error}
            </p>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={guard.hasAnyPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={guard.hasAnyPending || candidates.length === 0}
            >
              {marked ? "Save" : "Mark as contained"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
