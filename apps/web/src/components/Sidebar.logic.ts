import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  isSideChatSessionPreparing,
  isThreadUsageLocked,
  isThreadWorking,
  liveBackgroundTasks,
} from "@t3tools/client-runtime/state/thread-activity";
import * as React from "react";
import { type ContextMenuItem } from "@t3tools/contracts";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type { SidebarInboxThreadStatus } from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import {
  getThreadSortTimestamp,
  sortThreads,
  toSortableTimestamp,
  type ThreadSortInput,
} from "../lib/threadSort";
import type { SidebarThreadSummary, Thread } from "../types";
import type { ThreadRouteTarget } from "../threadRoutes";
import { cn } from "../lib/utils";
import { isLatestTurnSettled } from "../session-logic";
import { resolveServerBackedAppStageLabel } from "../branding.logic";

export const THREAD_SELECTION_SAFE_SELECTOR = "[data-thread-item], [data-thread-selection-safe]";
export const THREAD_JUMP_HINT_SHOW_DELAY_MS = 100;

export function buildSettleThreadsConfirmationMessage(threadTitles: readonly string[]): string {
  if (threadTitles.length === 1) {
    return [
      `Settle thread "${threadTitles[0]}"?`,
      "This moves it out of the active list and into Settled.",
      "You can un-settle it later.",
    ].join("\n");
  }
  return [
    `Settle ${threadTitles.length} threads?`,
    "This moves them out of the active list and into Settled.",
    "You can un-settle them later.",
  ].join("\n");
}
type SidebarProject = {
  id: string;
  title: string;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
};

type ScopedSidebarProject = SidebarProject & {
  environmentId: string;
};

type ScopedSidebarThread = ThreadSortInput & {
  environmentId: string;
  projectId: string;
  archivedAt: string | null;
};

type LogicalSidebarProject = SidebarProject & {
  projectKey: string;
  memberProjectRefs: readonly {
    environmentId: string;
    projectId: string;
  }[];
};

export type ThreadTraversalDirection = "previous" | "next";

export async function archiveSelectedThreadEntries<
  TEntry extends { readonly threadKey: string },
  TResult extends { readonly _tag: "Success" | "Failure" },
>(input: {
  entries: readonly TEntry[];
  archive: (entry: TEntry, onArchived: () => void) => Promise<TResult>;
}): Promise<{
  archivedThreadKeys: readonly string[];
  mutationFailure: Extract<TResult, { readonly _tag: "Failure" }> | null;
  followupFailures: readonly Extract<TResult, { readonly _tag: "Failure" }>[];
}> {
  const archivedThreadKeys: string[] = [];
  const followupFailures: Extract<TResult, { readonly _tag: "Failure" }>[] = [];

  for (const entry of input.entries) {
    let didArchive = false;
    const result = await input.archive(entry, () => {
      didArchive = true;
    });
    if (didArchive || result._tag === "Success") {
      archivedThreadKeys.push(entry.threadKey);
    }
    if (result._tag === "Success") continue;
    const failure = result as Extract<TResult, { readonly _tag: "Failure" }>;
    if (didArchive) {
      followupFailures.push(failure);
      continue;
    }
    return { archivedThreadKeys, mutationFailure: failure, followupFailures };
  }

  return { archivedThreadKeys, mutationFailure: null, followupFailures };
}

/**
 * Flattens logical context-menu groups into one item list, inserting a divider
 * before each non-empty group after the first so menus never produce leading
 * or consecutive separators when conditional groups are empty.
 */
export function joinContextMenuGroups<T extends string>(
  groups: ReadonlyArray<ReadonlyArray<ContextMenuItem<T>>>,
): ContextMenuItem<T>[] {
  const result: ContextMenuItem<T>[] = [];
  let hasPriorGroup = false;
  for (const group of groups) {
    if (group.length === 0) continue;
    for (let index = 0; index < group.length; index += 1) {
      const item = group[index]!;
      result.push(index === 0 && hasPriorGroup ? { ...item, separatorBefore: true } : item);
    }
    hasPriorGroup = true;
  }
  return result;
}

export function buildMultiSelectThreadContextMenuItems(input: {
  count: number;
  hasRunningThread: boolean;
  unreadCompletedCount?: number;
  hasAnyCompleted?: boolean;
}): readonly ContextMenuItem<
  "mark-read" | "mark-all-read" | "mark-unread" | "archive" | "delete"
