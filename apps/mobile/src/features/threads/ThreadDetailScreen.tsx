import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { useKeyboardChatComposerInset, useKeyboardScrollToEnd } from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import { selectThreadSharedBackendState } from "@t3tools/client-runtime/state/shared-backend-selectors";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import { recordMobileBackgroundInteraction } from "../../connection/background-activity";
import { retainMobileBackgroundScope } from "../../connection/background-activity-scopes";
import { CHAT_CONTENT_MAX_WIDTH } from "../../lib/layout";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { sharedBackendEnvironment } from "../../state/sharedBackend";
import { SwitchUsageLockedThreadsModal } from "./SwitchUsageLockedThreadsModal";
import { COMPOSER_COLLAPSED_CHROME, COMPOSER_EXPANDED_CHROME } from "./ThreadComposer";
import { SHARED_BACKEND_QUEUE_BANNER_HEIGHT } from "./ThreadComposerChrome";
import { resolveSharedBackendQueueBanner } from "./sharedBackendComposer";
import { ThreadFeed } from "./ThreadFeed";
import { ThreadDetailComposerDock } from "./detail/ThreadDetailComposerDock";
import {
  MobileChatLoadIndicator,
  MobileShipItRocketOverlay,
  ThreadDetailTopBanner,
} from "./detail/ThreadDetailOverlays";
import type { ThreadDetailScreenProps } from "./detail/types";
import {
  useAnchorMessageScroll,
  useComposerFocusEffect,
  useFeedTapToCollapseComposer,
  useStreamingHaptics,
  useThreadNotificationHighlight,
  useThreadShipItCelebration,
} from "./detail/useThreadDetailInteractions";
import {
  deriveThreadSyncPhase,
  useThreadDetailLoadTransition,
} from "./detail/useThreadDetailLoadTransition";

export type { ThreadDetailScreenProps } from "./detail/types";

