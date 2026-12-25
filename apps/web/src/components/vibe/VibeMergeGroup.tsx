import {
  VIBE_MERGE_GROUP_MAX_ITEMS,
  VIBE_MERGE_WAIT_REASON_MAX_LENGTH,
  type EnvironmentId,
  type VibeItem,
  type VibeItemId,
  type VibeMergeGroup,
  type VibeMergeGroupedItem,
  type VibeReleaseApprovalMode,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  formatVibeActor,
  formatVibeMergeGroupLabel,
  sameVibeWorkspacePath,
  vibeMergeGroupMates,
} from "@t3tools/shared/vibe";
import { CheckIcon, ClockIcon, Link2Icon } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";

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
import { Input } from "../ui/input";
import { usePendingActionGuard } from "./usePendingActionGuard";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_FIELD_ERROR_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
} from "./vibeFieldStyles";
import {
  vibeItemCanHoldMerge,
  vibeMergeAfterCandidates,
  type VibeMergeHoldAction,
} from "./VibeMergeHold";
import { VibeTicketPicker } from "./VibeTicketPicker";

type VibeGroupedItem = Pick<VibeItem, "itemId"> & { readonly mergeGroup: VibeMergeGroup };

/** Who a ticket merges with and why, in one line, such as "Merges together with Add login: …". */
export function describeVibeMergeGroup(item: VibeGroupedItem): string {
  const label = formatVibeMergeGroupLabel(item);
  return item.mergeGroup.reason ? `${label}: ${item.mergeGroup.reason}` : label;
}

/** Says which staged tickets a release leaves out until their group is ready, or `null`. */
export function describeVibeGroupedItems(
  items: ReadonlyArray<Pick<VibeMergeGroupedItem, "itemId" | "title" | "mergeGroup">>,
): string | null {
  if (items.length === 0) return null;
  const parts = items.map((item) => `"${item.title}" (${describeVibeMergeGroup(item)})`);
  return `Left out until their whole group is ready: ${parts.join("; ")}.`;
}

/** Whether a ticket can merge together with others. The board adds its own conditions. */
export function vibeItemCanGroupMerge(item: VibeItem): boolean {
  return (
    vibeItemCanHoldMerge(item) &&
    item.deployRecovery == null &&
    (item.schedule == null || item.schedule.kind === "once")
  );
}

/** Tickets on the board that `item` could merge together with, in board order. */
export function vibeMergeGroupCandidates(
  item: VibeItem,
  items: ReadonlyArray<VibeItem>,
): ReadonlyArray<VibeItem> {
  return vibeMergeAfterCandidates(item, items).filter(
    (other) =>
      vibeItemCanGroupMerge(other) &&
      (item.repositoryRoot == null ||
        other.repositoryRoot == null ||
        sameVibeWorkspacePath(item.repositoryRoot, other.repositoryRoot)),
  );
}

/** The quiet line a card shows while its ticket belongs to a merge group. */
export function VibeMergeGroupLine({ item }: { readonly item: VibeItem }) {
  if (item.mergeGroup == null || item.status === "done") return null;
  const text = describeVibeMergeGroup({ itemId: item.itemId, mergeGroup: item.mergeGroup });
  return (
    <span
      data-testid={`vibe-item-merge-group-${item.itemId}`}
      title={text}
      className="flex min-w-0 items-start gap-1.5 text-xs leading-relaxed text-muted-foreground"
    >
      <Link2Icon className="mt-1 size-3 shrink-0" aria-hidden="true" />
      <span className="line-clamp-2 min-w-0 wrap-anywhere">{text}</span>
    </span>
  );
}

