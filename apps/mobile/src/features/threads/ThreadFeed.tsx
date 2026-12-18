import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { type LegendListRef } from "@legendapp/list/react-native";
import { HeaderHeightContext } from "@react-navigation/elements";
import { WORK_LOG_IMAGE_ROW_HEIGHT } from "@t3tools/client-runtime/state/work-log-images";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { CHAT_LIST_ANCHOR_OFFSET, resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import { memo, useCallback, useContext, useMemo, useState, type RefObject } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { scaledTypographyLineHeight } from "../../lib/appearancePreferences";
import { deriveCenteredContentHorizontalPadding, type LayoutVariant } from "../../lib/layout";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { type ThreadFeedEntry, type ThreadFeedLatestTurn } from "../../lib/threadActivity";
import { MOBILE_TYPOGRAPHY } from "../../lib/typography";
import { useThemeColor } from "../../lib/useThemeColor";
import type { SelectableMarkdownSkill } from "../../native/SelectableMarkdownText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  ThreadFeedFileErrorBanner,
  ThreadFeedOlderHistoryHeader,
  ThreadFeedPlaceholder,
} from "./feed/ThreadFeedChrome";
import { renderFeedEntry, useReviewCommentColors } from "./feed/threadFeedEntries";
import { useMarkdownStyles } from "./feed/threadFeedMarkdown";
import { EditMessageModal, MessageRepliesSheet } from "./feed/threadFeedMessageChrome";
import { useThreadFeedInteractions } from "./feed/useThreadFeedInteractions";
import { useThreadFeedLinkActions } from "./feed/useThreadFeedLinkActions";
import { useThreadFeedSettleAndScroll } from "./feed/useThreadFeedSettleAndScroll";
import { RunExecutableModal } from "./RunExecutableModal";
import { collapsedWorkLogHeight, WORK_GROUP_TOGGLE_HEIGHT } from "./thread-work-log";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import { ThreadImageViewer } from "./ThreadImageViewer";
import { ThreadLocalSearchBar } from "./ThreadLocalSearchBar";

// Pre-measurement heights for getFixedItemSize, mirroring renderFeedEntry's
// classNames. The fold row's min-h-11 (44px) stays taller than its single
// text-sm line at every supported base font size (26px at the 22pt maximum),
// so its height is a constant; a drifted value costs one correction on
// measure, not a persistent offset.
const TURN_FOLD_HEIGHT = 56; // min-h-11 (44) + mb-3 (12)
// The working row has no min-height clamp — its height follows the scaled
// text-xs line height (see workingRowHeight in ThreadFeed).
const WORKING_ROW_VERTICAL_EXTRAS = 24; // py-1 (8) + mb-4 (16)

export interface ThreadFeedProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot?: string | null;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly contentPresentation: ThreadContentPresentation;
  readonly agentLabel: string;
  readonly latestTurn: ThreadFeedLatestTurn | null;
  readonly activeWorkStartedAt: string | null;
  readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly freeze: SharedValue<boolean>;
  readonly anchorMessageId: MessageId | null;
  readonly contentInsetEndAdjustment: SharedValue<number>;
  readonly contentTopInset?: number;
  readonly contentBottomInset?: number;
  readonly contentMaxWidth?: number;
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly hasOlderHistory?: boolean;
  readonly olderHistoryMessageCount?: number;
  readonly olderHistoryLoading?: boolean;
  readonly onLoadOlderHistory?: () => void;
  readonly onEditMessage?:
    | ((input: {
        readonly messageId: MessageId;
        readonly originalText: string;
        readonly editedText: string;
      }) => Promise<boolean>)
    | undefined;
  readonly onReplyToMessage?: ((text: string) => void) | undefined;
  /** Whether authoritative thread data is ready to settle initial layout. */
  readonly canSettleInitialLoad?: boolean;
  /** Fires once per mount after initial list layout/measurement settles. */
  readonly onInitialSettle?: ((settledThreadKey: string) => void) | undefined;
  readonly localSearchOpen?: boolean;
  readonly localSearchTopInset?: number;
  readonly onCloseLocalSearch?: () => void;
}

