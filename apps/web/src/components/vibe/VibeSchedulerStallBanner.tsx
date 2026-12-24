import type { VibeSchedulerStall } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AlertTriangleIcon } from "lucide-react";

import { formatChatTimestampTooltip } from "../../timestampFormat";
import { VibeBoardStrip } from "./VibeBoardStrip";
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
    <VibeBoardStrip
      data-testid="vibe-scheduler-stall-banner"
      role="alert"
      tone="rose"
      icon={<AlertTriangleIcon aria-hidden="true" className="size-4" />}
      title={
        <>
          Vibe{hostLabel ? ` on ${hostLabel}` : ""} has been stuck since{" "}
          {formatChatTimestampTooltip(stall.since, timestampFormat)}:{" "}
          {vibeSchedulerStallSubject(stall, board)}
        </>
      }
      detail={
        <>
          No board on {hostLabel ? "that" : "this"} computer moves on until it finishes. If this
          stays, restart Solla there.
        </>
      }
    />
  );
}
