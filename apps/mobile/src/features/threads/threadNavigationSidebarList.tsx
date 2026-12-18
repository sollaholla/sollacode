import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  threadSearchMatchKey,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { resolveThreadProviderDriverKind } from "@t3tools/shared/providerDriver";
import type { ComponentProps } from "react";
import { Pressable } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { AppText as Text } from "../../components/AppText";
import type { SavedRemoteConnection } from "../../lib/connection";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  homeListItemsAreEqual,
  type HomeGroupDisplayAction,
  type HomeListItem,
} from "../home/homeListItems";
import {
  PendingTaskListRow,
  ThreadListGroupHeader,
  ThreadListRow,
  ThreadListShowMoreRow,
} from "./thread-list-items";
import { ThreadListV2PendingRow, ThreadListV2Row } from "./thread-list-v2-items";
import { THREAD_LIST_V2_SETTLED_PAGE_COUNT, type ThreadListV2ListItem } from "./threadListV2";

/** The sidebar list serves both lists: v1 grouped items or, when the Thread
    List v2 beta is on, flat v2 rows with queued tasks spliced in, and a settled
    "Show more" pager. */
export type SidebarListItem =
  | HomeListItem
  | ThreadListV2ListItem
  | { readonly type: "v2-show-more"; readonly key: string; readonly hiddenCount: number };

export function sidebarItemsAreEqual(previous: SidebarListItem, item: SidebarListItem): boolean {
  if (previous.type === "v2-thread" && item.type === "v2-thread") {
    return (
      previous.key === item.key &&
      previous.item.thread === item.item.thread &&
      previous.item.variant === item.item.variant &&
      previous.item.showSettledDivider === item.item.showSettledDivider
    );
  }
  if (previous.type === "v2-show-more" && item.type === "v2-show-more") {
    return previous.hiddenCount === item.hiddenCount;
  }
  if (previous.type === "v2-pending" && item.type === "v2-pending") {
    return (
      previous.pendingTask === item.pendingTask &&
      previous.showPendingDivider === item.showPendingDivider
    );
  }
  if (
    previous.type === "v2-thread" ||
    previous.type === "v2-show-more" ||
    previous.type === "v2-pending" ||
    item.type === "v2-thread" ||
    item.type === "v2-show-more" ||
    item.type === "v2-pending"
  ) {
    return false;
  }
  return homeListItemsAreEqual(previous, item);
}

export interface SidebarListItemRenderContext {
  readonly width: number;
  readonly searchQuery: string;
  readonly selectedThreadKey: string | null;
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly projectCwdByKey: ReadonlyMap<string, string>;
  readonly projectTitleByProjectKey: ReadonlyMap<string, string>;
  readonly savedConnectionsById: Readonly<Record<EnvironmentId, SavedRemoteConnection>>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly threadSearchMatchByKey: ReadonlyMap<string, EnvironmentThreadSearchMatch>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly sidebarScrollGesture: ComponentProps<typeof ThreadListRow>["simultaneousSwipeGesture"];
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onSnoozeThread?: (thread: EnvironmentThreadShell, snoozedUntil: string) => void;
  readonly onChangeRequestState: (
    threadKey: string,
    state: "open" | "closed" | "merged" | null,
  ) => void;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly onShowMoreSettled: () => void;
  readonly onUpdateGroupDisplay: (key: string, action: HomeGroupDisplayAction) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
}

