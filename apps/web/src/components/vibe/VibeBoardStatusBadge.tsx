import {
  formatVibeBoardDisplayStatusTitle,
  type VibeBoardDisplayStatus,
} from "@t3tools/client-runtime/state/vibe-board-status";
import type { VibeGrade } from "@t3tools/contracts";
import {
  AlertTriangleIcon,
  CircleDashedIcon,
  ClockIcon,
  CloudUploadIcon,
  CompassIcon,
  FolderIcon,
  GitBranchIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  RocketIcon,
  WifiOffIcon,
} from "lucide-react";
import { useState, type RefObject } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { TOOLBAR_CONTROL_OUTLINE_SURFACE } from "../ui/toolbar-control";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface VibeBoardStatusBadgeProps {
  /** `null` while the board overview snapshot is still hydrating. */
  readonly status: VibeBoardDisplayStatus | null;
  /**
   * When true (default), wraps the badge in a keyboard-focusable accessible Tooltip.
   * Pass `false` when rendering inside an interactive container such as a card `<button>`.
   */
  readonly interactiveTooltip?: boolean;
  /** Optional click handler that turns the badge into a button (for example, opening the Deploy tab while deploying). */
  readonly onClick?: (() => void) | undefined;
  readonly className?: string;
  /**
   * The status is still unknown because the environment's connection is down
   * or keeps dropping: say so instead of "Loading".
   */
  readonly unreachable?: boolean;
}

function StatusIcon({ kind }: { readonly kind: VibeBoardDisplayStatus["kind"] }) {
  if (kind === "deploy-paused") {
    return <PauseCircleIcon className="size-3 shrink-0" aria-hidden="true" />;
  }
  if (kind === "deploying") {
    return <CloudUploadIcon className="size-3 shrink-0" aria-hidden="true" />;
  }
  if (kind === "held") {
    return <AlertTriangleIcon className="size-3 shrink-0" aria-hidden="true" />;
  }
  if (kind === "waiting") return <ClockIcon className="size-3 shrink-0" aria-hidden="true" />;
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
  onClick,
  className,
  unreachable = false,
}: VibeBoardStatusBadgeProps) {
  if (status === null && unreachable) {
    return (
      <span
        data-testid="vibe-board-status-unreachable"
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/12 px-2 py-0.5 text-caption font-medium text-amber-700 dark:text-amber-300",
          className,
        )}
      >
        <WifiOffIcon className="size-3 shrink-0" aria-hidden="true" />
        <span aria-hidden="true">Reconnecting</span>
        <span className="sr-only">Board status unavailable until the connection is back</span>
      </span>
    );
  }
  if (status === null) {
    return (
      <span
        data-testid="vibe-board-status-loading"
        aria-label="Loading board status"
        aria-busy="true"
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-caption font-medium text-muted-foreground",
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
    "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-caption font-medium",
    {
      "deploy-paused": onClick
        ? "border border-amber-500/35 bg-amber-500/15 text-amber-800 transition-colors hover:bg-amber-500/25 dark:text-amber-300"
        : "border border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300",
      deploying: onClick
        ? "bg-sky-500/12 text-sky-700 transition-colors hover:bg-sky-500/20 dark:text-sky-300"
        : "bg-sky-500/12 text-sky-700 dark:text-sky-300",
      held: onClick
        ? "border border-amber-500/35 bg-amber-500/15 text-amber-800 transition-colors hover:bg-amber-500/25 dark:text-amber-300"
        : "border border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300",
      waiting: cn(
        "bg-violet-500/12 text-violet-800 dark:text-violet-300",
        onClick && "transition-colors hover:bg-violet-500/20",
      ),
      running: onClick
        ? "bg-emerald-500/12 text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
        : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
      paused: onClick
        ? "bg-amber-500/12 text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
        : "bg-amber-500/12 text-amber-700 dark:text-amber-300",
      idle: onClick
        ? "bg-muted text-muted-foreground transition-colors hover:bg-muted/80"
        : "bg-muted text-muted-foreground",
    }[status.kind],
    onClick
      ? "relative cursor-pointer focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9"
      : interactiveTooltip && "cursor-default focus-visible:outline-2 focus-visible:outline-ring",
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
          onClick ? (
            <button
              type="button"
              data-testid="vibe-board-status-badge"
              data-status-kind={status.kind}
              data-draining={status.isDraining ? "true" : undefined}
              aria-label={description}
              onClick={onClick}
              className={badgeClassName}
            />
          ) : (
            <span
              tabIndex={0}
              role="status"
              data-testid="vibe-board-status-badge"
              data-status-kind={status.kind}
              data-draining={status.isDraining ? "true" : undefined}
              aria-label={description}
              className={badgeClassName}
            />
          )
        }
      >
        <StatusIcon kind={status.kind} />
        {status.label}
      </TooltipTrigger>
      <TooltipPopup>{description}</TooltipPopup>
    </Tooltip>
  );
}