/** Staged tickets a release leaves out because their group is not ready. */
export function VibeGroupedItemList({
  groupedItems,
}: {
  readonly groupedItems: ReadonlyArray<VibeMergeGroupedItem>;
}) {
  return (
    <ul className="flex flex-col divide-y divide-border/60 rounded-xl border border-border/75 bg-muted/20">
      {groupedItems.map((item) => (
        <li key={item.itemId} className="flex min-w-0 flex-col gap-0.5 px-3 py-2">
          <span className="wrap-anywhere text-xs font-medium leading-snug text-foreground">
            {item.title}
          </span>
          <span className="wrap-anywhere text-xs leading-relaxed text-muted-foreground">
            {describeVibeMergeGroup(item)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** What a card can do about its merge group. */
export interface VibeMergeGroupHandlers {
  readonly edit: (itemId: VibeItemId) => void;
  readonly undo: (item: VibeItem) => void;
}

/** The merge group entries for a card's menu. */
export function vibeMergeGroupActions(
  item: VibeItem,
  handlers: { readonly edit: () => void; readonly undo: () => void },
): ReadonlyArray<VibeMergeHoldAction> {
  if (item.mergeGroup == null) {
    return [
      {
        id: "merge-group",
        label: "Merge together…",
        icon: Link2Icon,
        onSelect: handlers.edit,
      },
    ];
  }
  return [
    {
      id: "merge-group",
      label: "Change merge group…",
      icon: Link2Icon,
      onSelect: handlers.edit,
    },
    {
      id: "undo-merge-group",
      label: "Undo merge group",
      icon: Link2Icon,
      onSelect: handlers.undo,
    },
  ];
}

/** The group in a ticket's details: who it merges with, who is ready, and what happens next. */
export function VibeMergeGroupSection({
  item,
  releaseApproval,
  disabled,
  onEdit,
  onUndo,
  onSendBack,
}: {
  readonly item: VibeItem;
  readonly releaseApproval: VibeReleaseApprovalMode;
  readonly disabled: boolean;
  /** Absent when this board's computer cannot change merge groups. */
  readonly onEdit?: ((trigger: HTMLElement) => void) | undefined;
  readonly onUndo?: (() => void) | undefined;
  /** Returns this passed ticket to its Builder. Absent when it does not wait for its group. */
  readonly onSendBack?: (() => void) | undefined;
}) {
  const { mergeGroup } = item;
  if (mergeGroup == null || item.status === "done") return null;
  return (
    <section
      aria-label="Merge group"
      data-testid="vibe-detail-merge-group"
      className="space-y-2 rounded-xl border border-border/75 bg-muted/30 p-3"
    >
      <div className="flex items-start gap-2">
        <Link2Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="wrap-anywhere text-xs font-medium leading-relaxed text-foreground">
            {mergeGroup.merging ? "Merging together with" : "Merges together with"}
          </p>
          <ul className="space-y-1">
            {vibeMergeGroupMates(item).map((mate) => (
              <li key={mate.itemId} className="flex min-w-0 items-start gap-1.5 text-xs">
                <span className="min-w-0 flex-1 wrap-anywhere leading-relaxed text-foreground">
                  {mate.title}
                </span>
                <span className="mt-px inline-flex shrink-0 items-center gap-1 text-caption leading-relaxed text-muted-foreground">
                  {mate.ready ? (
                    <CheckIcon className="size-3" aria-hidden="true" />
                  ) : (
                    <ClockIcon className="size-3" aria-hidden="true" />
                  )}
                  {mate.ready ? "Ready" : "Not ready yet"}
                </span>
              </li>
            ))}
          </ul>
          {mergeGroup.reason ? (
            <p className="wrap-anywhere text-xs leading-relaxed text-muted-foreground">
              {mergeGroup.reason}
            </p>
          ) : null}
          <p className="wrap-anywhere text-caption leading-relaxed text-muted-foreground">
            {mergeGroup.setBy ? `Set by ${formatVibeActor(mergeGroup.setBy, "you")}. ` : null}
            They are checked as one combined state and land in one step, or none lands.{" "}
            {releaseApproval === "auto"
              ? "Once all have passed, they merge by themselves."
              : "Once all have passed, you ship them together."}
          </p>
        </div>
      </div>
      {onEdit || onUndo || onSendBack ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {onEdit ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={(event) => onEdit(event.currentTarget)}
            >
              Change
            </Button>
          ) : null}
          {onUndo ? (
            <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onUndo}>
              Undo group
            </Button>
          ) : null}
          {onSendBack ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              title="Return this ticket to its Builder. The others keep their passed reviews."
              onClick={onSendBack}
            >
              Send back
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Sets, changes or undoes a merge group. Mount it with a `key` per ticket while it is open. */
export function VibeMergeGroupDialog({
  environmentId,
  item,
  items,
  releaseApproval,
  finalFocus,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: VibeItem;
  /** Every ticket on the board. */
  readonly items: ReadonlyArray<VibeItem>;
  readonly releaseApproval: VibeReleaseApprovalMode;
  readonly finalFocus?: (() => HTMLElement | null) | undefined;
  readonly onClose: () => void;
}) {
  const setMergeGroup = useAtomCommand(vibeEnvironment.setMergeGroup, { reportFailure: false });
  const clearMergeGroup = useAtomCommand(vibeEnvironment.clearMergeGroup, { reportFailure: false });
  const guard = usePendingActionGuard();
  const id = useId();
  const current = item.mergeGroup ?? null;
  const [mates, setMates] = useState<ReadonlySet<VibeItemId>>(
    () => new Set(vibeMergeGroupMates(item).map((mate) => mate.itemId)),
  );
  const [reason, setReason] = useState(current?.reason ?? "");
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const candidates = useMemo(() => vibeMergeGroupCandidates(item, items), [item, items]);
  const chosen = candidates.filter((candidate) => mates.has(candidate.itemId));

  const finish = (result: Awaited<ReturnType<typeof setMergeGroup>>, fallback: string) => {
    if (result._tag !== "Failure") {
      onClose();
      return;
    }
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback,
    );
    errorRef.current?.scrollIntoView({ block: "nearest" });
  };
  const save = () => {
    if (chosen.length === 0) {
      setError("Choose at least one ticket.");
      return;
    }
    if (chosen.length >= VIBE_MERGE_GROUP_MAX_ITEMS) {
      setError(`Choose at most ${VIBE_MERGE_GROUP_MAX_ITEMS - 1} tickets.`);
      return;
    }
    void guard.run("save", async () => {
      setError(null);
      const trimmed = reason.trim();
      finish(
        await setMergeGroup({
          environmentId,
          input: {
            itemId: item.itemId,
            itemIds: chosen.map((candidate) => candidate.itemId),
            ...(trimmed ? { reason: trimmed } : {}),
          },
        }),
        "Could not group these tickets. Check your connection and try again.",
      );
    });
  };
  const undo = () =>
    void guard.run("save", async () => {
      setError(null);
      finish(
        await clearMergeGroup({ environmentId, input: { itemId: item.itemId } }),
        "Could not undo the group. Check your connection and try again.",
      );
    });
  const toggle = (itemId: VibeItemId, checked: boolean) => {
    const next = new Set(mates);
    if (checked) next.add(itemId);
    else next.delete(itemId);
    setMates(next);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !guard.hasAnyPending) onClose();
      }}
    >
      <DialogPopup
        data-testid="vibe-merge-group-dialog"
        className="sm:max-w-md"
        {...(finalFocus ? { finalFocus: () => finalFocus() ?? true } : {})}
      >
        <DialogHeader>
          <DialogTitle className="text-base leading-snug">
            {current ? "Change merge group" : "Merge together…"}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            Choose what merges together with{" "}
            <span className="font-medium text-foreground">“{item.title}”</span>. They are checked as
            one and land in one step, or none lands.
            {item.status === "merging" || current?.merging
              ? " The merge under way stops first."
              : null}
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
            {candidates.length === 0 ? (
              <p className={VIBE_FIELD_HELPER_CLASS}>
                There is no other open ticket on this board that can merge together with it.
              </p>
            ) : (
              <VibeTicketPicker
                tickets={candidates}
                chosen={mates}
                disabled={guard.hasAnyPending}
                unavailable={(ticket) =>
                  ticket.mergeGroup != null && ticket.mergeGroup.groupId !== current?.groupId
                    ? "In another group"
                    : null
                }
                onToggle={toggle}
              />
            )}
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${id}-reason`} className={VIBE_FIELD_LABEL_CLASS}>
                Reason (optional)
              </label>
              <Input
                id={`${id}-reason`}
                size="sm"
                value={reason}
                maxLength={VIBE_MERGE_WAIT_REASON_MAX_LENGTH}
                placeholder="The page needs the new field"
                disabled={guard.hasAnyPending}
                onChange={(event) => setReason(event.target.value)}
                className={VIBE_COMPACT_INPUT_CLASS}
                inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
              />
            </div>
            <p className={VIBE_FIELD_HELPER_CLASS}>
              Each ticket is still built and reviewed on its own. One that passes first waits in
              Staged without using an agent slot.
              {releaseApproval === "manual" ? " Shipping them still needs your approval." : null}
            </p>
            <p
              ref={errorRef}
              role="alert"
              className={cn(VIBE_FIELD_ERROR_CLASS, "wrap-anywhere empty:hidden")}
            >
              {error}
            </p>
          </DialogPanel>
          <DialogFooter>
            {current ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="sm:me-auto"
                disabled={guard.hasAnyPending}
                onClick={undo}
              >
                Undo group
              </Button>
            ) : null}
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
              {current ? "Save" : "Merge together"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
