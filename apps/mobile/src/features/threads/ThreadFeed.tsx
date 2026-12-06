import { WORK_LOG_IMAGE_ROW_HEIGHT } from "@t3tools/client-runtime/state/work-log-images";
import { useThreadUrlOpener } from "../preview/useThreadUrlOpener";
import * as Haptics from "expo-haptics";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { type LegendListRef } from "@legendapp/list/react-native";
import { resolveChatNavigation } from "@t3tools/client-runtime/state/chat-navigation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isExecutableInspectionUnavailable } from "@t3tools/client-runtime/state/shell";
import { hasExecutableFileName } from "@t3tools/shared/fileView";
import { showConfirmDialog } from "../../components/ConfirmDialogHost";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type {
  EnvironmentId,
  ExecutableInspection,
  MessageId,
  ScopedThreadRef,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { shellEnvironment } from "../../state/shell";
import { RunExecutableModal } from "./RunExecutableModal";
import { CHAT_LIST_ANCHOR_OFFSET, resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import {
  CHAT_LOAD_SETTLE_QUIET_MS,
  CHAT_LOAD_SETTLE_SOFT_CAP_MS,
} from "@t3tools/shared/chatLoadOverlay";
import { buildEditedMessageLinks, editedMessagesSignature } from "@t3tools/shared/messageEdit";
import { parseComposerReferenceHref } from "@t3tools/shared/composerReferences";
import {
  repliesByMessageId,
  repliesSignature,
} from "@t3tools/client-runtime/state/message-replies";
import { HeaderHeightContext } from "@react-navigation/elements";
import { CommonActions, useNavigation } from "@react-navigation/native";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  ActivityIndicator,
  Platform,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  useSharedValue,
  withTiming,
  type LayoutAnimationsValues,
  type SharedValue,
} from "react-native-reanimated";
import { useThemeColor } from "../../lib/useThemeColor";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import type { SelectableMarkdownSkill } from "../../native/SelectableMarkdownText";
import { AppText as Text } from "../../components/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { deriveCenteredContentHorizontalPadding, type LayoutVariant } from "../../lib/layout";
import { scaledTypographyLineHeight } from "../../lib/appearancePreferences";
import { MOBILE_TYPOGRAPHY } from "../../lib/typography";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { resolveMarkdownLinkPresentation } from "@t3tools/mobile-markdown-text/links";
import {
  deriveThreadFeedPresentation,
  type ThreadFeedEntry,
  type ThreadFeedLatestTurn,
} from "../../lib/threadActivity";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import { collapsedWorkLogHeight, WORK_GROUP_TOGGLE_HEIGHT } from "./thread-work-log";
import { ThreadImageViewer } from "./ThreadImageViewer";
import {
  collectThreadFeedImages,
  threadImageGallery,
  type ThreadImageGallery,
  type ThreadImageGalleryOpener,
} from "./threadImageGallery";
import { resolveWorkspaceRelativeFilePath } from "../files/filePath";
import { useThreadFileOpener } from "../files/useThreadFileOpener";
import { ErrorBanner } from "../../components/ErrorBanner";
import { useLatestRef } from "../../hooks/useLatestRef";
import { renderFeedEntry, useReviewCommentColors } from "./feed/threadFeedEntries";
import { useMarkdownStyles } from "./feed/threadFeedMarkdown";
import {
  EditMessageModal,
  MessageRepliesSheet,
  type FeedMessage,
} from "./feed/threadFeedMessageChrome";

// Rows shift when content above them grows (streaming text, work-log folds);
// animating the container position turns those jumps into slides. Applied
// conditionally — see the gated transition in ThreadFeed: while browsing
// history the animation must NOT run, or every estimate→actual size
// correction plays as a visible slide against the instant scroll-offset
// compensation from maintainVisibleContentPosition.
const FEED_ITEM_LAYOUT_DURATION_MS = 180;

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
}