>[] {
  const unreadCompletedCount = input.unreadCompletedCount ?? 0;
  return joinContextMenuGroups<
    "mark-read" | "mark-all-read" | "mark-unread" | "archive" | "delete"
  >([
    [
      ...(unreadCompletedCount > 0
        ? [{ id: "mark-read" as const, label: `Mark as read (${unreadCompletedCount})` }]
        : []),
      { id: "mark-unread", label: `Mark unread (${input.count})` },
      ...(input.hasAnyCompleted === true
        ? [{ id: "mark-all-read" as const, label: "Mark all as read" }]
        : []),
    ],
    [
      {
        id: "archive",
        label: `Archive (${input.count})`,
        disabled: input.hasRunningThread,
      },
    ],
    [{ id: "delete", label: `Delete (${input.count})`, destructive: true, icon: "trash" }],
  ]);
}

export interface ThreadStatusPill {
  label:
    | "Working"
    | "Connecting"
    | "Completed"
    | "Pending Approval"
    | "Awaiting Input"
    | "Paused"
    | "Plan Ready";
  colorClass: string;
  dotClass: string;
  pulse: boolean;
}

const THREAD_STATUS_PRIORITY: Record<ThreadStatusPill["label"], number> = {
  "Pending Approval": 5,
  "Awaiting Input": 4,
  Working: 3,
  Connecting: 3,
  Paused: 3,
  "Plan Ready": 2,
  Completed: 1,
};

type ThreadStatusInput = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "interactionMode"
  | "latestTurn"
  | "session"
> &
  Partial<Pick<SidebarThreadSummary, "archivedAt" | "backgroundTasks" | "pendingWork">> & {
    lastVisitedAt?: string | undefined;
    /** A browser tab of the chat holds a download for an answer: an approval like any other. */
    hasHeldDownloads?: boolean | undefined;
  };

export interface ThreadJumpHintVisibilityController {
  sync: (shouldShow: boolean) => void;
  dispose: () => void;
}

export function resolveSidebarStageBadgeLabel(input: {
  primaryServerVersion: string | null | undefined;
  fallbackStageLabel: string;
}): string {
  return resolveServerBackedAppStageLabel(input);
}

export function createThreadJumpHintVisibilityController(input: {
  delayMs: number;
  onVisibilityChange: (visible: boolean) => void;
  setTimeoutFn?: typeof globalThis.setTimeout;
  clearTimeoutFn?: typeof globalThis.clearTimeout;
}): ThreadJumpHintVisibilityController {
  const setTimeoutFn = input.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimeoutFn = input.clearTimeoutFn ?? globalThis.clearTimeout;
  let isVisible = false;
  let timeoutId: NodeJS.Timeout | null = null;

  const clearPendingShow = () => {
    if (timeoutId === null) {
      return;
    }
    clearTimeoutFn(timeoutId);
    timeoutId = null;
  };

  return {
    sync: (shouldShow) => {
      if (!shouldShow) {
        clearPendingShow();
        if (isVisible) {
          isVisible = false;
          input.onVisibilityChange(false);
        }
        return;
      }

      if (isVisible || timeoutId !== null) {
        return;
      }

      timeoutId = setTimeoutFn(() => {
        timeoutId = null;
        isVisible = true;
        input.onVisibilityChange(true);
      }, input.delayMs);
    },
    dispose: () => {
      clearPendingShow();
    },
  };
}

export function useThreadJumpHintVisibility(): {
  showThreadJumpHints: boolean;
  updateThreadJumpHintsVisibility: (shouldShow: boolean) => void;
} {
  const [showThreadJumpHints, setShowThreadJumpHints] = React.useState(false);
  const controllerRef = React.useRef<ThreadJumpHintVisibilityController | null>(null);

  React.useEffect(() => {
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        setShowThreadJumpHints(visible);
      },
      setTimeoutFn: window.setTimeout.bind(window),
      clearTimeoutFn: window.clearTimeout.bind(window),
    });
    controllerRef.current = controller;

    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const updateThreadJumpHintsVisibility = React.useCallback((shouldShow: boolean) => {
    controllerRef.current?.sync(shouldShow);
  }, []);

  return {
    showThreadJumpHints,
    updateThreadJumpHintsVisibility,
  };
}