export const ThreadFeed = memo(function ThreadFeed(props: ThreadFeedProps) {
  const { appearance } = useAppearancePreferences();
  const insets = useSafeAreaInsets();
  const topContentInset = props.contentTopInset ?? insets.top + 44;
  const bottomContentInset = props.contentBottomInset ?? 18;
  const usesNativeAutomaticInsets =
    props.usesAutomaticContentInsets === true && Platform.OS === "ios";
  // With automatic insets the header inset lives in UIKit's adjustedContentInset,
  // which LegendList's JS anchoring math cannot see — it measures the anchored
  // end space from the scroll view's frame top. Fold the header height back into
  // the anchor offset or a just-sent message anchors underneath the header and
  // the oversized end space keeps maintainScrollAtEnd snapping away from earlier
  // messages. Read the context directly (useHeaderHeight throws outside a
  // header-providing screen) and fall back to the standard iOS bar height.
  const navigationHeaderHeight = useContext(HeaderHeightContext);
  const anchorTopInset = usesNativeAutomaticInsets
    ? navigationHeaderHeight || insets.top + 44
    : topContentInset;

  const iconSubtleColor = useThemeColor("--color-icon-subtle");
  const userBubbleColor = useThemeColor("--color-user-bubble");

  const {
    navigation,
    executable,
    clearExecutable,
    hasFileError,
    fileErrorMessage,
    dismissFileErrorBanner,
    openChatTarget,
    onMarkdownLinkPress,
    onDeleteMessage,
  } = useThreadFeedLinkActions({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: props.workspaceRoot,
  });

  const markdownStyles = useMarkdownStyles(onMarkdownLinkPress);
  const reviewCommentColors = useReviewCommentColors();

  const {
    copiedRowId,
    expandedWorkRows,
    disclosureToggleSettling,
    openGallery,
    setOpenGallery,
    unavailableImages,
    markImageUnavailable,
    repliesByTarget,
    editsByOriginalId,
    originalVersionForEditId,
    onToggleOriginalVersion,
    openRepliesFor,
    setOpenRepliesFor,
    editingMessage,
    setEditingMessage,
    highlightedMessageId,
    presentedFeed,
    presentedFeedRef,
    terminalAssistantMessageIds,
    unsettledTurnId,
    maintainVisibleContentPosition,
    onCopyWorkRow,
    onToggleWorkGroup,
    onToggleWorkRow,
    onEnsureWorkRowExpanded,
    onExpandFoldedForSearch,
    onToggleTurnFold,
    imageGallery,
    onScrollToMessage,
  } = useThreadFeedInteractions({
    threadId: props.threadId,
    feed: props.feed,
    latestTurn: props.latestTurn,
    activeWorkStartedAt: props.activeWorkStartedAt,
    backgroundWork: props.backgroundWork,
    listRef: props.listRef,
  });

  const [activeSearchRowId, setActiveSearchRowId] = useState<string | null>(null);

  const feedThreadKey = scopedThreadKey(props.environmentId, props.threadId);
  const listMountKey = `${feedThreadKey}:${props.feed.length === 0 ? "empty" : "filled"}`;
  const feedAvailable = props.contentPresentation.kind !== "unavailable";
  const canSettleInitialLoad =
    props.contentPresentation.kind === "ready" && (props.canSettleInitialLoad ?? true);

  const {
    viewportWidth,
    viewportHeight,
    handleViewportLayout,
    handleScroll,
    feedItemLayoutTransition,
    handleInitialListLoad,
    handleInitialListItemSizeChanged,
  } = useThreadFeedSettleAndScroll({
    threadId: props.threadId,
    feedThreadKey,
    listMountKey,
    layoutVariant: props.layoutVariant,
    feedAvailable,
    canSettleInitialLoad,
    isWorking: props.activeWorkStartedAt !== null || props.backgroundWork !== null,
    presentedFeedLength: presentedFeed.length,
    presentedFeedRef,
    anchorTopInset,
    listRef: props.listRef,
    contentInsetEndAdjustment: props.contentInsetEndAdjustment,
    hasOlderHistory: props.hasOlderHistory,
    olderHistoryLoading: props.olderHistoryLoading,
    onLoadOlderHistory: props.onLoadOlderHistory,
    onHeaderMaterialVisibilityChange: props.onHeaderMaterialVisibilityChange,
    onInitialSettle: props.onInitialSettle,
  });

  const horizontalPadding = props.layoutVariant === "split" ? 20 : 16;
  const contentHorizontalPadding = deriveCenteredContentHorizontalPadding({
    viewportWidth,
    maxContentWidth: props.contentMaxWidth ?? null,
    minimumPadding: horizontalPadding,
  });
  const contentWidth = Math.max(0, viewportWidth - contentHorizontalPadding * 2);
  const userBubbleMaxWidth = contentWidth * 0.85;
  const reviewCommentBubbleWidth = Math.min(Math.max(280, contentWidth * 0.85), contentWidth);

  // LegendList does not invalidate visible rows when only the renderItem closure changes.
  // Keep row-local interaction props in extraData so disclosures and copy feedback repaint.
  const listAppearanceData = useMemo(
    () => ({
      navigation,
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      highlightedMessageId,
      activeSearchRowId,
      copiedRowId,
      expandedWorkRows,
      iconSubtleColor,
      markdownStyles,
      reviewCommentColors,
      unavailableImages,
      userBubbleColor,
      viewportWidth,
    }),
    [
      navigation,
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      highlightedMessageId,
      activeSearchRowId,
      copiedRowId,
      expandedWorkRows,
      iconSubtleColor,
      markdownStyles,
      reviewCommentColors,
      unavailableImages,
      userBubbleColor,
      viewportWidth,
    ],
  );

  const anchoredEndSpace = useMemo(
    () =>
      resolveChatListAnchoredEndSpace(
        presentedFeed,
        props.anchorMessageId,
        (entry) => (entry.type === "message" ? entry.id : null),
        { anchorOffset: anchorTopInset + CHAT_LIST_ANCHOR_OFFSET },
      ),
    [presentedFeed, props.anchorMessageId, anchorTopInset],
  );

  // Rows whose height is known before they ever render. Without this, every
  // row above the viewport is assumed to be estimatedItemSize tall, and
  // scrolling up through unmeasured content corrects each row's height as it
  // mounts — the feed visibly jumps. Fixed sizes make the small chrome rows
  // exact; message rows stay undefined and use LegendList's per-type running
  // average once one of their type has been measured. Text-driven heights
  // follow the configurable base font size via scaledTypographyLineHeight.
  const workingRowHeight =
    WORKING_ROW_VERTICAL_EXTRAS +
    scaledTypographyLineHeight(MOBILE_TYPOGRAPHY.label, appearance.baseFontSize);
  const getFixedItemSize = useCallback(
    (entry: ThreadFeedEntry) => {
      switch (entry.type) {
        case "turn-fold":
          return TURN_FOLD_HEIGHT;
        case "work-toggle":
          return (
            WORK_GROUP_TOGGLE_HEIGHT +
            (!entry.expanded && entry.images.some((image) => !unavailableImages.has(image.id))
              ? WORK_LOG_IMAGE_ROW_HEIGHT
              : 0)
          );
        case "working":
          return entry.label ? undefined : workingRowHeight;
        case "activity-group":
          // Expanded rows append a variable detail block — fall back to
          // measurement for those groups.
          return entry.activities.some((activity) => expandedWorkRows[activity.id])
            ? undefined
            : collapsedWorkLogHeight(entry.activities, appearance.baseFontSize, unavailableImages);
        default:
          return undefined;
      }
    },
    [expandedWorkRows, workingRowHeight, appearance.baseFontSize, unavailableImages],
  );

  const renderItem = useCallback(
    (info: { item: ThreadFeedEntry; index: number }) =>
      renderFeedEntry(info, {
        environmentId: props.environmentId,
        threadId: props.threadId,
        copiedRowId,
        expandedWorkRows,
        terminalAssistantMessageIds,
        unsettledTurnId,
        onCopyWorkRow,
        onToggleWorkGroup,
        onToggleWorkRow,
        onToggleTurnFold,
        imageGallery,
        onMarkdownLinkPress,
        onOpenSenderThread: openChatTarget,
        iconSubtleColor,
        userBubbleColor,
        markdownStyles,
        reviewCommentColors,
        reviewCommentBubbleWidth,
        userBubbleMaxWidth,
        skills: props.skills,
        repliesByMessageId: repliesByTarget,
        onOpenReplies: setOpenRepliesFor,
        editsByOriginalId,
        originalVersionForEditId,
        onToggleOriginalVersion,
        highlightedMessageId,
        activeSearchRowId,
        onScrollToMessage,
        ...(props.onEditMessage ? { onStartEditMessage: setEditingMessage } : {}),
        onReplyToMessage: props.onReplyToMessage,
        onDeleteMessage,
      }),
    [
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      onToggleOriginalVersion,
      highlightedMessageId,
      activeSearchRowId,
      onScrollToMessage,
      props.onEditMessage,
      props.onReplyToMessage,
      onDeleteMessage,
      copiedRowId,
      expandedWorkRows,
      terminalAssistantMessageIds,
      unsettledTurnId,
      iconSubtleColor,
      userBubbleColor,
      markdownStyles,
      reviewCommentColors,
      reviewCommentBubbleWidth,
      userBubbleMaxWidth,
      onCopyWorkRow,
      onMarkdownLinkPress,
      openChatTarget,
      imageGallery,
      onToggleTurnFold,
      onToggleWorkGroup,
      onToggleWorkRow,
      setEditingMessage,
      setOpenRepliesFor,
      props.environmentId,
      props.threadId,
      props.skills,
    ],
  );

  if (props.contentPresentation.kind === "unavailable") {
    return (
      <ThreadFeedPlaceholder
        title={props.contentPresentation.title}
        detail={props.contentPresentation.detail}
        topInset={topContentInset}
        bottomInset={bottomContentInset}
        horizontalPadding={horizontalPadding}
      />
    );
  }

  return (
    <>
      <View className="flex-1" onLayout={handleViewportLayout}>
        {hasFileError ? (
          <ThreadFeedFileErrorBanner
            horizontalPadding={horizontalPadding}
            message={fileErrorMessage}
            onDismiss={dismissFileErrorBanner}
            topInset={topContentInset}
          />
        ) : null}
        {props.localSearchOpen && props.onCloseLocalSearch ? (
          <ThreadLocalSearchBar
            presentedFeed={presentedFeed}
            listRef={props.listRef}
            topInset={props.localSearchTopInset ?? 0}
            hasOlderHistory={props.hasOlderHistory === true}
            olderHistoryLoading={props.olderHistoryLoading === true}
            {...(props.onLoadOlderHistory ? { onLoadOlderHistory: props.onLoadOlderHistory } : {})}
            onEnsureRowExpanded={onEnsureWorkRowExpanded}
            onExpandFoldedForSearch={onExpandFoldedForSearch}
            onActiveRowIdChange={setActiveSearchRowId}
            onClose={props.onCloseLocalSearch}
          />
        ) : null}
        <View className="flex-1">
          <KeyboardAwareLegendList
            ref={props.listRef}
            // The empty↔filled key remounts the list when messages first
            // arrive. LegendList's maintainScrollAtEnd calls scrollToEnd(),
            // which is blind to UIKit's adjustedContentInset — inserting into
            // an already-attached list under a transparent header can pin
            // short content at offset 0 (one header-height too high). A fresh
            // mount positions during attach, where UIKit applies the inset.
            key={listMountKey}
            style={{ flex: 1 }}
            // RN 0.81+ drops touches inside the contentInset area
            // (facebook/react-native#54123); the anchored end space after a send
            // is pure inset, so without this the blank region can't be scrolled.
            applyWorkaroundForContentInsetHitTestBug
            contentInsetAdjustmentBehavior={usesNativeAutomaticInsets ? "automatic" : "never"}
            automaticallyAdjustsScrollIndicatorInsets={usesNativeAutomaticInsets}
            {...(usesNativeAutomaticInsets
              ? {
                  // Do NOT pass a manual `contentInset` here. Like the Home
                  // ScrollView, we rely purely on `contentInsetAdjustmentBehavior:
                  // "automatic"` so UIKit derives the top inset from the transparent
                  // header. A manual contentInset (which LegendList consumes into its
                  // own layout math) collapses the scroll view's adjustedContentInset
                  // top to 0, leaving the iOS 26/27 scroll-edge effect no region to
                  // render into — which is why the header blur was missing on threads.
                  scrollIndicatorInsets: { top: 0, left: 0, right: 0, bottom: 0 },
                }
              : { scrollIndicatorInsets: { top: topContentInset, bottom: 0 } })}
            {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
            itemLayoutAnimation={feedItemLayoutTransition}
            // Patched LegendList prop (patches/@legendapp__list@3.2.0.patch):
            // lets its scroll math clamp programmatic scrolls to -headerInset
            // instead of 0, so initialScrollAtEnd/maintainScrollAtEnd on short
            // content rest below the transparent header rather than at frame top.
            contentInsetStartAdjustment={usesNativeAutomaticInsets ? anchorTopInset : 0}
            contentInsetEndAdjustment={props.contentInsetEndAdjustment}
            // UIKit's automatic behavior adds the safe-area bottom on top of the
            // raw contentInset the keyboard integration writes. The detail screen
            // under-reports the composer inset by this amount (see
            // ThreadDetailScreen); this tells LegendList's scroll math about the
            // extra so programmatic end scrolls land at the true resting offset.
            contentInsetEndStaticAdjustment={usesNativeAutomaticInsets ? insets.bottom : 0}
            // The keyboard integration's offset math (end pinning, max scroll)
            // must add the same UIKit-added extra, or its keyboard-open end
            // targets land one safe-area short of the true resting offset.
            adjustedInsetCompensation={usesNativeAutomaticInsets ? insets.bottom : 0}
            freeze={props.freeze}
            // Animated: on send, the optimistic message's dataChange fires
            // maintainScrollAtEnd before any render-cycle suppression could
            // engage — an instant snap there teleports the feed to the anchor
            // instead of scrolling to it. Keeping it enabled (animated) during
            // anchor scrolls also lets it correct a scroll that landed on a
            // stale end target once the anchor row finishes measuring.
            maintainScrollAtEnd={
              disclosureToggleSettling
                ? false
                : {
                    animated: true,
                    on: {
                      dataChange: true,
                      itemLayout: true,
                      layout: true,
                    },
                  }
            }
            maintainVisibleContentPosition={maintainVisibleContentPosition}
            maintainScrollAtEndThreshold={0}
            data={presentedFeed}
            extraData={listAppearanceData}
            renderItem={renderItem}
            keyExtractor={(entry) => entry.id}
            getItemType={(entry) =>
              entry.type === "message"
                ? `message:${entry.message.role}`
                : // A folded thought is one line; sharing a type with full
                  // thoughts would skew the size estimate for both.
                  entry.type === "thought" && entry.folded
                  ? "thought:folded"
                  : entry.type
            }
            getFixedItemSize={getFixedItemSize}
            // Measure rows well before they scroll into view so estimate→actual
            // corrections land offscreen instead of under the user's finger.
            drawDistance={500}
            keyboardShouldPersistTaps="always"
            keyboardDismissMode="none"
            keyboardLiftBehavior="whenAtEnd"
            // Seed the list's scroll math with the real viewport before its own
            // onLayout: the empty→filled remount can then tell at mount that
            // short content underflows the viewport and skip programmatic
            // positioning entirely (any offset write during screen attach races
            // UIKit's adjustedContentInset application and lands high or low).
            {...(viewportHeight > 0 && viewportWidth > 0
              ? { estimatedListSize: { height: viewportHeight, width: viewportWidth } }
              : {})}
            // RN's native scrollTo command clamps targets to a floor of
            // -contentInset.top using the RAW inset — under automatic insets the
            // header inset only exists in adjustedContentInset, so scrolls to
            // negative offsets (content top below the transparent header) get
            // clamped to 0. This prop disables that clamp; UIKit still bounces
            // user overscroll back to the adjusted rest position.
            scrollToOverflowEnabled
            estimatedItemSize={180}
            // Chat-style bottom alignment: when a thread is shorter than the
            // viewport, pad above the content so messages rest just above the
            // composer instead of under the header. No effect on threads that
            // overflow the viewport (the padding clamps to zero).
            alignItemsAtEnd
            initialScrollAtEnd
            onLoad={handleInitialListLoad}
            onItemSizeChanged={handleInitialListItemSizeChanged}
            onScroll={handleScroll}
            scrollEventThrottle={16}
            ListHeaderComponent={
              props.hasOlderHistory === true || !usesNativeAutomaticInsets ? (
                <ThreadFeedOlderHistoryHeader
                  hasOlderHistory={props.hasOlderHistory}
                  olderHistoryLoading={props.olderHistoryLoading}
                  olderHistoryMessageCount={props.olderHistoryMessageCount}
                  onLoadOlderHistory={props.onLoadOlderHistory}
                  topContentInset={topContentInset}
                  usesNativeAutomaticInsets={usesNativeAutomaticInsets}
                />
              ) : null
            }
            contentContainerStyle={{
              paddingTop: 12,
              paddingHorizontal: contentHorizontalPadding,
            }}
          />
        </View>
        {props.feed.length === 0 &&
        props.activeWorkStartedAt === null &&
        props.contentPresentation.kind === "ready" ? (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            <ThreadFeedPlaceholder
              title="No conversation yet"
              detail="Ask the agent to inspect the repo, run a command, or continue the active thread."
              topInset={topContentInset}
              bottomInset={bottomContentInset}
              horizontalPadding={horizontalPadding}
            />
          </View>
        ) : null}
      </View>

      <MessageRepliesSheet
        replies={openRepliesFor === null ? null : (repliesByTarget.get(openRepliesFor) ?? null)}
        markdownStyles={markdownStyles}
        skills={props.skills}
        onLinkPress={onMarkdownLinkPress}
        onClose={() => setOpenRepliesFor(null)}
      />
      {executable && (
        <RunExecutableModal
          key={executable.kind === "runnable" ? executable.confirmationId : executable.fileName}
          executable={executable}
          environmentId={props.environmentId}
          onClose={clearExecutable}
        />
      )}
      {props.onEditMessage ? (
        <EditMessageModal
          target={editingMessage}
          onClose={() => setEditingMessage(null)}
          onSubmit={props.onEditMessage}
        />
      ) : null}
      <ThreadImageViewer
        environmentId={props.environmentId}
        threadId={props.threadId}
        gallery={openGallery}
        onClose={() => setOpenGallery(null)}
        onUnavailable={markImageUnavailable}
      />
    </>
  );
});
