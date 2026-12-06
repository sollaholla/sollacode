import { Link } from "@tanstack/react-router";
import { isQuickChatProjectId } from "@t3tools/shared/orchestratorIds";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  resolveThreadProviderDriverKind,
  type ProviderDescriptorLike,
} from "@t3tools/shared/providerDriver";
import { terminalCommandProviderDriver } from "@t3tools/shared/terminalProvider";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  GitBranchIcon,
  MessageSquareIcon,
  PauseIcon,
  ServerIcon,
  Undo2Icon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  selectThreadTerminalUiState,
  useTerminalUiStateStore,
} from "../../../terminalUiStateStore";
import { useOpenPrLink } from "../../../lib/openPullRequestLink";
import { useUiStateStore } from "../../../uiStateStore";
import { useThreadSelectionStore } from "../../../threadSelectionStore";
import { useEnvironment } from "../../../state/environments";
import { vcsEnvironment } from "../../../state/vcs";
import { useEnvironmentQuery } from "../../../state/query";
import { parseTimestampDate } from "../../../timestampFormat";
import type { SidebarThreadSummary } from "../../../types";
import { buildThreadRouteParams } from "../../../threadRoutes";
import { cn } from "~/lib/utils";
import {
  hasUnseenCompletion,
  resolveAutoResumeStartedAt,
  resolveSidebarV2Status,
  resolveWorkingStartedAt,
} from "../../Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "../../BranchToolbar.logic";
import {
  prStatusIndicator,
  resolveThreadPr,
  settledPrHoverColorClass,
  ThreadProvenanceIndicators,
} from "../../ThreadStatusIndicators";
import type { SnoozePreset } from "../../Sidebar.snooze";
import {
  swipeActionForDirection,
  type SidebarSwipeAction,
  type SidebarSwipeDirection,
} from "../../sidebarRowSwipe";
import { useSidebarRowSwipe } from "../../useSidebarRowSwipe";
import { useOnScreenKeyboard } from "../../../hooks/useOnScreenKeyboard";
import {
  useScrollResilientRowPress,
  type RowPressActivationEvent,
} from "../../../hooks/useScrollResilientRowPress";
import { useTouchLongPress } from "../../../hooks/useTouchLongPress";
import { ProjectFavicon } from "../../ProjectFavicon";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelLabel } from "../../chat/providerIconUtils";
import type { ProviderInstanceEntry } from "../../../providerInstances";
import { ThreadServersIndicator } from "../../preview/ThreadServersIndicator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import type { WorkingSideChatActivity } from "../../../sideChat";
import { useKnownTerminalSessions } from "../../../state/terminalSessions";
import { deriveWorkingTerminalActivity } from "../../../terminalActivity";
import { TerminalSessionIcon } from "../../chat/TerminalSessionIcon";
import { useConnectionLossShown } from "../../../hooks/useConnectionLossShown";
import {
  JumpHintBadge,
  latestTurnDiff,
  settledTimeLabel,
  SidebarRowSwipeAffordance,
  SidebarV2ThreadTooltip,
  SnoozePopoverButton,
  threadTimeLabel,
  WorkingActivityCounts,
  WorkingDuration,
} from "./SidebarV2RowParts";

export interface SidebarV2RowProps {
  thread: SidebarThreadSummary;
  variant: "card" | "slim";
  // Slim rows are either settled (action: un-settle) or merely quiet
  // (seen Ready threads — action: settle).
  variantAction: "settle" | "unsettle" | "unsnooze";
  // False on environments whose server predates thread.settle/unsettle:
  // the lifecycle affordances hide entirely rather than fail on click.
  settlementSupported: boolean;
  // Same contract for thread.snooze/unsnooze.
  snoozeSupported: boolean;
  // Compact wake countdown ("2h") for rows in the snoozed shelf.
  snoozeWakeLabelText: string | null;
  // When a snooze ended (timer or early wake); drives the Woke pill until
  // the user visits the thread.
  wokeAt: string | null;
  isActive: boolean;
  jumpLabel: string | null;
  currentEnvironmentId: string | null;
  environmentLabel: string | null;
  projectCwd: string | null;
  projectTitle: string | null;
  providerEntryByInstanceId: ReadonlyMap<string, ProviderInstanceEntry>;
  fallbackProviders: ReadonlyArray<ProviderDescriptorLike>;
  onThreadClick: (event: RowPressActivationEvent, threadRef: ScopedThreadRef) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
  onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (threadRef: ScopedThreadRef, title: string, originalTitle: string) => void;
  onCancelRename: () => void;
  isRenaming: boolean;
  renamingTitle: string;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    hasCompletedCheckmark: boolean,
  ) => void;
  onSettle: (threadRef: ScopedThreadRef) => void;
  onUnsettle: (threadRef: ScopedThreadRef) => void;
  onSnooze: (threadRef: ScopedThreadRef, preset: SnoozePreset) => void;
  onUnsnooze: (threadRef: ScopedThreadRef) => void;
  onChangeRequestState: (threadKey: string, state: "open" | "closed" | "merged" | null) => void;
  onTerminalWorkingChange: (threadKey: string, working: boolean) => void;
  sideChatActivity: WorkingSideChatActivity | null;
  startupResumeStartedAt: string | null;
}