export function hasUnseenCompletion(thread: ThreadStatusInput): boolean {
  if (!thread.latestTurn?.completedAt) return false;
  const completedAt = Date.parse(thread.latestTurn.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return false;

  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

export function shouldClearThreadSelectionOnMouseDown(target: HTMLElement | null): boolean {
  if (target === null) return true;
  return !target.closest(THREAD_SELECTION_SAFE_SELECTOR);
}

// A double-click dispatches two `click` events before `dblclick`: the first has
// `detail === 1`, the second `detail === 2`. The second click must not run the
// row's single-click navigation, otherwise double-click-to-rename would also
// navigate. `MouseEvent.detail` is 0 for synthetic/keyboard activations, which
// still count as a normal single activation.
export function isTrailingDoubleClick(detail: number): boolean {
  return detail > 1;
}

export function orderItemsByPreferredIds<TItem, TId>(input: {
  items: readonly TItem[];
  preferredIds: readonly TId[];
  getId: (item: TItem) => TId;
  getPreferenceIds?: (item: TItem) => readonly TId[];
}): TItem[] {
  const { getId, getPreferenceIds, items, preferredIds } = input;
  if (preferredIds.length === 0) {
    return [...items];
  }

  const indexesByPreferenceId = new Map<TId, number[]>();
  for (const [index, item] of items.entries()) {
    const preferenceIds = getPreferenceIds?.(item) ?? [getId(item)];
    for (const preferenceId of new Set(preferenceIds)) {
      const indexes = indexesByPreferenceId.get(preferenceId);
      if (indexes) {
        indexes.push(index);
      } else {
        indexesByPreferenceId.set(preferenceId, [index]);
      }
    }
  }

  const emittedIndexes = new Set<number>();
  const ordered = preferredIds.flatMap((id) => {
    const index = indexesByPreferenceId
      .get(id)
      ?.find((candidate) => !emittedIndexes.has(candidate));
    if (index === undefined) {
      return [];
    }
    emittedIndexes.add(index);
    return [items[index]!];
  });
  const remaining = items.filter((_, index) => !emittedIndexes.has(index));
  return [...ordered, ...remaining];
}

/**
 * Whether a thread earns a row of its own in the sidebar.
 *
 * Side chats are spawned by a parent thread and surface inside it — as the
 * parent row's "N side" badge and in the parent's own view. Listing them again
 * at the top level double-counts work the user is already looking at, and the
 * rows have no independent meaning once their parent is gone. Both sidebars
 * apply this; the V1 project list did not, which leaked every side chat into
 * its owning project.
 *
 * Archived threads are a separate axis and are filtered separately, because
 * some callers still need archived rows.
 *
 * The orchestrator thread is excluded for a different reason: it is pinned to
 * its own always-visible row above the scroll boundary, so listing it again
 * would duplicate it, let it be sorted away under a pile of active work, and
 * expose it to the bulk-selection and ⌘1..9 machinery that operates on listed
 * rows.
 */
export function isSidebarListedThread(thread: {
  readonly id?: string | undefined;
  readonly isSideChat?: boolean | undefined;
  readonly projectId?: string | undefined;
}) {
  if (thread.id !== undefined && isOrchestratorThreadId(thread.id)) return false;
  // Threads under the reserved agents project stay out of the normal list:
  // agent chats surface in the Agents sidebar section, and the Agent Builder
  // chat is reached only through the section's ✨ button.
  if (thread.projectId !== undefined && isAgentsProjectId(thread.projectId)) return false;
  return thread.isSideChat !== true;
}

export function getVisibleSidebarThreadIds<TThreadId>(
  renderedProjects: readonly {
    shouldShowThreadPanel?: boolean;
    renderedThreadIds: readonly TThreadId[];
  }[],
): TThreadId[] {
  return renderedProjects.flatMap((renderedProject) =>
    renderedProject.shouldShowThreadPanel === false ? [] : renderedProject.renderedThreadIds,
  );
}

export function resolveAdjacentThreadId<T>(input: {
  threadIds: readonly T[];
  currentThreadId: T | null;
  direction: ThreadTraversalDirection;
}): T | null {
  const { currentThreadId, direction, threadIds } = input;

  if (threadIds.length === 0) {
    return null;
  }

  if (currentThreadId === null) {
    return direction === "previous" ? (threadIds.at(-1) ?? null) : (threadIds[0] ?? null);
  }

  const currentIndex = threadIds.indexOf(currentThreadId);
  if (currentIndex === -1) {
    return null;
  }

  if (direction === "previous") {
    return currentIndex > 0 ? (threadIds[currentIndex - 1] ?? null) : null;
  }

  return currentIndex < threadIds.length - 1 ? (threadIds[currentIndex + 1] ?? null) : null;
}

export function shouldNavigateAfterProjectRemoval(input: {
  routeTarget: ThreadRouteTarget | null;
  projectThreads: readonly {
    environmentId: string;
    id: string;
  }[];
  projectDraftId: string | null;
}): boolean {
  const { projectDraftId, projectThreads, routeTarget } = input;
  if (routeTarget?.kind === "draft") {
    return projectDraftId === routeTarget.draftId;
  }
  if (routeTarget?.kind !== "server") {
    return false;
  }
  return projectThreads.some(
    (thread) =>
      thread.environmentId === routeTarget.threadRef.environmentId &&
      thread.id === routeTarget.threadRef.threadId,
  );
}

export function isContextMenuPointerDown(input: {
  button: number;
  ctrlKey: boolean;
  isMac: boolean;
}): boolean {
  if (input.button === 2) return true;
  return input.isMac && input.button === 0 && input.ctrlKey;
}

export function resolveThreadRowClassName(input: {
  isActive: boolean;
  isSelected: boolean;
}): string {
  const baseClassName =
    "h-8 max-md:h-11 w-full translate-x-0 cursor-pointer justify-start rounded-md px-2 text-left text-sm select-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

  if (input.isSelected && input.isActive) {
    return cn(
      baseClassName,
      "bg-sidebar-row-active text-sidebar-foreground font-medium hover:bg-sidebar-row-active hover:text-sidebar-foreground",
    );
  }

  if (input.isSelected) {
    return cn(
      baseClassName,
      "bg-sidebar-row-selected text-sidebar-foreground hover:bg-sidebar-row-active hover:text-sidebar-foreground",
    );
  }

  if (input.isActive) {
    return cn(
      baseClassName,
      "bg-sidebar-row-active text-sidebar-foreground font-medium hover:bg-sidebar-row-active hover:text-sidebar-foreground",
    );
  }

  return cn(
    baseClassName,
    "text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
  );
}

// ── Sidebar v2 status model ─────────────────────────────────────────
// Five visual states, three colors: color is reserved for "act now"
// (approval), "in motion" (working), and "broken" (failed). Ready is the
// unlabeled resting state — the agent stopped and is waiting on the user,
// whether it finished, asked a question, or proposed a plan.
// Unread completion is tracked separately: it describes whether a ready
// thread needs attention, not what the thread is currently doing.
export type SidebarV2Status = SidebarInboxThreadStatus;

type SidebarV2StatusInput = Pick<
  SidebarThreadSummary,
  "hasPendingApprovals" | "hasPendingUserInput" | "session"
> &
  Partial<
    Pick<
      SidebarThreadSummary,
      "archivedAt" | "latestTurn" | "isSideChat" | "pendingWork" | "backgroundTasks"
    >
  > & {
    /**
     * The host is offline or reconnecting, so this row shows last-known state.
     */
    readonly environmentUnreachable?: boolean;
  };

/**
 * An agent row's status, once its side chats are taken into account.
 *
 * An agent delegates its real work to side chats, so its own chat thread sits
 * "ready" the whole time they run. Reading only that shell left the row dark
 * while the agent was plainly busy — an ordinary thread row has had this
 * promotion for a while (see the `sideChatActivity` term in SidebarV2); the
 * agent row was the one surface without it.
 *
 * Only an otherwise-idle row is promoted, so an agent parked on an approval or
 * a question still reads as needing an answer rather than being buried under
 * "working" — the same precedence the thread row uses.
 */
export function promoteAgentRowStatus<Status extends string>(input: {
  readonly ownStatus: Status | null;
  readonly hasWorkingSideChat: boolean;
  /** Connectivity does not change the last observed activity. */
  readonly environmentUnreachable: boolean;
}): Status | "working" | "ready" | null {
  const promoted =
    input.ownStatus === "ready" && input.hasWorkingSideChat ? "working" : input.ownStatus;
  return promoted;
}

/**
 * The animation state an agent's orb uses for its row status: pulsing when it
 * needs an answer, swirling in 3D while talking or working, shaking after a
 * failure, and surging on an unseen finish. Offline agents stay dimmed and
 * still regardless (the glyph handles that).
 */
export function agentRowAvatarMood(input: {
  readonly status: SidebarV2Status | null;
  /** A finished turn the user hasn't opened yet. */
  readonly done: boolean;
  readonly lastTurnFailed: boolean;
  /** An active voice call with this agent. */
  readonly onCall?: boolean | undefined;
}): "idle" | "working" | "waiting" | "blocked" | "happy" | "speaking" {
  if (input.status === "approval" || input.status === "input") return "waiting";
  if (input.onCall) return "speaking";
  if (input.status === "working") return "working";
  if (input.status === "paused") return "waiting";
  if (input.status === "failed" || input.lastTurnFailed) return "blocked";
  return input.done ? "happy" : "idle";
}

export function resolveSidebarV2Status(
  thread: SidebarV2StatusInput,
  nowMs: number = Date.now(),
): SidebarV2Status {
  // Retain the last observed state while reconnecting; connectivity has its own indicator.
  if (thread.hasPendingApprovals) {
    return "approval";
  }
  if (thread.hasPendingUserInput) {
    return "input";
  }
  if (isThreadUsageLocked(thread)) {
    return "paused";
  }
  // Shared with the mobile list and the server's agent-facing thread
  // summaries. It includes a started turn whose session projection lags it
  // (the resume window, reported 2026-08-15 as a blank row beside a chat
  // reading "Working for 3m"), unless the session failed, stopped, or was
  // interrupted, so a turn left incomplete cannot spin forever.
  if (isThreadWorking(thread, nowMs)) {
    return "working";
  }
  if (thread.session?.status === "error") {
    return "failed";
  }
  return "ready";
}

/**
 * When a queued startup resume may describe the row.
 *
 * "Auto-resuming" is only honest for a row that is in motion *because* the
 * server has work queued for it. A thread running its own turn is simply
 * working, and the scheduler deliberately surfaces a queued successor over the
 * executing obligation (see refreshProjectionThreadPendingWork) — so a startup
 * resume parked behind a live turn stays pending for as long as that turn runs.
 *
 * Observed 2026-08-07: a resume queued at 03:11 sat behind an agent
 * continuation until 14:13, and for those ten and a half hours the row read
 * "Auto-resuming 10h 42m" while the thread was busy working. Returning null
 * here keeps the label at "Working" and the elapsed on the turn's own start
 * instead of backdating it to the queued obligation.
 */
export const AUTO_RESUME_LABEL_MIN_AGE_MS = 3_000;

export function resolveAutoResumeStartedAt(input: {
  readonly ownStatus: SidebarV2Status;
  readonly startupResumeStartedAt: string | null;
  /** Omit to skip the settling delay (server-side callers, tests). */
  readonly nowMs?: number;
}): string | null {
  if (input.ownStatus === "working") return null;
  const startedAt = input.startupResumeStartedAt;
  if (startedAt === null || input.nowMs === undefined) return startedAt;
  const startedMs = Date.parse(startedAt);
  // An unparseable stamp cannot be aged; show it rather than hide work.
  if (!Number.isFinite(startedMs)) return startedAt;
  // Every hand-off in a healthy agent loop passes through a brief window where
  // the finished turn has settled and its successor has not started, and the
  // queued obligation is momentarily the only thing describing the row. Naming
  // that "Auto-resuming" made the label strobe on every iteration. Work that is
  // genuinely waiting outlives this delay; a loop hand-off does not.
  return input.nowMs - startedMs >= AUTO_RESUME_LABEL_MIN_AGE_MS ? startedAt : null;
}

/** NaN-safe Date.parse for sort comparators: a malformed timestamp must not
    poison the whole ordering, so it sinks to the epoch instead. */
export function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** First VALID timestamp wins: `a ?? b` falls through on null, but a present-
    yet-malformed string must also fall through to the next candidate rather
    than sink the row to the epoch. */
export function firstValidTimestampMs(
  ...candidates: ReadonlyArray<string | null | undefined>
): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/** String twin of firstValidTimestampMs for callers that need the ISO string
    (display labels, tick anchors) rather than epoch ms. */
export function firstValidTimestamp(
  ...candidates: ReadonlyArray<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    if (!Number.isNaN(Date.parse(candidate))) return candidate;
  }
  return null;
}

// v2 sort: static creation order, newest thread on top. Activity NEVER
// reorders the list — a row holds its position from open until settled, so
// the screen only moves at lifecycle transitions. Status (including pending
// approval) is carried by each card's edge strip, not by position.
export function sortThreadsForSidebarV2<
  T extends { readonly id: string; readonly createdAt: string },
>(threads: readonly T[]): T[] {
  return [...threads].toSorted(
    (left, right) =>
      parseTimestampMs(right.createdAt) - parseTimestampMs(left.createdAt) ||
      left.id.localeCompare(right.id),
  );
}

type SettledTimestampInput = Pick<
  SidebarThreadSummary,
  "settledAt" | "latestUserMessageAt" | "latestTurn" | "updatedAt"
>;

/** The timestamp a settled row sorts and labels by: settledAt when stamped
    (explicit settles), otherwise last activity — the same candidates
    threadLastActivityAt feeds the auto-settle window (user message plus all
    latestTurn stamps), so a thread whose last activity was a turn completion
    doesn't sort by an older message time. updatedAt is the final net. */
export function resolveSettledTimestamp(thread: SettledTimestampInput): string | null {
  const settledAt = firstValidTimestamp(thread.settledAt);
  if (settledAt !== null) return settledAt;
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of [
    thread.latestUserMessageAt,
    thread.latestTurn?.requestedAt,
    thread.latestTurn?.startedAt,
    thread.latestTurn?.completedAt,
  ]) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed) && parsed > latestMs) {
      latest = candidate;
      latestMs = parsed;
    }
  }
  return latest ?? firstValidTimestamp(thread.updatedAt);
}

