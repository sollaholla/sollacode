import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { LegendList } from "@legendapp/list/react-native";
import { useCallback, useMemo, useRef, useState } from "react";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { Platform, StyleSheet, TextInput, View, useColorScheme } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { SearchBarCommands } from "react-native-screens";

import { useThemeColor } from "../../lib/useThemeColor";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useThreadListActions } from "../home/useThreadListActions";
import { WorkspaceConnectionStatus } from "../home/WorkspaceConnectionStatus";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { SidebarNavigationShell } from "./sidebar-navigation-shell";
import { MobileSnoozedShelf } from "./thread-list-v2-items";
import {
  SIDEBAR_STICKY_HEADER_HEIGHT,
  ThreadNavigationSidebarStickyHeader,
} from "./ThreadNavigationSidebarHeader";
import {
  renderSidebarListItem,
  sidebarItemsAreEqual,
  ThreadNavigationSidebarEmptyState,
  type SidebarListItem,
} from "./threadNavigationSidebarList";
import { useThreadNavigationSidebarModel } from "./useThreadNavigationSidebarModel";

interface ThreadNavigationSidebarProps {
  readonly width: number;
  readonly visible: boolean;
  readonly selectedThreadKey: string | null;
  readonly onOpenSettings: () => void;
  readonly onOpenEnvironmentSettings: () => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onRequestVisibility: () => void;
  readonly searchQuery: string;
}

/**
 * iPad/large-width sidebar column.
 *
 * On iOS the pane is hosted inside its own navigation-inert single-screen
 * native stack (SidebarNavigationShell) so the header is a real
 * UINavigationBar: large title, native bar-button items, and a
 * UISearchController search field — the same chrome a UISplitViewController
 * column gets. Other platforms keep the custom header chrome.
 */
export function ThreadNavigationSidebar(props: ThreadNavigationSidebarProps) {
  if (Platform.OS !== "ios") {
    return <ThreadNavigationSidebarPane {...props} nativeChrome={false} />;
  }
  return <NativeSidebarContainer {...props} />;
}

function NativeSidebarContainer(props: ThreadNavigationSidebarProps) {
  const backgroundColor = useThemeColor("--color-drawer");
  const borderColor = useThemeColor("--color-border");

  return (
    <View
      testID="thread-navigation-sidebar"
      className="flex-1"
      style={{
        width: props.width,
        backgroundColor,
        borderRightColor: borderColor,
        borderRightWidth: StyleSheet.hairlineWidth,
      }}
    >
      <SidebarNavigationShell>
        <ThreadNavigationSidebarPane {...props} nativeChrome />
      </SidebarNavigationShell>
    </View>
  );
}

