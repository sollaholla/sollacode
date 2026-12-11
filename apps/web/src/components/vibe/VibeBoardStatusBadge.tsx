import {
  formatVibeBoardDisplayStatusTitle,
  type VibeBoardDisplayStatus,
} from "@t3tools/client-runtime/state/vibe-board-status";
import { CircleDashedIcon, CloudUploadIcon, PauseCircleIcon, PlayCircleIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface VibeBoardStatusBadgeProps {
  /** `null` while the board overview snapshot is still hydrating. */
  readonly status: VibeBoardDisplayStatus | null;
  /**
   * When true (default), wraps the badge in a keyboard-focusable accessible Tooltip.
   * Pass `false` when rendering inside an interactive container such as a card `<button>`.
   */
  readonly interactiveTooltip?: boolean;
  readonly className?: string;
}

function StatusIcon({ kind }: { readonly kind: VibeBoardDisplayStatus["kind"] }) {
  if (kind === "deploying") {
    return <CloudUploadIcon className="size-3 shrink-0" aria-hidden="true" />;
  }
  if (kind === "running") {
    return <PlayCircleIcon className="size-3 shrink-0" aria-hidden="true" />;
  }
  if (kind === "paused") {
    return <PauseCircleIcon className="size-3 shrink-0" aria-hidden="true" />;
  }
  return <CircleDashedIcon className="size-3 shrink-0" aria-hidden="true" />;
}

/**
 * Shared Vibe board status badge used on both the Vibe Overview cards and the
 * Vibe Board header so iconography, colors, draining state, and accessibility
 * stay consistent across views and viewports.
 */
export function VibeBoardStatusBadge({
  status,
  interactiveTooltip = true,
  className,
}: VibeBoardStatusBadgeProps) {
  if (status === null) {
    return (
      <span
        data-testid="vibe-board-status-loading"
        aria-label="Loading board status"
        aria-busy="true"
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground",
          className,
        )}
      >
        <CircleDashedIcon className="size-3 shrink-0 opacity-60" aria-hidden="true" />
        Loading
      </span>
    );
  }

  const description = formatVibeBoardDisplayStatusTitle(status);
  const badgeClassName = cn(
    "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
    {
      deploying: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
      running: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
      paused: "bg-amber-500/12 text-amber-700 dark:text-amber-300",
      idle: "bg-muted text-muted-foreground",
    }[status.kind],
    interactiveTooltip && "cursor-default focus-visible:outline-2 focus-visible:outline-ring",
    className,
  );

  if (!interactiveTooltip) {
    return (
      <span
        data-testid="vibe-board-status-badge"
        data-status-kind={status.kind}
        data-draining={status.isDraining ? "true" : undefined}
        className={badgeClassName}
      >
        <StatusIcon kind={status.kind} />
        <span aria-hidden="true">{status.label}</span>
        <span className="sr-only">{description}</span>
      </span>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            role="status"
            data-testid="vibe-board-status-badge"
            data-status-kind={status.kind}
            data-draining={status.isDraining ? "true" : undefined}
            aria-label={description}
            className={badgeClassName}
          />
        }
      >
        <StatusIcon kind={status.kind} />
        {status.label}
      </TooltipTrigger>
      <TooltipPopup>{description}</TooltipPopup>
    </Tooltip>
  );
}