// Settled rows are history, so they order by when the work ENDED, not when
// the thread was created or last touched.
export function sortSettledThreadsForSidebarV2<
  T extends SettledTimestampInput & { readonly id: string },
>(threads: readonly T[]): T[] {
  const timestampMs = (thread: T) => {
    const timestamp = resolveSettledTimestamp(thread);
    return timestamp === null ? 0 : Date.parse(timestamp);
  };
  return [...threads].toSorted(
    (left, right) => timestampMs(right) - timestampMs(left) || left.id.localeCompare(right.id),
  );
}

/** The timestamp a working thread's elapsed label counts from: the running
    turn's start (request time until adoption), falling back to the session's
    last transition when the turn projection lags behind. Malformed
    timestamps fall through to the next candidate, not just missing ones. */
export function resolveWorkingStartedAt(
  thread: Pick<SidebarThreadSummary, "latestTurn" | "session"> &
    Partial<Pick<SidebarThreadSummary, "pendingWork" | "backgroundTasks">>,
  nowMs: number = Date.now(),
): string | null {
  const turn = thread.latestTurn;
  if (turn && turn.completedAt === null) {
    return firstValidTimestamp(turn.startedAt, turn.requestedAt, thread.session?.updatedAt);
  }
  // Background work began when its tasks did, before the turn that started
  // them settled and before any continuation queued behind them.
  return firstValidTimestamp(
    liveBackgroundTasks(thread, nowMs)?.startedAt,
    thread.pendingWork?.since,
    thread.session?.updatedAt,
  );
}