export const ThreadDetailScreen = memo(function ThreadDetailScreen(props: ThreadDetailScreenProps) {
  const insets = useSafeAreaInsets();
  const selectedThreadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const composerEditorRef = useRef<ComposerEditorHandle>(null);
  const composerOverlayRef = useRef<View>(null);
  const listRef = useRef<LegendListRef>(null);
  const selectedThreadKeyRef = useRef(selectedThreadKey);
  const [composerExpanded, setComposerExpanded] = useState(false);

  const sharedBackendSnapshot = useAtomValue(
    sharedBackendEnvironment.statusValueAtom(props.environmentId),
  );
  const threadSharedBackendState = useMemo(
    () => selectThreadSharedBackendState(sharedBackendSnapshot, props.selectedThread.id),
    [props.selectedThread.id, sharedBackendSnapshot],
  );
  const sharedBackendQueueBannerHeight =
    resolveSharedBackendQueueBanner(threadSharedBackendState) !== null
      ? SHARED_BACKEND_QUEUE_BANNER_HEIGHT
      : 0;
  const composerBottomInset = composerExpanded ? 0 : Math.max(insets.bottom, 12);
  const contentPresentationKind = props.contentPresentation.kind;
  const threadSyncPhase = deriveThreadSyncPhase(props.threadSyncStatus, contentPresentationKind);
  const composerChrome =
    (composerExpanded ? COMPOSER_EXPANDED_CHROME : COMPOSER_COLLAPSED_CHROME) +
    sharedBackendQueueBannerHeight;
  const estimatedOverlayHeight = composerChrome + composerBottomInset;
  // The overlay's measured height includes the home-indicator inset (the
  // composer pads it), but contentInsetAdjustmentBehavior="automatic" makes
  // UIKit add the safe-area bottom to the content inset AGAIN — leaving a
  // dead strip between the resting content and the composer. Report the
  // overlay height minus the safe area; UIKit adds it back, and ThreadFeed
  // hands LegendList the same delta via contentInsetEndStaticAdjustment so
  // its end-scroll math matches the real resting position.
  const nativeInsetOvercount =
    props.usesAutomaticContentInsets === true && Platform.OS === "ios" ? insets.bottom : 0;
  const { contentInsetEndAdjustment, onComposerLayout } = useKeyboardChatComposerInset(
    listRef,
    composerOverlayRef,
    Math.max(0, estimatedOverlayHeight - nativeInsetOvercount),
    -nativeInsetOvercount,
  );
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef });

  const showContent = props.showContent ?? true;
  const isFocused = useIsFocused();
  useEffect(() => {
    if (!showContent || !isFocused) return;
    return retainMobileBackgroundScope(props.environmentId, {
      type: "thread",
      threadId: props.selectedThread.id,
    });
  }, [isFocused, props.environmentId, props.selectedThread.id, showContent]);

  useLayoutEffect(() => {
    selectedThreadKeyRef.current = selectedThreadKey;
  }, [selectedThreadKey]);

  const { highlight, highlightedInput, highlightPreview, archivingNotification, dismissHighlight } =
    useThreadNotificationHighlight({
      environmentId: props.environmentId,
      threadId: props.selectedThread.id,
      activePendingUserInput: props.activePendingUserInput,
    });

  useComposerFocusEffect({
    composerFocusRequest: props.composerFocusRequest,
    composerEditorRef,
    onConsumeComposerFocusRequest: props.onConsumeComposerFocusRequest,
  });
  useStreamingHaptics(props.selectedThread.id, props.selectedThreadFeed);

  const layoutVariant = props.layoutVariant ?? "compact";
  const contentMaxWidth = layoutVariant === "split" ? CHAT_CONTENT_MAX_WIDTH : undefined;
  const selectedInstanceId = props.selectedThread.modelSelection.instanceId;
  const selectedProviderSkills = useMemo(
    () =>
      props.serverConfig?.providers.find((provider) => provider.instanceId === selectedInstanceId)
        ?.skills ?? [],
    [props.serverConfig, selectedInstanceId],
  );

  const { anchorMessageId, handleSendMessage } = useAnchorMessageScroll({
    selectedThreadKey,
    selectedThreadKeyRef,
    contentPresentationKind,
    selectedThreadFeed: props.selectedThreadFeed,
    composerEditorRef,
    freeze,
    scrollMessageToEnd,
    onSendMessage: props.onSendMessage,
  });

  const { handleFeedTouchStart, handleFeedTouchMove, handleFeedTouchEnd, handleFeedTouchCancel } =
    useFeedTapToCollapseComposer(composerEditorRef);

  const {
    chatLoadTransitionActive,
    showLoadIndicator,
    feedAnimatedStyle,
    handleFeedInitialSettle,
    displayedFeedSource,
    canSettleMobileChatLoad,
    visibleThreadSyncPhase,
  } = useThreadDetailLoadTransition({
    selectedThreadKey,
    environmentId: props.environmentId,
    selectedThread: props.selectedThread,
    threadCwd: props.threadCwd,
    selectedThreadFeed: props.selectedThreadFeed,
    contentPresentation: props.contentPresentation,
    activeWorkStartedAt: props.activeWorkStartedAt,
    backgroundWork: props.backgroundWork,
    hasOlderHistory: props.hasOlderHistory,
    olderHistoryMessageCount: props.olderHistoryMessageCount,
    olderHistoryLoading: props.olderHistoryLoading,
    threadSyncStatus: props.threadSyncStatus,
    connectionStateLabel: props.connectionStateLabel,
    threadSyncPhase,
  });

  const { shipItLaunchId, shipItSubmitting, handleShipItRocketComplete, handlePressShipIt } =
    useThreadShipItCelebration({
      selectedThreadKey,
      selectedThreadKeyRef,
      contentPresentationKind,
      threadSyncPhase,
      selectedThreadActivities: props.selectedThreadActivities,
      onConfirmShipIt: props.onConfirmShipIt,
    });

  return (
    <View className="flex-1" onTouchStart={recordMobileBackgroundInteraction}>
      <ThreadDetailTopBanner
        highlight={highlight}
        highlightedInput={highlightedInput}
        highlightPreview={highlightPreview}
        archivingNotification={archivingNotification}
        notificationTopInset={props.notificationTopInset}
        onReturnToParentChat={props.onReturnToParentChat}
        onDismissHighlight={() => void dismissHighlight()}
      />
      {showContent ? (
        <View
          className="flex-1"
          onTouchStart={handleFeedTouchStart}
          onTouchMove={handleFeedTouchMove}
          onTouchEnd={handleFeedTouchEnd}
          onTouchCancel={handleFeedTouchCancel}
        >
          <Animated.View
            pointerEvents={chatLoadTransitionActive ? "none" : "auto"}
            style={[{ flex: 1 }, feedAnimatedStyle]}
          >
            <ThreadFeed
              key={displayedFeedSource.threadKey}
              environmentId={displayedFeedSource.environmentId}
              threadId={displayedFeedSource.selectedThread.id}
              workspaceRoot={displayedFeedSource.threadCwd}
              feed={displayedFeedSource.feed}
              contentPresentation={displayedFeedSource.contentPresentation}
              agentLabel={`${displayedFeedSource.selectedThread.modelSelection.instanceId} agent`}
              latestTurn={displayedFeedSource.selectedThread.latestTurn}
              activeWorkStartedAt={displayedFeedSource.activeWorkStartedAt}
              backgroundWork={displayedFeedSource.backgroundWork}
              listRef={listRef}
              freeze={freeze}
              anchorMessageId={anchorMessageId}
              contentInsetEndAdjustment={contentInsetEndAdjustment}
              contentTopInset={0}
              contentBottomInset={estimatedOverlayHeight}
              contentMaxWidth={contentMaxWidth}
              layoutVariant={layoutVariant}
              usesAutomaticContentInsets={props.usesAutomaticContentInsets}
              onHeaderMaterialVisibilityChange={props.onHeaderMaterialVisibilityChange}
              skills={selectedProviderSkills}
              hasOlderHistory={displayedFeedSource.hasOlderHistory}
              olderHistoryMessageCount={displayedFeedSource.olderHistoryMessageCount}
              olderHistoryLoading={displayedFeedSource.olderHistoryLoading}
              onLoadOlderHistory={props.onLoadOlderHistory}
              onEditMessage={props.onEditMessage}
              onReplyToMessage={props.onReplyToMessage}
              canSettleInitialLoad={canSettleMobileChatLoad}
              onInitialSettle={handleFeedInitialSettle}
              localSearchOpen={props.localSearchOpen === true}
              localSearchTopInset={
                highlight || props.onReturnToParentChat ? 0 : (props.notificationTopInset ?? 0)
              }
              {...(props.onCloseLocalSearch
                ? { onCloseLocalSearch: props.onCloseLocalSearch }
                : {})}
            />
          </Animated.View>
          <MobileChatLoadIndicator visible={showLoadIndicator} />
        </View>
      ) : (
        <View className="flex-1" />
      )}

      {/* Floating composer — sticks to keyboard via KeyboardStickyView */}
      {showContent ? (
        <ThreadDetailComposerDock
          screenProps={props}
          isFocused={isFocused}
          contentMaxWidth={contentMaxWidth}
          composerOverlayRef={composerOverlayRef}
          composerEditorRef={composerEditorRef}
          composerBottomInset={composerBottomInset}
          visibleThreadSyncPhase={visibleThreadSyncPhase}
          sharedBackendSnapshot={sharedBackendSnapshot}
          threadSharedBackendState={threadSharedBackendState}
          shipItSubmitting={shipItSubmitting}
          onComposerLayout={onComposerLayout}
          onSendMessage={handleSendMessage}
          onPressShipIt={handlePressShipIt}
          onExpandedChange={setComposerExpanded}
        />
      ) : null}

      <MobileShipItRocketOverlay
        launchId={shipItLaunchId}
        onComplete={handleShipItRocketComplete}
      />
      <SwitchUsageLockedThreadsModal
        visible={
          props.pendingUsageLockedSwitch != null &&
          props.pendingUsageLockedSwitch.threads.length > 0
        }
        kind={props.pendingUsageLockedSwitch?.kind ?? "usage-locked"}
        sourceLabel={props.pendingUsageLockedSwitch?.sourceLabel ?? null}
        targetModelName={props.pendingUsageLockedSwitch?.targetModelName ?? ""}
        threads={props.pendingUsageLockedSwitch?.threads ?? []}
        mode={props.pendingUsageLockedSwitch?.mode ?? "before-switch"}
        onConfirm={(threadIds) => void props.onConfirmUsageLockedSwitch?.(threadIds)}
        onClose={() => props.onCancelUsageLockedSwitch?.()}
      />
    </View>
  );
});
