import {
  effectiveSettled,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  classifySidebarInboxGroup,
  partitionSidebarInboxGroups,
  resolveHeldFinishedThreadKey,
  type SidebarInboxGroup,
} from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";

import { isAutoResumePendingWork } from "../../../agentMode";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { sideChatParentActivityKey, type WorkingSideChatActivity } from "../../../sideChat";
import type { SidebarEnvironmentServerMeta } from "../../../state/server";
import { parseTimestampDate } from "../../../timestampFormat";
import { useUiStateStore } from "../../../uiStateStore";
import {
  firstValidTimestampMs,
  hasUnseenCompletion,
  isSidebarListedThread,
  promoteIdleRowStatus,
  resolveSidebarV2Status,
  sortSettledThreadsForSidebarV2,
  sortThreadsForSidebarV2,
} from "../../Sidebar.logic";

// Settled-tail paging: recent history is the common lookup; the deep tail
// stays behind an explicit Show more.
export const SETTLED_TAIL_INITIAL_COUNT = 10;
export const SETTLED_TAIL_PAGE_COUNT = 25;

export interface UseSidebarV2ThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly projectScopeKey: string | null;
  readonly routeThreadKey: string | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, SidebarEnvironmentServerMeta>;
  readonly autoSettleAfterDays: number | null;
  readonly workingSideChatsByParent: ReadonlyMap<string, WorkingSideChatActivity>;
  readonly startupResumePendingByThreadKey: Readonly<Record<string, string>>;
}

export function useSidebarV2ThreadPartition(input: UseSidebarV2ThreadPartitionInput) {
  const {
    autoSettleAfterDays,
    projectScopeKey,
    routeThreadKey,
    scopedProjectKeys,
    serverConfigs,
    startupResumePendingByThreadKey,
    threads,
    workingSideChatsByParent,
  } = input;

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
      // or descriptor not loaded yet) never auto-settle: the user could
      // neither un-settle nor pin them. A thread already persisted with
      // `settledAt` on an environment whose descriptor is still hydrating
      // stays in `settled` so it does not flash in the active/idle group first.
      const serverConfig = serverConfigs.get(thread.environmentId);
      const supportsSettlement = serverConfig?.environment.capabilities.threadSettlement === true;
      const supportsSnooze = serverConfig?.environment.capabilities.threadSnooze === true;
      const persistedSettledWhileHydrating =
        serverConfig === undefined && thread.settledAt !== null;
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
        persistedSettledWhileHydrating ||
        (supportsSettlement &&
          effectiveSettled(thread, { now, autoSettleAfterDays, changeRequestState }))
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
  const settledResetKey = projectScopeKey ?? "all";
  const [settledWindow, setSettledWindow] = useState(() => ({
    resetKey: settledResetKey,
    count: SETTLED_TAIL_INITIAL_COUNT,
  }));
  const settledVisibleCount =
    settledWindow.resetKey === settledResetKey ? settledWindow.count : SETTLED_TAIL_INITIAL_COUNT;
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
    () =>
      setSettledWindow((current) => ({
        resetKey: settledResetKey,
        count:
          (current.resetKey === settledResetKey ? current.count : SETTLED_TAIL_INITIAL_COUNT) +
          SETTLED_TAIL_PAGE_COUNT,
      })),
    [settledResetKey],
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
  const groupedThreadLastVisitedAtById = useUiStateStore((state) =>
    state.sidebarV2ViewMode === "grouped" ? state.threadLastVisitedAtById : null,
  );
  const groupedUnreadWokeSignature = useMemo(() => {
    if (groupedThreadLastVisitedAtById === null) return "";
    let signature = "";
    for (const thread of activeThreads) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const lastVisitedAt = groupedThreadLastVisitedAtById[key];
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
  }, [activeThreads, groupedThreadLastVisitedAtById, snoozeNow]);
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
      const sideChats =
        workingSideChatsByParent.get(sideChatParentActivityKey(thread.environmentId, thread.id)) ??
        null;
      const hasStartupResume =
        isAutoResumePendingWork(thread.pendingWork, "startup-resume") ||
        startupResumePendingByThreadKey[threadKey] !== undefined;
      const hasParkedContinuation = thread.pendingWork?.kind === "agent-continuation";
      const hasWorkingTerminal = terminalWorkingKeys.has(threadKey);
      const status = promoteIdleRowStatus(ownStatus, {
        sideChats,
        hasOtherWork: hasStartupResume || hasParkedContinuation || hasWorkingTerminal,
      });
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
  const settledThreadKeys = useMemo(
    () =>
      new Set(
        settledThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [settledThreads],
  );
  const snoozedThreadKeys = useMemo(
    () =>
      new Set(
        snoozedThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [snoozedThreads],
  );

  return {
    activeThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    visibleSettledThreads,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    renderedSettledThreads,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    visibleSnoozedThreads,
    sidebarV2ViewMode,
    setSidebarV2ViewMode,
    sidebarV2GroupExpanded,
    setSidebarV2GroupExpanded,
    groupedActiveThreads,
    visibleGroupedThreads,
    rawFinishedKeys: groupedClassification.rawFinishedKeys,
    setHeldFinishedThreadKey,
    totalThreadCount,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    handleChangeRequestState,
    handleTerminalWorkingChange,
  };
}
