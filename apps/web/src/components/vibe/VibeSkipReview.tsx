import type { EnvironmentId, VibeItem } from "@t3tools/contracts";
import { SkipForwardIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

/** What the switch does, shown wherever Skip review can be toggled. */
export const VIBE_SKIP_REVIEW_SUMMARY =
  "Goes straight to Staged when the Builder hands in, without a Reviewer round. Never auto-merges on its own.";

/** Whether the owner can toggle Skip review in this status. */
export const canEditVibeSkipReview = (status: VibeItem["status"]): boolean =>
  status !== "merging" && status !== "done";

function describeSkipReview(status?: VibeItem["status"]): string {
  if (status === "merging" || status === "done") {
    return "Skip review cannot be changed while this ticket is merging or done.";
  }
  if (status === "reviewing") {
    return "Goes straight to Staged on Builder hand-in without a Reviewer round. The current review round finishes as usual; turning this on applies to any subsequent hand-in.";
  }
  return VIBE_SKIP_REVIEW_SUMMARY;
}

/** Compact chip for a ticket that skips review (or skipped review in Release). */
export function VibeSkipReviewBadge({
  label = "Skip review",
  className,
}: {
  readonly label?: string | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <span
      data-slot="vibe-skip-review-badge"
      title={
        label === "Review skipped"
          ? "Review skipped: this ticket bypassed the Reviewer stage and has no Reviewer grades"
          : `Skip review: ${VIBE_SKIP_REVIEW_SUMMARY}`
      }
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-violet-500/35 bg-violet-500/12 px-1.5 py-0.5 text-micro font-semibold text-violet-700 dark:text-violet-300",
        className,
      )}
    >
      <SkipForwardIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

/** Whether to show the compact Skip review badge on a board card or item header. */
export const showsVibeSkipReviewBadge = (item: Pick<VibeItem, "status" | "skipReview">): boolean =>
  item.status !== "done" && item.skipReview === true;

/** The Skip review switch with its explanation, for a new request or an existing ticket. */
export function VibeSkipReviewField({
  checked,
  onChange,
  status,
  disabled = false,
  heading = false,
}: {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly status?: VibeItem["status"] | undefined;
  readonly disabled?: boolean;
  /** Styles the label like the other section headings of the ticket details. */
  readonly heading?: boolean;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const label = (
    <label
      id={labelId}
      htmlFor={id}
      className={heading ? undefined : "text-xs font-medium text-foreground"}
    >
      Skip review
    </label>
  );
  return (
    <div data-slot="vibe-skip-review-field" className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {heading ? (
            <>
              <SkipForwardIcon className="size-3 text-muted-foreground" aria-hidden="true" />
              <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>{label}</h3>
            </>
          ) : (
            label
          )}
        </div>
        <p id={`${id}-hint`} className="text-caption leading-snug text-muted-foreground">
          {describeSkipReview(status)}
        </p>
      </div>
      <Switch
        id={id}
        aria-labelledby={labelId}
        aria-describedby={`${id}-hint`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}

/** Item detail section for the ticket's own Skip review switch. */
export function VibeItemSkipReviewSection({
  environmentId,
  item,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: Pick<VibeItem, "itemId" | "status" | "skipReview" | "updatedAt">;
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
    receipt && receipt.updatedAt >= item.updatedAt ? receipt.on : item.skipReview === true;
  const locked = !canEditVibeSkipReview(item.status);

  function save(on: boolean) {
    if (locked) return;
    const choice = { on };
    setPending(choice);
    // Keep writes in input order when the switch is used again during a save.
    saveTail.current = saveTail.current.then(async () => {
      const result = await updateItem({
        environmentId,
        input: { itemId: item.itemId, skipReview: on },
      });
      if (result._tag === "Success") {
        setReceipt({
          on: result.value.skipReview === true,
          updatedAt: result.value.updatedAt,
        });
      } else {
        toastManager.add({
          type: "error",
          title: "Could not change this ticket's skip-review setting",
        });
      }
      setPending((current) => (current === choice ? null : current));
    });
  }

  return (
    <section data-slot="vibe-item-skip-review-section">
      <VibeSkipReviewField
        checked={pending?.on ?? saved}
        onChange={save}
        status={item.status}
        disabled={disabled || locked}
        heading
      />
    </section>
  );
}
