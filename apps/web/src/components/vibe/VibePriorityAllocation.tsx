import type { EnvironmentId, VibeItem } from "@t3tools/contracts";
import { hasVibePriorityAllocation, isVibeSchedulePriority } from "@t3tools/shared/vibeSchedule";
import { ChevronsUpIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

type AllocationFields = Pick<VibeItem, "priorityResourceAllocation" | "schedule">;

/** What the switch does, shown wherever it can be turned on. */
export const VIBE_PRIORITY_ALLOCATION_SUMMARY =
  "Goes ahead of ordinary tickets for agent slots, device resources and merges until it is done. If they are busy, Vibe pauses lower-ranked work and resumes it later.";

/** How the switch relates to a priority schedule on the same ticket. */
function describeAllocation(on: boolean, scheduled: boolean): string {
  if (!scheduled) return VIBE_PRIORITY_ALLOCATION_SUMMARY;
  return on
    ? "Its priority schedule grants this too once a run is due, even with the switch off."
    : "Its priority schedule grants this once a run is due. Turn the switch on to keep it if the schedule changes.";
}

/** Compact chip for a ticket that goes first. */
export function VibePriorityAllocationBadge({
  className,
}: {
  readonly className?: string | undefined;
}) {
  return (
    <span
      data-slot="vibe-priority-allocation-badge"
      title="Priority resource allocation: goes first for slots, device resources and merges"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-indigo-500/35 bg-indigo-500/12 px-1.5 py-0.5 text-micro font-semibold text-indigo-700 dark:text-indigo-300",
        className,
      )}
    >
      <ChevronsUpIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span aria-hidden="true">Goes first</span>
      <span className="sr-only">Priority resource allocation</span>
    </span>
  );
}

/**
 * Whether to show the chip: the ticket goes first, still has work ahead, and its schedule's
 * own Priority chip is not already on screen.
 */
export const showsVibePriorityAllocationBadge = (
  item: AllocationFields & Pick<VibeItem, "status">,
  schedulePriorityShown: boolean,
): boolean => item.status !== "done" && hasVibePriorityAllocation(item) && !schedulePriorityShown;

/** The switch with its explanation, for a new request or an existing ticket. */
export function VibePriorityAllocationField({
  checked,
  onChange,
  scheduled,
  disabled = false,
  heading = false,
}: {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  /** A priority schedule on the same ticket grants it already. */
  readonly scheduled: boolean;
  readonly disabled?: boolean;
  /** Styles the label like the other section headings of the ticket details. */
  readonly heading?: boolean;
}) {
  const id = useId();
  const label = (
    <label htmlFor={id} className={heading ? undefined : "text-xs font-medium text-foreground"}>
      Priority resource allocation
    </label>
  );
  return (
    <div
      data-slot="vibe-priority-allocation-field"
      className="flex items-center justify-between gap-3"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {heading ? (
            <>
              <ChevronsUpIcon className="size-3 text-muted-foreground" aria-hidden="true" />
              <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>{label}</h3>
            </>
          ) : (
            label
          )}
          {scheduled ? (
            <span
              data-slot="vibe-priority-allocation-granted"
              className="inline-flex shrink-0 items-center rounded-full border border-indigo-500/35 bg-indigo-500/12 px-1.5 py-0.5 text-micro font-semibold text-indigo-700 dark:text-indigo-300"
            >
              By schedule
            </span>
          ) : null}
        </div>
        <p id={`${id}-hint`} className="text-caption leading-snug text-muted-foreground">
          {describeAllocation(checked, scheduled)}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={`${id}-hint`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}

/** Item detail section for the ticket's own switch. */
export function VibeItemPriorityAllocationSection({
  environmentId,
  item,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: Pick<VibeItem, "itemId" | "updatedAt"> & AllocationFields;
  readonly disabled?: boolean;
}) {
  const updateItem = useAtomCommand(vibeEnvironment.updateItem, { reportFailure: false });
  const [pending, setPending] = useState<{ readonly on: boolean } | null>(null);
  const [receipt, setReceipt] = useState<{
    readonly on: boolean;
    readonly updatedAt: string;
  } | null>(null);
  const saveTail = useRef(Promise.resolve());
  // The save response can arrive before the board subscription publishes the updated item.
  const saved =
    receipt && receipt.updatedAt >= item.updatedAt
      ? receipt.on
      : item.priorityResourceAllocation === true;

  function save(on: boolean) {
    const choice = { on };
    setPending(choice);
    // Keep writes in input order when the switch is used again during a save.
    saveTail.current = saveTail.current.then(async () => {
      const result = await updateItem({
        environmentId,
        input: { itemId: item.itemId, priorityResourceAllocation: on },
      });
      if (result._tag === "Success") {
        setReceipt({
          on: result.value.priorityResourceAllocation === true,
          updatedAt: result.value.updatedAt,
        });
      } else {
        toastManager.add({
          type: "error",
          title: "Could not change this ticket's priority resource allocation",
        });
      }
      setPending((current) => (current === choice ? null : current));
    });
  }

  return (
    <section data-slot="vibe-item-priority-allocation-section">
      <VibePriorityAllocationField
        checked={pending?.on ?? saved}
        onChange={save}
        scheduled={isVibeSchedulePriority(item.schedule)}
        disabled={disabled}
        heading
      />
    </section>
  );
}