export function formatWorkingDurationLabel(elapsedMs: number): string {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * How long until {@link formatWorkingDurationLabel} reads differently: the
 * next whole second for the first minute, the next whole minute after that.
 */
export function msUntilWorkingDurationLabelChanges(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs)) return 1_000;
  if (elapsedMs < 0) return 1_000 - elapsedMs;
  if (elapsedMs < 60_000) return 1_000 - (elapsedMs % 1_000);
  return 60_000 - (elapsedMs % 60_000);
}

export function resolveThreadStatusPill(input: {
  thread: ThreadStatusInput;
  nowMs?: number;
}): ThreadStatusPill | null {
  const { thread } = input;
  const nowMs = input.nowMs ?? Date.now();

  if (thread.hasPendingApprovals || thread.hasHeldDownloads === true) {
    return {
      label: "Pending Approval",
      colorClass: "text-amber-600 dark:text-amber-300/90",
      dotClass: "bg-amber-500 dark:bg-amber-300/90",
      pulse: false,
    };
  }

  if (thread.hasPendingUserInput) {
    return {
      label: "Awaiting Input",
      colorClass: "text-blue-600 dark:text-blue-300/90",
      dotClass: "bg-blue-500 dark:bg-blue-300/90",
      pulse: false,
    };
  }

  if (isThreadUsageLocked(thread)) {
    return {
      label: "Paused",
      colorClass: "text-amber-700 dark:text-amber-300",
      dotClass: "bg-amber-500 dark:bg-amber-300",
      pulse: false,
    };
  }

  if (thread.session?.status === "running") {
    return {
      label: "Working",
      colorClass: "text-gold-600 dark:text-gold-300/80",
      dotClass: "bg-gold-500 dark:bg-gold-300/80",
      pulse: true,
    };
  }

  if (liveBackgroundTasks(thread, nowMs) !== null) {
    return {
      label: "Working",
      colorClass: "text-gold-600 dark:text-gold-300/80",
      dotClass: "bg-gold-500 dark:bg-gold-300/80",
      pulse: true,
    };
  }

  if (thread.session?.status === "starting" && !isSideChatSessionPreparing(thread)) {
    return {
      label: "Connecting",
      colorClass: "text-gold-600 dark:text-gold-300/80",
      dotClass: "bg-gold-500 dark:bg-gold-300/80",
      pulse: true,
    };
  }

  // The newest plan, still open, in any mode: a plan is implemented when the person
  // continues in Build or Agent, and an agent can propose one outside Plan mode.
  const hasPlanReadyPrompt =
    !thread.hasPendingUserInput &&
    isLatestTurnSettled(thread.latestTurn, thread.session) &&
    thread.hasActionableProposedPlan;
  if (hasPlanReadyPrompt) {
    return {
      label: "Plan Ready",
      colorClass: "text-gold-600 dark:text-gold-300/90",
      dotClass: "bg-gold-500 dark:bg-gold-300/90",
      pulse: false,
    };
  }

  if (hasUnseenCompletion(thread)) {
    return {
      label: "Completed",
      colorClass: "text-emerald-600 dark:text-emerald-300/90",
      dotClass: "bg-emerald-500 dark:bg-emerald-300/90",
      pulse: false,
    };
  }

  return null;
}