export function renderSidebarListItem(
  item: SidebarListItem,
  context: SidebarListItemRenderContext,
) {
  switch (item.type) {
    case "v2-pending": {
      const pendingScopeKey = scopedProjectKey(
        item.pendingTask.message.environmentId,
        item.pendingTask.creation.projectId,
      );
      return (
        <ThreadListV2PendingRow
          pendingTask={item.pendingTask}
          project={context.projectByKey.get(pendingScopeKey) ?? null}
          projectTitle={context.projectTitleByProjectKey.get(pendingScopeKey)}
          environmentLabel={
            Object.keys(context.savedConnectionsById).length > 1
              ? (context.savedConnectionsById[item.pendingTask.message.environmentId]
                  ?.environmentLabel ?? null)
              : null
          }
          pane="sidebar"
          showPendingDivider={item.showPendingDivider}
          onSelectPendingTask={context.onSelectPendingTask}
          onDeletePendingTask={context.onDeletePendingTask}
        />
      );
    }
    case "v2-thread": {
      const thread = item.item.thread;
      const scopeKey = scopedProjectKey(thread.environmentId, thread.projectId);
      return (
        <ThreadListV2Row
          thread={thread}
          variant={item.item.variant}
          showSettledDivider={item.item.showSettledDivider}
          project={context.projectByKey.get(scopeKey) ?? null}
          projectTitle={context.projectTitleByProjectKey.get(scopeKey)}
          providerDriver={resolveThreadProviderDriverKind({
            instanceId: thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
            environmentProviders: context.serverConfigs.get(thread.environmentId)?.providers,
            sessionProviderName: thread.session?.providerName,
            model: thread.modelSelection.model,
          })}
          environmentLabel={
            Object.keys(context.savedConnectionsById).length > 1
              ? (context.savedConnectionsById[thread.environmentId]?.environmentLabel ?? null)
              : null
          }
          searchMatch={context.threadSearchMatchByKey.get(
            threadSearchMatchKey({
              environmentId: thread.environmentId,
              threadId: thread.id,
            }),
          )}
          searchQuery={context.searchQuery}
          pane="sidebar"
          selected={scopedThreadKey(thread.environmentId, thread.id) === context.selectedThreadKey}
          fullSwipeWidth={context.width - 20}
          onSelectThread={context.onSelectThread}
          onDeleteThread={context.onDeleteThread}
          onArchiveThread={context.onArchiveThread}
          settlementSupported={context.settlementEnvironmentIds.has(thread.environmentId)}
          snoozeSupported={
            context.serverConfigs.get(thread.environmentId)?.environment.capabilities
              .threadSnooze === true
          }
          onSettleThread={context.onSettleThread}
          onUnsettleThread={context.onUnsettleThread}
          onSnoozeThread={context.onSnoozeThread}
          onChangeRequestState={context.onChangeRequestState}
          projectCwd={context.projectCwdByKey.get(scopeKey) ?? null}
          onSwipeableClose={context.onSwipeableClose}
          onSwipeableWillOpen={context.onSwipeableWillOpen}
          simultaneousSwipeGesture={context.sidebarScrollGesture}
        />
      );
    }
    case "v2-show-more":
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Show ${Math.min(item.hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT)} more settled threads`}
          onPress={context.onShowMoreSettled}
          className="mx-4 mt-2 items-center rounded-lg border border-dashed border-border py-2.5"
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <Text className="text-xs font-t3-medium text-foreground-muted">
            Show more ({item.hiddenCount} settled hidden)
          </Text>
        </Pressable>
      );
    case "header":
      return (
        <ThreadListGroupHeader
          variant="sidebar"
          collapsed={item.collapsed}
          isFirst={item.isFirst}
          groupKey={item.group.key}
          onGroupAction={context.onUpdateGroupDisplay}
          // Same gating as the compact Home list: aggregated groups have no
          // single target project, and pending-project groups hold a
          // placeholder shell rather than a real project.
          newThreadTarget={
            item.group.newThreadTarget && !isBuiltInProject(item.group.newThreadTarget)
              ? item.group.newThreadTarget
              : null
          }
          onNewThread={context.onNewThreadInProject}
          project={item.group.representative}
          threadCount={item.group.threads.length + item.group.pendingTasks.length}
          title={item.group.title}
        />
      );
    case "pending-task":
      return (
        <PendingTaskListRow
          variant="sidebar"
          pendingTask={item.pendingTask}
          environmentLabel={
            context.savedConnectionsById[item.pendingTask.message.environmentId]
              ?.environmentLabel ?? null
          }
          isLast={item.isLast}
          onSelectPendingTask={context.onSelectPendingTask}
          onDeletePendingTask={context.onDeletePendingTask}
        />
      );
    case "thread": {
      const thread = item.thread;
      return (
        <ThreadListRow
          variant="sidebar"
          thread={thread}
          environmentLabel={
            context.savedConnectionsById[thread.environmentId]?.environmentLabel ?? null
          }
          projectCwd={
            context.projectCwdByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ??
            null
          }
          isLast={item.isLast}
          searchMatch={context.threadSearchMatchByKey.get(
            threadSearchMatchKey({
              environmentId: thread.environmentId,
              threadId: thread.id,
            }),
          )}
          searchQuery={context.searchQuery}
          selected={scopedThreadKey(thread.environmentId, thread.id) === context.selectedThreadKey}
          fullSwipeWidth={context.width - 20}
          onArchiveThread={context.onArchiveThread}
          onDeleteThread={context.onDeleteThread}
          onSelectThread={context.onSelectThread}
          onSwipeableClose={context.onSwipeableClose}
          onSwipeableWillOpen={context.onSwipeableWillOpen}
          simultaneousSwipeGesture={context.sidebarScrollGesture}
        />
      );
    }
    case "show-more":
      return (
        <ThreadListShowMoreRow
          variant="sidebar"
          hiddenCount={item.hiddenCount}
          canShowLess={item.canShowLess}
          groupKey={item.groupKey}
          onGroupAction={context.onUpdateGroupDisplay}
        />
      );
  }
}

export function ThreadNavigationSidebarEmptyState(props: {
  readonly isLoadingConnections: boolean;
  readonly searchQuery: string;
  readonly isSearchPending: boolean;
  readonly snoozedCount: number;
  readonly selectedProjectScopeTitle: string | null;
}) {
  // "No threads yet" over an inbox that is merely all-snoozed reads as
  // data loss; name the snoozed threads instead.
  return (
    <Text className="px-2 py-4 text-sm text-foreground-muted">
      {props.isLoadingConnections
        ? "Loading threads…"
        : props.searchQuery.trim().length > 0
          ? props.isSearchPending && props.snoozedCount === 0
            ? "Searching thread messages…"
            : props.snoozedCount > 0
              ? // Snoozed matches passed this same search filter — "No
                // matching threads" would misreport them as nonexistent.
                props.snoozedCount === 1
                ? "1 matching thread snoozed"
                : "All matching threads snoozed"
              : "No matching threads"
          : props.snoozedCount > 0
            ? props.snoozedCount === 1
              ? "1 thread snoozed"
              : `${props.snoozedCount} threads snoozed`
            : props.selectedProjectScopeTitle !== null
              ? `No threads in ${props.selectedProjectScopeTitle}`
              : "No threads yet"}
    </Text>
  );
}
