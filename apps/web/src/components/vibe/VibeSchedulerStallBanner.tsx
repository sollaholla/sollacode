import type { VibeSchedulerStall } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AlertTriangleIcon } from "lucide-react";

import { formatChatTimestampTooltip } from "../../timestampFormat";
import { vibeSchedulerStallSubject, type VibeSchedulerStallBoard } from "./vibeSchedulerStall";

/**
 * Warns that a computer's Vibe scheduler is stuck, so none of its boards move.
 * `hostLabel` names the computer where several are shown together.
 */
export function VibeSchedulerStallBanner({
  stall,
  board,
  timestampFormat,
  hostLabel,
}: {
  readonly stall: VibeSchedulerStall;
  readonly board: VibeSchedulerStallBoard | null;
  readonly timestampFormat: TimestampFormat;
  readonly hostLabel?: string;
}) {
  return (
    <div
      data-testid="vibe-scheduler-stall-banner"
      role="alert"
      className="flex shrink-0 items-start gap-2 border-b border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-950 dark:text-rose-100 md:px-5"
    >
      <AlertTriangleIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-400"
      />
      <div className="min-w-0 space-y-0.5">
        <div className="font-semibold wrap-anywhere">
          Vibe{hostLabel ? ` on ${hostLabel}` : ""} has been stuck since{" "}
          {formatChatTimestampTooltip(stall.since, timestampFormat)}:{" "}
          {vibeSchedulerStallSubject(stall, board)}
        </div>
        <div className="text-rose-900/80 dark:text-rose-200/85">
          No board on {hostLabel ? "that" : "this"} computer moves on until it finishes. If this
          stays, restart Solla there.
        </div>
      </div>
    </div>
  );
}
