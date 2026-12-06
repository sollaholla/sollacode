import { isQuickChatProjectId } from "@t3tools/shared/orchestratorIds";
import { autoAnimate } from "@formkit/auto-animate";
import { useAtomValue } from "@effect/atom-react";
import {
  canSnooze,
  effectiveSettled,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  classifySidebarInboxGroup,
  partitionSidebarInboxGroups,
  resolveHeldFinishedThreadKey,
  SIDEBAR_INBOX_GROUP_LABELS,
  SIDEBAR_INBOX_GROUP_ORDER,
  type SidebarInboxGroup,
  type SidebarThreadViewMode,
} from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  resolveThreadProviderDriverKind,
  type ProviderDescriptorLike,
} from "@t3tools/shared/providerDriver";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  ClockIcon,
  CopyIcon,
  ChartColumnIcon,
  FolderIcon,
  FolderPlusIcon,
  GitBranchIcon,
  EllipsisIcon,
  MessageSquareIcon,
  PauseIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useParams, useRouter } from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  shouldShowThreadJumpHintsForModifiers,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { useShortcutModifierState } from "../shortcutModifierState";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { isMacPlatform } from "~/lib/utils";
import { useOpenPrLink } from "../lib/openPullRequestLink";
import { readLocalApi } from "../localApi";
import {
  deriveProjectGroupingOverrideKey,
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "../logicalProject";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useThreadActions } from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { openCommandPalette } from "../commandPaletteBus";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { useClientSettings, useUpdateClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironment, useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useListedProjects, useProjects, useThreadShells } from "../state/entities";
import { environmentServerConfigsAtom, primaryServerKeybindingsAtom } from "../state/server";
import { vcsEnvironment } from "../state/vcs";
import { threadEnvironment } from "../state/threads";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { formatRelativeTimeLabel, parseTimestampDate } from "../timestampFormat";
import type { SidebarThreadSummary } from "../types";
import { cn } from "~/lib/utils";
import {
  buildSettleThreadsConfirmationMessage,
  formatWorkingDurationLabel,
  firstValidTimestampMs,
  hasUnseenCompletion,
  isSidebarListedThread,
  isTrailingDoubleClick,
  joinContextMenuGroups,
  msUntilWorkingDurationLabelChanges,
  orderItemsByPreferredIds,
  resolveAdjacentThreadId,
  resolveAutoResumeStartedAt,
  resolveSettledTimestamp,
  resolveSidebarV2Status,
  resolveWorkingStartedAt,
  shouldNavigateAfterProjectRemoval,
  sortLogicalProjectsForSidebar,
  sortSettledThreadsForSidebarV2,
  sortThreadsForSidebarV2,
} from "./Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "./BranchToolbar.logic";
import {
  prStatusIndicator,
  resolveThreadPr,
  settledPrHoverColorClass,
  ThreadProvenanceIndicators,
} from "./ThreadStatusIndicators";
import {
  resolveSnoozePresets,
  snoozeWakeDescription,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import {
  describeSwipeAction,
  swipeActionForDirection,
  type SidebarSwipeAction,
  type SidebarSwipeDirection,
} from "./sidebarRowSwipe";
import { useSidebarRowSwipe, type SidebarRowSwipeState } from "./useSidebarRowSwipe";
import { useOnScreenKeyboard } from "../hooks/useOnScreenKeyboard";
import {
  useScrollResilientRowPress,
  type RowPressActivationEvent,
} from "../hooks/useScrollResilientRowPress";
import { useTouchLongPress } from "../hooks/useTouchLongPress";
import {
  buildSingleThreadReadMenuItems,
  collectCompletedCheckmarkTargets,
  resolveThreadReadVisitedAt,
} from "./sidebarReadState";
import { ProjectFavicon } from "./ProjectFavicon";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { getTriggerDisplayModelLabel } from "./chat/providerIconUtils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../providerInstances";
import { primaryServerProvidersAtom } from "../state/server";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { ThreadServersIndicator } from "./preview/ThreadServersIndicator";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "./ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { SidebarContent, SidebarGroup, SidebarMenuButton, useSidebar } from "./ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarV2DropdownSection, SidebarV2ScrollPane } from "./sidebar/SidebarV2DropdownSection";
import { OrchestratorSidebarEntry } from "./orchestrator/OrchestratorSidebarEntry";
import { navigateAfterMobileSidebarClose } from "./ui/sidebarState";
import { AgentStackSidebarEntry } from "./agents/AgentStackSidebarEntry";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { useComposerDraftStore } from "../composerDraftStore";
import { exportThreadJson } from "../threadExportAction";
import { isAutoResumePendingWork } from "../agentMode";
import {
  deriveWorkingSideChatsByParent,
  sideChatParentActivityKey,
  type WorkingSideChatActivity,
} from "../sideChat";
import { useStartupResumeStore } from "../startupResumeStore";
import { terminalCommandProviderDriver } from "@t3tools/shared/terminalProvider";
import { useKnownTerminalSessions } from "../state/terminalSessions";
import { deriveWorkingTerminalActivity } from "../terminalActivity";
import { TerminalSessionIcon } from "./chat/TerminalSessionIcon";
import { useConnectionLossShown } from "../hooks/useConnectionLossShown";

const THREADS_SECTION_BODY_ID = "sidebar-v2-threads-section";
// Settled-tail paging: recent history is the common lookup; the deep tail
// stays behind an explicit Show more.
const SETTLED_TAIL_INITIAL_COUNT = 10;
const SETTLED_TAIL_PAGE_COUNT = 25;
const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string> = {
  repository: "Group by repository",
  repository_path: "Group by repository path",
  separate: "Keep separate",
};

function compactSidebarTimeLabel(label: string): string {
  if (label === "just now") return "now";
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

function threadTimeLabel(thread: SidebarThreadSummary): string {
  const timestamp = thread.latestUserMessageAt ?? thread.updatedAt;
  return compactSidebarTimeLabel(formatRelativeTimeLabel(timestamp));
}

// Settled rows read "how long ago did this wrap up", matching their sort
// key: both go through resolveSettledTimestamp so label and order can't
// disagree.
function settledTimeLabel(thread: SidebarThreadSummary): string {
  const timestamp = resolveSettledTimestamp(thread);
  return timestamp === null ? "" : compactSidebarTimeLabel(formatRelativeTimeLabel(timestamp));
}

// Floats at the row's right edge, vertically centered, while the jump
// modifier is held. An overlay pill instead of an inline slot: the hint
// must neither displace the status/time label (holding ⌘ used to blank
// out "Working") nor shift any layout when it appears. pointer-events-none
// so it never swallows clicks meant for the settle/un-settle buttons it
// can overlap.
function JumpHintBadge(props: { label: string }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute right-1.5 top-1/2 z-10 inline-flex h-5 -translate-y-1/2 items-center rounded-full border border-border bg-background/95 px-1.5 font-mono text-[10px] font-medium tracking-tight text-foreground "
    >
      {props.label}
    </span>
  );
}