export const SidebarV2Row = memo(function SidebarV2Row(props: SidebarV2RowProps) {
  const {
    isRenaming,
    onChangeRequestState,
    onTerminalWorkingChange,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onRenameTitleChange,
    onSettle,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    renamingTitle,
    thread,
    variant,
    variantAction,
  } = props;
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const threadKey = scopedThreadKey(threadRef);
  const lastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const openPrLink = useOpenPrLink();

  // Same semantics as v1 (never-visited counts as read): flipping the beta
  // flag must not light up every historical thread as unread.
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  // Connection actions still use live reachability; activity uses the retained snapshot.
  const rowEnvironment = useEnvironment(thread.environmentId);
  // Display only: a brief reconnect does not flash the row as unreachable.
  const environmentUnreachable = useConnectionLossShown(rowEnvironment?.connection);
  const knownTerminals = useKnownTerminalSessions({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalActivity = useMemo(
    () => deriveWorkingTerminalActivity(knownTerminals),
    [knownTerminals],
  );
  const hasWorkingTerminal = terminalActivity !== null;
  useEffect(() => {
    onTerminalWorkingChange(threadKey, hasWorkingTerminal);
  }, [hasWorkingTerminal, onTerminalWorkingChange, threadKey]);
  const ownStatus = resolveSidebarV2Status({ ...thread, environmentUnreachable });
  // A turn that backgrounds a task settles, and the server parks the
  // continuation until the task exits. The conversation keeps reading
  // "Working" through that wait, but the sidebar had no signal for it — the
  // turn is complete and the session is idle — so the row went blank on a
  // thread that was plainly still in motion. The parked obligation is that
  // signal.
  const hasParkedContinuation = thread.pendingWork?.kind === "agent-continuation";
  const promotedStatus =
    ownStatus === "ready" &&
    (props.sideChatActivity !== null ||
      props.startupResumeStartedAt !== null ||
      hasParkedContinuation ||
      terminalActivity !== null)
      ? "working"
      : ownStatus;
  const status = promotedStatus;
  // Only a row promoted to working by queued server work may call itself
  // auto-resuming; a thread running its own turn is just working.
  const autoResumeStartedAt = resolveAutoResumeStartedAt({
    ownStatus,
    startupResumeStartedAt: props.startupResumeStartedAt,
    nowMs: Date.now(),
  });
  const ownWorkingStartedAt = ownStatus === "working" ? resolveWorkingStartedAt(thread) : null;
  const workingStartedAt =
    [
      ownWorkingStartedAt,
      props.sideChatActivity?.startedAt ?? null,
      terminalActivity?.startedAt ?? null,
      autoResumeStartedAt,
    ]
      .filter((value): value is string => value !== null && !Number.isNaN(Date.parse(value)))
      .toSorted((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null;
  // A woken thread reappears at its original position (the sort is
  // deliberately static), so the pill has to carry the weight. Snoozing is
  // an explicit act, so unlike Done, a never-visited woke thread still
  // shows the pill; visiting clears it. An unparseable visit timestamp
  // counts as never-visited — corrupt local data must not eat the wake
  // signal.
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = props.wokeAt === null ? null : parseTimestampDate(props.wokeAt);
  const isWoke = wokeAtDate !== null && (lastVisitedDate === null || lastVisitedDate < wokeAtDate);
  // In-flight rows (working, or waiting on approval/input) fade as a whole:
  // there is nothing for the user to do yet, so prominence is reserved for
  // rows that need a human — done (unread), read-but-unsettled, failed, and
  // freshly woken. The status label keeps its hue, so waiting rows stay
  // findable. In-flight rows recede the same as read-ready ones (inbox-zero:
  // working threads aren't your problem yet) — only the colored status label
  // stands out.
  const isInFlight = status === "working" || status === "approval" || status === "input";
  const shouldRecede =
    (status === "ready" || isInFlight) && !isUnread && !isWoke && !props.isActive && !isSelected;
  // Status hues follow the system-wide convention set by sidebar v1 and the
  // mobile Live Activity/widgets (amber approval, indigo input, sky working)
  // so a thread reads the same color everywhere it surfaces.
  const topStatus =
    status === "working"
      ? {
          label: autoResumeStartedAt !== null ? "Auto-resuming" : "Working",
          icon: "working" as const,
          className:
            "animate-sidebar-working-text text-gold-700 motion-reduce:animate-none dark:text-gold-400",
        }
      : status === "approval"
        ? {
            label: "Approval",
            icon: null,
            className: "text-amber-700 dark:text-amber-300",
          }
        : status === "input"
          ? {
              label: "Input",
              icon: null,
              className: "text-blue-600 dark:text-blue-300",
            }
          : status === "paused" || status === "failed"
            ? {
                label: "Paused",
                icon: status === "paused" ? ("pause" as const) : null,
                className: "text-amber-700 dark:text-amber-300",
              }
            : isWoke
              ? {
                  label: "Woke",
                  icon: "woke" as const,
                  className: "text-amber-700 dark:text-amber-300",
                }
              : isUnread
                ? {
                    label: "Done",
                    icon: "done" as const,
                    className: "text-emerald-700 dark:text-emerald-300",
                  }
                : null;

  const gitCwd = thread.worktreePath ?? props.projectCwd;
  const gitStatus = useEnvironmentQuery(
    (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: thread.environmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: gitStatus.data?.refName ?? null,
  });
  const pr = resolveThreadPr({
    threadBranch: thread.branch,
    gitStatus: gitStatus.data,
  });
  const prStatus = prStatusIndicator(pr, gitStatus.data?.sourceControlProvider);
  const settledPrHoverClass = pr ? settledPrHoverColorClass(pr.state) : undefined;
  // Report the PR state up: the parent partitions rows with effectiveSettled,
  // and a merged/closed PR auto-settles a thread — data only rows have.
  const prState = pr?.state ?? null;
  useEffect(() => {
    onChangeRequestState(threadKey, prState);
  }, [onChangeRequestState, prState, threadKey]);

  const modelInstanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const driverKind =
    providerEntry?.driverKind ??
    resolveThreadProviderDriverKind({
      instanceId: modelInstanceId,
      fallbackProviders: props.fallbackProviders,
      sessionProviderName: thread.session?.providerName,
      model: thread.modelSelection.model,
    });
  // A terminal-mode thread's trailing icon describes the terminal surface,
  // not the chat model: one agent-CLI pane wears that agent's logo, anything
  // else (several panes, a plain shell) wears the terminal glyph. Chat-mode
  // threads keep the provider icon.
  const threadTerminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef),
  );
  const isTerminalSurface = threadTerminalUiState.mainSurface === "terminal";
  const soleTerminalSession = knownTerminals.length === 1 ? knownTerminals[0] : null;
  const soleTerminalDriverKind = soleTerminalSession
    ? terminalCommandProviderDriver(soleTerminalSession.state.summary?.label)
    : null;
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelLabel(selectedModel)
    : thread.modelSelection.model;

  const isRemote =
    props.currentEnvironmentId !== null && thread.environmentId !== props.currentEnvironmentId;

  const [rowTooltipOpen, setRowTooltipOpen] = useState(false);
  const [branchTooltipOpen, setBranchTooltipOpen] = useState(false);

  const detailsTooltip = (
    <SidebarV2ThreadTooltip
      thread={thread}
      projectTitle={props.projectTitle}
      projectCwd={props.projectCwd}
      environmentLabel={props.environmentLabel}
      driverKind={driverKind}
      modelInstanceId={modelInstanceId}
      modelLabel={modelLabel}
      branchMismatch={branchMismatch}
      sideChatActivity={props.sideChatActivity}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
      fallbackProviders={props.fallbackProviders}
    />
  );

  const handleClick = useCallback(
    (event: RowPressActivationEvent) => {
      onThreadClick(event, threadRef);
    },
    [onThreadClick, threadRef],
  );
  const hasCompletedCheckmark = variant === "card" && topStatus?.icon === "done";
  const openContextMenuAt = useCallback(
    (position: { x: number; y: number }) => {
      onContextMenu(threadRef, position, hasCompletedCheckmark);
    },
    [hasCompletedCheckmark, onContextMenu, threadRef],
  );
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.target !== event.currentTarget) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onThreadActivate(threadRef);
    },
    [onThreadActivate, threadRef],
  );
  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      if (isRenaming || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      if (
        (event.target as HTMLElement).closest(
          "button:not([data-sidebar-row-trigger]), a:not([data-sidebar-row-trigger]), input",
        )
      ) {
        return;
      }
      event.preventDefault();
      onStartRename(threadRef, thread.title);
    },
    [isRenaming, onStartRename, thread.title, threadRef],
  );
  const renameCommittedRef = useRef(false);
  useEffect(() => {
    if (isRenaming) renameCommittedRef.current = false;
  }, [isRenaming]);
  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCommitRename(threadRef, renamingTitle, thread.title);
      } else if (event.key === "Escape") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCancelRename();
      }
    },
    [onCancelRename, onCommitRename, renamingTitle, thread.title, threadRef],
  );
  const handleRenameBlur = useCallback(() => {
    if (!renameCommittedRef.current) {
      onCommitRename(threadRef, renamingTitle, thread.title);
    }
  }, [onCommitRename, renamingTitle, thread.title, threadRef]);
  const handleSettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onSettle(threadRef);
    },
    [onSettle, threadRef],
  );
  const handleUnsettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onUnsettle(threadRef);
    },
    [onUnsettle, threadRef],
  );
  const handleUnsnoozeClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onUnsnooze(threadRef);
    },
    [onUnsnooze, threadRef],
  );
  const handleSnoozePreset = useCallback(
    (preset: SnoozePreset) => {
      onSnooze(threadRef, preset);
    },
    [onSnooze, threadRef],
  );
  // While the snooze popover is open the pointer leaves the row, which
  // would fade the hover actions out from under the open menu; pin them.
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // Snooze is offered only where it can succeed: capability-gated and never
  // on blocked-on-you work or queued turns (the server rejects both).
  const showSnoozeButton =
    props.snoozeSupported && canSnooze(thread, { now: new Date().toISOString() });
  // If the thread becomes blocked while the popover is open, the button
  // unmounts without firing onOpenChange(false). Deriving the flag keeps a
  // stale true from permanently hiding the status label / pinning the
  // hover actions, and the effect clears the raw state so the popover
  // doesn't resurrect if the button later remounts.
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  useEffect(() => {
    if (!showSnoozeButton) setSnoozeMenuOpen(false);
  }, [showSnoozeButton]);
  const handlePrClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (pr?.url) openPrLink(event, pr.url);
    },
    [openPrLink, pr],
  );

  // Slide-to-act replaces the hover-revealed row buttons where there is no
  // hover to reveal them with. The buttons stay for pointer devices, where
  // they are precise and already discoverable.
  const swipeEnabled = useOnScreenKeyboard();
  const swipeCapabilities = useMemo(
    () => ({
      variantAction,
      settlementSupported: props.settlementSupported,
      snoozeSupported: props.snoozeSupported,
      canSnoozeNow: showSnoozeButton,
    }),
    [props.settlementSupported, props.snoozeSupported, showSnoozeButton, variantAction],
  );
  const handleSwipeCommit = useCallback(
    (action: SidebarSwipeAction) => {
      if (action === "settle") onSettle(threadRef);
      else if (action === "unsettle") onUnsettle(threadRef);
      else if (action === "unsnooze") onUnsnooze(threadRef);
      // Snoozing needs a duration. Committing a fixed one would quietly drop
      // the four presets, and on touch there is no other route to them now the
      // button is gone, so the swipe opens the same menu the button did.
      else setSnoozeMenuOpen(true);
    },
    [onSettle, onUnsettle, onUnsnooze, threadRef],
  );
  const resolveSwipeAction = useCallback(
    (direction: SidebarSwipeDirection) => swipeActionForDirection(direction, swipeCapabilities),
    [swipeCapabilities],
  );
  const swipe = useSidebarRowSwipe<SidebarSwipeAction>({
    enabled: swipeEnabled,
    resolveAction: resolveSwipeAction,
    onCommit: handleSwipeCommit,
  });
  const { consumeSuppressedClick } = swipe;
  const scrollResilientPress = useScrollResilientRowPress({
    disabled: isRenaming,
    shouldSuppressFallback: () => consumeSuppressedClick(),
    onFallbackActivate: handleClick,
  });
  const longPress = useTouchLongPress((point) => {
    swipe.cancel();
    scrollResilientPress.cancel();
    openContextMenuAt(point);
  });
  const handleContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      scrollResilientPress.cancel();
      if (longPress.claimContextMenu()) return;
      openContextMenuAt({ x: event.clientX, y: event.clientY });
    },
    [longPress, openContextMenuAt, scrollResilientPress],
  );
  const handleRowPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      swipe.handlers.onPointerDown(event);
      if (
        isRenaming ||
        (event.target instanceof Element && event.target.closest("input, textarea"))
      ) {
        return;
      }
      scrollResilientPress.onPointerDown(event);
      longPress.onPointerDown(event);
    },
    [isRenaming, longPress, scrollResilientPress, swipe.handlers],
  );
  const handleRowPointerMove = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerMove(event);
      swipe.handlers.onPointerMove(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowPointerUp = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerUp();
      swipe.handlers.onPointerUp(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowPointerCancel = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerCancel();
      swipe.handlers.onPointerCancel(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowClick = useCallback(
    (event: ReactMouseEvent) => {
      if (event.button !== 0 || event.altKey) {
        return;
      }
      if (scrollResilientPress.consumeNativeClick(event)) {
        event.preventDefault();
        return;
      }
      // A row that slid must not also open the thread it slid.
      if (consumeSuppressedClick()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      handleClick(event);
    },
    [consumeSuppressedClick, handleClick, scrollResilientPress],
  );
  const swipeStyle =
    swipe.state.offset === 0
      ? undefined
      : {
          transform: `translateX(${swipe.state.offset}px)`,
        };
  const swipeRowClassName = swipeEnabled
    ? cn(
        // Vertical scrolling stays the browser's; only the horizontal axis is
        // ours to claim.
        "touch-pan-y",
        // Springs back when released, but follows the finger exactly while it
        // is down — a transition mid-drag reads as lag.
        !swipe.state.dragging && "transition-transform duration-200",
      )
    : undefined;
  const swipeAffordance = <SidebarRowSwipeAffordance state={swipe.state} />;
  // The card row's list item carries py-0.5; without matching it the plate
  // stands 4px proud of the row it is revealed behind and bleeds into the gap.
  const swipeAffordanceCard = (
    <SidebarRowSwipeAffordance state={swipe.state} insetClassName="inset-y-0.5" />
  );

  // All Sidebar V2 rows share one surface model. Live threads used to look
  // like elevated cards while settled threads were plain rows, leaving neither
  // a useful hierarchy nor a reliable hover cue. Status now lives in the row
  // content; surface is reserved for interaction (hover, multi-select, route).
  const rowSurfaceClassName = cn(
    "group/v2-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none [-webkit-touch-callout:none]",
    props.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground shadow-[inset_2px_0_0_var(--gold-500)]"
      : isSelected
        ? "bg-sidebar-row-selected text-sidebar-foreground"
        : shouldRecede
          ? "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    isInFlight &&
      !props.isActive &&
      !isSelected &&
      "opacity-75 transition-opacity hover:opacity-100",
  );

  const rowPrimaryAriaLabel = props.projectTitle
    ? `${thread.title} (${props.projectTitle})`
    : thread.title;

  const title = isRenaming ? (
    <input
      autoFocus
      value={renamingTitle}
      aria-label="Thread title"
      onChange={(event) => onRenameTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleRenameKeyDown}
      onBlur={handleRenameBlur}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="pointer-events-auto relative z-10 min-w-0 flex-1 rounded-sm border border-input bg-card px-1 text-sm font-medium text-card-foreground outline-none focus:border-foreground"
    />
  ) : (
    <span
      className={cn(
        "min-w-0 flex-1 truncate text-sm",
        variant === "card"
          ? cn(
              // Card rows lead with the chat title right next to the project
              // icon; the project name itself lives in the icon + hover card.
              shouldRecede ? "font-normal text-muted-foreground" : "font-medium text-foreground",
              (isUnread || isWoke) && "font-medium text-foreground",
            )
          : cn(
              shouldRecede ? "font-normal" : "font-medium",
              "group-hover/v2-row:text-foreground",
              props.isActive || isWoke ? "text-foreground" : "text-muted-foreground",
            ),
      )}
    >
      {thread.title}
    </span>
  );

  const prBadge =
    prStatus && pr ? (
      <button
        type="button"
        onClick={handlePrClick}
        className={cn(
          "pointer-events-auto relative z-10 min-h-6 shrink-0 font-mono text-xs hover:underline",
          variant === "slim" && variantAction === "unsettle"
            ? props.isActive
              ? "text-muted-foreground"
              : cn("text-muted-foreground transition-colors", settledPrHoverClass)
            : prStatus.colorClass,
        )}
        aria-label={prStatus.tooltip}
      >
        #{pr.number}
      </button>
    ) : null;

  if (variant === "slim") {
    return (
      <li
        data-thread-item
        className="relative list-none overflow-hidden [content-visibility:auto] [contain-intrinsic-size:auto_36px] max-md:[contain-intrinsic-size:auto_44px] pointer-coarse:[contain-intrinsic-size:auto_44px]"
      >
        {swipeAffordance}
        <Tooltip>
          <TooltipTrigger
            render={
              <div
                data-testid="sidebar-v2-row-slim"
                className={cn(
                  rowSurfaceClassName,
                  "flex h-9 max-md:h-11 pointer-coarse:h-11 items-center gap-2.5 px-2.5",
                  swipeRowClassName,
                )}
                style={swipeStyle}
                onClickCapture={longPress.onClickCapture}
                onDoubleClick={handleDoubleClick}
                onContextMenu={handleContextMenu}
                onPointerDown={handleRowPointerDown}
                onPointerMove={handleRowPointerMove}
                onPointerUp={handleRowPointerUp}
                onPointerCancel={handleRowPointerCancel}
              />
            }
          >
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(threadRef)}
              data-sidebar-row-trigger=""
              aria-label={rowPrimaryAriaLabel}
              aria-current={props.isActive ? "page" : undefined}
              draggable={false}
              onClick={handleRowClick}
              onKeyDown={handleKeyDown}
              className="absolute inset-0 z-0 cursor-pointer rounded-[inherit] bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
            {/* Settled history recedes: dimmed favicon at rest, restored on
              hover so the tail stays scannable when you're hunting. */}
            <span
              className={cn(
                "pointer-events-none relative z-10 shrink-0 transition-opacity",
                !props.isActive &&
                  "opacity-85 grayscale group-hover/v2-row:opacity-100 group-hover/v2-row:grayscale-0",
              )}
            >
              <ProjectFavicon
                environmentId={thread.environmentId}
                cwd={props.projectCwd ?? ""}
                projectName={props.projectTitle}
                {...(isQuickChatProjectId(thread.projectId)
                  ? { fallbackIcon: MessageSquareIcon }
                  : {})}
                className="size-4"
              />
            </span>
            <span className="pointer-events-none relative z-10 inline-flex shrink-0 items-center gap-1 empty:hidden">
              <ThreadProvenanceIndicators thread={thread} />
              <ThreadServersIndicator environmentId={thread.environmentId} threadId={thread.id} />
            </span>
            <span className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center">
              {title}
            </span>
            {/* The PR badge stays outside the hover-fading slot: it must
              remain visible AND clickable while the row is hovered. Only
              the time/jump label yields to the settle affordance. */}
            {prBadge}
            {status === "paused" ? (
              <span
                className="pointer-events-none relative z-10 shrink-0 text-amber-700 dark:text-amber-300"
                title="Paused for provider usage"
              >
                <PauseIcon className="size-3.5" role="img" aria-label="Paused for provider usage" />
              </span>
            ) : null}
            <span className="group/v2-status-slot relative z-10 ml-auto flex min-h-6 min-w-8 shrink-0 items-center justify-end max-md:self-stretch pointer-coarse:self-stretch">
              <span className="pointer-events-none inline-flex justify-end tabular-nums text-muted-foreground transition-opacity group-focus-within/v2-status-slot:opacity-0 group-hover/v2-row:opacity-0">
                {variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                  // Snoozed rows show when they come BACK, not when they were
                  // last touched — the return ticket is the row's whole story.
                  <span className="text-xs text-gold-700 tabular-nums dark:text-gold-400">
                    {props.snoozeWakeLabelText}
                  </span>
                ) : isWoke ? (
                  // A wake can land straight in the settled tail (e.g. PR
                  // merged while snoozed); the signal must survive the trip.
                  <span
                    role="status"
                    aria-label="Woke from snooze"
                    className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-300"
                  >
                    <AlarmClockIcon aria-hidden className="size-3" />
                    Woke
                  </span>
                ) : (
                  <span className="text-xs">
                    {variantAction === "unsettle"
                      ? settledTimeLabel(thread)
                      : threadTimeLabel(thread)}
                  </span>
                )}
              </span>
              {/* Sliding is a gesture assistive tech cannot perform, so on
                  touch these are undrawn rather than unmounted: still in the
                  accessibility tree and the tab order, just not occupying the
                  row. Unmounting them would leave a VoiceOver user no way to
                  settle or snooze at all. */}
              <span className={swipeEnabled ? "sr-only" : "contents"}>
                {variantAction === "unsnooze" ? (
                  !props.snoozeSupported ? null : (
                    <button
                      type="button"
                      aria-label="Wake thread now"
                      onClick={handleUnsnoozeClick}
                      className="pointer-events-none absolute inset-y-0 right-0 z-10 inline-flex min-h-6 min-w-6 max-md:h-11 max-md:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11 cursor-pointer items-center justify-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/v2-row:pointer-events-auto group-hover/v2-row:opacity-100"
                    >
                      <AlarmClockOffIcon className="size-3" />
                    </button>
                  )
                ) : !props.settlementSupported ? null : variantAction === "unsettle" ? (
                  <button
                    type="button"
                    aria-label="Un-settle thread"
                    onClick={handleUnsettleClick}
                    className="pointer-events-none absolute inset-y-0 right-0 z-10 -mr-1 max-md:mr-0 pointer-coarse:mr-0 inline-flex min-h-6 min-w-6 max-md:h-11 max-md:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11 cursor-pointer items-center justify-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/v2-row:pointer-events-auto group-hover/v2-row:opacity-100"
                  >
                    <Undo2Icon className="mb-px size-3.5" />
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label="Settle thread"
                    onClick={handleSettleClick}
                    className="pointer-events-none absolute inset-y-0 right-0 z-10 inline-flex min-h-6 min-w-6 max-md:h-11 max-md:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11 cursor-pointer items-center justify-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/v2-row:pointer-events-auto group-hover/v2-row:opacity-100"
                  >
                    <CheckIcon className="size-3" />
                  </button>
                )}
              </span>
            </span>
            {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
          </TooltipTrigger>
          {detailsTooltip}
        </Tooltip>
      </li>
    );
  }

  const diff = latestTurnDiff(thread);
  // The third line exists for the branch, pull request and diff. A thread with
  // none of them drops the line, and its host and provider marks close the
  // title line instead of standing alone on an empty one.
  const showBranchIndicator =
    Boolean(thread.branch) || thread.worktreePath !== null || gitStatus.data?.isRepo === true;
  const configuredBranchName = thread.branch ?? gitStatus.data?.refName ?? null;
  const workingTreeStats = gitStatus.data?.workingTree ?? null;
  const changedFileCount = workingTreeStats?.files.length ?? 0;
  const aheadCount = gitStatus.data?.aheadCount ?? 0;
  const behindCount = gitStatus.data?.behindCount ?? 0;

  const hasMetaRow = prBadge !== null || diff !== null;
  const trailingIcons = (
    <span className="ml-auto inline-flex shrink-0 items-center gap-1">
      {isRemote ? (
        <span
          aria-hidden
          className="pointer-events-none inline-flex shrink-0 items-center text-sidebar-muted-foreground/70"
        >
          <ServerIcon aria-hidden className="size-3.5" />
        </span>
      ) : null}
      {showBranchIndicator ? (
        <Tooltip open={branchTooltipOpen} onOpenChange={setBranchTooltipOpen}>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-testid="sidebar-v2-branch-indicator"
                aria-label={
                  configuredBranchName ? `Branch ${configuredBranchName}` : "Git branch status"
                }
                onClick={(event) => {
                  event.stopPropagation();
                  setBranchTooltipOpen((open) => !open);
                }}
                className={cn(
                  "pointer-events-auto relative z-10 inline-flex shrink-0 cursor-pointer items-center rounded-sm transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                  branchMismatch ? "text-warning" : "text-sidebar-muted-foreground",
                )}
              />
            }
          >
            <GitBranchIcon aria-hidden className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup
            side="right"
            align="center"
            sideOffset={6}
            variant="glass"
            className="max-w-72 text-left whitespace-normal"
          >
            <div className="flex min-w-0 flex-col gap-1.5 px-0.5 py-1 text-xs">
              <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                <GitBranchIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">
                  {configuredBranchName ??
                    (gitStatus.data?.isRepo ? "Detached HEAD" : "No branch configured")}
                </span>
                {thread.worktreePath !== null ? (
                  <span className="shrink-0 rounded bg-foreground/[0.08] px-1 py-px text-[10px] font-normal text-muted-foreground">
                    worktree
                  </span>
                ) : null}
              </div>
              {branchMismatch ? (
                <div className="flex items-start gap-1.5 text-[11px] leading-4 text-warning">
                  <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
                  <span>Checked out on {branchMismatch.currentBranch}</span>
                </div>
              ) : null}
              {gitStatus.data?.isRepo ? (
                <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                  <div className="flex items-center gap-2 tabular-nums">
                    {gitStatus.data.hasWorkingTreeChanges && workingTreeStats ? (
                      <>
                        <span>
                          {changedFileCount} {changedFileCount === 1 ? "file" : "files"} changed
                        </span>
                        {workingTreeStats.insertions > 0 || workingTreeStats.deletions > 0 ? (
                          <span className="font-mono">
                            <span className="text-emerald-600 dark:text-emerald-400">
                              +{workingTreeStats.insertions}
                            </span>{" "}
                            <span className="text-red-600 dark:text-red-400">
                              −{workingTreeStats.deletions}
                            </span>
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span>Working tree clean</span>
                    )}
                  </div>
                  {aheadCount > 0 || behindCount > 0 ? (
                    <div className="flex items-center gap-2 font-mono tabular-nums">
                      {aheadCount > 0 ? <span>↑{aheadCount} ahead</span> : null}
                      {behindCount > 0 ? <span>↓{behindCount} behind</span> : null}
                    </div>
                  ) : null}
                  {pr && prStatus ? (
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className={cn("shrink-0 font-mono", prStatus.colorClass)}>
                        #{pr.number}
                      </span>
                      <span className="min-w-0 truncate text-foreground/80">{pr.title}</span>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {isTerminalSurface ? (
        <span
          aria-hidden
          className="pointer-events-none inline-flex shrink-0 items-center opacity-60"
        >
          <TerminalSessionIcon
            className="size-3.5"
            working={false}
            driverKind={soleTerminalDriverKind}
            displayName={soleTerminalSession?.state.summary?.label ?? null}
          />
        </span>
      ) : driverKind ? (
        <span
          aria-hidden
          className="pointer-events-none inline-flex shrink-0 items-center opacity-60"
        >
          <ProviderInstanceIcon
            driverKind={driverKind}
            displayName={thread.session?.providerName ?? modelInstanceId}
            iconClassName="size-3.5"
          />
        </span>
      ) : null}
    </span>
  );

  return (
    <li
      data-thread-item
      className="relative list-none overflow-hidden py-0.5 [content-visibility:auto] [contain-intrinsic-size:auto_64px]"
    >
      {swipeAffordanceCard}
      <Tooltip open={rowTooltipOpen && !branchTooltipOpen} onOpenChange={setRowTooltipOpen}>
        <TooltipTrigger
          render={
            <div
              data-testid="sidebar-v2-row-card"
              className={cn(rowSurfaceClassName, swipeRowClassName)}
              style={swipeStyle}
              onClickCapture={longPress.onClickCapture}
              onDoubleClick={handleDoubleClick}
              onContextMenu={handleContextMenu}
              onPointerDown={handleRowPointerDown}
              onPointerMove={handleRowPointerMove}
              onPointerUp={handleRowPointerUp}
              onPointerCancel={handleRowPointerCancel}
            />
          }
        >
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(threadRef)}
            data-sidebar-row-trigger=""
            aria-label={rowPrimaryAriaLabel}
            aria-current={props.isActive ? "page" : undefined}
            draggable={false}
            onClick={handleRowClick}
            onKeyDown={handleKeyDown}
            className="absolute inset-0 z-0 cursor-pointer rounded-[inherit] bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
          <div
            className={cn(
              "pointer-events-none relative z-10 px-2.5 py-2",
              hasMetaRow ? "h-[4.875rem]" : "h-[3.75rem]",
            )}
          >
            <div className="flex h-6 min-w-0 items-center gap-1.5">
              <ProjectFavicon
                environmentId={thread.environmentId}
                cwd={props.projectCwd ?? ""}
                projectName={props.projectTitle}
                {...(isQuickChatProjectId(thread.projectId)
                  ? { fallbackIcon: MessageSquareIcon }
                  : {})}
                className="size-4 shrink-0"
              />
              <ThreadProvenanceIndicators thread={thread} />
              <ThreadServersIndicator environmentId={thread.environmentId} threadId={thread.id} />
              {title}
              {/* The visible state owns this slot's width: status at rest,
                  actions on hover/focus or while the popover is open. Keeping
                  the hidden state out of flow lets the thread title reclaim
                  space without either state overlapping it. */}
              <span className="group/v2-status-slot relative ml-auto flex h-6 min-w-8 shrink-0 items-stretch justify-end text-xs">
                {/* pointer-events-none: while hovered this label is absolute
                    + opacity-0, which paints it ABOVE the in-flow settle/snooze
                    buttons; without it the invisible label eats their clicks. */}
                <span
                  className={cn(
                    "pointer-events-none self-center justify-self-end tabular-nums text-muted-foreground transition-opacity group-focus-within/v2-status-slot:absolute group-focus-within/v2-status-slot:right-0 group-focus-within/v2-status-slot:opacity-0 group-hover/v2-row:absolute group-hover/v2-row:right-0 group-hover/v2-row:opacity-0",
                    snoozeMenuOpen && "absolute right-0 opacity-0",
                  )}
                >
                  {topStatus ? (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 font-medium",
                        topStatus.className,
                      )}
                    >
                      <WorkingActivityCounts
                        terminalCount={terminalActivity?.count ?? 0}
                        sideChatCount={props.sideChatActivity?.count ?? 0}
                      />
                      {topStatus.icon === "working" ? (
                        <CircleDashedIcon aria-hidden className="size-4 shrink-0" />
                      ) : topStatus.icon === "done" ? (
                        <CircleCheckIcon aria-hidden className="size-4 shrink-0" />
                      ) : topStatus.icon === "woke" ? (
                        <AlarmClockIcon aria-hidden className="size-4 shrink-0" />
                      ) : topStatus.icon === "pause" ? (
                        <PauseIcon aria-hidden className="size-4 shrink-0" />
                      ) : null}
                      {/* The label alone is the live region: a role="status"
                          wrapper around the ticking duration would make
                          screen readers announce every second. */}
                      <span role="status">
                        {topStatus.label}
                        {status === "paused" ? (
                          <span className="sr-only"> for provider usage</span>
                        ) : null}
                      </span>
                      {status === "working" ? (
                        <span aria-hidden>
                          <WorkingDuration startedAt={workingStartedAt} />
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    threadTimeLabel(thread)
                  )}
                </span>
                {/* Same treatment as the slim row: undrawn, not unmounted.
                    Keeping the real controls — rather than an inert anchor
                    plus sr-only stand-ins — means the popover the swipe opens
                    is opened through the ordinary path, anchored to a button
                    that is a genuine, focusable button. */}
                <span className={swipeEnabled ? "sr-only" : "contents"}>
                  {props.settlementSupported || showSnoozeButton ? (
                    <span
                      className={cn(
                        "pointer-events-none absolute inset-y-0 right-0 z-10 flex items-stretch gap-1 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:static focus-within:opacity-100 group-hover/v2-row:pointer-events-auto group-hover/v2-row:static group-hover/v2-row:opacity-100",
                        snoozeMenuOpen && "pointer-events-auto static opacity-100",
                      )}
                    >
                      {showSnoozeButton ? (
                        <SnoozePopoverButton
                          open={snoozeMenuOpen}
                          onOpenChange={setSnoozeMenuOpen}
                          onSnooze={handleSnoozePreset}
                        />
                      ) : null}
                      {props.settlementSupported ? (
                        <button
                          type="button"
                          aria-label="Settle thread"
                          onClick={handleSettleClick}
                          className="relative -mr-1 max-md:mr-0 pointer-coarse:mr-0 inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <CheckIcon className="size-3.5" />
                          Settle
                        </button>
                      ) : null}
                    </span>
                  ) : null}
                </span>
              </span>
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
              {(() => {
                const latestToolText =
                  thread.latestToolSummary?.trim() ||
                  props.sideChatActivity?.recentRequests[0]?.latestToolSummary?.trim() ||
                  null;
                if (latestToolText) {
                  return (
                    <span
                      data-testid="sidebar-v2-row-latest-tool"
                      className={cn(
                        "min-w-0 flex-1 truncate text-xs font-normal",
                        isUnread || isWoke || status === "failed" || status === "paused"
                          ? "text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      {latestToolText}
                    </span>
                  );
                }
                return (
                  <span
                    data-testid="sidebar-v2-row-latest-tool"
                    className="min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground"
                  >
                    {status === "working" ? "Thinking…" : "No tool calls yet"}
                  </span>
                );
              })()}
              {hasMetaRow ? null : trailingIcons}
            </div>
            {hasMetaRow ? (
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                {prBadge}
                {diff ? (
                  <span className="shrink-0 font-mono">
                    <span className="text-emerald-600 dark:text-emerald-400">
                      +{diff.insertions}
                    </span>{" "}
                    <span className="text-red-600 dark:text-red-400">−{diff.deletions}</span>
                  </span>
                ) : null}
                {trailingIcons}
              </div>
            ) : null}
          </div>
          {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
        </TooltipTrigger>
        {detailsTooltip}
      </Tooltip>
    </li>
  );
});
