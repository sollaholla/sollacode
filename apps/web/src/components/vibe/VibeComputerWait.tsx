import type { VibeItem } from "@t3tools/contracts";
import { describeVibeComputerWait } from "@t3tools/shared/vibe";
import { ClockIcon, RotateCcwIcon } from "lucide-react";

import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

type ComputerWait = NonNullable<VibeItem["computerWait"]>;

/**
 * What a card says while its ticket waits for a busy computer. The ticket goes on by itself, so
 * this looks like any other status line and not like a warning.
 */
export function VibeComputerWaitLine({
  itemId,
  wait,
  nowMs,
}: {
  readonly itemId: VibeItem["itemId"];
  readonly wait: ComputerWait;
  readonly nowMs: number;
}) {
  return (
    <div
      data-testid={`vibe-item-computer-wait-${itemId}`}
      className="flex min-w-0 items-start gap-1.5 text-xs leading-relaxed text-muted-foreground"
    >
      <ClockIcon className="mt-1 size-3 shrink-0" aria-hidden="true" />
      <p className="min-w-0 wrap-anywhere tabular-nums">{describeVibeComputerWait(wait, nowMs)}</p>
    </div>
  );
}

/** The same wait in a ticket's details, with a way to check again without waiting for the next try. */
export function VibeComputerWaitSection({
  wait,
  nowMs,
  disabled,
  onRetry,
}: {
  readonly wait: ComputerWait;
  readonly nowMs: number;
  readonly disabled: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <section
      aria-label="Waiting for this computer"
      data-testid="vibe-detail-computer-wait"
      className="space-y-2 rounded-xl border border-border bg-muted/40 p-3"
    >
      <div className="flex items-start gap-2">
        <ClockIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <p className="min-w-0 flex-1 wrap-anywhere text-xs leading-relaxed tabular-nums text-foreground">
          {describeVibeComputerWait(wait, nowMs)}
        </p>
      </div>
      <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onRetry}>
        <RotateCcwIcon className="size-3" aria-hidden="true" />
        Retry now
      </Button>
    </section>
  );
}

/** Confirms Retry now on a waiting ticket: until the check answers, the ticket looks the same. */
export function announceVibeComputerCheck(item: Pick<VibeItem, "title">) {
  toastManager.add({
    type: "success",
    title: `Checking "${item.title}" again`,
    description: "It carries on by itself once the check answers.",
  });
}