export interface VibeBoardStatusLightProps {
  readonly status: VibeBoardDisplayStatus;
  readonly open?: boolean | undefined;
  readonly triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  readonly maxConcurrentAgents?: number | undefined;
  readonly targetGrade?: VibeGrade | undefined;
  readonly autoDequeue?: boolean | undefined;
  readonly usesWorktrees?: boolean | undefined;
  readonly boardSteeringActive?: boolean | undefined;
  readonly failedDeployCount?: number | undefined;
  readonly onOpenDeployments?: (() => void) | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly className?: string | undefined;
}

const STATUS_LIGHT_DOT_CLASS: Record<VibeBoardDisplayStatus["kind"], string> = {
  "deploy-paused": "bg-amber-500 ring-[3px] ring-amber-500/25",
  deploying: "bg-sky-500 ring-[3px] ring-sky-500/25",
  held: "bg-amber-500 ring-[3px] ring-amber-500/25",
  waiting: "bg-violet-500 ring-[3px] ring-violet-500/25",
  running: "bg-emerald-500 ring-[3px] ring-emerald-500/25",
  paused: "bg-amber-500 ring-[3px] ring-amber-500/25",
  idle: "bg-muted-foreground/55 ring-[3px] ring-muted-foreground/15",
};

const STATUS_LIGHT_SURFACE_CLASS: Record<VibeBoardDisplayStatus["kind"], string> = {
  "deploy-paused": "border-amber-500/45 bg-amber-500/15 hover:bg-amber-500/22",
  deploying: "border-sky-500/35 bg-sky-500/10 hover:bg-sky-500/18",
  held: "border-amber-500/45 bg-amber-500/15 hover:bg-amber-500/22",
  waiting: "border-violet-500/35 bg-violet-500/10 hover:bg-violet-500/18",
  running: "border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/18",
  paused: "border-amber-500/35 bg-amber-500/10 hover:bg-amber-500/18",
  idle: TOOLBAR_CONTROL_OUTLINE_SURFACE,
};

const STATUS_POPOVER_ACCENT_CLASS: Record<VibeBoardDisplayStatus["kind"], string> = {
  "deploy-paused": "text-amber-700 dark:text-amber-300",
  deploying: "text-sky-700 dark:text-sky-300",
  held: "text-amber-700 dark:text-amber-300",
  waiting: "text-violet-800 dark:text-violet-300",
  running: "text-emerald-700 dark:text-emerald-300",
  paused: "text-amber-700 dark:text-amber-300",
  idle: "text-muted-foreground",
};

/**
 * Compact tappable status indicator light for mobile Vibe board headers.
 * Tapping opens a small popover with full status details, live board
 * telemetry, and a contextual deployment drill-down without inflating header
 * chrome or running continuous animations.
 */
