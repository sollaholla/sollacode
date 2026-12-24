import {
  resolveThreadProviderDriverKind,
  type ProviderDescriptorLike,
} from "@t3tools/shared/providerDriver";
import {
  AlarmClockIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  ClockIcon,
  GitBranchIcon,
  HourglassIcon,
  LayersIcon,
  MessageSquareIcon,
  PauseIcon,
  ServerIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import type { ProviderInstanceEntry } from "../../../providerInstances";
import type { WorkingSideChatActivity } from "../../../sideChat";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import type { SidebarThreadSummary } from "../../../types";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import {
  formatWorkingDurationLabel,
  msUntilWorkingDurationLabelChanges,
  resolveSettledTimestamp,
} from "../../Sidebar.logic";
import { ThreadProvenanceIndicators } from "../../ThreadStatusIndicators";
import { resolveSnoozePresets, type SnoozePreset } from "../../Sidebar.snooze";
import { describeSwipeAction, type SidebarSwipeAction } from "../../sidebarRowSwipe";
import type { SidebarRowSwipeState } from "../../useSidebarRowSwipe";
import { ProjectFavicon } from "../../ProjectFavicon";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { TerminalSessionIcon } from "../../chat/TerminalSessionIcon";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { TooltipPopup } from "../../ui/tooltip";

function compactSidebarTimeLabel(label: string): string {
  if (label === "just now") return "now";
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

export function threadTimeLabel(thread: SidebarThreadSummary): string {
  const timestamp = thread.latestUserMessageAt ?? thread.updatedAt;
  return compactSidebarTimeLabel(formatRelativeTimeLabel(timestamp));
}

// Settled rows read "how long ago did this wrap up", matching their sort
// key: both go through resolveSettledTimestamp so label and order can't
// disagree.
export function settledTimeLabel(thread: SidebarThreadSummary): string {
  const timestamp = resolveSettledTimestamp(thread);
  return timestamp === null ? "" : compactSidebarTimeLabel(formatRelativeTimeLabel(timestamp));
}

export function latestTurnDiff(
  thread: SidebarThreadSummary,
): { insertions: number; deletions: number } | null {
  // Shells don't carry checkpoint summaries; diff stats render only when the
  // shell projection grows them. Kept as a seam so the row layout is ready.
  void thread;
  return null;
}

// Floats at the row's right edge, vertically centered, while the jump
// modifier is held. An overlay pill instead of an inline slot: the hint
// must neither displace the status/time label (holding ⌘ used to blank
// out "Working") nor shift any layout when it appears. pointer-events-none
// so it never swallows clicks meant for the settle/un-settle buttons it
// can overlap.
export function JumpHintBadge(props: { label: string }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute right-1.5 top-1/2 z-10 inline-flex h-5 -translate-y-1/2 items-center rounded-full border border-border bg-background/95 px-1.5 font-mono text-micro font-medium tracking-tight text-foreground "
    >
      {props.label}
    </span>
  );
}

export function WorkingActivityCounts(props: { terminalCount: number; sideChatCount: number }) {
  const showTerminal = props.terminalCount > 0;
  const showSideChat = props.sideChatCount > 0;
  if (!showTerminal && !showSideChat) {
    return null;
  }
  return (
    <span className="inline-flex items-center gap-1 font-medium">
      {showTerminal ? (
        <span
          className="inline-flex items-center gap-0.5"
          title={
            props.terminalCount === 1
              ? "1 terminal is working"
              : `${props.terminalCount} terminals are working`
          }
        >
          <TerminalSessionIcon className="size-3.5" working={false} />
          <span>{props.terminalCount}</span>
        </span>
      ) : null}
      {showTerminal && showSideChat ? (
        <span aria-hidden className="opacity-70">
          •
        </span>
      ) : null}
      {showSideChat ? (
        <span
          className="inline-flex items-center gap-0.5"
          title={
            props.sideChatCount === 1
              ? "1 side chat is working"
              : `${props.sideChatCount} side chats are working`
          }
        >
          <MessageSquareIcon aria-hidden className="size-3.5" />
          <span>{props.sideChatCount}</span>
        </span>
      ) : null}
    </span>
  );
}

// Self-ticking so only this span re-renders, not the whole row, and only when
// its label changes: each second for the first minute, then each minute.
export function WorkingDuration(props: { startedAt: string | null }) {
  const startedMs = props.startedAt !== null ? Date.parse(props.startedAt) : Number.NaN;
  const [, setTick] = useState(0);
  useEffect(() => {
    if (Number.isNaN(startedMs)) return;
    let id: number | undefined;
    const schedule = () => {
      // A few ms past the boundary, so the label has changed when it renders.
      const delayMs = msUntilWorkingDurationLabelChanges(Date.now() - startedMs) + 5;
      id = window.setTimeout(() => {
        setTick((tick) => tick + 1);
        schedule();
      }, delayMs);
    };
    schedule();
    return () => window.clearTimeout(id);
  }, [startedMs]);
  if (Number.isNaN(startedMs)) return null;
  return (
    <span className="font-mono tabular-nums">
      {formatWorkingDurationLabel(Date.now() - startedMs)}
    </span>
  );
}

export function SidebarV2ThreadTooltip({
  thread,
  projectTitle,
  projectCwd,
  environmentLabel,
  driverKind,
  modelInstanceId,
  modelLabel,
  branchMismatch,
  sideChatActivity,
  providerEntryByInstanceId,
  fallbackProviders,
  isSharedMode = false,
}: {
  thread: SidebarThreadSummary;
  projectTitle: string | null;
  projectCwd: string | null;
  environmentLabel: string | null;
  driverKind: ProviderInstanceEntry["driverKind"] | null;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  sideChatActivity: WorkingSideChatActivity | null;
  providerEntryByInstanceId: ReadonlyMap<string, ProviderInstanceEntry>;
  fallbackProviders: ReadonlyArray<ProviderDescriptorLike>;
  isSharedMode?: boolean;
}) {
  const recentSideChats = sideChatActivity ? sideChatActivity.recentRequests.slice(0, 3) : [];
  return (
    <TooltipPopup
      side="right"
      align="start"
      sideOffset={4}
      variant="glass"
      className="max-w-80 text-left whitespace-normal"
    >
      <div className="flex min-w-0 max-w-80 flex-col gap-2 px-0.5 py-1.5">
        <div className="min-w-0 truncate text-xs leading-none font-medium text-foreground">
          {thread.title}
        </div>
        <div className="grid gap-1.5 pl-0.5 text-xs text-muted-foreground">
          {projectTitle ? (
            <div className="flex min-w-0 items-center gap-2">
              <ProjectFavicon
                environmentId={thread.environmentId}
                cwd={projectCwd ?? ""}
                projectName={projectTitle}
                className="size-3.5 shrink-0"
              />
              <ThreadProvenanceIndicators thread={thread} />
              <div className="min-w-0 truncate text-foreground/75">{projectTitle}</div>
            </div>
          ) : null}
          {environmentLabel ? (
            <div className="flex min-w-0 items-center gap-2">
              <ServerIcon className="size-3 shrink-0 stroke-muted-foreground" />
              <div className="min-w-0 truncate text-foreground/75">{environmentLabel}</div>
            </div>
          ) : null}
          {thread.branch ? (
            <div className="flex min-w-0 items-center gap-2">
              <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
              <div className="min-w-0 truncate text-foreground/75">{thread.branch}</div>
            </div>
          ) : null}
          {branchMismatch ? (
            <div className="flex min-w-0 items-start gap-2 text-warning">
              <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
              <div className="min-w-0 flex-1 wrap-break-word leading-5">
                You're currently checked out on another branch.
              </div>
            </div>
          ) : null}
          {driverKind ? (
            <div className="flex min-w-0 items-center gap-2">
              <ProviderInstanceIcon
                driverKind={driverKind}
                displayName={thread.session?.providerName ?? modelInstanceId}
                iconClassName="size-3 shrink-0 grayscale opacity-60"
              />
              <div className="min-w-0 truncate text-foreground/75">{modelLabel}</div>
            </div>
          ) : null}
          {isSharedMode ? (
            <div className="flex min-w-0 items-center gap-2">
              <LayersIcon className="size-3 shrink-0 stroke-muted-foreground" aria-hidden />
              <div className="min-w-0 truncate text-foreground/75">Shared Mode</div>
            </div>
          ) : null}
          {thread.session?.lastError ? (
            <div className="flex min-w-0 items-center gap-2 text-amber-700 dark:text-amber-300">
              <PauseIcon className="size-3 shrink-0 stroke-current" />
              <div className="min-w-0 truncate">Paused</div>
            </div>
          ) : null}
        </div>
        {recentSideChats.length > 0 ? (
          <div
            data-testid="sidebar-v2-tooltip-sidechats"
            className="flex min-w-0 flex-col gap-1.5 border-t border-border/50 pt-2"
          >
            <div
              className={cn(
                SECTION_LABEL_CLASS,
                "flex items-center justify-between gap-2 text-gold-700 dark:text-gold-400",
              )}
            >
              <span className="inline-flex items-center gap-1">
                {sideChatActivity?.waitingForSlot ? (
                  <HourglassIcon aria-hidden className="size-3 shrink-0" />
                ) : (
                  <CircleDashedIcon aria-hidden className="size-3 shrink-0" />
                )}
                {sideChatActivity?.waitingForSlot
                  ? "Side chats waiting for a slot"
                  : "Working side chats"}
              </span>
              {sideChatActivity && sideChatActivity.count > recentSideChats.length ? (
                <span className="font-normal tracking-normal text-muted-foreground normal-case tabular-nums">
                  Latest {recentSideChats.length} of {sideChatActivity.count}
                </span>
              ) : null}
            </div>
            <ul className="flex min-w-0 flex-col gap-1.5">
              {recentSideChats.map((sideChat) => {
                const sideChatProviderEntry = sideChat.providerInstanceId
                  ? (providerEntryByInstanceId.get(sideChat.providerInstanceId) ?? null)
                  : null;
                const sideChatDriverKind =
                  sideChatProviderEntry?.driverKind ??
                  (sideChat.providerInstanceId || sideChat.providerName
                    ? resolveThreadProviderDriverKind({
                        instanceId: sideChat.providerInstanceId ?? "",
                        fallbackProviders,
                        sessionProviderName: sideChat.providerName,
                      })
                    : null);
                return (
                  <li
                    key={sideChat.id}
                    data-testid="sidebar-v2-tooltip-sidechat-item"
                    className="flex min-w-0 flex-col gap-0.5 rounded-md bg-foreground/[0.04] px-2 py-1"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {sideChatDriverKind ? (
                        <ProviderInstanceIcon
                          driverKind={sideChatDriverKind}
                          displayName={
                            sideChat.providerName ??
                            sideChat.providerInstanceId ??
                            sideChatDriverKind
                          }
                          iconClassName="size-3.5 shrink-0 opacity-75"
                        />
                      ) : null}
                      <span className="min-w-0 truncate text-xs font-medium text-foreground/90">
                        {sideChat.title}
                      </span>
                    </div>
                    {!isSharedMode && sideChat.latestToolSummary ? (
                      <span className="min-w-0 truncate text-caption text-muted-foreground">
                        {sideChat.latestToolSummary}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    </TooltipPopup>
  );
}

/**
 * The coloured plate a sliding row uncovers.
 *
 * Sits behind the row and is revealed by it rather than animating in on its
 * own, so the label is legible exactly in proportion to how far the gesture
 * has gone. It dims until the threshold is crossed and goes solid at it, which
 * is the "let go now and this happens" signal.
 */
export function SidebarRowSwipeAffordance(props: {
  state: SidebarRowSwipeState<SidebarSwipeAction>;
  /** Vertical inset, to match a row whose list item carries padding. */
  insetClassName?: string;
}) {
  const { action, offset, progress, armed } = props.state;
  if (action === null || offset === 0) return null;
  const { label, tone } = describeSwipeAction(action);
  const Icon = tone === "settle" ? CheckIcon : AlarmClockIcon;
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute flex items-center gap-1.5 rounded-md px-3 text-xs font-medium",
        props.insetClassName ?? "inset-y-0",
        // Revealed on the side the row moved away from.
        offset > 0 ? "left-0" : "right-0",
        tone === "settle"
          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
          : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
      )}
      style={{ width: `${Math.abs(offset)}px`, opacity: armed ? 1 : 0.45 + progress * 0.4 }}
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </div>
  );
}

/**
 * Hover entry point for snooze: a clock button opening the preset menu.
 * Controlled by the row (which also uses the open state to pin its hover
 * actions while the menu is up).
 */
export function SnoozePopoverButton(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: SnoozePreset) => void;
}) {
  const { open, onOpenChange, onSnooze } = props;
  // Presets resolve at open time so "In 1 hour" is relative to the click,
  // not to when the row mounted.
  const presets = useMemo(() => (open ? resolveSnoozePresets(new Date()) : []), [open]);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label="Snooze thread"
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            className="relative z-10 inline-flex min-h-6 min-w-6 max-md:min-h-7 max-md:min-w-7 cursor-pointer items-center justify-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <ClockIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" className="w-56" viewportClassName="p-1">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onOpenChange(false);
              onSnooze(preset);
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground/90 hover:bg-accent hover:text-foreground"
          >
            <span className="flex-1">{preset.label}</span>
            <span className="font-mono text-micro text-muted-foreground tabular-nums">
              {preset.whenLabel}
            </span>
          </button>
        ))}
      </PopoverPopup>
    </Popover>
  );
}