function ThreadFeedPlaceholder(props: {
  readonly bottomInset: number;
  readonly detail: string;
  readonly horizontalPadding: number;
  readonly title: string;
  readonly topInset: number;
}) {
  return (
    <View
      style={{
        flex: 1,
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: props.topInset,
        paddingBottom: props.bottomInset,
        paddingHorizontal: props.horizontalPadding + 24,
      }}
    >
      <View className="max-w-[320px] items-center gap-2">
        <Text className="text-center font-t3-bold text-lg text-foreground">{props.title}</Text>
        <Text className="text-center text-sm leading-normal text-foreground-secondary">
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

export const ThreadFeed = memo(function ThreadFeed(props: ThreadFeedProps) {
  const navigation = useNavigation();
  const copyFeedbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const foldSettleFrameRef = useRef<number | null>(null);
  const foldSettleSecondFrameRef = useRef<number | null>(null);
  const disclosureAnchorKeyRef = useRef<string | null>(null);
  const headerMaterialVisibleRef = useRef(false);
  const previousLatestTurnRef = useRef(props.latestTurn);
  const { width: windowWidth } = useWindowDimensions();
  const { appearance } = useAppearancePreferences();
  const [viewportWidth, setViewportWidth] = useState(() =>
    props.layoutVariant === "split" ? 0 : windowWidth,
  );
  const [viewportHeight, setViewportHeight] = useState(0);
  const [disclosureToggleSettling, setDisclosureToggleSettling] = useState(false);
  const [interactionState, setInteractionState] = useState<{
    readonly copiedRowId: string | null;
    readonly expandedWorkGroups: Record<string, boolean>;
    readonly expandedWorkRows: Record<string, boolean>;
    readonly expandedTurnIds: ReadonlySet<TurnId>;
  }>({
    copiedRowId: null,
    expandedWorkGroups: {},
    expandedWorkRows: {},
    expandedTurnIds: new Set(),
  });
  const { copiedRowId, expandedWorkGroups, expandedWorkRows, expandedTurnIds } = interactionState;
  const [openGallery, setOpenGallery] = useState<ThreadImageGallery | null>(null);
  // Images found to be gone or undecodable: rows hide them and are sized
  // without them, and the gallery leaves them out.
  const [unavailableImages, setUnavailableImages] = useState<ReadonlySet<string>>(() => new Set());
  const markImageUnavailable = useCallback(
    (imageId: string) =>
      setUnavailableImages((previous) =>
        previous.has(imageId) ? previous : new Set(previous).add(imageId),
      ),
    [],
  );
  const horizontalPadding = props.layoutVariant === "split" ? 20 : 16;
  const contentHorizontalPadding = deriveCenteredContentHorizontalPadding({
    viewportWidth,
    maxContentWidth: props.contentMaxWidth ?? null,
    minimumPadding: horizontalPadding,
  });
  const contentWidth = Math.max(0, viewportWidth - contentHorizontalPadding * 2);
  const userBubbleMaxWidth = contentWidth * 0.85;
  const reviewCommentBubbleWidth = Math.min(Math.max(280, contentWidth * 0.85), contentWidth);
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
  const openThreadUrl = useThreadUrlOpener(props.environmentId, props.threadId);
  const {
    openFile: openFileFromHost,
    failure: openFileFailure,
    dismissFailure: dismissOpenFileFailure,
  } = useThreadFileOpener(props.environmentId, props.threadId);
  const inspectExecutable = useAtomCommand(shellEnvironment.inspectExecutable, {
    reportFailure: false,
  });
  const [executable, setExecutable] = useState<Exclude<
    ExecutableInspection,
    { kind: "ordinary" }
  > | null>(null);
  const [fileInspectionFailure, setFileInspectionFailure] = useState<string | null>(null);
  const openChatTarget = useCallback(
    (target: ScopedThreadRef) => {
      const resolved = resolveChatNavigation({
        targetRef: target,
        getThread: readThreadShell,
      });
      navigation.dispatch(
        CommonActions.navigate("Thread", {
          environmentId: String(resolved.owningRef.environmentId),
          threadId: resolved.owningRef.threadId,
          sideChatId: resolved.sideChat ? resolved.sideChat.threadId : undefined,
        }),
      );
    },
    [navigation],
  );
  const onMarkdownLinkPress = useCallback(
    (href: string) => {
      const reference = parseComposerReferenceHref(href);
      if (reference) {
        if (reference.kind === "chat") {
          void Haptics.selectionAsync();
          openChatTarget({
            environmentId: (reference.environmentId ?? props.environmentId) as EnvironmentId,
            threadId: reference.id as ThreadId,
          });
        } else if (
          reference.threadId &&
          (reference.kind === "artifact" || reference.kind === "tab")
        ) {
          const environmentId = reference.environmentId ?? props.environmentId;
          void Haptics.selectionAsync();
          if (reference.kind === "artifact") {
            navigation.navigate("ThreadArtifact", {
              environmentId,
              threadId: reference.threadId,
              artifactId: reference.id,
            });
          } else {
            navigation.navigate("ThreadBrowser", {
              environmentId,
              threadId: reference.threadId,
              tabId: reference.id,
            });
          }
        }
        return;
      }

      const presentation = resolveMarkdownLinkPresentation(href);
      if (presentation.kind === "file") {
        const relativePath = resolveWorkspaceRelativeFilePath(
          props.workspaceRoot,
          presentation.path,
        );
        void Haptics.selectionAsync();
        const hostPath =
          relativePath && props.workspaceRoot
            ? `${props.workspaceRoot.replace(/[\\/]+$/u, "")}/${relativePath}`
            : presentation.path;
        void (async () => {
          setFileInspectionFailure(null);
          const result = await inspectExecutable({
            environmentId: props.environmentId,
            input: { path: hostPath },
          });
          if (result._tag === "Failure") {
            if (isAtomCommandInterrupted(result)) return;
            const olderHost = isExecutableInspectionUnavailable(squashAtomCommandFailure(result));
            if (!olderHost || hasExecutableFileName(hostPath)) {
              setFileInspectionFailure(
                olderHost
                  ? "Update the host to open this executable."
                  : "Unable to check file type on the host.",
              );
              return;
            }
          }
          if (result._tag === "Success" && result.value.kind !== "ordinary") {
            setExecutable(result.value);
          } else if (relativePath) {
            navigation.navigate("ThreadFile", {
              environmentId: String(props.environmentId),
              threadId: String(props.threadId),
              path: relativePath.split("/").filter((segment) => segment.length > 0),
              ...(presentation.line ? { line: String(presentation.line) } : {}),
            });
          } else {
            openFileFromHost(presentation.path);
          }
        })();
        return;
      }

      if (presentation.href) {
        openThreadUrl(presentation.href);
      }
    },
    [
      props.environmentId,
      props.threadId,
      props.workspaceRoot,
      navigation,
      inspectExecutable,
      openChatTarget,
      openFileFromHost,
      openThreadUrl,
    ],
  );
  const markdownStyles = useMarkdownStyles(onMarkdownLinkPress);
  const reviewCommentColors = useReviewCommentColors();
  // Rebuilt only when a reply arrives: replies are posted whole and never
  // stream, so streamed text elsewhere keeps the same map and the rows still.
  const feedMessages = props.feed.flatMap((entry) =>
    entry.type === "message" ? [entry.message] : [],
  );
  const replySignature = repliesSignature(feedMessages);
  const [repliesCache, setRepliesCache] = useState<{
    readonly signature: string;
    readonly byTarget: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  }>(() => ({
    signature: replySignature,
    byTarget: repliesByMessageId(feedMessages),
  }));
  let repliesByTarget = repliesCache.byTarget;
  if (repliesCache.signature !== replySignature) {
    const next = { signature: replySignature, byTarget: repliesByMessageId(feedMessages) };
    setRepliesCache(next);
    repliesByTarget = next.byTarget;
  }
  const editsSig = editedMessagesSignature(feedMessages);
  const [editsCache, setEditsCache] = useState<{
    readonly signature: string;
    readonly byOriginal: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  }>(() => ({
    signature: editsSig,
    byOriginal: buildEditedMessageLinks(feedMessages).editsByOriginalId,
  }));
  let editsByOriginalId = editsCache.byOriginal;
  if (editsCache.signature !== editsSig) {
    const next = {
      signature: editsSig,
      byOriginal: buildEditedMessageLinks(feedMessages).editsByOriginalId,
    };
    setEditsCache(next);
    editsByOriginalId = next.byOriginal;
  }
  const [originalVersionForEditId, setOriginalVersionForEditId] = useState<MessageId | null>(null);
  const onToggleOriginalVersion = useCallback((editId: MessageId) => {
    setOriginalVersionForEditId((current) => (current === editId ? null : editId));
  }, []);
  const [openRepliesFor, setOpenRepliesFor] = useState<string | null>(null);
  const [editingMessage, setEditingMessage] = useState<{
    readonly messageId: MessageId;
    readonly originalText: string;
  } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<MessageId | null>(null);
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current !== null) {
        clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);
  // LegendList does not invalidate visible rows when only the renderItem closure changes.
  // Keep row-local interaction props in extraData so disclosures and copy feedback repaint.
  const listAppearanceData = useMemo(
    () => ({
      navigation,
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      highlightedMessageId,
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
      repliesByTarget,
      editsByOriginalId,
      originalVersionForEditId,
      highlightedMessageId,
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
  const reportHeaderMaterialVisibility = useCallback(
    (visible: boolean) => {
      if (headerMaterialVisibleRef.current === visible) {
        return;
      }
      headerMaterialVisibleRef.current = visible;
      props.onHeaderMaterialVisibilityChange?.(visible);
    },
    [props.onHeaderMaterialVisibilityChange],
  );
  const followingListEnd = useSharedValue(true);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // anchorTopInset, not topContentInset: under automatic insets the list
      // rests at contentOffset.y = -headerHeight (the inset lives only in
      // UIKit's adjustedContentInset, so topContentInset is 0 here). Add the
      // header height back or the material toggles a full header too late.
      reportHeaderMaterialVisibility(event.nativeEvent.contentOffset.y + anchorTopInset > 6);
      const { contentOffset } = event.nativeEvent;
      if (
        props.hasOlderHistory === true &&
        props.olderHistoryLoading !== true &&
        contentOffset.y + anchorTopInset <= 600
      ) {
        props.onLoadOlderHistory?.();
      }
    },
    [
      reportHeaderMaterialVisibility,
      anchorTopInset,
      props.hasOlderHistory,
      props.olderHistoryLoading,
      props.onLoadOlderHistory,
    ],
  );

  // Animate live output at the end. When reading history, the row position
  // and its compensating scroll offset must change in the same frame.
  const feedItemLayoutTransition = useMemo(() => {
    return (values: LayoutAnimationsValues) => {
      "worklet";
      const duration = followingListEnd.value ? FEED_ITEM_LAYOUT_DURATION_MS : 0;
      return {
        initialValues: {
          originX: values.currentOriginX,
          originY: values.currentOriginY,
          width: values.currentWidth,
          height: values.currentHeight,
        },
        animations: {
          originX: withTiming(values.targetOriginX, { duration }),
          originY: withTiming(values.targetOriginY, { duration }),
          width: withTiming(values.targetWidth, { duration }),
          height: withTiming(values.targetHeight, { duration }),
        },
      };
    };
  }, [followingListEnd]);
  const handleViewportLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setViewportWidth((current) => (Math.abs(current - nextWidth) > 1 ? nextWidth : current));
    setViewportHeight((current) => (Math.abs(current - nextHeight) > 1 ? nextHeight : current));
  }, []);

  useEffect(() => {
    reportHeaderMaterialVisibility(false);
  }, [props.threadId, reportHeaderMaterialVisibility]);

  const feedThreadKey = scopedThreadKey(props.environmentId, props.threadId);
  const feedThreadKeyRef = useRef(feedThreadKey);
  const lastResetFeedThreadKeyRef = useRef(feedThreadKey);
  useLayoutEffect(() => {
    feedThreadKeyRef.current = feedThreadKey;
  });
  const onInitialSettleRef = useLatestRef(props.onInitialSettle);
  const canSettleInitialLoad =
    props.contentPresentation.kind === "ready" && (props.canSettleInitialLoad ?? true);
  const contentReadyRef = useLatestRef(canSettleInitialLoad);
  const isWorkingRef = useLatestRef(
    props.activeWorkStartedAt !== null || props.backgroundWork !== null,
  );
  const initialSettledRef = useRef(false);
  const initialListLoadedRef = useRef(false);
  const initialSettleTimersRef = useRef<{
    quiet: ReturnType<typeof setTimeout> | null;
    softCap: ReturnType<typeof setTimeout> | null;
    emptyFrame: number | null;
  }>({ quiet: null, softCap: null, emptyFrame: null });

  const clearInitialSettleTimers = useCallback(() => {
    const timers = initialSettleTimersRef.current;
    if (timers.quiet !== null) {
      clearTimeout(timers.quiet);
      timers.quiet = null;
    }
    if (timers.softCap !== null) {
      clearTimeout(timers.softCap);
      timers.softCap = null;
    }
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
  }, []);

  const finishInitialSettle = useCallback(() => {
    if (initialSettledRef.current || !contentReadyRef.current) return;
    initialSettledRef.current = true;
    clearInitialSettleTimers();
    onInitialSettleRef.current?.(feedThreadKeyRef.current);
  }, [clearInitialSettleTimers]);

  const recordInitialSettleActivity = useCallback(() => {
    if (initialSettledRef.current || !contentReadyRef.current) return;
    const timers = initialSettleTimersRef.current;
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
    if (timers.quiet !== null) {
      clearTimeout(timers.quiet);
    }
    timers.quiet = setTimeout(finishInitialSettle, CHAT_LOAD_SETTLE_QUIET_MS);
    if (isWorkingRef.current && timers.softCap === null) {
      timers.softCap = setTimeout(finishInitialSettle, CHAT_LOAD_SETTLE_SOFT_CAP_MS);
    }
  }, [finishInitialSettle]);

  const handleInitialListLoad = useCallback(() => {
    initialListLoadedRef.current = true;
    recordInitialSettleActivity();
  }, [recordInitialSettleActivity]);

  const handleInitialListItemSizeChanged = useCallback(() => {
    initialListLoadedRef.current = true;
    recordInitialSettleActivity();
  }, [recordInitialSettleActivity]);

  useEffect(() => {
    if (lastResetFeedThreadKeyRef.current !== feedThreadKey) {
      lastResetFeedThreadKeyRef.current = feedThreadKey;
      initialSettledRef.current = false;
      initialListLoadedRef.current = false;
      clearInitialSettleTimers();
    }
    return () => {
      clearInitialSettleTimers();
    };
  }, [clearInitialSettleTimers, feedThreadKey]);

  const expandedWorkGroupIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [groupId, expanded] of Object.entries(expandedWorkGroups)) {
      if (expanded) {
        ids.add(groupId);
      }
    }
    return ids;
  }, [expandedWorkGroups]);
  const presentedFeed = useMemo(
    () =>
      deriveThreadFeedPresentation(
        props.feed,
        props.latestTurn,
        expandedTurnIds,
        expandedWorkGroupIds,
        props.activeWorkStartedAt,
        props.backgroundWork,
      ),
    [
      expandedTurnIds,
      expandedWorkGroupIds,
      props.activeWorkStartedAt,
      props.backgroundWork,
      props.feed,
      props.latestTurn,
    ],
  );

  const presentedFeedRef = useLatestRef(presentedFeed);

  // The empty↔filled key below remounts the list, which resets its imperative
  // content-inset override — and useKeyboardChatComposerInset (mounted above
  // the remount boundary) deduplicates by height, so it never re-reports the
  // composer inset to the fresh instance. Without this, the remounted list's
  // initial scroll-to-end computes with a zero end inset and rests one
  // composer-height short of the end. Layout effect: it must land before the
  // list's first positioning tick or the one-shot initial scroll misses it.
  const listMountKey = `${feedThreadKey}:${props.feed.length === 0 ? "empty" : "filled"}`;
  const feedAvailable = props.contentPresentation.kind !== "unavailable";
  useEffect(() => {
    const list = feedAvailable ? props.listRef.current : null;
    if (!list) return;
    const state = list.getState();
    followingListEnd.value = state.isAtEnd;
    return state.listen("isAtEnd", (atEnd) => {
      followingListEnd.value = atEnd;
    });
  }, [feedAvailable, followingListEnd, listMountKey, props.listRef]);
  useEffect(() => {
    if (!canSettleInitialLoad) {
      clearInitialSettleTimers();
      return;
    }
    if (initialSettledRef.current) {
      return;
    }
    if (presentedFeed.length === 0) {
      const timers = initialSettleTimersRef.current;
      if (timers.emptyFrame !== null) {
        cancelAnimationFrame(timers.emptyFrame);
      }
      timers.emptyFrame = requestAnimationFrame(() => {
        timers.emptyFrame = null;
        if (contentReadyRef.current && presentedFeedRef.current.length === 0) {
          finishInitialSettle();
        }
      });
      return;
    }
    if (initialListLoadedRef.current || viewportHeight > 0) {
      recordInitialSettleActivity();
    }
  }, [
    canSettleInitialLoad,
    clearInitialSettleTimers,
    feedThreadKey,
    finishInitialSettle,
    presentedFeed.length,
    recordInitialSettleActivity,
    viewportHeight,
  ]);
  useLayoutEffect(() => {
    const bottom = props.contentInsetEndAdjustment.value;
    if (bottom > 0) {
      props.listRef.current?.reportContentInset({ bottom });
    }
  }, [listMountKey, props.contentInsetEndAdjustment, props.listRef]);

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
  const terminalAssistantMessageIds = useMemo(() => {
    const terminalIdsByTurn = new Map<TurnId, string>();
    for (const entry of props.feed) {
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.turnId) {
        terminalIdsByTurn.set(entry.message.turnId, entry.message.id);
      }
    }
    return new Set(terminalIdsByTurn.values());
  }, [props.feed]);
  const unsettledTurnId =
    props.latestTurn &&
    (props.latestTurn.completedAt === null || props.latestTurn.state === "running")
      ? props.latestTurn.turnId
      : null;

  // Pressing Stop leaves that turn expanded; a turn the person's own message
  // cut short is kept open by `deriveThreadFeedPresentation` instead.
  useEffect(() => {
    const previous = previousLatestTurnRef.current;
    previousLatestTurnRef.current = props.latestTurn;
    if (
      previous?.state === "running" &&
      props.latestTurn?.turnId === previous.turnId &&
      props.latestTurn.state === "interrupted"
    ) {
      const turnId = props.latestTurn.turnId;
      setInteractionState((current) => ({
        ...current,
        expandedTurnIds: new Set(current.expandedTurnIds).add(turnId),
      }));
    }
  }, [props.latestTurn]);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimeoutRef.current) {
        clearTimeout(copyFeedbackTimeoutRef.current);
      }
      if (foldSettleFrameRef.current !== null) {
        cancelAnimationFrame(foldSettleFrameRef.current);
      }
      if (foldSettleSecondFrameRef.current !== null) {
        cancelAnimationFrame(foldSettleSecondFrameRef.current);
      }
    };
  }, []);

  const suspendEndScrollMaintenanceForDisclosure = useCallback((anchorKey: string | null) => {
    disclosureAnchorKeyRef.current = anchorKey;
    setDisclosureToggleSettling(true);
    if (foldSettleFrameRef.current !== null) {
      cancelAnimationFrame(foldSettleFrameRef.current);
    }
    if (foldSettleSecondFrameRef.current !== null) {
      cancelAnimationFrame(foldSettleSecondFrameRef.current);
    }
    foldSettleFrameRef.current = requestAnimationFrame(() => {
      foldSettleSecondFrameRef.current = requestAnimationFrame(() => {
        disclosureAnchorKeyRef.current = null;
        setDisclosureToggleSettling(false);
        foldSettleFrameRef.current = null;
        foldSettleSecondFrameRef.current = null;
      });
    });
  }, []);

  const shouldRestoreVisibleContentPosition = useCallback((entry: ThreadFeedEntry) => {
    const disclosureAnchorKey = disclosureAnchorKeyRef.current;
    return disclosureAnchorKey === null || entry.id === disclosureAnchorKey;
  }, []);

  const maintainVisibleContentPosition = useMemo(
    () => ({
      data: true,
      size: true,
      preferRestorePosition: (entry: ThreadFeedEntry) => entry.type === "message",
      shouldRestorePosition: shouldRestoreVisibleContentPosition,
    }),
    [shouldRestoreVisibleContentPosition],
  );

  const onCopyWorkRow = useCallback((rowId: string, value: string) => {
    copyTextWithHaptic(value, {
      target: "thread-work-row",
      feedback: "selection",
    });
    setInteractionState((current) => ({ ...current, copiedRowId: rowId }));
    if (copyFeedbackTimeoutRef.current) {
      clearTimeout(copyFeedbackTimeoutRef.current);
    }
    copyFeedbackTimeoutRef.current = setTimeout(() => {
      setInteractionState((current) =>
        current.copiedRowId === rowId ? { ...current, copiedRowId: null } : current,
      );
      copyFeedbackTimeoutRef.current = null;
    }, 1200);
  }, []);

  const onToggleWorkGroup = useCallback(
    (groupId: string) => {
      suspendEndScrollMaintenanceForDisclosure(`work-toggle:${groupId}`);
      setInteractionState((current) => ({
        ...current,
        expandedWorkGroups: {
          ...current.expandedWorkGroups,
          [groupId]: !(current.expandedWorkGroups[groupId] ?? false),
        },
      }));
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onToggleWorkRow = useCallback(
    (rowId: string) => {
      suspendEndScrollMaintenanceForDisclosure(rowId);
      setInteractionState((current) => ({
        ...current,
        expandedWorkRows: {
          ...current.expandedWorkRows,
          [rowId]: !(current.expandedWorkRows[rowId] ?? false),
        },
      }));
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onToggleTurnFold = useCallback(
    (turnIds: readonly TurnId[]) => {
      // The row is keyed by its first turn.
      suspendEndScrollMaintenanceForDisclosure(`turn-fold:${turnIds[0]}`);
      setInteractionState((current) => {
        const next = new Set(current.expandedTurnIds);
        const allOpen = turnIds.every((turnId) => next.has(turnId));
        for (const turnId of turnIds) {
          if (allOpen) next.delete(turnId);
          else next.add(turnId);
        }
        return { ...current, expandedTurnIds: next };
      });
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  // Read when an image is opened rather than on every streamed row, so the
  // gallery costs nothing until someone taps an image.
  const feedRef = useRef(props.feed);
  useLayoutEffect(() => {
    feedRef.current = props.feed;
  }, [props.feed]);
  const imageGallery = useMemo<ThreadImageGalleryOpener>(
    () => ({
      galleryFor: (pressed) =>
        threadImageGallery(
          collectThreadFeedImages(feedRef.current, props.threadId),
          pressed,
          unavailableImages,
        ),
      open: setOpenGallery,
      unavailable: unavailableImages,
      markUnavailable: markImageUnavailable,
    }),
    [markImageUnavailable, props.threadId, unavailableImages],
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
          return workingRowHeight;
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

  const eraseMessage = useAtomCommand(threadEnvironment.eraseMessage, { reportFailure: false });
  const onDeleteMessage = useCallback(
    (messageId: MessageId) => {
      showConfirmDialog({
        title: "Delete this message for good?",
        message:
          "Stops the chat if it is working, removes the message from Solla's history, and blanks it out of the Claude and Codex transcripts on this computer. Your next message restarts the session and invalidates the provider's prompt cache from that point onward. Solla can't recall or clear anything already sent to or cached on the provider's servers — if it held a password, change that password.",
        confirmText: "Delete",
        destructive: true,
        onConfirm: () => {
          void eraseMessage({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, messageId },
          }).then((result) => {
            if (result._tag === "Success") return;
            const cause = squashAtomCommandFailure(result);
            showConfirmDialog({
              title: "Couldn't delete the message",
              message: cause instanceof Error ? cause.message : "Try again.",
              confirmText: "OK",
              onConfirm: () => undefined,
            });
          });
        },
      });
    },
    [eraseMessage, props.environmentId, props.threadId],
  );

  const onScrollToMessage = useCallback(
    (targetMessageId: MessageId) => {
      const index = presentedFeedRef.current.findIndex(
        (entry) => entry.type === "message" && entry.message.id === targetMessageId,
      );
      if (index < 0) return;
      void Haptics.selectionAsync();
      props.listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.35 });
      setHighlightedMessageId(targetMessageId);
      if (highlightTimeoutRef.current !== null) {
        clearTimeout(highlightTimeoutRef.current);
      }
      highlightTimeoutRef.current = setTimeout(() => {
        setHighlightedMessageId((current) => (current === targetMessageId ? null : current));
        highlightTimeoutRef.current = null;
      }, 1_600);
    },
    [props.listRef],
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
      imageGallery,
      onToggleTurnFold,
      onToggleWorkGroup,
      onToggleWorkRow,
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
        {openFileFailure !== null || fileInspectionFailure !== null ? (
          <Pressable
            accessibilityRole="alert"
            accessibilityLabel="Dismiss file error notice"
            onPress={() => {
              setFileInspectionFailure(null);
              dismissOpenFileFailure();
            }}
            style={{
              position: "absolute",
              top: topContentInset + 8,
              left: horizontalPadding,
              right: horizontalPadding,
              zIndex: 10,
            }}
          >
            <ErrorBanner message={fileInspectionFailure ?? openFileFailure ?? ""} />
          </Pressable>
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
              props.hasOlderHistory === true ? (
                <View
                  className="items-center pb-3"
                  style={{ paddingTop: usesNativeAutomaticInsets ? 12 : topContentInset + 12 }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Load earlier conversation history"
                    className="min-h-11 flex-row items-center gap-2 rounded-full border border-border bg-surface px-4 py-2"
                    disabled={props.olderHistoryLoading}
                    onPress={props.onLoadOlderHistory}
                  >
                    {props.olderHistoryLoading ? <ActivityIndicator size="small" /> : null}
                    <Text className="text-sm text-foreground-secondary">
                      {props.olderHistoryLoading
                        ? "Loading earlier history…"
                        : (props.olderHistoryMessageCount ?? 0) > 0
                          ? `Load ${(props.olderHistoryMessageCount ?? 0).toLocaleString()} earlier messages`
                          : "Load earlier history"}
                    </Text>
                  </Pressable>
                </View>
              ) : usesNativeAutomaticInsets ? null : (
                <View style={{ height: topContentInset }} />
              )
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
          onClose={() => setExecutable(null)}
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