export function resolveProjectStatusIndicator(
  statuses: ReadonlyArray<ThreadStatusPill | null>,
): ThreadStatusPill | null {
  let highestPriorityStatus: ThreadStatusPill | null = null;

  for (const status of statuses) {
    if (status === null) continue;
    if (
      highestPriorityStatus === null ||
      THREAD_STATUS_PRIORITY[status.label] > THREAD_STATUS_PRIORITY[highestPriorityStatus.label]
    ) {
      highestPriorityStatus = status;
    }
  }

  return highestPriorityStatus;
}

export function getVisibleThreadsForProject<T extends Pick<Thread, "id">>(input: {
  threads: readonly T[];
  activeThreadId: T["id"] | undefined;
  isThreadListExpanded: boolean;
  previewLimit: number;
}): {
  hasHiddenThreads: boolean;
  visibleThreads: T[];
  hiddenThreads: T[];
} {
  const { activeThreadId, isThreadListExpanded, previewLimit, threads } = input;
  const hasHiddenThreads = threads.length > previewLimit;

  if (!hasHiddenThreads || isThreadListExpanded) {
    return {
      hasHiddenThreads,
      hiddenThreads: [],
      visibleThreads: [...threads],
    };
  }

  const previewThreads = threads.slice(0, previewLimit);
  if (!activeThreadId || previewThreads.some((thread) => thread.id === activeThreadId)) {
    return {
      hasHiddenThreads: true,
      hiddenThreads: threads.slice(previewLimit),
      visibleThreads: previewThreads,
    };
  }

  const activeThread = threads.find((thread) => thread.id === activeThreadId);
  if (!activeThread) {
    return {
      hasHiddenThreads: true,
      hiddenThreads: threads.slice(previewLimit),
      visibleThreads: previewThreads,
    };
  }

  const visibleThreadIds = new Set([...previewThreads, activeThread].map((thread) => thread.id));

  return {
    hasHiddenThreads: true,
    hiddenThreads: threads.filter((thread) => !visibleThreadIds.has(thread.id)),
    visibleThreads: threads.filter((thread) => visibleThreadIds.has(thread.id)),
  };
}

