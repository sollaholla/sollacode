import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useThemeColor } from "../../lib/useThemeColor";
import { useThreadListV2Enabled } from "../threads/use-thread-list-v2-enabled";
import { deriveHomeEmptyState } from "./home-empty-state";
import { HomeEmptyWorkspaceView, HomeListHeader, renderHomeListEmpty } from "./HomeEmptyViews";
import { deriveHomeV1ListEmptyCopy, deriveHomeV2ListEmptyCopy } from "./homeListEmptyCopy";
import type { HomeScreenProps } from "./homeScreenTypes";
import { HomeThreadListV1 } from "./HomeThreadListV1";
import { HomeThreadListV2 } from "./HomeThreadListV2";
import { useHomeScreenState } from "./useHomeScreenState";
import { useHomeThreadListV2 } from "./useHomeThreadListV2";
import { shouldShowWorkspaceConnectionStatus } from "./workspace-connection-status";

export type { HomeScreenProps };

export function HomeScreen(props: HomeScreenProps) {
  const threadListV2Enabled = useThreadListV2Enabled();
  const insets = useSafeAreaInsets();
  const accentColor = useThemeColor("--color-icon-muted");

  const homeState = useHomeScreenState(props);
  const v2State = useHomeThreadListV2({
    enabled: threadListV2Enabled,
    projectScopes: homeState.projectScopes,
    threads: props.threads,
    pendingTasks: props.pendingTasks,
    selectedEnvironmentId: props.selectedEnvironmentId,
    selectedProjectKey: props.selectedProjectKey,
    projectSortOrder: props.projectSortOrder,
    searchQuery: props.searchQuery,
    matchedThreadKeys: homeState.matchedThreadKeys,
  });

  // The signal must ignore the search/environment filters: an active query
  // that matches nothing needs the in-list "No results" state, not the
  // full-page "No threads yet". Settled threads are unarchived live shells,
  // so the v1 check already covers v2.
  const hasAnyThreads =
    props.threads.some((thread) => thread.archivedAt === null) || props.pendingTasks.length > 0;
  const selectedEnvironmentLabel =
    props.selectedEnvironmentId === null
      ? null
      : (props.savedConnectionsById[props.selectedEnvironmentId]?.environmentLabel ??
        "this environment");
  const shouldShowConnectionStatus = shouldShowWorkspaceConnectionStatus(props.catalogState);
  const emptyState = deriveHomeEmptyState({
    catalogState: props.catalogState,
    projectCount: props.projects.length,
  });

  if (!hasAnyThreads) {
    return (
      <HomeEmptyWorkspaceView
        catalogState={props.catalogState}
        emptyState={emptyState}
        shouldShowConnectionStatus={shouldShowConnectionStatus}
        topInset={insets.top}
        bottomInset={insets.bottom}
        accentColor={accentColor}
        onAddConnection={props.onAddConnection}
        onOpenEnvironments={props.onOpenEnvironments}
        onAddProject={props.onAddProject}
        onStartNewTask={props.onStartNewTask}
      />
    );
  }

  const listHeader = (
    <HomeListHeader
      catalogState={props.catalogState}
      shouldShowConnectionStatus={shouldShowConnectionStatus}
      onOpenEnvironments={props.onOpenEnvironments}
    />
  );

  const v1ListEmptyCopy = deriveHomeV1ListEmptyCopy({
    hasResults: homeState.projectGroups.length > 0,
    hasSearchQuery: homeState.hasSearchQuery,
    isSearchPending: homeState.threadSearch.isPending,
    searchQuery: props.searchQuery,
    selectedProjectTitle: homeState.selectedProjectScope?.title ?? null,
    selectedEnvironmentLabel,
  });

  if (threadListV2Enabled) {
    const v2ListEmptyCopy = deriveHomeV2ListEmptyCopy({
      hasSearchQuery: homeState.hasSearchQuery,
      isSearchPending: homeState.threadSearch.isPending,
      searchQuery: props.searchQuery,
      snoozedCount: v2State.threadListV2Layout.snoozedCount,
      scopedProjectTitle: v2State.v2ScopedProjectGroup?.title ?? null,
      fallback: v1ListEmptyCopy,
    });
    return (
      <HomeThreadListV2
        items={v2State.threadListV2Items}
        hiddenSettledCount={v2State.threadListV2Layout.hiddenSettledCount}
        snoozedThreads={v2State.threadListV2Layout.snoozedThreads}
        projectByKey={homeState.projectByKey}
        projectCwdByKey={homeState.projectCwdByKey}
        projectTitleByProjectKey={v2State.v2ProjectTitleByProjectKey}
        serverConfigs={v2State.serverConfigs}
        settlementEnvironmentIds={v2State.settlementEnvironmentIds}
        savedConnectionsById={props.savedConnectionsById}
        searchQuery={props.searchQuery}
        threadSearchMatchByKey={homeState.threadSearchMatchByKey}
        catalogState={props.catalogState}
        shouldShowConnectionStatus={shouldShowConnectionStatus}
        bottomInset={insets.bottom}
        listHeader={listHeader}
        listEmpty={renderHomeListEmpty(v2ListEmptyCopy)}
        swipeEnabled={homeState.swipeEnabled}
        scrollGateHandlers={homeState.scrollGateHandlers}
        onSwipeableWillOpen={homeState.handleSwipeableWillOpen}
        onSwipeableClose={homeState.handleSwipeableClose}
        onChangeRequestState={v2State.handleChangeRequestState}
        onShowMoreSettled={v2State.showMoreSettled}
        onOpenEnvironments={props.onOpenEnvironments}
        onSelectThread={props.onSelectThread}
        onArchiveThread={props.onArchiveThread}
        onDeleteThread={props.onDeleteThread}
        onSettleThread={props.onSettleThread}
        onUnsettleThread={props.onUnsettleThread}
        onSnoozeThread={props.onSnoozeThread}
        onUnsnoozeThread={props.onUnsnoozeThread}
        onSelectPendingTask={props.onSelectPendingTask}
        onDeletePendingTask={props.onDeletePendingTask}
      />
    );
  }

  return (
    <HomeThreadListV1
      items={homeState.listLayout.items}
      projectCwdByKey={homeState.projectCwdByKey}
      savedConnectionsById={props.savedConnectionsById}
      searchQuery={props.searchQuery}
      threadSearchMatchByKey={homeState.threadSearchMatchByKey}
      catalogState={props.catalogState}
      shouldShowConnectionStatus={shouldShowConnectionStatus}
      bottomInset={insets.bottom}
      listHeader={listHeader}
      listEmpty={renderHomeListEmpty(v1ListEmptyCopy)}
      swipeEnabled={homeState.swipeEnabled}
      scrollGateHandlers={homeState.scrollGateHandlers}
      onGroupAction={homeState.updateGroupDisplay}
      onSwipeableWillOpen={homeState.handleSwipeableWillOpen}
      onSwipeableClose={homeState.handleSwipeableClose}
      onOpenEnvironments={props.onOpenEnvironments}
      onSelectThread={props.onSelectThread}
      onArchiveThread={props.onArchiveThread}
      onDeleteThread={props.onDeleteThread}
      onSelectPendingTask={props.onSelectPendingTask}
      onDeletePendingTask={props.onDeletePendingTask}
      onNewThreadInProject={props.onNewThreadInProject}
    />
  );
}
