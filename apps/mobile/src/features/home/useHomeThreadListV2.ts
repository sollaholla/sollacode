import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
} from "../threads/threadListV2";
import {
  sortHomeProjectScopes,
  type HomeProjectScope,
  type HomeProjectSortOrder,
} from "./homeThreadList";

/**
 * Owns Thread List v2 (flat inbox + settled recency tail + snooze shelf)
 * state, capability checks, clock ticks, and item derivation.
 */
export function useHomeThreadListV2(input: {
  readonly enabled: boolean;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly projectSortOrder: HomeProjectSortOrder;
  readonly searchQuery: string;
  readonly matchedThreadKeys: ReadonlySet<string>;
}) {
  const v2ProjectScopeKey = input.selectedProjectKey;
  const v2ScopeProjects = useMemo(
    () =>
      sortHomeProjectScopes({
        scopes: input.projectScopes,
        threads: input.threads,
        pendingTasks: input.pendingTasks,
        projectSortOrder: input.projectSortOrder,
      }),
    [input.pendingTasks, input.projectScopes, input.projectSortOrder, input.threads],
  );
  const v2ScopedProjectGroup = useMemo(
    () =>
      v2ProjectScopeKey === null
        ? null
        : (v2ScopeProjects.find(
            (scope) =>
              scope.key === v2ProjectScopeKey ||
              scope.projectRefs.some(
                (projectRef) =>
                  scopedProjectKey(projectRef.environmentId, projectRef.projectId) ===
                  v2ProjectScopeKey,
              ),
          ) ?? null),
    [v2ProjectScopeKey, v2ScopeProjects],
  );
  // Every project, Solla Code's own included, so a Storage cleanup chat has a name.
  const allProjects = useProjects();
  const v2ProjectTitleByProjectKey = useMemo(
    () =>
      new Map([
        // Unlisted workspaces (Storage cleanup) go by their own title.
        ...allProjects.map(
          (project) =>
            [scopedProjectKey(project.environmentId, project.id), project.title] as const,
        ),
        ...v2ScopeProjects.flatMap((scope) =>
          scope.projectRefs.map(
            (projectRef) =>
              [
                scopedProjectKey(projectRef.environmentId, projectRef.projectId),
                scope.title,
              ] as const,
          ),
        ),
      ]),
    [allProjects, v2ScopeProjects],
  );
  const v2ScopedProjectKeys = useMemo(
    () =>
      v2ScopedProjectGroup === null
        ? null
        : new Set(
            v2ScopedProjectGroup.projectRefs.map((projectRef) =>
              scopedProjectKey(projectRef.environmentId, projectRef.projectId),
            ),
          ),
    [v2ScopedProjectGroup],
  );

  // Thread List v2 (beta): one flat list in creation order, no grouping.
  // Settled threads collapse into a recency tail below the card block.
  // PR states stream in per-row (rows own the VCS subscriptions); a merged or
  // closed PR auto-settles its thread on the next partition (mirrors web).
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

  // The settled tail renders in pages; expansion resets when the filter
  // context changes so environment/search flips never inherit a deep page.
  const settledResetKey = `${input.selectedEnvironmentId ?? "all"}:${v2ProjectScopeKey ?? "all"}:${input.searchQuery.trim()}`;
  const [settledWindow, setSettledWindow] = useState(() => ({
    resetKey: settledResetKey,
    count: THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  }));
  const settledVisibleCount =
    settledWindow.resetKey === settledResetKey
      ? settledWindow.count
      : THREAD_LIST_V2_SETTLED_INITIAL_COUNT;
  const showMoreSettled = useCallback(
    () =>
      setSettledWindow((current) => ({
        resetKey: settledResetKey,
        count:
          (current.resetKey === settledResetKey
            ? current.count
            : THREAD_LIST_V2_SETTLED_INITIAL_COUNT) + THREAD_LIST_V2_SETTLED_PAGE_COUNT,
      })),
    [settledResetKey],
  );

  // now is quantized to the minute and ticks so the inactivity auto-settle
  // boundary is actually crossed while the app stays open (mirrors web);
  // without a clock dependency the partition memoizes a frozen "now".
  const [nowMinute, setNowMinute] = useState(() => new Date().toISOString().slice(0, 16));
  // Snooze wake times are second-precise; a counter bumped exactly at the
  // next wake boundary re-runs the partition with a fresh clock so a woken
  // thread reappears immediately instead of on the next minute tick.
  const [snoozeWakeTick, bumpSnoozeWakeTick] = useState(0);
  useEffect(() => {
    if (!input.enabled) return;
    // Refresh immediately on enable: the mount-time value can be hours old
    // by the time the beta is switched on, which would misclassify the
    // inactivity auto-settle boundary until the first tick.
    setNowMinute(new Date().toISOString().slice(0, 16));
    const id = setInterval(() => setNowMinute(new Date().toISOString().slice(0, 16)), 60_000);
    return () => clearInterval(id);
  }, [input.enabled]);

  // Threads on servers without the settlement capability never classify as
  // settled (the user could neither un-settle nor pin them).
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const settlementEnvironmentIds = useMemo(() => {
    const supported = new Set<EnvironmentId>();
    for (const [environmentId, config] of serverConfigs) {
      if (config.environment.capabilities.threadSettlement === true) {
        supported.add(environmentId);
      }
    }
    return supported;
  }, [serverConfigs]);
  const snoozeEnvironmentIds = useMemo(() => {
    const supported = new Set<EnvironmentId>();
    for (const [environmentId, config] of serverConfigs) {
      if (config.environment.capabilities.threadSnooze === true) {
        supported.add(environmentId);
      }
    }
    return supported;
  }, [serverConfigs]);

  const threadListV2Layout = useMemo(() => {
    if (!input.enabled) {
      return {
        items: [],
        hiddenSettledCount: 0,
        snoozedThreads: [],
        snoozedCount: 0,
        nextSnoozeWakeAt: null,
      };
    }
    // Settled threads are live shells; archived threads keep their original
    // "hidden from lists" meaning.
    return buildThreadListV2Items({
      threads: input.threads.filter((thread) => thread.archivedAt === null),
      environmentId: input.selectedEnvironmentId,
      projectRefs: v2ScopedProjectGroup === null ? null : v2ScopedProjectGroup.projectRefs,
      searchQuery: input.searchQuery,
      matchedThreadKeys: input.matchedThreadKeys,
      changeRequestStateByKey,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      settledLimit: settledVisibleCount,
      now: `${nowMinute}:00.000Z`,
      snoozeNow: new Date().toISOString(),
    });
  }, [
    changeRequestStateByKey,
    input.enabled,
    input.matchedThreadKeys,
    input.searchQuery,
    input.selectedEnvironmentId,
    input.threads,
    nowMinute,
    settledVisibleCount,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    snoozeWakeTick,
    v2ScopedProjectGroup,
  ]);

  // Re-partition the moment the earliest snooze expires (clamped to the
  // signed-32-bit setTimeout range; far-future wakes re-arm at the clamp).
  const nextSnoozeWakeAt = threadListV2Layout.nextSnoozeWakeAt;
  useEffect(() => {
    if (nextSnoozeWakeAt === null) return;
    const wakeAtMs = Date.parse(nextSnoozeWakeAt);
    if (Number.isNaN(wakeAtMs)) return;
    const delayMs = Math.min(Math.max(0, wakeAtMs - Date.now()) + 50, 2_147_483_647);
    const id = setTimeout(() => bumpSnoozeWakeTick((tick) => tick + 1), delayMs);
    return () => clearTimeout(id);
    // snoozeWakeTick must re-arm the timer even when nextSnoozeWakeAt is
    // unchanged: after a clamped fire (wake beyond the 32-bit setTimeout
    // range) the boundary string is identical and the chain would die.
  }, [nextSnoozeWakeAt, snoozeWakeTick]);

  // Queued tasks are not thread shells, so the v2 partition never sees them;
  // they are spliced in below the active block and stay visible and deletable
  // while their environment is offline. Same environment scope and search
  // filter as the list itself.
  const v2SearchQuery = input.searchQuery.trim().toLocaleLowerCase();
  const v2PendingTasks = useMemo(
    () =>
      input.pendingTasks.filter(
        (pendingTask) =>
          (input.selectedEnvironmentId === null ||
            pendingTask.message.environmentId === input.selectedEnvironmentId) &&
          (v2ScopedProjectKeys === null ||
            v2ScopedProjectKeys.has(
              scopedProjectKey(pendingTask.message.environmentId, pendingTask.creation.projectId),
            )) &&
          (v2SearchQuery.length === 0 ||
            pendingTask.title.toLocaleLowerCase().includes(v2SearchQuery)),
      ),
    [input.pendingTasks, input.selectedEnvironmentId, v2ScopedProjectKeys, v2SearchQuery],
  );
  const threadListV2Items = useMemo(
    () =>
      buildThreadListV2ListItems({
        items: threadListV2Layout.items,
        pendingTasks: v2PendingTasks,
      }),
    [threadListV2Layout.items, v2PendingTasks],
  );

  return {
    serverConfigs,
    settlementEnvironmentIds,
    v2ScopedProjectGroup,
    v2ProjectTitleByProjectKey,
    threadListV2Layout,
    threadListV2Items,
    handleChangeRequestState,
    showMoreSettled,
  };
}