export function getFallbackThreadIdAfterDelete<
  T extends Pick<Thread, "id" | "projectId" | "createdAt" | "updatedAt"> & ThreadSortInput,
>(input: {
  threads: readonly T[];
  deletedThreadId: T["id"];
  sortOrder: SidebarThreadSortOrder;
  deletedThreadIds?: ReadonlySet<T["id"]>;
}): T["id"] | null {
  const { deletedThreadId, deletedThreadIds, sortOrder, threads } = input;
  const deletedThread = threads.find((thread) => thread.id === deletedThreadId);
  if (!deletedThread) {
    return null;
  }

  return (
    sortThreads(
      threads.filter(
        (thread) =>
          thread.projectId === deletedThread.projectId &&
          thread.id !== deletedThreadId &&
          !deletedThreadIds?.has(thread.id),
      ),
      sortOrder,
    )[0]?.id ?? null
  );
}
export function getProjectSortTimestamp(
  project: SidebarProject,
  projectThreads: readonly ThreadSortInput[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (projectThreads.length > 0) {
    return projectThreads.reduce(
      (latest, thread) => Math.max(latest, getThreadSortTimestamp(thread, sortOrder)),
      Number.NEGATIVE_INFINITY,
    );
  }

  if (sortOrder === "created_at") {
    return toSortableTimestamp(project.createdAt) ?? Number.NEGATIVE_INFINITY;
  }
  return toSortableTimestamp(project.updatedAt ?? project.createdAt) ?? Number.NEGATIVE_INFINITY;
}

function sortProjectsByActivity<TProject extends SidebarProject>(
  projects: readonly TProject[],
  sortOrder: SidebarProjectSortOrder,
  getProjectThreads: (project: TProject) => readonly ThreadSortInput[],
  compareTies: (left: TProject, right: TProject) => number,
): TProject[] {
  if (sortOrder === "manual") {
    return [...projects];
  }

  return [...projects].toSorted((left, right) => {
    const rightTimestamp = getProjectSortTimestamp(right, getProjectThreads(right), sortOrder);
    const leftTimestamp = getProjectSortTimestamp(left, getProjectThreads(left), sortOrder);
    const byTimestamp =
      rightTimestamp === leftTimestamp ? 0 : rightTimestamp > leftTimestamp ? 1 : -1;
    return byTimestamp || compareTies(left, right);
  });
}

export function sortProjectsForSidebar<
  TProject extends SidebarProject,
  TThread extends Pick<Thread, "projectId" | "createdAt" | "updatedAt"> & ThreadSortInput,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  const threadsByProjectId = new Map<string, TThread[]>();
  for (const thread of threads) {
    const existing = threadsByProjectId.get(thread.projectId) ?? [];
    existing.push(thread);
    threadsByProjectId.set(thread.projectId, existing);
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProjectId.get(project.id) ?? [],
    (left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id),
  );
}

