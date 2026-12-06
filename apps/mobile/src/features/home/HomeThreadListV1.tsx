import {
  LegendList,
  type LegendListRef,
  type LegendListRenderItemProps,
} from "@legendapp/list/react-native";
import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  threadSearchMatchKey,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import { useCallback, useMemo, useRef, type ReactElement } from "react";
import { Platform, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import type { SavedRemoteConnection } from "../../lib/connection";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import type { WorkspaceState } from "../../state/workspaceModel";
import {
  PendingTaskListRow,
  ThreadListGroupHeader,
  ThreadListRow,
  ThreadListShowMoreRow,
} from "../threads/thread-list-items";
import { HomeFloatingConnectionStatus } from "./HomeEmptyViews";
import {
  homeListItemsAreEqual,
  type HomeGroupDisplayAction,
  type HomeListItem,
} from "./homeListItems";
import { SwipeableScrollGateProvider, type useSwipeableScrollGate } from "./thread-swipe-actions";

const ESTIMATED_THREAD_ROW_HEIGHT = 72;

interface HomeThreadListV1Props {
  readonly items: ReadonlyArray<HomeListItem>;
  readonly projectCwdByKey: ReadonlyMap<string, string>;
  readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
  readonly searchQuery: string;
  readonly threadSearchMatchByKey: ReadonlyMap<string, EnvironmentThreadSearchMatch>;
  readonly catalogState: WorkspaceState;
  readonly shouldShowConnectionStatus: boolean;
  readonly bottomInset: number;
  readonly listHeader: ReactElement;
  readonly listEmpty: ReactElement | null;
  readonly swipeEnabled: boolean;
  readonly scrollGateHandlers: ReturnType<typeof useSwipeableScrollGate>["scrollGateHandlers"];
  readonly onGroupAction: (key: string, action: HomeGroupDisplayAction) => void;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly onOpenEnvironments: () => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
}

export function HomeThreadListV1(props: HomeThreadListV1Props) {
  const {
    onArchiveThread,
    onDeletePendingTask,
    onDeleteThread,
    onGroupAction,
    onNewThreadInProject,
    onSelectPendingTask,
    onSelectThread,
    onSwipeableClose,
    onSwipeableWillOpen,
    projectCwdByKey,
    savedConnectionsById,
    searchQuery,
    threadSearchMatchByKey,
  } = props;
  const listRef = useRef<LegendListRef | null>(null);

  const extraData = useMemo(
    () => ({
      projectCwdByKey,
      savedConnectionsById,
      searchQuery,
      threadSearchMatchByKey,
    }),
    [projectCwdByKey, savedConnectionsById, searchQuery, threadSearchMatchByKey],
  );

  const renderItem = useCallback(
    ({ item }: LegendListRenderItemProps<HomeListItem>) => {
      switch (item.type) {
        case "header":
          return (
            <ThreadListGroupHeader
              variant="compact"
              collapsed={item.collapsed}
              isFirst={item.isFirst}
              groupKey={item.group.key}
              onGroupAction={onGroupAction}
              // Aggregated groups (same repo across machines) have no single
              // target project, and `pending-project:` groups hold a placeholder
              // built from queued-task metadata rather than a real project shell,
              // so the quick new-thread button is single-real-project only.
              newThreadTarget={
                item.group.newThreadTarget && !isBuiltInProject(item.group.newThreadTarget)
                  ? item.group.newThreadTarget
                  : null
              }
              onNewThread={onNewThreadInProject}
              project={item.group.representative}
              threadCount={item.group.threads.length + item.group.pendingTasks.length}
              title={item.group.title}
            />
          );
        case "pending-task":
          return (
            <PendingTaskListRow
              variant="compact"
              pendingTask={item.pendingTask}
              environmentLabel={
                savedConnectionsById[item.pendingTask.message.environmentId]?.environmentLabel ??
                null
              }
              isLast={item.isLast}
              onSelectPendingTask={onSelectPendingTask}
              onDeletePendingTask={onDeletePendingTask}
            />
          );
        case "thread": {
          const thread = item.thread;
          return (
            <ThreadListRow
              variant="compact"
              thread={thread}
              environmentLabel={
                savedConnectionsById[thread.environmentId]?.environmentLabel ?? null
              }
              projectCwd={
                projectCwdByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ??
                null
              }
              isLast={item.isLast}
              searchMatch={threadSearchMatchByKey.get(
                threadSearchMatchKey({
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                }),
              )}
              searchQuery={searchQuery}
              onArchiveThread={onArchiveThread}
              onDeleteThread={onDeleteThread}
              onSelectThread={onSelectThread}
              onSwipeableClose={onSwipeableClose}
              onSwipeableWillOpen={onSwipeableWillOpen}
            />
          );
        }
        case "show-more":
          return (
            <ThreadListShowMoreRow
              variant="compact"
              hiddenCount={item.hiddenCount}
              canShowLess={item.canShowLess}
              groupKey={item.groupKey}
              onGroupAction={onGroupAction}
            />
          );
      }
    },
    [
      onArchiveThread,
      onDeletePendingTask,
      onDeleteThread,
      onGroupAction,
      onNewThreadInProject,
      onSelectPendingTask,
      onSelectThread,
      onSwipeableClose,
      onSwipeableWillOpen,
      projectCwdByKey,
      savedConnectionsById,
      searchQuery,
      threadSearchMatchByKey,
    ],
  );

  const keyExtractor = useCallback((item: HomeListItem) => item.key, []);

  return (
    <View className="flex-1 bg-screen">
      {/* Sticky headers are deliberately not wired up: LegendList's JS sticky
          implementation mispositions pinned headers at mount under iOS
          automatic content insets (headers render one nav-inset too low until
          the first scroll event) and blanks non-pinned headers after
          collapse/expand data changes. The flattened layout still exposes
          `stickyHeaderIndices` if this gets revisited. */}
      <SwipeableScrollGateProvider enabled={props.swipeEnabled}>
        <LegendList
          ref={listRef}
          data={props.items}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          itemsAreEqual={homeListItemsAreEqual}
          drawDistance={500}
          estimatedItemSize={ESTIMATED_THREAD_ROW_HEIGHT}
          extraData={extraData}
          ListHeaderComponent={props.listHeader}
          ListEmptyComponent={props.listEmpty}
          style={{ flex: 1 }}
          automaticallyAdjustsScrollIndicatorInsets={NATIVE_LIQUID_GLASS_SUPPORTED}
          contentInsetAdjustmentBehavior={NATIVE_LIQUID_GLASS_SUPPORTED ? "automatic" : "never"}
          showsVerticalScrollIndicator={false}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          {...props.scrollGateHandlers}
          recycleItems
          scrollEventThrottle={16}
          contentContainerStyle={{
            // Android reserves room for the floating new-task FAB
            // (56 button + 16 gap + bottom inset).
            paddingBottom:
              Platform.OS === "ios"
                ? Math.max(props.bottomInset, 24) + 24
                : Math.max(props.bottomInset, 16) + 88,
          }}
          scrollIndicatorInsets={
            Platform.OS === "ios"
              ? {
                  bottom: Math.max(props.bottomInset, 16) + 24,
                  top: 0,
                }
              : undefined
          }
        />
      </SwipeableScrollGateProvider>
      <HomeFloatingConnectionStatus
        catalogState={props.catalogState}
        shouldShowConnectionStatus={props.shouldShowConnectionStatus}
        bottomInset={props.bottomInset}
        onOpenEnvironments={props.onOpenEnvironments}
      />
    </View>
  );
}
