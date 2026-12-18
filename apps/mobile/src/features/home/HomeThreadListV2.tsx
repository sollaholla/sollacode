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
import { useCallback, useMemo, type ReactElement } from "react";
import { FlatList, Platform, Pressable, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { AppText as Text } from "../../components/AppText";
import type { SavedRemoteConnection } from "../../lib/connection";
import { scopedProjectKey } from "../../lib/scopedEntities";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import type { WorkspaceState } from "../../state/workspaceModel";
import {
  MobileSnoozedShelf,
  ThreadListV2PendingRow,
  ThreadListV2Row,
} from "../threads/thread-list-v2-items";
import {
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  type ThreadListV2ListItem,
} from "../threads/threadListV2";
import { HomeFloatingConnectionStatus } from "./HomeEmptyViews";
import { SwipeableScrollGateProvider, type useSwipeableScrollGate } from "./thread-swipe-actions";

interface HomeThreadListV2Props {
  readonly items: ReadonlyArray<ThreadListV2ListItem>;
  readonly hiddenSettledCount: number;
  readonly snoozedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly projectCwdByKey: ReadonlyMap<string, string>;
  readonly projectTitleByProjectKey: ReadonlyMap<string, string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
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
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly onChangeRequestState: (
    threadKey: string,
    state: "open" | "closed" | "merged" | null,
  ) => void;
  readonly onShowMoreSettled: () => void;
  readonly onOpenEnvironments: () => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onSnoozeThread?: (thread: EnvironmentThreadShell, snoozedUntil: string) => void;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => void;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
}

export function HomeThreadListV2(props: HomeThreadListV2Props) {
  const {
    onArchiveThread,
    onChangeRequestState,
    onDeletePendingTask,
    onDeleteThread,
    onSelectPendingTask,
    onSelectThread,
    onSettleThread,
    onSnoozeThread,
    onSwipeableClose,
    onSwipeableWillOpen,
    onUnsettleThread,
    projectByKey,
    projectCwdByKey,
    projectTitleByProjectKey,
    savedConnectionsById,
    searchQuery,
    serverConfigs,
    settlementEnvironmentIds,
    threadSearchMatchByKey,
  } = props;

  const handleSettleThread = useCallback(
    (thread: EnvironmentThreadShell) => {
      void onSettleThread(thread);
    },
    [onSettleThread],
  );

  const renderV2Item = useCallback(
    ({ item }: { readonly item: ThreadListV2ListItem }) => {
      if (item.type === "v2-pending") {
        const pendingScopeKey = scopedProjectKey(
          item.pendingTask.message.environmentId,
          item.pendingTask.creation.projectId,
        );
        return (
          <ThreadListV2PendingRow
            pendingTask={item.pendingTask}
            project={projectByKey.get(pendingScopeKey) ?? null}
            projectTitle={projectTitleByProjectKey.get(pendingScopeKey)}
            environmentLabel={
              Object.keys(savedConnectionsById).length > 1
                ? (savedConnectionsById[item.pendingTask.message.environmentId]?.environmentLabel ??
                  null)
                : null
            }
            showPendingDivider={item.showPendingDivider}
            onSelectPendingTask={onSelectPendingTask}
            onDeletePendingTask={onDeletePendingTask}
          />
        );
      }
      const thread = item.item.thread;
      return (
        <ThreadListV2Row
          thread={thread}
          variant={item.item.variant}
          showSettledDivider={item.item.showSettledDivider}
          project={
            projectByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null
          }
          projectTitle={projectTitleByProjectKey.get(
            scopedProjectKey(thread.environmentId, thread.projectId),
          )}
          providerDriver={resolveThreadProviderDriverKind({
            instanceId: thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
            environmentProviders: serverConfigs.get(thread.environmentId)?.providers,
            sessionProviderName: thread.session?.providerName,
            model: thread.modelSelection.model,
          })}
          environmentLabel={
            Object.keys(savedConnectionsById).length > 1
              ? (savedConnectionsById[thread.environmentId]?.environmentLabel ?? null)
              : null
          }
          searchMatch={threadSearchMatchByKey.get(
            threadSearchMatchKey({
              environmentId: thread.environmentId,
              threadId: thread.id,
            }),
          )}
          searchQuery={searchQuery}
          onSelectThread={onSelectThread}
          onDeleteThread={onDeleteThread}
          onArchiveThread={onArchiveThread}
          settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
          snoozeSupported={
            serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true
          }
          onSettleThread={handleSettleThread}
          onUnsettleThread={onUnsettleThread}
          onSnoozeThread={onSnoozeThread}
          onChangeRequestState={onChangeRequestState}
          projectCwd={
            projectCwdByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null
          }
          onSwipeableClose={onSwipeableClose}
          onSwipeableWillOpen={onSwipeableWillOpen}
        />
      );
    },
    [
      handleSettleThread,
      onArchiveThread,
      onChangeRequestState,
      onDeletePendingTask,
      onDeleteThread,
      onSelectPendingTask,
      onSelectThread,
      onSnoozeThread,
      onSwipeableClose,
      onSwipeableWillOpen,
      onUnsettleThread,
      projectByKey,
      projectCwdByKey,
      projectTitleByProjectKey,
      savedConnectionsById,
      searchQuery,
      serverConfigs,
      settlementEnvironmentIds,
      threadSearchMatchByKey,
    ],
  );

  const v2KeyExtractor = useCallback((item: ThreadListV2ListItem) => item.key, []);

  // FlatList treats a changed extraData identity as "re-render every visible
  // row", so an inline object literal would invalidate all rows on every render.
  const v2ExtraData = useMemo(
    () => ({
      projectByKey,
      projectCwdByKey,
      projectTitleByProjectKey,
      serverConfigs,
      savedConnectionsById,
      searchQuery,
      threadSearchMatchByKey,
    }),
    [
      projectByKey,
      projectCwdByKey,
      projectTitleByProjectKey,
      savedConnectionsById,
      searchQuery,
      serverConfigs,
      threadSearchMatchByKey,
    ],
  );

  return (
    <View className="flex-1 bg-screen">
      <SwipeableScrollGateProvider enabled={props.swipeEnabled}>
        <FlatList
          data={props.items}
          renderItem={renderV2Item}
          keyExtractor={v2KeyExtractor}
          extraData={v2ExtraData}
          ListHeaderComponent={props.listHeader}
          ListFooterComponent={
            props.hiddenSettledCount > 0 || props.snoozedThreads.length > 0 ? (
              <View>
                {props.hiddenSettledCount > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Show ${Math.min(props.hiddenSettledCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT)} more settled threads`}
                    onPress={props.onShowMoreSettled}
                    className="mx-4 mt-2 items-center rounded-lg border border-dashed border-border py-2.5"
                    style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                  >
                    <Text className="text-xs font-t3-medium text-foreground-muted">
                      Show more ({props.hiddenSettledCount} settled hidden)
                    </Text>
                  </Pressable>
                ) : null}
                <MobileSnoozedShelf
                  threads={props.snoozedThreads}
                  onSelectThread={props.onSelectThread}
                  onUnsnoozeThread={props.onUnsnoozeThread}
                  pane="screen"
                />
              </View>
            ) : null
          }
          ListEmptyComponent={props.listEmpty}
          style={{ flex: 1 }}
          automaticallyAdjustsScrollIndicatorInsets={Platform.OS === "ios"}
          contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
          showsVerticalScrollIndicator={false}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          {...props.scrollGateHandlers}
          scrollEventThrottle={16}
          contentContainerStyle={{
            paddingBottom:
              Platform.OS === "ios"
                ? Math.max(props.bottomInset, 24) + 96
                : Math.max(props.bottomInset, 16) + 88,
          }}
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