export function sortLogicalProjectsForSidebar<
  TProject extends LogicalSidebarProject,
  TThread extends ScopedSidebarThread,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  const groupKeyByProjectRef = new Map(
    projects.flatMap((project) =>
      project.memberProjectRefs.map(
        (projectRef) =>
          [`${projectRef.environmentId}\0${projectRef.projectId}`, project.projectKey] as const,
      ),
    ),
  );
  const threadsByProjectKey = new Map<string, TThread[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const projectKey = groupKeyByProjectRef.get(`${thread.environmentId}\0${thread.projectId}`);
    if (!projectKey) continue;
    const existing = threadsByProjectKey.get(projectKey);
    if (existing) {
      existing.push(thread);
    } else {
      threadsByProjectKey.set(projectKey, [thread]);
    }
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProjectKey.get(project.projectKey) ?? [],
    (left, right) =>
      left.title.localeCompare(right.title) || left.projectKey.localeCompare(right.projectKey),
  );
}

/**
 * Sorts the cross-environment project collection used by landing surfaces.
 * Project ids are only unique within an environment, and archived threads
 * must not make a project appear recently active.
 */
export function sortScopedProjectsForSidebar<
  TProject extends ScopedSidebarProject,
  TThread extends ScopedSidebarThread,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  const scopedKey = (environmentId: string, projectId: string) =>
    `${environmentId}\u0000${projectId}`;
  const threadsByProject = new Map<string, TThread[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) {
      continue;
    }
    const key = scopedKey(thread.environmentId, thread.projectId);
    const existing = threadsByProject.get(key) ?? [];
    existing.push(thread);
    threadsByProject.set(key, existing);
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProject.get(scopedKey(project.environmentId, project.id)) ?? [],
    (left, right) =>
      left.title.localeCompare(right.title) ||
      left.environmentId.localeCompare(right.environmentId) ||
      left.id.localeCompare(right.id),
  );
}