export function VibeBoardStatusLight({
  status,
  open: controlledOpen,
  triggerRef,
  maxConcurrentAgents,
  targetGrade,
  autoDequeue,
  usesWorktrees,
  boardSteeringActive = false,
  failedDeployCount = 0,
  onOpenDeployments,
  onOpenChange,
  className,
}: VibeBoardStatusLightProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;

  const handleOpenChange = (nextOpen: boolean) => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(nextOpen);
    }
    onOpenChange?.(nextOpen);
  };

  const description = formatVibeBoardDisplayStatusTitle(status);
  const showDeployAction =
    onOpenDeployments !== undefined &&
    (status.kind === "deploying" || status.kind === "deploy-paused" || failedDeployCount > 0);
  const deployActionLabel =
    failedDeployCount > 0
      ? "View deploy failure"
      : status.kind === "deploy-paused"
        ? "View paused deploy"
        : "Open deployments";

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            data-testid="vibe-board-status-light"
            data-status-kind={status.kind}
            data-draining={status.isDraining ? "true" : undefined}
            aria-label={`Board status: ${status.label}. ${description}`}
            className={cn(
              "relative inline-flex size-7 shrink-0 items-center justify-center rounded-[10px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9",
              STATUS_LIGHT_SURFACE_CLASS[status.kind],
              className,
            )}
          />
        }
      >
        <span
          aria-hidden="true"
          className={cn("size-2.5 rounded-full", STATUS_LIGHT_DOT_CLASS[status.kind])}
        />
      </PopoverTrigger>
      <PopoverPopup
        data-testid="vibe-board-status-popover"
        side="bottom"
        align="end"
        sideOffset={6}
        className="w-[min(18rem,calc(100vw-1rem))] md:hidden"
        viewportClassName="p-3"
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div
              className={cn(
                "flex min-w-0 items-center gap-1.5 text-xs font-semibold",
                STATUS_POPOVER_ACCENT_CLASS[status.kind],
              )}
            >
              <span
                aria-hidden="true"
                className={cn("size-2 shrink-0 rounded-full", STATUS_LIGHT_DOT_CLASS[status.kind])}
              />
              <StatusIcon kind={status.kind} />
              <span>{status.label}</span>
            </div>
            {usesWorktrees !== undefined ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-micro font-medium text-muted-foreground">
                {usesWorktrees ? (
                  <>
                    <GitBranchIcon className="size-2.5 shrink-0" aria-hidden="true" />
                    Worktrees
                  </>
                ) : (
                  <>
                    <FolderIcon className="size-2.5 shrink-0" aria-hidden="true" />
                    Shared folder
                  </>
                )}
              </span>
            ) : null}
          </div>

          <p className="text-xs leading-snug text-muted-foreground">{description}</p>

          <div className="flex flex-wrap items-center gap-1.5 text-caption">
            {maxConcurrentAgents !== undefined ? (
              <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/35 px-1.5 py-0.5 font-medium tabular-nums text-foreground">
                {status.activeAgents}/{maxConcurrentAgents}{" "}
                {maxConcurrentAgents === 1 ? "agent" : "agents"}
              </span>
            ) : null}
            {targetGrade !== undefined ? (
              <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/35 px-1.5 py-0.5 font-medium text-foreground">
                Target {targetGrade}
              </span>
            ) : null}
            {autoDequeue !== undefined ? (
              <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/35 px-1.5 py-0.5 font-medium text-muted-foreground">
                Queue: {autoDequeue ? "Auto" : "Manual"}
              </span>
            ) : null}
            {boardSteeringActive ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/12 px-1.5 py-0.5 font-medium text-sky-700 dark:text-sky-300">
                <CompassIcon className="size-2.5 shrink-0" aria-hidden="true" />
                Steering
              </span>
            ) : null}
            {failedDeployCount > 0 ? (
              <span className="inline-flex items-center rounded-md border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 font-medium text-rose-700 dark:text-rose-300">
                Deploy failed
              </span>
            ) : null}
          </div>

          {showDeployAction ? (
            <div className="border-t border-border/60 pt-2">
              <Button
                type="button"
                size="xs"
                variant="secondary"
                className={cn(
                  "h-7 w-full gap-1.5",
                  failedDeployCount > 0
                    ? "border border-rose-500/40 bg-rose-500/12 text-rose-800 hover:bg-rose-500/20 dark:text-rose-200"
                    : status.kind === "deploy-paused"
                      ? "border border-amber-500/40 bg-amber-500/12 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
                      : "border border-sky-500/40 bg-sky-500/12 text-sky-800 hover:bg-sky-500/20 dark:text-sky-200",
                )}
                onClick={() => {
                  handleOpenChange(false);
                  onOpenDeployments?.();
                }}
              >
                <RocketIcon className="size-3 shrink-0" aria-hidden="true" />
                <span>{deployActionLabel}</span>
              </Button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