function WorkingActivityCounts(props: { terminalCount: number; sideChatCount: number }) {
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
function WorkingDuration(props: { startedAt: string | null }) {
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

function SidebarV2ThreadTooltip({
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
            <div className="flex items-center justify-between gap-2 text-[10px] font-semibold tracking-wider text-gold-600 uppercase dark:text-gold-400">
              <span className="inline-flex items-center gap-1">
                <CircleDashedIcon aria-hidden className="size-3 shrink-0" />
                Working side chats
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
                    {sideChat.latestToolSummary ? (
                      <span className="min-w-0 truncate text-[11px] text-muted-foreground">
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
function SidebarRowSwipeAffordance(props: {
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
          : "bg-amber-500/15 text-amber-700 dark:text-amber-300",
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
function SnoozePopoverButton(props: {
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
            className="pointer-events-auto relative z-10 inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 cursor-pointer items-center justify-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {preset.whenLabel}
            </span>
          </button>
        ))}
      </PopoverPopup>
    </Popover>
  );
}

const SidebarV2Row = memo(function SidebarV2Row(props: {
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
}) {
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
            "animate-sidebar-working-text text-gold-600 motion-reduce:animate-none dark:text-gold-400",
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
        (event.target as HTMLElement).closest("button:not([data-sidebar-row-trigger]), a, input")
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
      if (scrollResilientPress.consumeNativeClick(event)) {
        return;
      }
      // A row that slid must not also open the thread it slid.
      if (consumeSuppressedClick()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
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
        className="relative list-none overflow-hidden [content-visibility:auto] [contain-intrinsic-size:auto_34px]"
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
            <button
              type="button"
              data-sidebar-row-trigger=""
              aria-label={rowPrimaryAriaLabel}
              aria-current={props.isActive ? "page" : undefined}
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
            <span className="group/v2-status-slot relative z-10 ml-auto flex min-h-6 min-w-8 shrink-0 items-center justify-end">
              <span className="pointer-events-none inline-flex justify-end tabular-nums text-muted-foreground transition-opacity group-focus-within/v2-status-slot:opacity-0 group-hover/v2-row:opacity-0">
                {variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                  // Snoozed rows show when they come BACK, not when they were
                  // last touched — the return ticket is the row's whole story.
                  <span className="text-xs text-gold-600 tabular-nums dark:text-gold-400">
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
                      className="pointer-events-auto absolute inset-y-0 right-0 z-10 inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 cursor-pointer items-center justify-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/v2-row:opacity-100"
                    >
                      <AlarmClockOffIcon className="size-3" />
                    </button>
                  )
                ) : !props.settlementSupported ? null : variantAction === "unsettle" ? (
                  <button
                    type="button"
                    aria-label="Un-settle thread"
                    onClick={handleUnsettleClick}
                    className="pointer-events-auto absolute inset-y-0 right-0 z-10 -mr-1 inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 cursor-pointer items-center justify-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/v2-row:opacity-100"
                  >
                    <Undo2Icon className="mb-px size-3.5" />
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label="Settle thread"
                    onClick={handleSettleClick}
                    className="pointer-events-auto absolute inset-y-0 right-0 z-10 inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 cursor-pointer items-center justify-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/v2-row:opacity-100"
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
              <span
                data-testid="sidebar-v2-branch-indicator"
                aria-label={
                  configuredBranchName ? `Branch ${configuredBranchName}` : "Git branch status"
                }
                className={cn(
                  "pointer-events-auto relative z-10 inline-flex shrink-0 items-center transition-colors hover:text-foreground",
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
          <button
            type="button"
            data-sidebar-row-trigger=""
            aria-label={rowPrimaryAriaLabel}
            aria-current={props.isActive ? "page" : undefined}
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
                        "pointer-events-auto absolute inset-y-0 right-0 z-10 flex items-stretch gap-1 opacity-0 transition-opacity focus-within:static focus-within:opacity-100 group-hover/v2-row:static group-hover/v2-row:opacity-100",
                        snoozeMenuOpen && "static opacity-100",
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
                          className="pointer-events-auto relative -mr-1 inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

function latestTurnDiff(
  thread: SidebarThreadSummary,
): { insertions: number; deletions: number } | null {
  // Shells don't carry checkpoint summaries; diff stats render only when the
  // shell projection grows them. Kept as a seam so the row layout is ready.
  void thread;
  return null;
}

export default function SidebarV2() {
  const projects = useListedProjects();
  // Every project, Solla Code's own included: a Storage cleanup chat sits in
  // the thread list but its workspace is never a listed project.
  const allProjects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const threads = useThreadShells();
  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const workingSideChatsByParent = useMemo(
    () => deriveWorkingSideChatsByParent(threads, startupResumePendingByThreadKey),
    [startupResumePendingByThreadKey, threads],
  );
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const autoSettleAfterDays = useClientSettings((s) => s.sidebarAutoSettleAfterDays);
  const agentStackEnabled = useClientSettings((s) => s.agentStackEnabled);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const sidebarProjectSortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    forkThread,
    deleteThread,
    archiveThread,
  } = useThreadActions();
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const deleteProject = useAtomCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const updateProject = useAtomCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const updateSettings = useUpdateClientSettings();
  const { copyToClipboard: copyProjectPath } = useCopyToClipboard<{ path: string }>({
    onCopy: ({ path }) => {
      toastManager.add({
        type: "success",
        title: "Path copied",
        description: path,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const [projectActionsTarget, setProjectActionsTarget] = useState<SidebarProjectSnapshot | null>(
    null,
  );
  const [projectScopeMenuOpen, setProjectScopeMenuOpen] = useState(false);
  const newThreadContext = useHandleNewThread();
  const openAddProjectCommandPalette = useCallback(
    () => openCommandPalette({ open: "add-project" }),
    [],
  );
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const markThreadVisited = useUiStateStore((s) => s.markThreadVisited);
  const markThreadsVisited = useUiStateStore((s) => s.markThreadsVisited);
  const markThreadUnread = useUiStateStore((s) => s.markThreadUnread);
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeThreadRef = useMemo(
    () => resolveActiveThreadRouteRef(routeTarget, routeDraftThread),
    [routeDraftThread, routeTarget],
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const routeTargetRef = useRef(routeTarget);
  routeTargetRef.current = routeTarget;
  // Post-settle navigation validates against the CURRENT route, not the one
  // captured when the settle started: if the user navigated elsewhere while
  // the command was in flight, completing it must not yank them away.
  const routeThreadKeyRef = useRef(routeThreadKey);
  routeThreadKeyRef.current = routeThreadKey;

  const environmentLabelById = useMemo(
    () =>
      new Map(
        environments.map((environment) => [environment.environmentId, environment.label] as const),
      ),
    [environments],
  );
  const orderedProjects = useMemo(
    () =>
      orderItemsByPreferredIds({
        items: projects,
        preferredIds: projectOrder,
        getId: getProjectOrderKey,
        getPreferenceIds: (project) => [
          getProjectOrderKey(project),
          legacyProjectCwdPreferenceKey(project.workspaceRoot),
        ],
      }),
    [projectOrder, projects],
  );
  const unsortedProjectGroups = useMemo(
    () =>
      buildSidebarProjectSnapshots({
        projects: sidebarProjectSortOrder === "manual" ? orderedProjects : projects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }),
    [
      environmentLabelById,
      orderedProjects,
      primaryEnvironmentId,
      projectGroupingSettings,
      projects,
      sidebarProjectSortOrder,
    ],
  );
  const projectGroups = useMemo(
    () => sortLogicalProjectsForSidebar(unsortedProjectGroups, threads, sidebarProjectSortOrder),
    [sidebarProjectSortOrder, threads, unsortedProjectGroups],
  );
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const {
    providerEntryByEnvironmentId,
    fallbackProviderEntryByInstanceId,
    allProviderDescriptors,
  } = useMemo(() => {
    const byEnv = new Map<EnvironmentId, Map<string, ProviderInstanceEntry>>();
    const fallback = new Map<string, ProviderInstanceEntry>();
    const descriptors: ProviderDescriptorLike[] = [];
    const seenDescriptorKeys = new Set<string>();
    const addDescriptors = (providers: ReadonlyArray<ProviderDescriptorLike>) => {
      for (const provider of providers) {
        const key = `${provider.instanceId}\u0000${provider.driver}`;
        if (seenDescriptorKeys.has(key)) continue;
        seenDescriptorKeys.add(key);
        descriptors.push({ instanceId: provider.instanceId, driver: provider.driver });
      }
    };
    const primaryEntries = deriveProviderInstanceEntries(serverProviders);
    for (const entry of primaryEntries) {
      fallback.set(entry.instanceId as string, entry);
    }
    addDescriptors(serverProviders);
    for (const [envId, config] of serverConfigs.entries()) {
      const entries = deriveProviderInstanceEntries(config.providers);
      const envMap = new Map<string, ProviderInstanceEntry>();
      for (const entry of entries) {
        envMap.set(entry.instanceId as string, entry);
        if (!fallback.has(entry.instanceId as string)) {
          fallback.set(entry.instanceId as string, entry);
        }
      }
      byEnv.set(envId, envMap);
      addDescriptors(config.providers);
    }
    return {
      providerEntryByEnvironmentId: byEnv,
      fallbackProviderEntryByInstanceId: fallback,
      allProviderDescriptors: descriptors,
    };
  }, [serverConfigs, serverProviders]);
  const projectCwdByKey = useMemo(
    () =>
      new Map(
        allProjects.map((project) => [
          `${project.environmentId}:${project.id}`,
          project.workspaceRoot,
        ]),
      ),
    [allProjects],
  );
  const projectDisplayNameByKey = useMemo(
    () =>
      new Map([
        // Unlisted workspaces (Storage cleanup) go by their own title.
        ...allProjects.map(
          (project) => [`${project.environmentId}:${project.id}`, project.title] as const,
        ),
        ...projectGroups.flatMap((group) =>
          group.memberProjects.map(
            (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
          ),
        ),
      ]),
    [allProjects, projectGroups],
  );

  // now is quantized to the minute so effectiveSettled memoization doesn't
  // churn on every render; auto-settle thresholds are day-granular anyway.
  const nowMinute = useNowMinute();
  // Snooze wake times are second-precise, so classifying with the quantized
  // minute would hold a woken thread on the shelf for up to a minute. The
  // tick is a plain counter bumped exactly at the next wake boundary (armed
  // below, after the partition knows the boundary); the partition reads a
  // fresh clock whenever it recomputes.
  const [snoozeWakeTick, bumpSnoozeWakeTick] = useState(0);

  // PR states stream in per-row (rows own the VCS subscriptions); a merged or
  // closed PR auto-settles its thread on the next partition.
  const [changeRequestStateByKey, setChangeRequestStateByKey] = useState<
    ReadonlyMap<string, "open" | "closed" | "merged">
  >(() => new Map());
  const handleChangeRequestState = useCallback(
    (threadKey: string, state: "open" | "closed" | "merged" | null) => {
      setChangeRequestStateByKey((current) => {
        if ((current.get(threadKey) ?? null) === state) return current;
        const next = new Map(current);
        if (state === null) {
          next.delete(threadKey);
        } else {
          next.set(threadKey, state);
        }
        return next;
      });
    },
    [],
  );
  const [terminalWorkingKeys, setTerminalWorkingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const handleTerminalWorkingChange = useCallback((threadKey: string, working: boolean) => {
    setTerminalWorkingKeys((current) => {
      if (current.has(threadKey) === working) return current;
      const next = new Set(current);
      if (working) {
        next.add(threadKey);
      } else {
        next.delete(threadKey);
      }
      return next;
    });
  }, []);

  // Project scope: one menu above the list. Scoping filters the list without
  // making the header width depend on the number or length of project names.
  const [projectScopeKey, setProjectScopeKey] = useState<string | null>(null);
  const scopedProjectGroup = useMemo(
    () =>
      projectScopeKey === null
        ? null
        : (projectGroups.find((project) => project.projectKey === projectScopeKey) ?? null),
    [projectGroups, projectScopeKey],
  );
  const scopedProjectKeys = useMemo(
    () =>
      scopedProjectGroup === null
        ? null
        : new Set(
            scopedProjectGroup.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          ),
    [scopedProjectGroup],
  );
  useEffect(() => {
    if (projectScopeKey !== null && scopedProjectGroup === null) {
      setProjectScopeKey(null);
    }
  }, [projectScopeKey, scopedProjectGroup]);
  // Scope flips drop the selection: rows selected under the old scope may be
  // hidden now, and bulk actions must never count or touch invisible rows.
  useEffect(() => {
    clearSelection();
  }, [clearSelection, projectScopeKey]);

  const handleRemoveProjectMembers = useCallback(
    async (projectGroup: SidebarProjectSnapshot, members: readonly SidebarProjectGroupMember[]) => {
      const api = readLocalApi();
      if (!api) return;

      const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
      const projectThreads = threads.filter((thread) =>
        memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
      );
      const isWholeGroup = members.length === projectGroup.memberProjects.length;
      const singleMember = members.length === 1 ? members[0]! : null;
      const targetLabel = singleMember?.title ?? projectGroup.displayName;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          projectThreads.length > 0
            ? [
                `Remove project "${targetLabel}" and delete its ${projectThreads.length} thread${projectThreads.length === 1 ? "" : "s"}?`,
                ...(singleMember
                  ? [
                      `Path: ${singleMember.workspaceRoot}`,
                      ...(singleMember.environmentLabel
                        ? [`Environment: ${singleMember.environmentLabel}`]
                        : []),
                    ]
                  : [`This removes ${members.length} grouped project entries.`]),
                "This permanently clears conversation history for those threads.",
                isWholeGroup
                  ? "This removes only the project entries, not the files on disk."
                  : "Other entries in this grouped project are unaffected.",
                "This action cannot be undone.",
              ].join("\n")
            : [
                `Remove project "${targetLabel}"?`,
                ...(singleMember
                  ? [
                      `Path: ${singleMember.workspaceRoot}`,
                      ...(singleMember.environmentLabel
                        ? [`Environment: ${singleMember.environmentLabel}`]
                        : []),
                    ]
                  : [`This removes ${members.length} grouped project entries.`]),
                isWholeGroup
                  ? "This removes only the project entries, not the files on disk."
                  : "Other entries in this grouped project are unaffected.",
              ].join("\n"),
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;

      const draftStore = useComposerDraftStore.getState();
      let shouldNavigate = false;
      for (const project of members) {
        const memberThreads = projectThreads.filter(
          (thread) =>
            thread.environmentId === project.environmentId && thread.projectId === project.id,
        );
        const projectRef = scopeProjectRef(project.environmentId, project.id);
        const projectDraftThread = draftStore.getDraftThreadByProjectRef(projectRef);
        const memberRemovalNeedsNavigation = shouldNavigateAfterProjectRemoval({
          routeTarget: routeTargetRef.current,
          projectThreads: memberThreads,
          projectDraftId: projectDraftThread?.draftId ?? null,
        });

        const result = await deleteProject({
          environmentId: project.environmentId,
          input: {
            projectId: project.id,
            ...(memberThreads.length > 0 ? { force: true } : {}),
          },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: `Failed to remove "${project.title}"`,
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          if (shouldNavigate) {
            void router.navigate({ to: "/" });
          }
          return;
        }

        shouldNavigate ||= memberRemovalNeedsNavigation;
        if (projectDraftThread) {
          draftStore.clearDraftThread(projectDraftThread.draftId);
        }
        draftStore.clearProjectDraftThreadId(projectRef);
      }

      if (shouldNavigate) {
        void router.navigate({ to: "/" });
      }
    },
    [deleteProject, router, threads],
  );

  const renameProjectMember = useCallback(
    async (member: SidebarProjectGroupMember, nextTitle: string) => {
      const title = nextTitle.trim();
      if (!title) {
        toastManager.add({ type: "warning", title: "Project title cannot be empty" });
        return;
      }
      if (title === member.title) return;
      const result = await updateProject({
        environmentId: member.environmentId,
        input: { projectId: member.id, title },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to rename project",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    },
    [updateProject],
  );

  const updateProjectGroupingPreference = useCallback(
    (member: SidebarProjectGroupMember, selection: SidebarProjectGroupingMode | "inherit") => {
      const overrideKey = deriveProjectGroupingOverrideKey(member);
      const nextOverrides = { ...projectGroupingSettings.sidebarProjectGroupingOverrides };
      if (selection === "inherit") {
        delete nextOverrides[overrideKey];
      } else {
        nextOverrides[overrideKey] = selection;
      }
      updateSettings({ sidebarProjectGroupingOverrides: nextOverrides });
    },
    [projectGroupingSettings.sidebarProjectGroupingOverrides, updateSettings],
  );

  const handleProjectActions = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, projectGroup: SidebarProjectSnapshot) => {
      event.preventDefault();
      event.stopPropagation();
      setProjectScopeMenuOpen(false);
      window.requestAnimationFrame(() => setProjectActionsTarget(projectGroup));
    },
    [],
  );

  // Settled threads stay in the live shell stream (settled ≠ archived), so
  // the partition works directly off live shells: no archived-snapshot
  // merging, no optimistic holds. Archived threads remain hidden here —
  // archive keeps its original "remove from sidebar" meaning.
  const { activeThreads, snoozedThreads, settledThreads, snoozeNow } = useMemo(() => {
    const now = `${nowMinute}:00.000Z`;
    // Snooze classification uses a REAL clock, not the quantized minute:
    // wake times are second-precise and a woken thread must not linger on
    // the shelf for the rest of the minute. snoozeWakeTick re-runs this
    // memo exactly at the next wake boundary.
    void snoozeWakeTick;
    const preciseNow = new Date().toISOString();
    const visible = threads.filter(
      (thread) =>
        thread.archivedAt === null &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
    );
    const active: EnvironmentThreadShell[] = [];
    const snoozed: EnvironmentThreadShell[] = [];
    const settled: EnvironmentThreadShell[] = [];
    for (const thread of visible) {
      if (!isSidebarListedThread(thread)) {
        continue;
      }
      // Threads on servers without the settlement capability (old server,
      // or descriptor not loaded yet) never classify as settled: the user
      // could neither un-settle nor pin them, so auto-settling them would
      // strand rows in a tail with no working affordances.
      const supportsSettlement =
        serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSettlement === true;
      const supportsSnooze =
        serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true;
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (
        workingSideChatsByParent.has(threadKey) ||
        terminalWorkingKeys.has(threadKey) ||
        // Server-reported queued work keeps a thread in the active section
        // even while its session is idle between turns.
        isAutoResumePendingWork(thread.pendingWork) ||
        startupResumePendingByThreadKey[threadKey] !== undefined
      ) {
        active.push(thread);
        continue;
      }
      const changeRequestState = changeRequestStateByKey.get(threadKey) ?? null;
      // Snooze outranks settled classification: an explicitly snoozed thread
      // belongs to the shelf even if it would also auto-settle (the shelf's
      // wake time is a stronger statement about when it matters again).
      if (supportsSnooze && effectiveSnoozed(thread, { now: preciseNow })) {
        snoozed.push(thread);
      } else if (
        supportsSettlement &&
        effectiveSettled(thread, { now, autoSettleAfterDays, changeRequestState })
      ) {
        settled.push(thread);
      } else {
        active.push(thread);
      }
    }
    return {
      activeThreads: sortThreadsForSidebarV2(active),
      // Soonest wake first: "what comes back next" is the shelf's question.
      snoozedThreads: snoozed.toSorted(
        (left, right) =>
          firstValidTimestampMs(left.snoozedUntil ?? null) -
          firstValidTimestampMs(right.snoozedUntil ?? null),
      ),
      settledThreads: sortSettledThreadsForSidebarV2(settled),
      snoozeNow: preciseNow,
    };
  }, [
    autoSettleAfterDays,
    changeRequestStateByKey,
    nowMinute,
    scopedProjectKeys,
    serverConfigs,
    snoozeWakeTick,
    threads,
    startupResumePendingByThreadKey,
    terminalWorkingKeys,
    workingSideChatsByParent,
  ]);

  // Arm a timeout for the earliest upcoming wake so the shelf empties the
  // moment a snooze expires instead of on the next minute tick. Sorted
  // soonest-first, so entry 0 is the boundary.
  useEffect(() => {
    const nextWakeAtMs =
      snoozedThreads.length > 0 && snoozedThreads[0]?.snoozedUntil != null
        ? Date.parse(snoozedThreads[0].snoozedUntil)
        : Number.NaN;
    if (Number.isNaN(nextWakeAtMs)) return;
    // setTimeout delays are signed 32-bit: anything larger overflows and
    // fires immediately, turning a far-future wake (event-condition snoozes
    // synced from elsewhere) into a tight re-arm loop. Clamped, the timer
    // just re-arms every ~24.8 days until the wake is in range.
    const delayMs = Math.min(Math.max(0, nextWakeAtMs - Date.now()) + 50, 2_147_483_647);
    const id = window.setTimeout(() => bumpSnoozeWakeTick((tick) => tick + 1), delayMs);
    return () => window.clearTimeout(id);
  }, [snoozedThreads]);

  // The settled tail renders in pages: history shouldn't dominate the
  // sidebar, and the common lookups are recent. Expansion resets when the
  // filter context changes so a scope/search flip never inherits a deep
  // page state.
  const [settledVisibleCount, setSettledVisibleCount] = useState(SETTLED_TAIL_INITIAL_COUNT);
  const settledResetKey = projectScopeKey ?? "all";
  const lastSettledResetKeyRef = useRef(settledResetKey);
  if (lastSettledResetKeyRef.current !== settledResetKey) {
    lastSettledResetKeyRef.current = settledResetKey;
    setSettledVisibleCount(SETTLED_TAIL_INITIAL_COUNT);
  }
  const visibleSettledThreads = useMemo(() => {
    if (settledThreads.length <= settledVisibleCount) return settledThreads;
    const visible = settledThreads.slice(0, settledVisibleCount);
    // The open thread must never hide under "Show more": navigating into a
    // deep settled thread (search, deep link) pulls its row into the visible
    // tail so the highlight and the un-settle affordance stay reachable.
    if (routeThreadKey !== null) {
      const routeThread = settledThreads
        .slice(settledVisibleCount)
        .find(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
        );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible;
  }, [routeThreadKey, settledThreads, settledVisibleCount]);
  const hiddenSettledCount = settledThreads.length - visibleSettledThreads.length;
  const showMoreSettled = useCallback(
    () => setSettledVisibleCount((count) => count + SETTLED_TAIL_PAGE_COUNT),
    [],
  );
  const threadsSectionExpanded = useUiStateStore((state) => state.threadsSectionExpanded);
  const setThreadsSectionExpanded = useUiStateStore((state) => state.setThreadsSectionExpanded);
  const toggleThreadsSection = useCallback(
    () => setThreadsSectionExpanded(!threadsSectionExpanded),
    [setThreadsSectionExpanded, threadsSectionExpanded],
  );
  const settledShelfExpanded = useUiStateStore((state) => state.settledShelfExpanded);
  const setSettledShelfExpanded = useUiStateStore((state) => state.setSettledShelfExpanded);
  const toggleSettledShelf = useCallback(
    () => setSettledShelfExpanded(!settledShelfExpanded),
    [setSettledShelfExpanded, settledShelfExpanded],
  );
  const sidebarV2ViewMode = useUiStateStore((state) => state.sidebarV2ViewMode);
  const setSidebarV2ViewMode = useUiStateStore((state) => state.setSidebarV2ViewMode);
  const sidebarV2GroupExpanded = useUiStateStore((state) => state.sidebarV2GroupExpanded);
  const setSidebarV2GroupExpanded = useUiStateStore((state) => state.setSidebarV2GroupExpanded);
  const groupedUnreadWokeSignature = useUiStateStore((state) => {
    if (state.sidebarV2ViewMode !== "grouped") return "";
    const visits = state.threadLastVisitedAtById;
    let signature = "";
    for (const thread of activeThreads) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const lastVisitedAt = visits[key];
      const unread = hasUnseenCompletion({ ...thread, lastVisitedAt });
      const wokeAt = threadWokeAt(thread, { now: snoozeNow });
      const lastVisitedDate =
        lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
      const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
      const woke =
        wokeAtDate !== null && (lastVisitedDate === null || lastVisitedDate < wokeAtDate);
      if (unread || woke) {
        signature += `${key}:${unread ? "u" : ""}${woke ? "w" : ""}|`;
      }
    }
    return signature;
  });
  const renderedSettledThreads = useMemo(() => {
    if (settledShelfExpanded) return visibleSettledThreads;
    if (routeThreadKey === null) return [];
    const routeThread = visibleSettledThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
    );
    return routeThread === undefined ? [] : [routeThread];
  }, [routeThreadKey, settledShelfExpanded, visibleSettledThreads]);

  // The snoozed shelf starts collapsed and remembers its open/closed choice.
  // Collapsed threads don't render (and so don't participate in jump
  // shortcuts or multi-select), matching the settled tail's paging model.
  const snoozedShelfExpanded = useUiStateStore((state) => state.snoozedShelfExpanded);
  const setSnoozedShelfExpanded = useUiStateStore((state) => state.setSnoozedShelfExpanded);
  const toggleSnoozedShelf = useCallback(
    () => setSnoozedShelfExpanded(!snoozedShelfExpanded),
    [setSnoozedShelfExpanded, snoozedShelfExpanded],
  );
  const visibleSnoozedThreads = useMemo(() => {
    if (snoozedShelfExpanded) return snoozedThreads;
    // The open thread must never vanish behind the collapsed shelf: a
    // snoozed thread reached by route (deep link, open before snoozing
    // elsewhere) keeps its row — with highlight and wake affordance — same
    // exception the settled tail's "Show more" makes.
    if (routeThreadKey === null) return [];
    const routeThread = snoozedThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
    );
    return routeThread === undefined ? [] : [routeThread];
  }, [routeThreadKey, snoozedShelfExpanded, snoozedThreads]);

  // In Grouped mode, opening a Finished thread clears its green checkmark right
  // away, but we keep it in Finished while it stays focused so it doesn't jump
  // away under the cursor; once unfocused, it moves cleanly into Idle.
  const [heldFinishedThreadKey, setHeldFinishedThreadKey] = useState<string | null>(null);
  const groupedClassification = useMemo(() => {
    const activeKeys = new Set<string>();
    const workingKeys = new Set<string>();
    const rawFinishedKeys = new Set<string>();
    const statusByKey = new Map<
      string,
      {
        readonly status: ReturnType<typeof resolveSidebarV2Status>;
        readonly isUnread: boolean;
        readonly isWoke: boolean;
      }
    >();
    if (sidebarV2ViewMode !== "grouped") {
      return { activeKeys, workingKeys, rawFinishedKeys, statusByKey };
    }
    const nowMs = Date.now();
    for (const thread of activeThreads) {
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      activeKeys.add(threadKey);
      const ownStatus = resolveSidebarV2Status(thread, nowMs);
      const hasSideChat = workingSideChatsByParent.has(
        sideChatParentActivityKey(thread.environmentId, thread.id),
      );
      const hasStartupResume =
        isAutoResumePendingWork(thread.pendingWork, "startup-resume") ||
        startupResumePendingByThreadKey[threadKey] !== undefined;
      const hasParkedContinuation = thread.pendingWork?.kind === "agent-continuation";
      const hasWorkingTerminal = terminalWorkingKeys.has(threadKey);
      const status =
        ownStatus === "ready" &&
        (hasSideChat || hasStartupResume || hasParkedContinuation || hasWorkingTerminal)
          ? "working"
          : ownStatus;
      const lastVisitedAt = useUiStateStore.getState().threadLastVisitedAtById[threadKey];
      const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
      const wokeAt = threadWokeAt(thread, { now: snoozeNow });
      const lastVisitedDate =
        lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
      const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
      const isWoke =
        wokeAtDate !== null && (lastVisitedDate === null || lastVisitedDate < wokeAtDate);
      statusByKey.set(threadKey, { status, isUnread, isWoke });
      const rawGroup = classifySidebarInboxGroup({
        status,
        hasCompletedCheckmark: isUnread,
        isWoke,
      });
      if (rawGroup === "working") {
        workingKeys.add(threadKey);
      } else if (rawGroup === "finished") {
        rawFinishedKeys.add(threadKey);
      }
    }
    return { activeKeys, workingKeys, rawFinishedKeys, statusByKey };
  }, [
    activeThreads,
    groupedUnreadWokeSignature,
    sidebarV2ViewMode,
    snoozeNow,
    startupResumePendingByThreadKey,
    terminalWorkingKeys,
    workingSideChatsByParent,
  ]);
  const rawFinishedKeysRef = useRef(groupedClassification.rawFinishedKeys);
  rawFinishedKeysRef.current = groupedClassification.rawFinishedKeys;
  const effectiveHeldFinishedKey =
    sidebarV2ViewMode === "grouped"
      ? resolveHeldFinishedThreadKey({
          previousHeldKey: heldFinishedThreadKey,
          focusedThreadKey: routeThreadKey,
          rawFinishedKeys: groupedClassification.rawFinishedKeys,
          workingKeys: groupedClassification.workingKeys,
          activeKeys: groupedClassification.activeKeys,
        })
      : null;
  useLayoutEffect(() => {
    if (heldFinishedThreadKey !== effectiveHeldFinishedKey) {
      setHeldFinishedThreadKey(effectiveHeldFinishedKey);
    }
  }, [effectiveHeldFinishedKey, heldFinishedThreadKey]);

  const groupedActiveThreads = useMemo(() => {
    if (sidebarV2ViewMode !== "grouped") {
      return {
        working: [] as EnvironmentThreadShell[],
        finished: [] as EnvironmentThreadShell[],
        idle: [] as EnvironmentThreadShell[],
      };
    }
    return partitionSidebarInboxGroups(activeThreads, (thread) => {
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const info = groupedClassification.statusByKey.get(threadKey);
      if (!info) return "idle";
      return classifySidebarInboxGroup({
        status: info.status,
        hasCompletedCheckmark: info.isUnread,
        isWoke: info.isWoke,
        isHeldFinished: effectiveHeldFinishedKey === threadKey,
      });
    });
  }, [
    activeThreads,
    effectiveHeldFinishedKey,
    groupedClassification.statusByKey,
    sidebarV2ViewMode,
  ]);

  const visibleGroupedThreads = useMemo(() => {
    const resolveVisible = (group: SidebarInboxGroup) => {
      const list = groupedActiveThreads[group];
      if (sidebarV2GroupExpanded[group]) return list;
      if (routeThreadKey === null) return [];
      const routeThread = list.find(
        (thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
      );
      return routeThread === undefined ? [] : [routeThread];
    };
    return {
      working: resolveVisible("working"),
      finished: resolveVisible("finished"),
      idle: resolveVisible("idle"),
    };
  }, [groupedActiveThreads, routeThreadKey, sidebarV2GroupExpanded]);

  const totalThreadCount = activeThreads.length + snoozedThreads.length + settledThreads.length;
  const orderedThreads = useMemo(
    () =>
      sidebarV2ViewMode === "grouped"
        ? [
            ...visibleGroupedThreads.working,
            ...visibleGroupedThreads.finished,
            ...visibleGroupedThreads.idle,
            ...visibleSnoozedThreads,
            ...renderedSettledThreads,
          ]
        : [...activeThreads, ...visibleSnoozedThreads, ...renderedSettledThreads],
    [
      activeThreads,
      renderedSettledThreads,
      sidebarV2ViewMode,
      visibleGroupedThreads.finished,
      visibleGroupedThreads.idle,
      visibleGroupedThreads.working,
      visibleSnoozedThreads,
    ],
  );
  const orderedThreadKeys = useMemo(
    () =>
      orderedThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [orderedThreads],
  );
  // Rows call back into the click handler without carrying the ordered list as
  // a prop — a fresh array identity per shell update would defeat every row's
  // memoization. The ref keeps shift-range-select working against the list as
  // rendered at click time.
  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  orderedThreadKeysRef.current = orderedThreadKeys;
  const threadByKey = useMemo(
    () =>
      new Map(
        orderedThreads.map(
          (thread) =>
            [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
        ),
      ),
    [orderedThreads],
  );
  // Handlers read these through refs: depending on per-update Map/Set
  // identities would give every row a fresh callback prop on each shell
  // event and defeat row memoization during streaming.
  const threadByKeyRef = useRef(threadByKey);
  threadByKeyRef.current = threadByKey;
  // handleNewThread is inherently unstable (depends on the projects list);
  // a ref keeps it out of attemptSettle's dependency array.
  const handleNewThreadRef = useRef(newThreadContext.handleNewThread);
  handleNewThreadRef.current = newThreadContext.handleNewThread;
  const settledThreadKeys = useMemo(
    () =>
      new Set(
        settledThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [settledThreads],
  );
  const settledThreadKeysRef = useRef(settledThreadKeys);
  settledThreadKeysRef.current = settledThreadKeys;
  const snoozedThreadKeys = useMemo(
    () =>
      new Set(
        snoozedThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [snoozedThreads],
  );
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);
  snoozedThreadKeysRef.current = snoozedThreadKeys;
  const allThreadsRef = useRef(threads);
  allThreadsRef.current = threads;
  const workingSideChatsByParentRef = useRef(workingSideChatsByParent);
  workingSideChatsByParentRef.current = workingSideChatsByParent;
  const startupResumePendingByThreadKeyRef = useRef(startupResumePendingByThreadKey);
  startupResumePendingByThreadKeyRef.current = startupResumePendingByThreadKey;
  const serverConfigsRef = useRef(serverConfigs);
  serverConfigsRef.current = serverConfigs;
  const agentStackEnabledRef = useRef(agentStackEnabled);
  agentStackEnabledRef.current = agentStackEnabled;
  const autoSettleAfterDaysRef = useRef(autoSettleAfterDays);
  autoSettleAfterDaysRef.current = autoSettleAfterDays;
  const collectAllCompletedCheckmarkTargets = useCallback(() => {
    const hiddenSidebarV2Keys = new Set<string>([
      ...settledThreadKeysRef.current,
      ...snoozedThreadKeysRef.current,
    ]);
    return collectCompletedCheckmarkTargets({
      threads: allThreadsRef.current,
      threadLastVisitedAtById: useUiStateStore.getState().threadLastVisitedAtById,
      workingSideChatsByParent: workingSideChatsByParentRef.current,
      startupResumePendingByThreadKey: startupResumePendingByThreadKeyRef.current,
      sidebarV2Enabled: true,
      includeAgents: agentStackEnabledRef.current,
      serverConfigs: serverConfigsRef.current,
      autoSettleAfterDays: autoSettleAfterDaysRef.current,
      hiddenSidebarV2Keys,
    });
  }, []);

  const jumpLabelByKey = useMemo(() => {
    const mapping = new Map<string, string>();
    for (const [index, threadKey] of orderedThreadKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(threadKey, label);
    }
    return mapping;
  }, [keybindings, orderedThreadKeys]);
  const [showJumpHints, setShowJumpHints] = useState(false);

  // Settled threads are live shells, so opening one is plain navigation:
  // history stays readable without un-settling, and sending a message or
  // starting a session un-settles server-side.
  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef) => {
      const targetThreadKey = scopedThreadKey(threadRef);
      if (rawFinishedKeysRef.current.has(targetThreadKey)) {
        setHeldFinishedThreadKey(targetThreadKey);
      }
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(targetThreadKey);
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar: () => setOpenMobile(false),
        startTransition,
        navigate: () => {
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          });
        },
      });
    },
    [clearSelection, isMobile, router, setOpenMobile, setSelectionAnchor],
  );

  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const startThreadRename = useCallback((threadRef: ScopedThreadRef, title: string) => {
    setRenamingThreadKey(scopedThreadKey(threadRef));
    setRenamingTitle(title);
  }, []);
  const cancelThreadRename = useCallback(() => setRenamingThreadKey(null), []);
  const commitThreadRename = useCallback(
    (threadRef: ScopedThreadRef, title: string, originalTitle: string) => {
      void (async () => {
        const trimmed = title.trim();
        setRenamingThreadKey(null);
        if (trimmed.length === 0) {
          toastManager.add({ type: "warning", title: "Thread title cannot be empty" });
          return;
        }
        if (trimmed === originalTitle) return;
        const result = await updateThreadMetadata({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, title: trimmed },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to rename thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [updateThreadMetadata],
  );

  const handleThreadClick = useCallback(
    (event: RowPressActivationEvent, threadRef: ScopedThreadRef) => {
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const threadKey = scopedThreadKey(threadRef);
      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(threadKey, orderedThreadKeysRef.current);
        return;
      }
      if (isTrailingDoubleClick(event.detail)) {
        return;
      }
      navigateToThread(threadRef);
    },
    [navigateToThread, rangeSelectTo, toggleThreadSelection],
  );

  // A settle per thread at a time: double clicks and repeated menu picks
  // must not dispatch a second settle that fails and toasts a false error.
  const settlingThreadKeysRef = useRef(new Set<string>());
  const settleConfirmationThreadKeysRef = useRef(new Set<string>());
  const confirmSettleThreadRefs = useCallback(async (threadRefs: readonly ScopedThreadRef[]) => {
    const api = readLocalApi();
    if (!api || threadRefs.length === 0) return false;
    const threadKeys = threadRefs.map(scopedThreadKey);
    if (threadKeys.some((threadKey) => settleConfirmationThreadKeysRef.current.has(threadKey))) {
      return false;
    }
    for (const threadKey of threadKeys) {
      settleConfirmationThreadKeysRef.current.add(threadKey);
    }
    try {
      const titles = threadRefs.flatMap((threadRef) => {
        const thread = threadByKeyRef.current.get(scopedThreadKey(threadRef));
        return thread ? [thread.title] : [];
      });
      if (titles.length === 0) return false;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(buildSettleThreadsConfirmationMessage(titles)),
      );
      return confirmed._tag === "Success" && confirmed.value;
    } finally {
      for (const threadKey of threadKeys) {
        settleConfirmationThreadKeysRef.current.delete(threadKey);
      }
    }
  }, []);
  // Parking the thread you're looking at (settle or snooze) moves you
  // forward: the next remaining card (never a settled or snoozed row, never
  // one leaving in the same batch), or a fresh draft in this project when it
  // was the last active one. Callers snapshot the plan BEFORE the command
  // mutates the partition; background parks never navigate (null plan).
  const planForwardNavigation = useCallback(
    (threadKey: string, coParkingKeys?: ReadonlySet<string>): (() => void) | null => {
      if (routeThreadKeyRef.current !== threadKey) return null;
      const shell = threadByKeyRef.current.get(threadKey);
      const orderedKeys = orderedThreadKeysRef.current;
      const settledKeys = settledThreadKeysRef.current;
      const snoozedKeys = snoozedThreadKeysRef.current;
      const currentIndex = orderedKeys.indexOf(threadKey);
      const nextCardKey =
        currentIndex === -1
          ? null
          : ([...orderedKeys.slice(currentIndex + 1), ...orderedKeys.slice(0, currentIndex)].find(
              (key) => !settledKeys.has(key) && !snoozedKeys.has(key) && !coParkingKeys?.has(key),
            ) ?? null);
      const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
      return nextThread
        ? () => navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id))
        : shell
          ? () =>
              void handleNewThreadRef.current(scopeProjectRef(shell.environmentId, shell.projectId))
          : () => void router.navigate({ to: "/" });
    },
    [navigateToThread, router],
  );

  const attemptSettle = useCallback(
    (
      threadRef: ScopedThreadRef,
      opts: { coSettlingKeys?: ReadonlySet<string>; confirmationGranted?: boolean } = {},
    ) => {
      void (async () => {
        const threadKey = scopedThreadKey(threadRef);
        if (settlingThreadKeysRef.current.has(threadKey)) return;
        if (!opts.confirmationGranted && !(await confirmSettleThreadRefs([threadRef]))) return;
        settlingThreadKeysRef.current.add(threadKey);
        try {
          const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
          const result = await settleThread(threadRef);
          if (result._tag === "Failure") {
            // Never navigate away from a thread that did not settle.
            if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to settle thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          // Only move forward if the user is still on the settled thread —
          // a navigation made during the await wins over ours.
          if (routeThreadKeyRef.current === threadKey) {
            navigateAfterSettle?.();
          }
        } finally {
          settlingThreadKeysRef.current.delete(threadKey);
        }
      })();
    },
    [confirmSettleThreadRefs, planForwardNavigation, settleThread],
  );
  const attemptUnsettle = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const result = await unsettleThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to un-settle thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [unsettleThread],
  );
  // "Clear" on the settled shelf archives the whole tail in one go. Archive
  // rather than delete: "remove from the sidebar" is already what archive
  // means here, and it is recoverable — settled threads are finished work, not
  // disposable work, and a bulk action is the wrong place to be irreversible.
  const [clearingSettled, setClearingSettled] = useState(false);
  const clearSettledThreads = useCallback(() => {
    if (clearingSettled || settledThreads.length === 0) return;
    void (async () => {
      const api = readLocalApi();
      if (api) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            settledThreads.length === 1
              ? "Archive this settled thread? You can restore it from Archived."
              : `Archive all ${settledThreads.length} settled threads? You can restore them from Archived.`,
          ),
        );
        if (confirmed._tag !== "Success" || !confirmed.value) return;
      }
      setClearingSettled(true);
      let failed = 0;
      try {
        // Sequential on purpose: archiveThread navigates away when it archives
        // the thread you are currently looking at, and racing that against the
        // next archive leaves the router pointing at a thread already gone.
        for (const thread of settledThreads) {
          const result = await archiveThread(scopeThreadRef(thread.environmentId, thread.id), {
            quiet: true,
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) failed += 1;
        }
      } finally {
        setClearingSettled(false);
      }
      if (failed > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              failed === 1
                ? "1 thread could not be archived"
                : `${failed} threads could not be archived`,
            description: "Threads with a turn still running stay in the list.",
          }),
        );
      }
    })();
  }, [archiveThread, clearingSettled, settledThreads]);
  const attemptUnsnooze = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const result = await unsnoozeThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to wake thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [unsnoozeThread],
  );
  // One snooze per thread at a time — same double-dispatch guard as settle.
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const attemptSnooze = useCallback(
    (
      threadRef: ScopedThreadRef,
      preset: SnoozePreset,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const threadKey = scopedThreadKey(threadRef);
        if (snoozingThreadKeysRef.current.has(threadKey)) return;
        snoozingThreadKeysRef.current.add(threadKey);
        try {
          // Snoozing the open thread moves you forward, same as settle —
          // both park the thread you're done with for now.
          const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
          const result = await snoozeThread(threadRef, preset.snoozedUntil);
          if (result._tag === "Failure") {
            // Never navigate away from a thread that did not snooze.
            if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to snooze thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          // Snooze hides the row, so the toast is the only confirmation —
          // and the Undo is the escape hatch for a mis-click.
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: `Snoozed until ${snoozeWakeDescription(preset.snoozedUntil, new Date())}`,
              timeout: 5_000,
              actionProps: {
                children: "Undo",
                onClick: () => attemptUnsnooze(threadRef),
              },
            }),
          );
          // Only move forward if the user is still on the snoozed thread —
          // a navigation made during the await wins over ours.
          if (routeThreadKeyRef.current === threadKey) {
            navigateAfterSnooze?.();
          }
        } finally {
          snoozingThreadKeysRef.current.delete(threadKey);
        }
      })();
    },
    [attemptUnsnooze, planForwardNavigation, snoozeThread],
  );

  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const handleMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      // One exact actionable set: keys whose rows are actually rendered
      // right now. Selections can outlive their rows (settled-tail paging,
      // thread deletion elsewhere) and the menu labels must count only what
      // the actions will touch.
      const threadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys].filter(
        (threadKey) => threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      // Snooze (N) is offered when every selected thread can actually take
      // it — a mixed selection with blocked-on-you work would half-apply.
      const selectionNow = new Date().toISOString();
      const snoozableThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const canSnoozeSelection = snoozableThreads.every(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true &&
          canSnooze(thread, { now: selectionNow }),
      );
      const snoozePresets = resolveSnoozePresets(new Date());
      const allCompletedTargets = collectAllCompletedCheckmarkTargets();
      const selectedKeySet = new Set(threadKeys);
      const selectedCompletedEntries = allCompletedTargets.filter((entry) =>
        selectedKeySet.has(entry.threadId),
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            { id: "settle", label: `Settle (${count})` },
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: `Snooze (${count})`,
                    children: snoozePresets.map((preset) => ({
                      id: `snooze:${preset.id}`,
                      label: `${preset.label} (${preset.whenLabel})`,
                    })),
                  },
                ]
              : []),
            ...(selectedCompletedEntries.length > 0
              ? [
                  {
                    id: "mark-read",
                    label: `Mark as read (${selectedCompletedEntries.length})`,
                  },
                ]
              : []),
            ...(allCompletedTargets.length > 0
              ? [{ id: "mark-all-read", label: "Mark all as read" }]
              : []),
            { id: "mark-unread", label: `Mark unread (${count})` },
            { id: "delete", label: `Delete (${count})`, destructive: true },
          ],
          position,
        ),
      );
      if (clicked._tag === "Failure") return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset = snoozePresets.find(
          (candidate) => `snooze:${candidate.id}` === clicked.value,
        );
        if (preset) {
          // Post-snooze navigation must skip threads snoozing in this same
          // batch — they are all leaving the card block together.
          const coSnoozingKeys = new Set(threadKeys);
          for (const thread of snoozableThreads) {
            attemptSnooze(scopeThreadRef(thread.environmentId, thread.id), preset, {
              coSnoozingKeys,
            });
          }
          clearSelection();
        }
        return;
      }
      if (clicked.value === "settle") {
        // Post-settle navigation must skip threads settling in this same
        // batch — they are all leaving the card block together. Rows that
        // are already explicitly settled are skipped: nothing to do on a
        // valid mixed selection.
        const settleTargets = threadKeys.flatMap((threadKey) => {
          const thread = threadByKeyRef.current.get(threadKey);
          return !thread || thread.settledOverride === "settled"
            ? []
            : [scopeThreadRef(thread.environmentId, thread.id)];
        });
        if (!(await confirmSettleThreadRefs(settleTargets))) return;
        const coSettlingKeys = new Set(settleTargets.map(scopedThreadKey));
        for (const threadRef of settleTargets) {
          attemptSettle(threadRef, { coSettlingKeys, confirmationGranted: true });
        }
        clearSelection();
        return;
      }
      if (clicked.value === "mark-read") {
        markThreadsVisited(selectedCompletedEntries);
        clearSelection();
        return;
      }
      if (clicked.value === "mark-all-read") {
        markThreadsVisited(allCompletedTargets);
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = threadByKeyRef.current.get(threadKey);
          markThreadUnread(threadKey, thread?.latestTurn?.completedAt);
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              `Delete ${count} thread${count === 1 ? "" : "s"}?`,
              "This permanently clears conversation history for these threads.",
            ].join("\n"),
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      // Grown as deletions actually land, never seeded with the whole batch:
      // orphaned-worktree detection must only discount threads that are
      // really gone, or the first delete would treat still-alive batch mates
      // as deleted and remove a worktree they still point at.
      const deletedThreadKeys = new Set<string>();
      for (const threadKey of threadKeys) {
        const thread = threadByKeyRef.current.get(threadKey);
        if (!thread) continue;
        const result = await deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
          deletedThreadKeys,
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to delete threads",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
        deletedThreadKeys.add(threadKey);
      }
      removeFromSelection(threadKeys);
    },
    [
      attemptSettle,
      attemptSnooze,
      clearSelection,
      collectAllCompletedCheckmarkTargets,
      confirmSettleThreadRefs,
      confirmThreadDelete,
      deleteThread,
      markThreadsVisited,
      markThreadUnread,
      removeFromSelection,
      serverConfigs,
    ],
  );

  const handleThreadContextMenu = useCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      hasCompletedCheckmark: boolean,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        if (selectionState.hasSelection() && selectionState.selectedThreadKeys.has(threadKey)) {
          await handleMultiSelectContextMenu(position);
          return;
        }
        const thread = threadByKeyRef.current.get(threadKey);
        if (!thread) return;
        // Un-settle works on every settled row: for explicit settles it
        // clears the override, for auto-settled rows it pins the thread
        // active until real activity clears the pin. Environments without
        // the settlement capability get no lifecycle items at all.
        const supportsSettlement =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSettlement ===
          true;
        const supportsSnooze =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true;
        const supportsSideChats =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSideChats ===
          true;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        // Presets resolve at menu-open time (same as the popover).
        const snoozePresets = resolveSnoozePresets(new Date());
        const allCompletedTargets = collectAllCompletedCheckmarkTargets();
        const readMenuItems = buildSingleThreadReadMenuItems({
          isTargetCompleted: hasCompletedCheckmark,
          hasAnyCompleted: hasCompletedCheckmark || allCompletedTargets.length > 0,
          includeMarkUnread: true,
        });
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            joinContextMenuGroups([
              // 1. Triage / inbox lifecycle
              [
                ...(supportsSettlement
                  ? [
                      isSettled
                        ? { id: "unsettle", label: "Un-settle thread" }
                        : { id: "settle", label: "Settle thread" },
                    ]
                  : []),
                ...(supportsSnooze
                  ? [
                      isSnoozed
                        ? { id: "unsnooze", label: "Wake thread" }
                        : {
                            id: "snooze",
                            label: "Snooze",
                            disabled: !canSnooze(thread, { now: new Date().toISOString() }),
                            children: snoozePresets.map((preset) => ({
                              id: `snooze:${preset.id}`,
                              label: `${preset.label} (${preset.whenLabel})`,
                            })),
                          },
                    ]
                  : []),
              ],
              // 2. Read status
              readMenuItems,
              // 3. Thread actions
              [
                { id: "rename", label: "Rename thread" },
                ...(supportsSideChats ? [{ id: "side-chat", label: "Open side chat" }] : []),
                { id: "fork", label: "Fork conversation" },
                ...(thread.branch
                  ? [
                      {
                        id: "new-thread-on-branch",
                        label: `New thread on ${thread.branch}`,
                      },
                    ]
                  : []),
              ],
              // 4. Copy & export
              [
                { id: "copy-thread-id", label: "Copy thread ID" },
                { id: "export-json", label: "Export conversation as JSON" },
              ],
              // 5. Destructive
              [{ id: "delete", label: "Delete", destructive: true, icon: "trash" }],
            ]),
            position,
          ),
        );
        if (clicked._tag === "Failure") return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset = snoozePresets.find(
            (candidate) => `snooze:${candidate.id}` === clicked.value,
          );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "new-thread-on-branch": {
            // Explicit branch carry-over: reuse the thread's worktree when it
            // has one, otherwise its branch on the local checkout.
            const result = await settlePromise(() =>
              handleNewThreadRef.current(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Could not create thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          // Lets a thread be referenced by id from another chat, which is the
          // only handle the agent tooling can resolve a thread by.
          case "copy-thread-id": {
            const threadId = String(threadRef.threadId);
            void navigator.clipboard.writeText(threadId).then(
              () => {
                toastManager.add({
                  type: "success",
                  title: "Thread ID copied",
                  description: threadId,
                });
              },
              (error) => {
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: "Could not copy thread ID",
                    description: error instanceof Error ? error.message : "An error occurred.",
                  }),
                );
              },
            );
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "fork": {
            const result = await forkThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to fork conversation",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "side-chat": {
            const result = await forkThread(threadRef, { asSideChat: true });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to open side chat",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "mark-read":
            markThreadVisited(threadKey, resolveThreadReadVisitedAt(thread));
            return;
          case "mark-all-read": {
            const entries =
              hasCompletedCheckmark &&
              !allCompletedTargets.some((entry) => entry.threadId === threadKey)
                ? [
                    ...allCompletedTargets,
                    { threadId: threadKey, visitedAt: resolveThreadReadVisitedAt(thread) },
                  ]
                : allCompletedTargets;
            markThreadsVisited(entries);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadKey, thread.latestTurn?.completedAt);
            return;
          case "export-json": {
            const result = await settlePromise(() => exportThreadJson(threadRef));
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Could not export conversation",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    `Delete thread "${thread.title}"?`,
                    "This permanently clears conversation history for this thread.",
                  ].join("\n"),
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to delete thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
    [
      attemptSettle,
      attemptSnooze,
      attemptUnsettle,
      attemptUnsnooze,
      collectAllCompletedCheckmarkTargets,
      confirmThreadDelete,
      deleteThread,
      forkThread,
      handleMultiSelectContextMenu,
      markThreadsVisited,
      markThreadUnread,
      markThreadVisited,
      serverConfigs,
      startThreadRename,
    ],
  );

  // Thread jump (cmd+1..9) and prev/next traversal reuse the same commands as
  // v1 — the keybinding layer is shared, only the ordered list differs.
  const routeTerminalOpen = useTerminalUiStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef)
          .mainSurface === "terminal"
      : false,
  );
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen: routeTerminalOpen,
          modelPickerOpen: isModelPickerOpen(),
        },
      });
      const navigateToThreadKey = (targetThreadKey: string | null) => {
        if (!targetThreadKey) return false;
        const targetThread = threadByKey.get(targetThreadKey);
        if (!targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToThreadKey(
          resolveAdjacentThreadId({
            threadIds: orderedThreadKeys,
            currentThreadId: routeThreadKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToThreadKey(orderedThreadKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    keybindings,
    navigateToThread,
    orderedThreadKeys,
    routeTerminalOpen,
    routeThreadKey,
    threadByKey,
  ]);

  // Same predicate as v1: hints show only while the held modifiers exactly
  // match a thread-jump binding. Adding Shift (screenshots) or Alt no
  // longer matches ⌘1..9, so the overlay hides for chords like ⌘⇧4.
  const shortcutModifiers = useShortcutModifierState();
  const shouldShowJumpHintsNow = shouldShowThreadJumpHintsForModifiers(
    shortcutModifiers,
    keybindings,
    { platform: navigator.platform },
  );
  useEffect(() => {
    setShowJumpHints(shouldShowJumpHintsNow);
  }, [shouldShowJumpHintsNow]);

  const attachListAutoAnimateRef = useCallback((node: HTMLUListElement | null) => {
    if (!node) return;
    autoAnimate(node, { duration: 150, easing: "ease-out" });
  }, []);

  // New thread defaults to the project you're in (active thread's project,
  // falling back to the top project) — same resolution the command palette
  // uses. The command palette already offers a "New thread in..." submenu
  // for multi-project setups.
  const handleNewThreadClick = useCallback(() => {
    // One project: nothing to pick, create immediately.
    if (projectGroups.length <= 1) {
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar: () => setOpenMobile(false),
        startTransition,
        navigate: () => {
          void startNewThreadFromContext({
            activeDraftThread: newThreadContext.activeDraftThread,
            activeThread: newThreadContext.activeThread ?? undefined,
            defaultProjectRef: newThreadContext.defaultProjectRef,
            handleNewThread: newThreadContext.handleNewThread,
          });
        },
      });
      return;
    }
    navigateAfterMobileSidebarClose({
      isMobile,
      closeMobileSidebar: () => setOpenMobile(false),
      navigate: () => openCommandPalette({ open: "new-thread-in" }),
    });
  }, [isMobile, newThreadContext, projectGroups.length, setOpenMobile]);

  const commandPaletteShortcutLabel = shortcutLabelForCommand(keybindings, "commandPalette.toggle");
  // Same resolution as v1: prefer the local-thread binding, fall back to
  // chat.new, no platform gating — web users have working shortcuts too.
  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.newLocal") ??
    shortcutLabelForCommand(keybindings, "chat.new");
  // On small/mobile layouts, scroll the entire sidebar body together so the
  // Search/Projects/Agents stack does not squeeze Threads into a tiny window.
  // Desktop keeps top controls pinned and gives each thread section its own
  // localized scroll pane.
  const useFullSidebarScroll = isMobile;
  const topControlsGroup = (
    <SidebarGroup className="gap-1 p-2">
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          {/* Opens the palette over the bus rather than as a Dialog.Trigger:
              CommandPaletteLoader mounts the CommandDialog root lazily, so
              no root exists at startup for a trigger to attach to. */}
          <SidebarMenuButton
            type="button"
            aria-label="Search chats, settings and commands"
            aria-haspopup="dialog"
            className="h-8 max-md:h-11 rounded-md bg-sidebar-control-surface px-[calc(--spacing(2.5)-1px)] font-normal text-sidebar-muted-foreground border border-sidebar-border hover:bg-sidebar-row-hover focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
            data-testid="command-palette-trigger"
            onClick={() => openCommandPalette()}
          >
            <SearchIcon />
            <div className="flex-1 truncate text-left">Search</div>
            {commandPaletteShortcutLabel ? (
              <Kbd className="mr-px hidden h-4 min-w-0 rounded-sm border border-sidebar-border bg-surface-hover px-1.5 text-[10px] text-sidebar-muted-foreground md:inline-flex pointer-coarse:hidden">
                {commandPaletteShortcutLabel}
              </Kbd>
            ) : null}
          </SidebarMenuButton>
        </div>
        <div className="shrink-0">
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  className="focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                  onClick={handleNewThreadClick}
                  disabled={projects.length === 0}
                  aria-label="New thread"
                />
              }
            >
              <SquarePenIcon />
            </TooltipTrigger>
            <TooltipPopup side="right">
              {newThreadShortcutLabel ? `New thread (${newThreadShortcutLabel})` : "New thread"}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
      {projectGroups.length > 0 ? (
        <div className="flex items-center gap-1">
          <Menu open={projectScopeMenuOpen} onOpenChange={setProjectScopeMenuOpen}>
            <MenuTrigger
              render={
                <SidebarMenuButton
                  aria-label="Filter threads by project"
                  className="min-w-0 flex-1 focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                />
              }
            >
              {scopedProjectGroup ? (
                <ProjectFavicon
                  environmentId={scopedProjectGroup.environmentId}
                  cwd={scopedProjectGroup.workspaceRoot}
                  projectName={scopedProjectGroup.displayName}
                  className="size-4 shrink-0"
                />
              ) : (
                <FolderIcon className="size-4 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">
                {scopedProjectGroup?.displayName ?? "All Projects"}
              </span>
              <ChevronDownIcon className="-mr-px size-4 shrink-0" />
            </MenuTrigger>
            <MenuPopup align="start" className="w-(--anchor-width)">
              <MenuRadioGroup
                value={projectScopeKey ?? "all"}
                onValueChange={(value) =>
                  setProjectScopeKey(value === "all" ? null : (value as string))
                }
              >
                <MenuRadioItem
                  value="all"
                  closeOnClick
                  className="h-8 min-h-8 px-1 py-0 text-sm font-medium [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center [&>span:last-child]:gap-2"
                >
                  <FolderIcon className="size-4 shrink-0" />
                  <span className="min-w-0 truncate text-sm">All Projects</span>
                </MenuRadioItem>
                {projectGroups.map((project) => {
                  const scopeKey = project.projectKey;
                  return (
                    <MenuRadioItem
                      key={scopeKey}
                      value={scopeKey}
                      closeOnClick
                      className="h-8 min-h-8 px-1 py-0 text-sm font-medium [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center [&>span:last-child]:gap-2"
                    >
                      <ProjectFavicon
                        environmentId={project.environmentId}
                        cwd={project.workspaceRoot}
                        projectName={project.displayName}
                        className="size-4 shrink-0"
                      />
                      <span className="min-w-0 truncate text-sm">{project.displayName}</span>
                      {primaryEnvironmentId !== null &&
                      project.environmentId !== primaryEnvironmentId ? (
                        <ServerIcon
                          aria-hidden
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                      ) : null}
                      <button
                        type="button"
                        aria-label={`Project actions for ${project.displayName}`}
                        title={`Project actions for ${project.displayName}`}
                        className="ml-auto inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          void handleProjectActions(event, project);
                        }}
                      >
                        <EllipsisIcon className="size-3.5" />
                      </button>
                    </MenuRadioItem>
                  );
                })}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  className="shrink-0 focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                  onClick={openAddProjectCommandPalette}
                  type="button"
                  aria-label="New project"
                />
              }
            >
              <FolderPlusIcon />
            </TooltipTrigger>
            <TooltipPopup side="right">New project</TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
      <OrchestratorSidebarEntry onNavigate={isMobile ? () => setOpenMobile(false) : undefined} />
      <AgentStackSidebarEntry />
    </SidebarGroup>
  );
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        scrollable={useFullSidebarScroll}
        className="gap-0"
        fixedHeader={useFullSidebarScroll ? undefined : topControlsGroup}
      >
        {useFullSidebarScroll ? topControlsGroup : null}
        <SidebarGroup
          className={cn(
            "px-2 pb-1 pt-0",
            threadsSectionExpanded && !useFullSidebarScroll
              ? "min-h-0 flex-1 overflow-hidden"
              : "shrink-0",
          )}
        >
          {/* Pinned section header: never scrolls off-screen. pr-0.5 centres the
              28px buttons on the 32px action buttons above. */}
          <div className="mb-0.5 flex min-w-0 shrink-0 items-center gap-1 pr-0.5 max-md:pr-0">
            <button
              type="button"
              onClick={toggleThreadsSection}
              aria-expanded={threadsSectionExpanded}
              aria-controls={THREADS_SECTION_BODY_ID}
              data-testid="sidebar-v2-threads-section-toggle"
              className="relative flex min-h-6 max-md:min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-left text-[11px] font-semibold uppercase tracking-[0.08em] text-sidebar-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="min-w-0 truncate">
                {threadsSectionExpanded ? "Threads" : `Threads (${totalThreadCount})`}
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3 shrink-0 opacity-75 transition-transform",
                  !threadsSectionExpanded && "-rotate-90",
                )}
              />
            </button>
            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label="Thread view mode"
                    title={`View mode: ${sidebarV2ViewMode === "grouped" ? "Grouped" : "Simple"}`}
                    data-testid="sidebar-v2-view-mode-trigger"
                    className="relative inline-flex size-7 max-md:size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground/70 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <SlidersHorizontalIcon className="size-3.5" />
              </MenuTrigger>
              <MenuPopup side="bottom" align="end" className="w-40">
                <MenuGroup>
                  <MenuGroupLabel>View mode</MenuGroupLabel>
                  <MenuRadioGroup
                    value={sidebarV2ViewMode}
                    onValueChange={(value) => {
                      if (value === "simple" || value === "grouped") {
                        setSidebarV2ViewMode(value as SidebarThreadViewMode);
                      }
                    }}
                  >
                    <MenuRadioItem
                      value="simple"
                      closeOnClick
                      data-testid="sidebar-v2-view-mode-simple"
                      className="text-xs font-medium [&>span:last-child]:flex [&>span:last-child]:items-center [&>span:last-child]:justify-between [&>span:last-child]:gap-2"
                    >
                      <span>Simple</span>
                      {sidebarV2ViewMode === "simple" ? (
                        <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                      ) : null}
                    </MenuRadioItem>
                    <MenuRadioItem
                      value="grouped"
                      closeOnClick
                      data-testid="sidebar-v2-view-mode-grouped"
                      className="text-xs font-medium [&>span:last-child]:flex [&>span:last-child]:items-center [&>span:last-child]:justify-between [&>span:last-child]:gap-2"
                    >
                      <span>Grouped</span>
                      {sidebarV2ViewMode === "grouped" ? (
                        <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                      ) : null}
                    </MenuRadioItem>
                  </MenuRadioGroup>
                </MenuGroup>
              </MenuPopup>
            </Menu>
            {/* Same action as the compose button beside Search, repeated where
                the list it adds to begins, so the section reads as complete on
                its own. */}
            <button
              type="button"
              aria-label="New thread"
              title={
                newThreadShortcutLabel ? `New thread (${newThreadShortcutLabel})` : "New thread"
              }
              className="relative inline-flex size-7 max-md:size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground/70 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              onClick={handleNewThreadClick}
              disabled={projects.length === 0}
            >
              <PlusIcon className="size-3.5" />
            </button>
          </div>
          {/* Kept mounted while closed so row rename drafts, selection, and
              auto-animate state survive collapsing the section. */}
          <div
            id={THREADS_SECTION_BODY_ID}
            hidden={!threadsSectionExpanded}
            className={cn(
              useFullSidebarScroll
                ? "min-w-0 flex-col"
                : "min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
              threadsSectionExpanded ? "flex" : "hidden",
            )}
          >
            <TooltipProvider
              key="sidebar-thread-tooltips-150"
              delay={150}
              closeDelay={0}
              timeout={400}
            >
              {(() => {
                const renderThreadRow = (
                  thread: EnvironmentThreadShell,
                  section: "active" | "snoozed" | "settled",
                ) => {
                  const threadKey = scopedThreadKey(
                    scopeThreadRef(thread.environmentId, thread.id),
                  );
                  // Settled and snoozed are the ONLY things that collapse a
                  // row: every other thread is a full card. Density comes
                  // from users (or the auto rules) actually parking work,
                  // not from the sidebar second-guessing what still matters.
                  const isCard = section === "active";
                  const rowVariant = isCard ? "card" : "slim";
                  return (
                    <SidebarV2Row
                      // Keyed per variant on purpose: when a thread settles,
                      // the card fades out in place and the slim row fades
                      // in at its settled position instead of one element
                      // FLIP-sliding through every row in between (rows here
                      // are translucent, so a crossing row reads as text
                      // painted over text).
                      key={`${threadKey}:${rowVariant}`}
                      thread={thread}
                      variant={rowVariant}
                      // Snoozed rows wake; settled rows un-settle (explicit
                      // settles clear the override, auto-settled rows get
                      // pinned active); cards settle.
                      variantAction={
                        section === "snoozed"
                          ? "unsnooze"
                          : section === "settled"
                            ? "unsettle"
                            : "settle"
                      }
                      settlementSupported={
                        serverConfigs.get(thread.environmentId)?.environment.capabilities
                          .threadSettlement === true
                      }
                      snoozeSupported={
                        serverConfigs.get(thread.environmentId)?.environment.capabilities
                          .threadSnooze === true
                      }
                      snoozeWakeLabelText={
                        section === "snoozed" && thread.snoozedUntil != null
                          ? snoozeWakeLabel(thread.snoozedUntil, new Date())
                          : null
                      }
                      // All sections: a woken thread can classify straight
                      // into the settled tail (PR merged while snoozed), and
                      // the wake signal must survive the trip. Still-snoozed
                      // rows resolve to null on their own.
                      wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                      isActive={routeThreadKey === threadKey}
                      jumpLabel={showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null}
                      currentEnvironmentId={primaryEnvironmentId}
                      environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                      projectCwd={
                        projectCwdByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                      }
                      projectTitle={
                        projectDisplayNameByKey.get(
                          `${thread.environmentId}:${thread.projectId}`,
                        ) ?? null
                      }
                      providerEntryByInstanceId={
                        providerEntryByEnvironmentId.get(thread.environmentId) ??
                        fallbackProviderEntryByInstanceId
                      }
                      fallbackProviders={allProviderDescriptors}
                      onThreadClick={handleThreadClick}
                      onThreadActivate={navigateToThread}
                      onStartRename={startThreadRename}
                      onRenameTitleChange={setRenamingTitle}
                      onCommitRename={commitThreadRename}
                      onCancelRename={cancelThreadRename}
                      isRenaming={renamingThreadKey === threadKey}
                      renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                      onContextMenu={handleThreadContextMenu}
                      onSettle={attemptSettle}
                      onUnsettle={attemptUnsettle}
                      onSnooze={attemptSnooze}
                      onUnsnooze={attemptUnsnooze}
                      onChangeRequestState={handleChangeRequestState}
                      onTerminalWorkingChange={handleTerminalWorkingChange}
                      sideChatActivity={
                        workingSideChatsByParent.get(
                          sideChatParentActivityKey(thread.environmentId, thread.id),
                        ) ?? null
                      }
                      startupResumeStartedAt={
                        // The server's own startup-resume obligation is the
                        // durable signal; the local marker bridges this
                        // client's dispatch and is the only signal against
                        // servers that predate pendingWork.
                        isAutoResumePendingWork(thread.pendingWork, "startup-resume")
                          ? (thread.pendingWork?.since ??
                            startupResumePendingByThreadKey[threadKey] ??
                            null)
                          : (startupResumePendingByThreadKey[threadKey] ?? null)
                      }
                    />
                  );
                };

                const hasGroupedSections =
                  sidebarV2ViewMode === "grouped" &&
                  SIDEBAR_INBOX_GROUP_ORDER.some((group) => groupedActiveThreads[group].length > 0);
                let seenFirstSection = sidebarV2ViewMode === "simple" && activeThreads.length > 0;

                return (
                  <div
                    className={cn(
                      "flex min-w-0 flex-col",
                      !useFullSidebarScroll && "min-h-0 flex-1",
                    )}
                  >
                    {sidebarV2ViewMode === "simple" ? (
                      activeThreads.length > 0 ? (
                        <SidebarV2ScrollPane
                          testId="sidebar-v2-active-scroll-pane"
                          scrollable={!useFullSidebarScroll}
                        >
                          <ul
                            ref={attachListAutoAnimateRef}
                            role="list"
                            className="flex flex-col gap-px"
                          >
                            {activeThreads.map((thread) => renderThreadRow(thread, "active"))}
                          </ul>
                        </SidebarV2ScrollPane>
                      ) : null
                    ) : hasGroupedSections ? (
                      SIDEBAR_INBOX_GROUP_ORDER.map((group) => {
                        const groupThreads = groupedActiveThreads[group];
                        if (groupThreads.length === 0) return null;
                        const isFirst = !seenFirstSection;
                        seenFirstSection = true;
                        const expanded = sidebarV2GroupExpanded[group];
                        const pinnedCollapsed =
                          !expanded && visibleGroupedThreads[group].length > 0 ? (
                            <ul role="list" className="flex flex-col gap-px">
                              {visibleGroupedThreads[group].map((thread) =>
                                renderThreadRow(thread, "active"),
                              )}
                            </ul>
                          ) : undefined;
                        return (
                          <SidebarV2DropdownSection
                            key={`inbox-group-${group}`}
                            label={SIDEBAR_INBOX_GROUP_LABELS[group]}
                            count={groupThreads.length}
                            expanded={expanded}
                            onToggle={() => setSidebarV2GroupExpanded(group, !expanded)}
                            scrollable={!useFullSidebarScroll}
                            isFirst={isFirst}
                            toggleTestId={`sidebar-v2-group-${group}-toggle`}
                            sectionTestId={`sidebar-v2-group-${group}`}
                            pinnedCollapsedContent={pinnedCollapsed}
                          >
                            <ul
                              ref={attachListAutoAnimateRef}
                              role="list"
                              className="flex flex-col gap-px"
                            >
                              {groupThreads.map((thread) => renderThreadRow(thread, "active"))}
                            </ul>
                          </SidebarV2DropdownSection>
                        );
                      })
                    ) : null}

                    {snoozedThreads.length > 0
                      ? (() => {
                          const isFirst = !seenFirstSection;
                          seenFirstSection = true;
                          const pinnedCollapsed =
                            !snoozedShelfExpanded && visibleSnoozedThreads.length > 0 ? (
                              <ul role="list" className="flex flex-col gap-px">
                                {visibleSnoozedThreads.map((thread) =>
                                  renderThreadRow(thread, "snoozed"),
                                )}
                              </ul>
                            ) : undefined;
                          return (
                            <SidebarV2DropdownSection
                              label="Snoozed"
                              count={snoozedThreads.length}
                              expanded={snoozedShelfExpanded}
                              onToggle={toggleSnoozedShelf}
                              scrollable={!useFullSidebarScroll}
                              isFirst={isFirst}
                              toggleTestId="sidebar-v2-snoozed-shelf-toggle"
                              sectionTestId="sidebar-v2-snoozed-shelf"
                              pinnedCollapsedContent={pinnedCollapsed}
                            >
                              <ul
                                ref={attachListAutoAnimateRef}
                                role="list"
                                className="flex flex-col gap-px"
                              >
                                {snoozedThreads.map((thread) => renderThreadRow(thread, "snoozed"))}
                              </ul>
                            </SidebarV2DropdownSection>
                          );
                        })()
                      : null}

                    {settledThreads.length > 0
                      ? (() => {
                          const isFirst = !seenFirstSection;
                          seenFirstSection = true;
                          const pinnedCollapsed =
                            !settledShelfExpanded && renderedSettledThreads.length > 0 ? (
                              <ul role="list" className="flex flex-col gap-px">
                                {renderedSettledThreads.map((thread) =>
                                  renderThreadRow(thread, "settled"),
                                )}
                              </ul>
                            ) : undefined;
                          return (
                            <SidebarV2DropdownSection
                              label="Settled"
                              count={settledThreads.length}
                              expanded={settledShelfExpanded}
                              onToggle={toggleSettledShelf}
                              quiet
                              scrollable={!useFullSidebarScroll}
                              isFirst={isFirst}
                              toggleTestId="sidebar-v2-settled-shelf-toggle"
                              sectionTestId="sidebar-v2-settled-shelf"
                              pinnedCollapsedContent={pinnedCollapsed}
                              trailingAction={
                                <button
                                  type="button"
                                  onClick={clearSettledThreads}
                                  disabled={clearingSettled}
                                  data-testid="sidebar-v2-settled-shelf-clear"
                                  title={`Archive all ${settledThreads.length} settled threads`}
                                  className="relative inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-sm px-1.5 text-xs font-medium text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
                                >
                                  {clearingSettled ? "Clearing…" : "Clear"}
                                </button>
                              }
                            >
                              <ul
                                ref={attachListAutoAnimateRef}
                                role="list"
                                className="flex flex-col gap-px"
                              >
                                {visibleSettledThreads.map((thread) =>
                                  renderThreadRow(thread, "settled"),
                                )}
                                {hiddenSettledCount > 0 ? (
                                  <li className="list-none">
                                    <button
                                      type="button"
                                      onClick={showMoreSettled}
                                      className="flex h-9 max-md:h-11 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    >
                                      <PlusIcon aria-hidden className="size-4 shrink-0" />
                                      Show {Math.min(
                                        hiddenSettledCount,
                                        SETTLED_TAIL_PAGE_COUNT,
                                      )}{" "}
                                      more
                                    </button>
                                  </li>
                                ) : null}
                              </ul>
                            </SidebarV2DropdownSection>
                          );
                        })()
                      : null}
                  </div>
                );
              })()}
            </TooltipProvider>
            {totalThreadCount === 0 ? (
              <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground">
                {projects.length === 0 ? (
                  <>
                    <span>No projects yet</span>
                    <button
                      type="button"
                      onClick={openAddProjectCommandPalette}
                      className="inline-flex items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-[11px] font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    >
                      <PlusIcon className="-mx-0.5 size-3" />
                      Add project
                    </button>
                  </>
                ) : scopedProjectGroup ? (
                  `No threads in ${scopedProjectGroup.displayName} yet`
                ) : (
                  "No threads yet"
                )}
              </div>
            ) : null}
          </div>
        </SidebarGroup>
      </SidebarContent>
      <Dialog
        open={projectActionsTarget !== null}
        onOpenChange={(open) => {
          if (!open) setProjectActionsTarget(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader className="gap-3 pb-1!">
            <DialogTitle className="text-balance">Project settings</DialogTitle>
            <DialogDescription className="sr-only">
              Manage project names, grouping rules, and environments.
            </DialogDescription>
            <div className="grid gap-1.5 text-base text-muted-foreground">
              {projectActionsTarget?.memberProjects.map((member) => (
                <div key={member.physicalProjectKey} className="flex min-w-0 items-center gap-3">
                  <span className="flex min-w-0 items-center gap-1">
                    <FolderIcon className="size-3.5 shrink-0 opacity-60" />
                    <span className="min-w-0 truncate font-mono">{member.workspaceRoot}</span>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="size-6 shrink-0 rounded-sm"
                      aria-label="Copy project path"
                      title="Copy project path"
                      onClick={() =>
                        copyProjectPath(member.workspaceRoot, { path: member.workspaceRoot })
                      }
                    >
                      <CopyIcon className="size-3.5" aria-hidden />
                    </Button>
                  </span>
                  <span className="flex min-w-0 shrink-0 items-center gap-1">
                    <ServerIcon className="size-3.5 shrink-0 opacity-60" />
                    <span className="min-w-0 truncate">
                      {member.environmentLabel ?? "Current environment"}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </DialogHeader>
          <DialogPanel className="p-0">
            <div className="divide-y divide-border">
              {projectActionsTarget?.memberProjects.map((member) => (
                <section
                  key={member.physicalProjectKey}
                  className="grid min-w-0 gap-5 px-6 pb-5 pt-2 sm:gap-4 sm:pb-4 sm:pt-2"
                >
                  <div className="grid gap-4 sm:grid-cols-2 sm:gap-3">
                    <label className="grid min-w-0 gap-1.5">
                      <span className="font-medium text-foreground">Project name</span>
                      <Input
                        key={`${member.physicalProjectKey}:${member.title}`}
                        aria-label={`Project name in ${member.environmentLabel ?? "current environment"}`}
                        defaultValue={member.title}
                        onBlur={(event) => {
                          void renameProjectMember(member, event.currentTarget.value);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur();
                        }}
                      />
                    </label>
                    <label className="grid min-w-0 gap-1.5">
                      <span className="font-medium text-foreground">Grouping rule</span>
                      <Select
                        value={
                          projectGroupingSettings.sidebarProjectGroupingOverrides?.[
                            deriveProjectGroupingOverrideKey(member)
                          ] ?? "inherit"
                        }
                        onValueChange={(value) => {
                          if (
                            value === "inherit" ||
                            value === "repository" ||
                            value === "repository_path" ||
                            value === "separate"
                          ) {
                            updateProjectGroupingPreference(member, value);
                          }
                        }}
                      >
                        <SelectTrigger
                          className="w-full sm:min-h-7.5"
                          aria-label={`Grouping rule for ${member.environmentLabel ?? "current environment"}`}
                        >
                          <SelectValue>
                            {(() => {
                              const selection =
                                projectGroupingSettings.sidebarProjectGroupingOverrides?.[
                                  deriveProjectGroupingOverrideKey(member)
                                ] ?? "inherit";
                              return selection === "inherit"
                                ? `Default (${PROJECT_GROUPING_MODE_LABELS[projectGroupingSettings.sidebarProjectGroupingMode]})`
                                : PROJECT_GROUPING_MODE_LABELS[selection];
                            })()}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          <SelectItem hideIndicator value="inherit">
                            Use global default
                          </SelectItem>
                          <SelectItem hideIndicator value="repository">
                            {PROJECT_GROUPING_MODE_LABELS.repository}
                          </SelectItem>
                          <SelectItem hideIndicator value="repository_path">
                            {PROJECT_GROUPING_MODE_LABELS.repository_path}
                          </SelectItem>
                          <SelectItem hideIndicator value="separate">
                            {PROJECT_GROUPING_MODE_LABELS.separate}
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </label>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="-ms-2"
                      onClick={() => {
                        setProjectActionsTarget(null);
                        void router.navigate({
                          to: "/settings/projects/$environmentId/$projectId",
                          params: { environmentId: member.environmentId, projectId: member.id },
                        });
                      }}
                    >
                      <ChartColumnIcon />
                      Usage and storage
                    </Button>
                    {projectActionsTarget.memberProjects.length > 1 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive-foreground hover:bg-destructive/8 hover:text-destructive-foreground"
                        onClick={() => {
                          const projectGroup = projectActionsTarget;
                          setProjectActionsTarget(null);
                          void handleRemoveProjectMembers(projectGroup, [member]);
                        }}
                      >
                        <Trash2Icon />
                        Remove project
                      </Button>
                    ) : null}
                  </div>
                </section>
              ))}
            </div>
            {projectActionsTarget && projectActionsTarget.memberProjects.length > 1 ? (
              <div className="flex flex-col gap-3 border-t border-border bg-muted/32 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-base font-medium text-foreground sm:text-sm">
                    Remove this project everywhere
                  </p>
                  <p className="text-base text-pretty text-muted-foreground sm:text-sm">
                    Deletes all grouped entries and their conversation history.
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="destructive-outline"
                  className="shrink-0"
                  onClick={() => {
                    const projectGroup = projectActionsTarget;
                    setProjectActionsTarget(null);
                    void handleRemoveProjectMembers(projectGroup, projectGroup.memberProjects);
                  }}
                >
                  <Trash2Icon />
                  Remove all entries
                </Button>
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter
            variant="bare"
            className={cn(
              projectActionsTarget?.memberProjects.length === 1 && "sm:justify-between",
            )}
          >
            {projectActionsTarget?.memberProjects.length === 1 ? (
              <Button
                variant="destructive-outline"
                onClick={() => {
                  const projectGroup = projectActionsTarget;
                  setProjectActionsTarget(null);
                  void handleRemoveProjectMembers(projectGroup, projectGroup.memberProjects);
                }}
              >
                <Trash2Icon />
                Remove project
              </Button>
            ) : null}
            <Button onClick={() => setProjectActionsTarget(null)}>Close</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <SidebarChromeFooter />
    </>
  );
}