function ThreadNavigationSidebarPane(
  props: ThreadNavigationSidebarProps & { readonly nativeChrome: boolean },
) {
  const insets = useSafeAreaInsets();
  const colorScheme = useColorScheme() === "dark" ? "dark" : "light";
  const [headerIsOverContent, setHeaderIsOverContent] = useState(false);
  const searchInputRef = useRef<TextInput>(null);
  const searchBarRef = useRef<SearchBarCommands>(null);
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const headerIsOverContentRef = useRef(false);
  const sidebarScrollGesture = useMemo(() => Gesture.Native(), []);
  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
  } = useThreadListActions();
  const { openPendingTask, confirmDeletePendingTask } = usePendingTaskListActions();

  const {
    catalogState,
    savedConnectionsById,
    serverConfigs,
    threadListV2Enabled,
    threadSearch,
    threadSearchMatchByKey,
    selectedProjectScope,
    projectTitleByProjectKey,
    projectCwdByKey,
    projectByKey,
    updateGroupDisplay,
    handleChangeRequestState,
    showMoreSettled,
    settlementEnvironmentIds,
    threadListV2Layout,
    listItems,
    showsConnectionStatus,
    listMenuActions,
    handleListMenuAction,
    filterIcon,
    nativeHeaderItems,
  } = useThreadNavigationSidebarModel({
    searchQuery: props.searchQuery,
    onOpenSettings: props.onOpenSettings,
  });

  const backgroundColor = useThemeColor("--color-drawer");
  const borderColor = useThemeColor("--color-border");
  const mutedColor = useThemeColor("--color-foreground-muted");
  const placeholderColor = useThemeColor("--color-placeholder");
  const headerFadeColor = String(backgroundColor);
  const [measuredHeaderHeight, setMeasuredHeaderHeight] = useState<number | null>(null);
  // The sticky header (title row, search field, optional connection status)
  // is measured so the list inset always matches its real height — no
  // hardcoded per-variant constants.
  const stickyHeaderHeight = measuredHeaderHeight ?? insets.top + SIDEBAR_STICKY_HEADER_HEIGHT;
  const topListInset = stickyHeaderHeight + 6;
  const handleStickyHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setMeasuredHeaderHeight((current) => (current === nextHeight ? current : nextHeight));
  }, []);
  const handleSwipeableWillOpen = useCallback((methods: SwipeableMethods) => {
    if (openSwipeableRef.current !== methods) {
      openSwipeableRef.current?.close();
      openSwipeableRef.current = methods;
    }
  }, []);
  const handleSwipeableClose = useCallback((methods: SwipeableMethods) => {
    if (openSwipeableRef.current === methods) {
      openSwipeableRef.current = null;
    }
  }, []);
  const handleSelectThread = useCallback(
    (thread: EnvironmentThreadShell) => {
      props.onSelectThread(thread);
      openSwipeableRef.current?.close();
    },
    [props.onSelectThread],
  );
  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = event.nativeEvent.contentOffset.y > 6;
    if (headerIsOverContentRef.current === next) {
      return;
    }
    headerIsOverContentRef.current = next;
    setHeaderIsOverContent(next);
  }, []);
  const handleScrollBeginDrag = useCallback(() => {
    openSwipeableRef.current?.close();
  }, []);
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: handleScroll,
    onScrollBeginDrag: handleScrollBeginDrag,
  });
  // Project shells load after the first rows draw, so the maps they feed have
  // to bust the recycler's memoization — otherwise a row keeps the blank
  // favicon and fallback title it was first rendered with.
  const listExtraData = useMemo(
    () => ({
      selectedThreadKey: props.selectedThreadKey ?? "",
      projectByKey,
      projectCwdByKey,
      projectTitleByProjectKey,
      savedConnectionsById,
      serverConfigs,
      threadSearchMatchByKey,
    }),
    [
      props.selectedThreadKey,
      projectByKey,
      projectCwdByKey,
      projectTitleByProjectKey,
      savedConnectionsById,
      serverConfigs,
      threadSearchMatchByKey,
    ],
  );
  const focusSearch = useCallback(() => {
    const focus = () => {
      if (props.nativeChrome) {
        searchBarRef.current?.focus();
        return;
      }
      searchInputRef.current?.focus();
    };
    if (!props.visible) {
      props.onRequestVisibility();
      setTimeout(focus, 240);
    } else {
      focus();
    }
    return true;
  }, [props.nativeChrome, props.onRequestVisibility, props.visible]);
  useHardwareKeyboardCommand("focusSearch", focusSearch);

  const renderListItem = useCallback(
    ({ item }: { readonly item: SidebarListItem }) =>
      renderSidebarListItem(item, {
        width: props.width,
        searchQuery: props.searchQuery,
        selectedThreadKey: props.selectedThreadKey,
        projectByKey,
        projectCwdByKey,
        projectTitleByProjectKey,
        savedConnectionsById,
        serverConfigs,
        threadSearchMatchByKey,
        settlementEnvironmentIds,
        sidebarScrollGesture,
        onNewThreadInProject: props.onNewThreadInProject,
        onSelectThread: handleSelectThread,
        onDeleteThread: confirmDeleteThread,
        onArchiveThread: archiveThread,
        onSettleThread: settleThread,
        onUnsettleThread: unsettleThread,
        onSnoozeThread: snoozeThread,
        onChangeRequestState: handleChangeRequestState,
        onSelectPendingTask: openPendingTask,
        onDeletePendingTask: confirmDeletePendingTask,
        onShowMoreSettled: showMoreSettled,
        onUpdateGroupDisplay: updateGroupDisplay,
        onSwipeableClose: handleSwipeableClose,
        onSwipeableWillOpen: handleSwipeableWillOpen,
      }),
    [
      archiveThread,
      confirmDeletePendingTask,
      confirmDeleteThread,
      handleChangeRequestState,
      handleSelectThread,
      handleSwipeableClose,
      handleSwipeableWillOpen,
      openPendingTask,
      projectByKey,
      projectCwdByKey,
      projectTitleByProjectKey,
      props.onNewThreadInProject,
      props.searchQuery,
      props.selectedThreadKey,
      props.width,
      savedConnectionsById,
      serverConfigs,
      threadSearchMatchByKey,
      settleThread,
      settlementEnvironmentIds,
      showMoreSettled,
      sidebarScrollGesture,
      snoozeThread,
      unsettleThread,
      updateGroupDisplay,
    ],
  );

  const listEmpty = (
    <ThreadNavigationSidebarEmptyState
      isLoadingConnections={catalogState.isLoadingConnections}
      isSearchPending={threadSearch.isPending}
      searchQuery={props.searchQuery}
      selectedProjectScopeTitle={selectedProjectScope?.title ?? null}
      snoozedCount={threadListV2Layout.snoozedCount}
    />
  );

  const listFooter =
    threadListV2Enabled && threadListV2Layout.snoozedThreads.length > 0 ? (
      <MobileSnoozedShelf
        threads={threadListV2Layout.snoozedThreads}
        onSelectThread={handleSelectThread}
        onUnsnoozeThread={unsnoozeThread}
        pane="sidebar"
      />
    ) : null;

  if (props.nativeChrome) {
    return (
      <>
        <NativeStackScreenOptions
          optionsVersion={nativeHeaderItems}
          options={{
            headerSearchBarOptions: {
              ref: searchBarRef,
              autoCapitalize: "none",
              hideNavigationBar: false,
              // Keep the search bar pinned under the title — UIKit's default
              // hidesSearchBarWhenScrolling collapses it on scroll.
              hideWhenScrolling: false,
              obscureBackground: false,
              placeholder: "Search",
              placement: "stacked",
              onCancelButtonPress: () => {
                props.onSearchQueryChange("");
              },
              onChangeText: (event) => {
                props.onSearchQueryChange(event.nativeEvent.text);
              },
            },
            unstable_headerRightItems: () => nativeHeaderItems,
          }}
        />
        <View className="flex-1">
          <SwipeableScrollGateProvider enabled={swipeEnabled}>
            <GestureDetector gesture={sidebarScrollGesture}>
              <LegendList
                data={listItems}
                drawDistance={500}
                estimatedItemSize={64}
                extraData={listExtraData}
                getItemType={(item) => item.type}
                itemsAreEqual={sidebarItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={renderListItem}
                automaticallyAdjustsScrollIndicatorInsets={NATIVE_LIQUID_GLASS_SUPPORTED}
                contentInsetAdjustmentBehavior={
                  NATIVE_LIQUID_GLASS_SUPPORTED ? "automatic" : "never"
                }
                contentContainerStyle={[
                  styles.threadListContent,
                  {
                    paddingBottom: Math.max(insets.bottom, 16) + 16,
                    paddingTop: 6,
                  },
                ]}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                {...scrollGateHandlers}
                recycleItems
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={false}
                style={styles.threadList}
                ListHeaderComponent={
                  showsConnectionStatus ? (
                    <View className="px-1.5 pt-0.5 pb-2">
                      <WorkspaceConnectionStatus
                        onPress={props.onOpenEnvironmentSettings}
                        state={catalogState}
                        variant="sidebar"
                      />
                    </View>
                  ) : null
                }
                ListEmptyComponent={listEmpty}
                ListFooterComponent={listFooter}
              />
            </GestureDetector>
          </SwipeableScrollGateProvider>
        </View>
      </>
    );
  }

  return (
    <View
      testID="thread-navigation-sidebar"
      className="flex-1"
      style={{
        width: props.width,
        backgroundColor,
        borderRightColor: borderColor,
        borderRightWidth: StyleSheet.hairlineWidth,
      }}
    >
      <View className="flex-1" style={{ paddingBottom: insets.bottom }}>
        <SwipeableScrollGateProvider enabled={swipeEnabled}>
          <GestureDetector gesture={sidebarScrollGesture}>
            <LegendList
              data={listItems}
              drawDistance={500}
              estimatedItemSize={64}
              extraData={listExtraData}
              getItemType={(item) => item.type}
              itemsAreEqual={sidebarItemsAreEqual}
              keyExtractor={(item) => item.key}
              renderItem={renderListItem}
              contentContainerStyle={[
                styles.threadListContent,
                {
                  paddingBottom: 16 + insets.bottom,
                  paddingTop: topListInset,
                },
              ]}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              {...scrollGateHandlers}
              recycleItems
              scrollEventThrottle={16}
              showsVerticalScrollIndicator={false}
              style={styles.threadList}
              ListEmptyComponent={listEmpty}
              ListFooterComponent={listFooter}
            />
          </GestureDetector>
        </SwipeableScrollGateProvider>
      </View>

      <ThreadNavigationSidebarStickyHeader
        catalogState={catalogState}
        colorScheme={colorScheme}
        filterIcon={filterIcon}
        headerFadeColor={headerFadeColor}
        headerIsOverContent={headerIsOverContent}
        listMenuActions={listMenuActions}
        mutedColor={mutedColor}
        onLayout={handleStickyHeaderLayout}
        onOpenEnvironmentSettings={props.onOpenEnvironmentSettings}
        onOpenSettings={props.onOpenSettings}
        onPressListMenuAction={handleListMenuAction}
        onSearchQueryChange={props.onSearchQueryChange}
        placeholderColor={placeholderColor}
        searchInputRef={searchInputRef}
        searchQuery={props.searchQuery}
        showsConnectionStatus={showsConnectionStatus}
        stickyHeaderHeight={stickyHeaderHeight}
        topInset={insets.top}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  threadList: {
    flex: 1,
  },
  threadListContent: {
    paddingHorizontal: 8,
  },
});
