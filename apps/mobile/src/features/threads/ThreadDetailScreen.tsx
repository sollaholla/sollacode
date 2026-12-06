import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  formatPreviewHandBackActionLabel,
  formatPreviewTabLabel,
} from "@t3tools/client-runtime/preview/tab-control";
import {
  isThreadNotificationHighlightActive,
  notificationDisplayText,
} from "@t3tools/client-runtime/state/thread-notifications";
import {
  mobileInboxNotificationsAtom,
  mobileNotificationHighlightAtom,
} from "../../state/threadNotifications";
import { canResumeFailedThreadSession } from "@t3tools/client-runtime/state/thread-activity";
import { type EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { useKeyboardChatComposerInset, useKeyboardScrollToEnd } from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import type {
  ApprovalRequestId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationProposedPlan,
  OrchestrationThreadShell,
  PreviewSessionSnapshot,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  RuntimeMode,
  ServerConfig as T3ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { VmAgentNotificationId } from "@t3tools/contracts";
import {
  CHAT_LOAD_EXPIRATION_MS,
  CHAT_LOAD_FADE_IN_MS,
  CHAT_LOAD_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_DELAY_MS,
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_LABEL,
  initialChatLoadPhase,
  transitionChatLoadPhase,
  type ChatLoadTransitionPhase,
} from "@t3tools/shared/chatLoadOverlay";
import { responseApprovalTitle } from "@t3tools/shared/responseApprovalPrompt";
import {
  advanceAutoShipCelebrationTracker,
  createAutoShipCelebrationTracker,
  type ShipItActivityLike,
  type ShipItCtaItem,
} from "@t3tools/shared/shipIt";
import { IconRocket } from "@tabler/icons-react-native";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import * as Haptics from "expo-haptics";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  Alert,
  Dimensions,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
} from "react-native";
import { KeyboardController, KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, {
  cancelAnimation,
  Easing,
  FadeInDown,
  FadeOut,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { NotificationPreview } from "../../components/NotificationPreview";

import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import type { StatusTone } from "../../components/StatusPill";
import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import { CHAT_CONTENT_MAX_WIDTH, type LayoutVariant } from "../../lib/layout";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import type {
  PendingApproval,
  PendingUserInput,
  PendingUserInputDraftAnswer,
  ThreadFeedEntry,
} from "../../lib/threadActivity";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { ClosedPlanNotice, PendingPlanCard } from "./PendingPlanCard";
import { PendingUserInputCard } from "./PendingUserInputCard";
import {
  COMPOSER_COLLAPSED_CHROME,
  COMPOSER_EXPANDED_CHROME,
  ThreadComposer,
} from "./ThreadComposer";
import { ThreadFeed } from "./ThreadFeed";
import {
  SwitchUsageLockedThreadsModal,
  type MobileUsageLockedThreadChoice,
} from "./SwitchUsageLockedThreadsModal";
import { ThreadPausedCard } from "./ThreadPausedCard";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import { retainMobileBackgroundScope } from "../../connection/background-activity-scopes";
import { recordMobileBackgroundInteraction } from "../../connection/background-activity";
import { ComposerAgentCall } from "../agentCalls/ComposerAgentCall";

export interface ThreadDetailScreenProps {
  readonly selectedThread: OrchestrationThreadShell;
  readonly contentPresentation: ThreadContentPresentation;
  readonly screenTone: StatusTone;
  readonly connectionError: string | null;
  readonly environmentLabel: string | null;
  readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly hasOlderHistory: boolean;
  readonly olderHistoryMessageCount: number;
  readonly olderHistoryLoading: boolean;
  readonly onLoadOlderHistory: () => void;
  readonly activeWorkStartedAt: string | null;
  /** Tasks still running after the turn settled; null while the turn itself runs. */
  readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
  readonly activePendingApproval: PendingApproval | null;
  readonly respondingApprovalId: ApprovalRequestId | null;
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingUserInputDrafts: Record<string, PendingUserInputDraftAnswer>;
  readonly activePendingUserInputAnswers: Record<string, string> | null;
  readonly respondingUserInputId: ApprovalRequestId | null;
  readonly draftMessage: string;
  readonly draftAttachments: ReadonlyArray<DraftComposerImageAttachment>;
  readonly connectionStateLabel: EnvironmentConnectionPhase;
  /** Message sync status for the selected thread (drives the composer status pill). */
  readonly threadSyncStatus?: EnvironmentThreadStatus;
  readonly activeThreadBusy: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectWorkspaceRoot: string | null;
  readonly threadCwd: string | null;
  readonly selectedThreadQueueCount: number;
  readonly hasQueuedSendNow: boolean;
  readonly isPromotingQueuedMessages: boolean;
  readonly composerFocusRequest: number | null;
  readonly onConsumeComposerFocusRequest: () => void;
  readonly serverConfig: T3ServerConfig | null;
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly notificationTopInset?: number;
  readonly onReturnToParentChat?: (() => void) | undefined;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly onOpenConnectionEditor: () => void;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftImages: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<void>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  readonly onSendMessage: (options?: {
    readonly allowEmptyResume?: boolean;
    readonly promptOverride?: string;
  }) => Promise<MessageId | null>;
  readonly onEditMessage?:
    | ((input: {
        readonly messageId: MessageId;
        readonly originalText: string;
        readonly editedText: string;
      }) => Promise<boolean>)
    | undefined;
  readonly activeShipItCta?: ShipItCtaItem | null | undefined;
  readonly selectedThreadActivities?: ReadonlyArray<ShipItActivityLike> | undefined;
  readonly onConfirmShipIt?: ((cta: ShipItCtaItem) => Promise<boolean>) | undefined;
  readonly onDismissShipItCta?: ((ctaId: string) => void) | undefined;
  readonly takenOverPreviewTabs?: ReadonlyArray<PreviewSessionSnapshot> | undefined;
  readonly isHandingBackPreviewTabs?: boolean | undefined;
  readonly onHandBackPreviewTabs?: (() => void) | undefined;
  readonly onFocusTakenOverPreviewTab?: ((tab: PreviewSessionSnapshot) => void) | undefined;
  readonly onReplyToMessage?: ((text: string) => void) | undefined;
  /** The plan this thread is waiting on; shown when nothing else is asked. */
  readonly pendingProposedPlan: OrchestrationProposedPlan | null;
  readonly isImplementingProposedPlan: boolean;
  readonly onImplementProposedPlan: () => Promise<void>;
  /** Stops waiting on the plan without sending anything. */
  readonly onCloseProposedPlan: () => Promise<void>;
  /** The plan just closed on this phone, offered back until something replaces it. */
  readonly recentlyClosedProposedPlan: OrchestrationProposedPlan | null;
  readonly onReopenProposedPlan: () => Promise<void>;
  /** The composer's mode, which decides what a typed reply does to the plan. */
  readonly composerInteractionMode: ProviderInteractionMode | null;
  readonly onResumeSession: (modelSelection?: ModelSelection) => Promise<void>;
  readonly onResetSession?: () => Promise<void>;
  readonly onSwitchPausedModel?: (modelSelection: ModelSelection) => Promise<void>;
  /** Other chats in this environment stopped on the same model. */
  readonly otherPausedThreadCount: number;
  readonly onResumeAllPaused: () => Promise<void>;
  readonly pendingUsageLockedSwitch?: {
    readonly targetModelName: string;
    readonly threads: ReadonlyArray<MobileUsageLockedThreadChoice>;
    readonly mode: "before-switch" | "after-switch";
  } | null;
  readonly onConfirmUsageLockedSwitch?: (threadIds: ReadonlyArray<string>) => Promise<void>;
  readonly onCancelUsageLockedSwitch?: () => void;
  readonly isResumingSession: boolean;
  readonly onPromoteQueuedMessages: () => void;
  readonly onReconnectEnvironment: () => void;
  readonly onUpdateThreadModelSelection: (modelSelection: ModelSelection) => void;
  readonly onUpdateThreadRuntimeMode: (runtimeMode: RuntimeMode) => void;
  readonly onUpdateThreadInteractionMode: (interactionMode: ProviderInteractionMode) => void;
  readonly onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onSelectUserInputOption: (
    requestId: ApprovalRequestId,
    questionId: string,
    label: string,
  ) => void;
  readonly onChangeUserInputCustomAnswer: (
    requestId: ApprovalRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmitUserInput: (answersOverride?: Record<string, string>) => Promise<unknown>;
  readonly showContent?: boolean;
}

function latestStreamingAssistantMessage(
  feed: ReadonlyArray<ThreadFeedEntry>,
): { readonly id: string; readonly textLength: number } | null {
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index];
    if (entry?.type !== "message") {
      continue;
    }
    if (entry.message.role !== "assistant" || !entry.message.streaming) {
      continue;
    }
    return {
      id: entry.message.id,
      textLength: entry.message.text.length,
    };
  }

  return null;
}

function useStreamingHaptics(threadId: ThreadId, feed: ReadonlyArray<ThreadFeedEntry>) {
  const lastStreamingAssistantRef = useRef<{
    readonly id: string;
    readonly textLength: number;
  } | null>(null);
  const lastStreamHapticAtRef = useRef(0);
  const hydratedRef = useRef(false);
  const previousThreadIdRef = useRef(threadId);

  useEffect(() => {
    if (previousThreadIdRef.current !== threadId) {
      previousThreadIdRef.current = threadId;
      hydratedRef.current = false;
    }

    const latestStreamingMessage = latestStreamingAssistantMessage(feed);

    if (!hydratedRef.current) {
      hydratedRef.current = true;
      lastStreamingAssistantRef.current = latestStreamingMessage;
      return;
    }

    if (!latestStreamingMessage) {
      lastStreamingAssistantRef.current = null;
      return;
    }

    const previousStreamingMessage = lastStreamingAssistantRef.current;
    lastStreamingAssistantRef.current = latestStreamingMessage;

    const isNewStream = previousStreamingMessage?.id !== latestStreamingMessage.id;
    const textGrew =
      previousStreamingMessage?.id === latestStreamingMessage.id &&
      latestStreamingMessage.textLength > previousStreamingMessage.textLength;

    if (!isNewStream && !textGrew) {
      return;
    }

    const now = Date.now();
    if (!isNewStream && now - lastStreamHapticAtRef.current < 320) {
      return;
    }

    lastStreamHapticAtRef.current = now;
    void Haptics.selectionAsync();
  }, [threadId, feed]);
}

function MobileShipItRocketOverlay(props: {
  readonly launchId: number | null;
  readonly onComplete: (launchId: number) => void;
}) {
  const reducedMotion = useReducedMotion();
  const translateY = useSharedValue(0);
  const opacity = useSharedValue(0);

  useEffect(() => {
    if (props.launchId === null) return;
    const launchId = props.launchId;
    const fallbackTimer = setTimeout(() => props.onComplete(launchId), reducedMotion ? 700 : 1_550);

    if (reducedMotion) {
      translateY.value = 0;
      opacity.value = 1;
      translateY.value = withTiming(-24, { duration: 480, easing: Easing.out(Easing.quad) });
      opacity.value = withTiming(0, { duration: 480 }, (finished) => {
        if (finished) {
          runOnJS(props.onComplete)(launchId);
        }
      });
    } else {
      const travelDistance = Dimensions.get("window").height + 160;
      translateY.value = 16;
      opacity.value = 1;
      translateY.value = withSequence(
        withTiming(6, { duration: 140, easing: Easing.out(Easing.quad) }),
        withTiming(
          -travelDistance,
          { duration: 1_100, easing: Easing.in(Easing.cubic) },
          (finished) => {
            if (finished) {
              runOnJS(props.onComplete)(launchId);
            }
          },
        ),
      );
      opacity.value = withSequence(
        withTiming(1, { duration: 960 }),
        withTiming(0, { duration: 280 }),
      );
    }

    return () => {
      clearTimeout(fallbackTimer);
      cancelAnimation(translateY);
      cancelAnimation(opacity);
    };
  }, [opacity, props.launchId, props.onComplete, reducedMotion, translateY]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  if (props.launchId === null) return null;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: "center",
        justifyContent: "flex-end",
        paddingBottom: 96,
        zIndex: 999,
      }}
    >
      <Animated.View
        style={[
          animatedStyle,
          {
            alignItems: "center",
            justifyContent: "center",
            width: 72,
            height: 72,
            borderRadius: 36,
            backgroundColor: "rgba(251, 191, 36, 0.22)",
            shadowColor: "#f59e0b",
            shadowOpacity: 0.7,
            shadowRadius: 18,
            shadowOffset: { width: 0, height: 0 },
          },
        ]}
      >
        <IconRocket size={42} color="#f59e0b" strokeWidth={2} />
      </Animated.View>
    </View>
  );
}

function MobileChatLoadIndicator(props: { readonly visible: boolean }) {
  const reducedMotion = useReducedMotion();
  const [mounted, setMounted] = useState(props.visible);
  const opacity = useSharedValue(0);

  useEffect(() => {
    if (props.visible) {
      if (!mounted) {
        opacity.value = 0;
        setMounted(true);
        return;
      }
      const duration = reducedMotion ? 0 : CHAT_LOAD_FADE_IN_MS;
      opacity.value = withTiming(1, { duration, easing: Easing.out(Easing.cubic) });
      return () => {
        cancelAnimation(opacity);
      };
    }

    if (!mounted) return;
    const duration = reducedMotion ? 0 : CHAT_LOAD_INDICATOR_FADE_OUT_MS;
    const unmountTimer = setTimeout(() => setMounted(false), duration + (duration > 0 ? 50 : 0));
    opacity.value = withTiming(0, { duration, easing: Easing.out(Easing.cubic) }, (finished) => {
      if (finished) {
        runOnJS(setMounted)(false);
      }
    });
    return () => {
      clearTimeout(unmountTimer);
      cancelAnimation(opacity);
    };
  }, [mounted, opacity, props.visible, reducedMotion]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  if (!mounted) return null;
  return (
    <View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        { alignItems: "center", justifyContent: "center", zIndex: 20 },
      ]}
    >
      <Animated.View
        style={animatedStyle}
        className="flex-row items-center gap-2.5 rounded-full border border-border bg-card px-4 py-2"
      >
        <ActivityIndicator size="small" />
        <Text className="font-t3-medium text-xs text-foreground-secondary">
          {CHAT_LOAD_INDICATOR_LABEL}
        </Text>
      </Animated.View>
    </View>
  );
}

export const ThreadDetailScreen = memo(function ThreadDetailScreen(props: ThreadDetailScreenProps) {
  const insets = useSafeAreaInsets();
  const selectedThreadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const composerEditorRef = useRef<ComposerEditorHandle>(null);
  const composerOverlayRef = useRef<View>(null);
  const listRef = useRef<LegendListRef>(null);
  const feedTouchStartRef = useRef<{ pageX: number; pageY: number } | null>(null);
  const selectedThreadKeyRef = useRef(selectedThreadKey);
  const lastScrolledAnchorMessageIdRef = useRef<MessageId | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [anchorMessageId, setAnchorMessageId] = useState<MessageId | null>(null);
  const composerBottomInset = composerExpanded ? 0 : Math.max(insets.bottom, 12);
  const contentPresentationKind = props.contentPresentation.kind;
  // The raw sync status enters "synchronizing" on every full fetch, cached or
  // not. Whether messages are already on screen decides the pill label: no
  // data yet → "Loading messages", cached data reconciling → "Syncing".
  const threadSyncPhase = (() => {
    switch (props.threadSyncStatus) {
      case "empty":
      case "cached":
      case "synchronizing":
        if (contentPresentationKind === "ready") {
          return "syncing" as const;
        }
        return contentPresentationKind === "loading" ? ("loading" as const) : null;
      default:
        return null;
    }
  })();
  const selectedThreadFeed = props.selectedThreadFeed;
  const composerChrome = composerExpanded ? COMPOSER_EXPANDED_CHROME : COMPOSER_COLLAPSED_CHROME;
  const composerOverlapHeight = composerChrome + composerBottomInset;
  const estimatedOverlayHeight = composerOverlapHeight;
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
  const selectedNotification = useAtomValue(mobileNotificationHighlightAtom);
  const setSelectedNotification = useAtomSet(mobileNotificationHighlightAtom);
  const liveNotifications = useAtomValue(mobileInboxNotificationsAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const registry = useContext(RegistryContext);
  const updatePreferences = useAtomSet(updateMobilePreferencesAtom);
  const archiveNotification = useAtomCommand(vmAgentEnvironment.updateNotification);
  const [archivingNotification, setArchivingNotification] = useState<string | null>(null);
  const dismissed = Option.getOrNull(AsyncResult.value(preferences))?.dismissedNotificationKeys;
  const highlightMatchesThread =
    selectedNotification !== null &&
    selectedNotification.threadId === props.selectedThread.id &&
    selectedNotification.environmentId === props.environmentId;
  const highlightDismissed =
    selectedNotification !== null && Boolean(dismissed?.includes(selectedNotification.key));
  const highlightActive =
    highlightMatchesThread &&
    !highlightDismissed &&
    isThreadNotificationHighlightActive({
      selected: selectedNotification,
      liveNotifications,
      pendingInputRequestId: props.activePendingUserInput?.requestId ?? null,
    });
  useEffect(() => {
    if (!highlightMatchesThread || highlightDismissed || highlightActive) return;
    setSelectedNotification(null);
  }, [highlightActive, highlightDismissed, highlightMatchesThread, setSelectedNotification]);
  const highlight = highlightActive ? selectedNotification : null;

  async function dismissHighlight() {
    if (!highlight) return;
    if (highlight.kind === "agent-alert") {
      setArchivingNotification(highlight.key);
      const receipt = await archiveNotification({
        environmentId: highlight.environmentId,
        input: {
          vmAgentId: highlight.attention.vmAgentId,
          notificationId: VmAgentNotificationId.make(highlight.attention.id),
          archived: true,
        },
      });
      setArchivingNotification((current) => (current === highlight.key ? null : current));
      if (receipt._tag !== "Success") return;
    }
    const latest = Option.getOrNull(AsyncResult.value(registry.get(mobilePreferencesAtom)));
    updatePreferences({
      dismissedNotificationKeys: [
        ...new Set([...(latest?.dismissedNotificationKeys ?? []), highlight.key]),
      ].slice(-2_048),
    });
  }

  const layoutVariant = props.layoutVariant ?? "compact";
  const isSplitLayout = layoutVariant === "split";
  const contentMaxWidth = isSplitLayout ? CHAT_CONTENT_MAX_WIDTH : undefined;
  const selectedInstanceId = props.selectedThread.modelSelection.instanceId;
  const highlightedInput =
    highlight?.kind === "input" &&
    (highlight.requestId === undefined ||
      props.activePendingUserInput?.requestId === highlight.requestId)
      ? props.activePendingUserInput
      : null;
  const highlightPreview =
    highlightedInput?.responseApproval?.context ??
    highlightedInput?.questions[0]?.question ??
    highlight?.preview;
  useEffect(() => {
    if (props.composerFocusRequest === null) return;
    let active = true;
    let frame = 0;
    const focusComposer = () => {
      if (!active) return;
      if (composerEditorRef.current) {
        composerEditorRef.current.focus();
        props.onConsumeComposerFocusRequest();
        return;
      }
      frame = requestAnimationFrame(focusComposer);
    };
    frame = requestAnimationFrame(focusComposer);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
    };
  }, [props.composerFocusRequest, props.onConsumeComposerFocusRequest]);
  useStreamingHaptics(props.selectedThread.id, props.selectedThreadFeed);
  const selectedProviderSkills = useMemo(
    () =>
      props.serverConfig?.providers.find((provider) => provider.instanceId === selectedInstanceId)
        ?.skills ?? [],
    [props.serverConfig, selectedInstanceId],
  );

  useLayoutEffect(() => {
    selectedThreadKeyRef.current = selectedThreadKey;
  }, [selectedThreadKey]);

  useEffect(() => {
    setAnchorMessageId(null);
    lastScrolledAnchorMessageIdRef.current = null;
    freeze.set(false);
  }, [freeze, selectedThreadKey]);

  useEffect(() => {
    if (
      anchorMessageId === null ||
      lastScrolledAnchorMessageIdRef.current === anchorMessageId ||
      contentPresentationKind !== "ready" ||
      !selectedThreadFeed.some((entry) => entry.type === "message" && entry.id === anchorMessageId)
    ) {
      return;
    }

    const targetThreadKey = selectedThreadKey;
    const frame = requestAnimationFrame(() => {
      if (selectedThreadKeyRef.current !== targetThreadKey) {
        return;
      }
      lastScrolledAnchorMessageIdRef.current = anchorMessageId;
      // Wait for the keyboard dismissal (started by blur() on send) to finish
      // before scrolling: scrollMessageToEnd freezes keyboard-driven inset
      // updates while it runs, and a close event swallowed by that freeze
      // leaves the keyboard padding permanently applied — overshooting the
      // anchor and leaving a phantom bottom inset once the reply streams in.
      void KeyboardController.dismiss()
        .then(() => {
          if (
            selectedThreadKeyRef.current !== targetThreadKey ||
            lastScrolledAnchorMessageIdRef.current !== anchorMessageId
          ) {
            return;
          }
          return scrollMessageToEnd({ animated: true, closeKeyboard: false });
        })
        .catch(() => {
          if (
            selectedThreadKeyRef.current !== targetThreadKey ||
            lastScrolledAnchorMessageIdRef.current !== anchorMessageId
          ) {
            return;
          }
          lastScrolledAnchorMessageIdRef.current = null;
          freeze.set(false);
        });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    anchorMessageId,
    freeze,
    contentPresentationKind,
    selectedThreadFeed,
    scrollMessageToEnd,
    selectedThreadKey,
  ]);

  const handleSendMessage = useCallback(
    async (options?: { readonly allowEmptyResume?: boolean; readonly promptOverride?: string }) => {
      const targetThreadKey = selectedThreadKey;
      const messageId = await props.onSendMessage(options);
      if (messageId === null || selectedThreadKeyRef.current !== targetThreadKey) {
        return messageId;
      }

      setAnchorMessageId(messageId);
      composerEditorRef.current?.blur();
      return messageId;
    },
    [props.onSendMessage, selectedThreadKey],
  );

  const collapseComposer = useCallback(() => {
    composerEditorRef.current?.blur();
  }, []);

  const handleFeedTouchStart = useCallback((event: GestureResponderEvent) => {
    feedTouchStartRef.current = {
      pageX: event.nativeEvent.pageX,
      pageY: event.nativeEvent.pageY,
    };
  }, []);

  const handleFeedTouchMove = useCallback((event: GestureResponderEvent) => {
    const start = feedTouchStartRef.current;
    if (!start) {
      return;
    }
    const deltaX = event.nativeEvent.pageX - start.pageX;
    const deltaY = event.nativeEvent.pageY - start.pageY;
    if (Math.hypot(deltaX, deltaY) > 8) {
      feedTouchStartRef.current = null;
    }
  }, []);

  const handleFeedTouchEnd = useCallback(() => {
    if (feedTouchStartRef.current) {
      collapseComposer();
    }
    feedTouchStartRef.current = null;
  }, [collapseComposer]);

  const handleFeedTouchCancel = useCallback(() => {
    feedTouchStartRef.current = null;
  }, []);

  const [shipItLaunchId, setShipItLaunchId] = useState<number | null>(null);
  const [shipItSubmitting, setShipItSubmitting] = useState(false);
  const shipItSubmittingRef = useRef(false);
  const shipItLaunchSeqRef = useRef(0);
  const autoShipTrackerRef = useRef(createAutoShipCelebrationTracker(selectedThreadKey));
  const onConfirmShipIt = props.onConfirmShipIt;
  const selectedThreadActivities = props.selectedThreadActivities;
  const reducedMotion = useReducedMotion();

  const [chatLoadState, setChatLoadState] = useState<{
    readonly threadKey: string;
    readonly phase: ChatLoadTransitionPhase;
    readonly expired: boolean;
    readonly transitionId: number;
    readonly exitingSnapshot: {
      readonly threadKey: string;
      readonly environmentId: EnvironmentId;
      readonly selectedThread: OrchestrationThreadShell;
      readonly threadCwd: string | null;
      readonly feed: ReadonlyArray<ThreadFeedEntry>;
      readonly contentPresentation: ThreadContentPresentation;
      readonly activeWorkStartedAt: string | null;
      readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
      readonly hasOlderHistory: boolean;
      readonly olderHistoryMessageCount: number;
      readonly olderHistoryLoading: boolean;
    } | null;
    readonly lastVisibleSnapshot: {
      readonly threadKey: string;
      readonly environmentId: EnvironmentId;
      readonly selectedThread: OrchestrationThreadShell;
      readonly threadCwd: string | null;
      readonly feed: ReadonlyArray<ThreadFeedEntry>;
      readonly contentPresentation: ThreadContentPresentation;
      readonly activeWorkStartedAt: string | null;
      readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
      readonly hasOlderHistory: boolean;
      readonly olderHistoryMessageCount: number;
      readonly olderHistoryLoading: boolean;
    };
  }>(() => ({
    threadKey: selectedThreadKey,
    phase: initialChatLoadPhase(contentPresentationKind !== "unavailable"),
    expired: false,
    transitionId: 1,
    exitingSnapshot: null,
    lastVisibleSnapshot: {
      threadKey: selectedThreadKey,
      environmentId: props.environmentId,
      selectedThread: props.selectedThread,
      threadCwd: props.threadCwd,
      feed: props.selectedThreadFeed,
      contentPresentation: props.contentPresentation,
      activeWorkStartedAt: props.activeWorkStartedAt,
      backgroundWork: props.backgroundWork,
      hasOlderHistory: props.hasOlderHistory,
      olderHistoryMessageCount: props.olderHistoryMessageCount,
      olderHistoryLoading: props.olderHistoryLoading,
    },
  }));

  let activeChatLoadState = chatLoadState;
  if (chatLoadState.threadKey !== selectedThreadKey) {
    if (
      chatLoadState.phase === "fading-out" &&
      chatLoadState.exitingSnapshot?.threadKey === selectedThreadKey
    ) {
      activeChatLoadState = {
        ...chatLoadState,
        threadKey: selectedThreadKey,
        phase: "visible",
        expired: false,
        exitingSnapshot: null,
        transitionId: chatLoadState.transitionId + 1,
      };
    } else {
      const enabled = contentPresentationKind !== "unavailable";
      const animateExit =
        enabled &&
        (chatLoadState.phase === "visible" ||
          chatLoadState.phase === "loading-indicator" ||
          chatLoadState.phase === "indicator-fading-out") &&
        !reducedMotion;
      const nextPhase = transitionChatLoadPhase(chatLoadState.phase, {
        type: "switch",
        enabled,
        animateExit,
      });
      activeChatLoadState = {
        ...chatLoadState,
        threadKey: selectedThreadKey,
        phase: nextPhase,
        expired: false,
        exitingSnapshot:
          nextPhase === "fading-out" && chatLoadState.phase === "visible"
            ? chatLoadState.lastVisibleSnapshot
            : null,
        transitionId: chatLoadState.transitionId + 1,
      };
    }
    setChatLoadState(activeChatLoadState);
  } else if (contentPresentationKind === "unavailable" && chatLoadState.phase !== "visible") {
    const nextPhase = transitionChatLoadPhase(chatLoadState.phase, {
      type: "expired",
      animateIndicatorExit: !reducedMotion,
    });
    if (nextPhase !== chatLoadState.phase || chatLoadState.exitingSnapshot !== null) {
      activeChatLoadState = {
        ...chatLoadState,
        phase: nextPhase,
        exitingSnapshot: null,
      };
      setChatLoadState(activeChatLoadState);
    }
  }

  useEffect(() => {
    if (
      activeChatLoadState.phase !== "visible" ||
      activeChatLoadState.threadKey !== selectedThreadKey
    ) {
      return;
    }
    setChatLoadState((current) => {
      if (current.threadKey !== selectedThreadKey || current.phase !== "visible") {
        return current;
      }
      const prev = current.lastVisibleSnapshot;
      if (
        prev.threadKey === selectedThreadKey &&
        prev.selectedThread === props.selectedThread &&
        prev.feed === props.selectedThreadFeed &&
        prev.contentPresentation === props.contentPresentation
      ) {
        return current;
      }
      return {
        ...current,
        lastVisibleSnapshot: {
          threadKey: selectedThreadKey,
          environmentId: props.environmentId,
          selectedThread: props.selectedThread,
          threadCwd: props.threadCwd,
          feed: props.selectedThreadFeed,
          contentPresentation: props.contentPresentation,
          activeWorkStartedAt: props.activeWorkStartedAt,
          backgroundWork: props.backgroundWork,
          hasOlderHistory: props.hasOlderHistory,
          olderHistoryMessageCount: props.olderHistoryMessageCount,
          olderHistoryLoading: props.olderHistoryLoading,
        },
      };
    });
  }, [
    activeChatLoadState.phase,
    activeChatLoadState.threadKey,
    props.activeWorkStartedAt,
    props.backgroundWork,
    props.contentPresentation,
    props.environmentId,
    props.hasOlderHistory,
    props.olderHistoryLoading,
    props.olderHistoryMessageCount,
    props.selectedThread,
    props.selectedThreadFeed,
    props.threadCwd,
    selectedThreadKey,
  ]);

  const chatLoadTransitionId = activeChatLoadState.transitionId;
  const chatLoadIsFadingOut = activeChatLoadState.phase === "fading-out";
  const chatLoadIsIndicatorFadingOut = activeChatLoadState.phase === "indicator-fading-out";
  const chatLoadFadeOutDurationMs =
    activeChatLoadState.exitingSnapshot !== null
      ? CHAT_LOAD_FADE_OUT_MS
      : CHAT_LOAD_INDICATOR_FADE_OUT_MS;
  const chatLoadTransitionActive = activeChatLoadState.phase !== "visible";
  const feedOpacity = useSharedValue(activeChatLoadState.phase === "visible" ? 1 : 0);

  useEffect(() => {
    if (!chatLoadIsFadingOut) return;
    const fadeOutTimer = setTimeout(() => {
      setChatLoadState((current) => {
        if (current.transitionId !== chatLoadTransitionId || current.phase !== "fading-out") {
          return current;
        }
        return {
          ...current,
          exitingSnapshot: null,
          phase: transitionChatLoadPhase(current.phase, { type: "fade-out-complete" }),
        };
      });
    }, chatLoadFadeOutDurationMs);
    return () => clearTimeout(fadeOutTimer);
  }, [chatLoadFadeOutDurationMs, chatLoadIsFadingOut, chatLoadTransitionId]);

  useEffect(() => {
    if (!chatLoadIsIndicatorFadingOut) return;
    const indicatorFadeOutTimer = setTimeout(() => {
      setChatLoadState((current) => {
        if (
          current.transitionId !== chatLoadTransitionId ||
          current.phase !== "indicator-fading-out"
        ) {
          return current;
        }
        return {
          ...current,
          exitingSnapshot: null,
          phase: transitionChatLoadPhase(current.phase, { type: "indicator-fade-out-complete" }),
        };
      });
    }, CHAT_LOAD_INDICATOR_FADE_OUT_MS);
    return () => clearTimeout(indicatorFadeOutTimer);
  }, [chatLoadIsIndicatorFadingOut, chatLoadTransitionId]);

  useEffect(() => {
    if (!chatLoadTransitionActive) return;
    const indicatorTimer = setTimeout(() => {
      setChatLoadState((current) => {
        if (current.transitionId !== chatLoadTransitionId) return current;
        const nextPhase = transitionChatLoadPhase(current.phase, {
          type: "indicator-delay-elapsed",
        });
        return nextPhase === current.phase ? current : { ...current, phase: nextPhase };
      });
    }, CHAT_LOAD_INDICATOR_DELAY_MS);
    const expirationTimer = setTimeout(() => {
      setChatLoadState((current) => {
        if (current.transitionId !== chatLoadTransitionId || current.phase === "visible") {
          return current;
        }
        return {
          ...current,
          exitingSnapshot: null,
          phase: transitionChatLoadPhase(current.phase, {
            type: "expired",
            animateIndicatorExit: !reducedMotion,
          }),
          expired: true,
        };
      });
    }, CHAT_LOAD_EXPIRATION_MS);
    return () => {
      clearTimeout(indicatorTimer);
      clearTimeout(expirationTimer);
    };
  }, [chatLoadTransitionActive, chatLoadTransitionId, reducedMotion]);

  useLayoutEffect(() => {
    if (activeChatLoadState.phase === "visible") {
      feedOpacity.value = withTiming(1, {
        duration: reducedMotion ? 0 : CHAT_LOAD_FADE_IN_MS,
        easing: Easing.out(Easing.cubic),
      });
    } else if (activeChatLoadState.phase === "fading-out") {
      feedOpacity.value = withTiming(0, {
        duration: reducedMotion ? 0 : CHAT_LOAD_FADE_OUT_MS,
        easing: Easing.out(Easing.cubic),
      });
    } else {
      cancelAnimation(feedOpacity);
      feedOpacity.value = 0;
    }
    return () => {
      cancelAnimation(feedOpacity);
    };
  }, [activeChatLoadState.phase, feedOpacity, reducedMotion]);

  const feedAnimatedStyle = useAnimatedStyle(() => ({
    opacity: feedOpacity.value,
  }));

  const handleFeedInitialSettle = useCallback(
    (settledThreadKey: string) => {
      setChatLoadState((current) => {
        if (current.threadKey !== settledThreadKey) return current;
        const nextPhase = transitionChatLoadPhase(current.phase, {
          type: "settled",
          animateIndicatorExit: !reducedMotion,
        });
        if (nextPhase === current.phase) return current;
        return { ...current, exitingSnapshot: null, phase: nextPhase, expired: false };
      });
    },
    [reducedMotion],
  );

  const displayedFeedSource =
    activeChatLoadState.phase === "fading-out" && activeChatLoadState.exitingSnapshot !== null
      ? activeChatLoadState.exitingSnapshot
      : {
          threadKey: selectedThreadKey,
          environmentId: props.environmentId,
          selectedThread: props.selectedThread,
          threadCwd: props.threadCwd,
          feed: props.selectedThreadFeed,
          contentPresentation: props.contentPresentation,
          activeWorkStartedAt: props.activeWorkStartedAt,
          backgroundWork: props.backgroundWork,
          hasOlderHistory: props.hasOlderHistory,
          olderHistoryMessageCount: props.olderHistoryMessageCount,
          olderHistoryLoading: props.olderHistoryLoading,
        };
  const canSettleMobileChatLoad =
    (activeChatLoadState.phase === "blank" || activeChatLoadState.phase === "loading-indicator") &&
    displayedFeedSource.contentPresentation.kind === "ready" &&
    (props.threadSyncStatus === undefined ||
      props.threadSyncStatus === "live" ||
      props.threadSyncStatus === "deleted" ||
      props.connectionStateLabel === "available" ||
      props.connectionStateLabel === "offline" ||
      props.connectionStateLabel === "error");
  const visibleThreadSyncPhase =
    activeChatLoadState.phase !== "visible" || activeChatLoadState.expired ? null : threadSyncPhase;

  useEffect(() => {
    setShipItLaunchId(null);
    shipItSubmittingRef.current = false;
    setShipItSubmitting(false);
    autoShipTrackerRef.current = createAutoShipCelebrationTracker(selectedThreadKey);
  }, [selectedThreadKey]);

  useEffect(() => {
    const result = advanceAutoShipCelebrationTracker(autoShipTrackerRef.current, {
      threadKey: selectedThreadKey,
      ready: contentPresentationKind === "ready" && threadSyncPhase === null,
      activities: selectedThreadActivities ?? [],
    });
    autoShipTrackerRef.current = result.tracker;
    if (result.triggerCta !== null) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
        () => undefined,
      );
      shipItLaunchSeqRef.current += 1;
      setShipItLaunchId(shipItLaunchSeqRef.current);
    }
  }, [contentPresentationKind, selectedThreadActivities, selectedThreadKey, threadSyncPhase]);

  const handleShipItRocketComplete = useCallback((id: number) => {
    setShipItLaunchId((current) => (current === id ? null : current));
  }, []);

  const handlePressShipIt = useCallback(
    (cta: ShipItCtaItem) => {
      if (shipItSubmittingRef.current || !onConfirmShipIt) return;
      const targetThreadKey = selectedThreadKeyRef.current;
      const description = cta.summary
        ? `Are you sure you want to ship this?\n\n${cta.summary}\n\nThis sends “${cta.prompt}” to the chat.`
        : `Are you sure you want to ship this? This sends “${cta.prompt}” to the chat.`;
      Alert.alert("Ready to ship?", description, [
        { text: "Cancel", style: "cancel" },
        {
          text: cta.label,
          style: "default",
          onPress: () => {
            if (shipItSubmittingRef.current) return;
            shipItSubmittingRef.current = true;
            setShipItSubmitting(true);
            void onConfirmShipIt(cta)
              .then((ok) => {
                if (!ok || selectedThreadKeyRef.current !== targetThreadKey) return;
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
                  () => undefined,
                );
                shipItLaunchSeqRef.current += 1;
                setShipItLaunchId(shipItLaunchSeqRef.current);
              })
              .finally(() => {
                shipItSubmittingRef.current = false;
                setShipItSubmitting(false);
              });
          },
        },
      ]);
    },
    [onConfirmShipIt],
  );

  return (
    <View className="flex-1" onTouchStart={recordMobileBackgroundInteraction}>
      {highlight || props.onReturnToParentChat ? (
        <View
          className="z-10 gap-2 px-3 pb-1"
          style={{ marginTop: props.notificationTopInset ?? 0 }}
        >
          {props.onReturnToParentChat ? (
            <Pressable
              accessibilityRole="button"
              className="min-h-10 self-start justify-center rounded-lg px-2 active:bg-subtle"
              onPress={props.onReturnToParentChat}
            >
              <Text className="text-sm font-t3-bold text-primary">Back to parent chat</Text>
            </Pressable>
          ) : null}
          {highlight ? (
            <View
              accessibilityLabel="Selected notification"
              className="flex-row items-start gap-2 rounded-xl border border-primary/40 bg-sheet px-3 py-2"
            >
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="font-t3-bold text-foreground">
                  {notificationDisplayText(
                    highlightedInput?.responseApproval
                      ? responseApprovalTitle(highlightedInput.responseApproval)
                      : highlight.title,
                  )}
                </Text>
                {highlightPreview ? <NotificationPreview text={highlightPreview} inChat /> : null}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dismiss notification"
                className="min-h-10 min-w-10 items-center justify-center rounded-full active:bg-subtle"
                disabled={archivingNotification === highlight.key}
                onPress={() => void dismissHighlight()}
              >
                <Text className="text-lg text-foreground-muted">×</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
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
            />
          </Animated.View>
          <MobileChatLoadIndicator visible={activeChatLoadState.phase === "loading-indicator"} />
        </View>
      ) : (
        <View className="flex-1" />
      )}

      {/* Floating composer — sticks to keyboard via KeyboardStickyView */}
      {showContent ? (
        <KeyboardStickyView
          style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
          offset={{ closed: 0, opened: 0 }}
        >
          {/* No paddingTop here: the overlay's measured height becomes the
              list's bottom inset, so any padding above the pill/composer
              pushes the resting content floor up by the same amount. */}
          <View ref={composerOverlayRef} onLayout={onComposerLayout} className="w-full">
            <View className="w-full self-center" style={{ maxWidth: contentMaxWidth }}>
              {isFocused ? (
                <ComposerAgentCall
                  environmentId={props.environmentId}
                  threadId={props.selectedThread.id}
                />
              ) : null}
              {props.activePendingApproval ||
              props.activePendingUserInput ||
              props.pendingProposedPlan ||
              props.recentlyClosedProposedPlan ? (
                <Animated.View
                  className="shrink-0 gap-3 px-4 pb-3"
                  entering={FadeInDown.duration(220)}
                  exiting={FadeOut.duration(140)}
                >
                  {props.activePendingApproval ? (
                    <PendingApprovalCard
                      approval={props.activePendingApproval}
                      respondingApprovalId={props.respondingApprovalId}
                      onRespond={props.onRespondToApproval}
                    />
                  ) : null}
                  {props.activePendingUserInput ? (
                    <PendingUserInputCard
                      pendingUserInput={props.activePendingUserInput}
                      drafts={props.activePendingUserInputDrafts}
                      answers={props.activePendingUserInputAnswers}
                      respondingUserInputId={props.respondingUserInputId}
                      onSelectOption={props.onSelectUserInputOption}
                      onChangeCustomAnswer={props.onChangeUserInputCustomAnswer}
                      onSubmit={props.onSubmitUserInput}
                      environmentId={props.environmentId}
                      threadId={props.selectedThread.id}
                    />
                  ) : null}
                  {props.pendingProposedPlan &&
                  !props.activePendingApproval &&
                  !props.activePendingUserInput ? (
                    <PendingPlanCard
                      key={props.pendingProposedPlan.id}
                      plan={props.pendingProposedPlan}
                      isImplementing={props.isImplementingProposedPlan}
                      implementDisabled={
                        props.connectionStateLabel !== "connected" || props.activeThreadBusy
                      }
                      repliesRefine={props.composerInteractionMode === "plan"}
                      onImplement={() => void props.onImplementProposedPlan()}
                      onClose={() => void props.onCloseProposedPlan()}
                    />
                  ) : null}
                  {props.recentlyClosedProposedPlan &&
                  !props.pendingProposedPlan &&
                  !props.activePendingApproval &&
                  !props.activePendingUserInput ? (
                    <ClosedPlanNotice
                      key={props.recentlyClosedProposedPlan.id}
                      plan={props.recentlyClosedProposedPlan}
                      onReopen={() => void props.onReopenProposedPlan()}
                    />
                  ) : null}
                </Animated.View>
              ) : null}
            </View>

            {canResumeFailedThreadSession(props.selectedThread) ? (
              <ThreadPausedCard
                lastError={props.selectedThread.session?.lastError ?? ""}
                providers={props.serverConfig?.providers ?? []}
                currentInstanceId={props.selectedThread.modelSelection.instanceId}
                currentModel={props.selectedThread.modelSelection.model}
                resuming={props.isResumingSession}
                disabled={props.connectionStateLabel !== "connected" || props.activeThreadBusy}
                onResume={(modelSelection) => void props.onResumeSession(modelSelection)}
                onResetSession={
                  props.onResetSession ? () => void props.onResetSession!() : undefined
                }
                onSwitchModel={
                  props.onSwitchPausedModel
                    ? (modelSelection) => void props.onSwitchPausedModel!(modelSelection)
                    : undefined
                }
                otherPausedCount={
                  props.serverConfig?.environment.capabilities.pausedThreadBulkResume === true
                    ? props.otherPausedThreadCount
                    : 0
                }
                onResumeAll={() => void props.onResumeAllPaused()}
              />
            ) : null}

            {props.takenOverPreviewTabs &&
            props.takenOverPreviewTabs.length > 0 &&
            props.onHandBackPreviewTabs ? (
              <View className="mb-2 items-center px-3">
                <View className="max-w-full flex-row items-center gap-2 rounded-full border border-border bg-card py-1 pl-3 pr-1">
                  <SymbolView name="hand.raised" size={13} tintColor="#f59e0b" type="monochrome" />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      props.takenOverPreviewTabs.length === 1
                        ? `Open controlled tab ${formatPreviewTabLabel(props.takenOverPreviewTabs[0]!)}`
                        : `Open one of ${props.takenOverPreviewTabs.length} controlled tabs`
                    }
                    hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                    onPress={() =>
                      props.onFocusTakenOverPreviewTab?.(props.takenOverPreviewTabs![0]!)
                    }
                    className="min-w-0 shrink flex-row items-center gap-1 py-0.5 active:opacity-70"
                  >
                    {props.takenOverPreviewTabs.length === 1 ? (
                      <>
                        <Text className="text-xs text-foreground-muted">Controlling</Text>
                        <Text
                          numberOfLines={1}
                          className="max-w-36 font-t3-medium text-xs text-foreground"
                        >
                          {formatPreviewTabLabel(props.takenOverPreviewTabs[0]!)}
                        </Text>
                      </>
                    ) : (
                      <Text className="font-t3-medium text-xs text-foreground">
                        Controlling {props.takenOverPreviewTabs.length} tabs
                      </Text>
                    )}
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={formatPreviewHandBackActionLabel(
                      props.takenOverPreviewTabs.length,
                    )}
                    accessibilityState={{ disabled: props.isHandingBackPreviewTabs === true }}
                    hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                    disabled={props.isHandingBackPreviewTabs === true}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      props.onHandBackPreviewTabs?.();
                    }}
                    className="flex-row items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/15 px-3 py-1.5 active:opacity-80 disabled:opacity-50"
                  >
                    <SymbolView
                      name="arrow.uturn.backward"
                      size={11}
                      tintColor="#d97706"
                      type="monochrome"
                    />
                    <Text className="font-t3-semibold text-xs text-amber-700 dark:text-amber-200">
                      {formatPreviewHandBackActionLabel(props.takenOverPreviewTabs.length)}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {props.activeShipItCta &&
            props.activePendingApproval === null &&
            props.activePendingUserInput === null ? (
              <View className="mb-2 items-center px-3">
                <View className="flex-row items-center gap-1.5 rounded-full border border-amber-500/40 bg-card p-1 pl-1.5">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={props.activeShipItCta.label}
                    accessibilityState={{ disabled: shipItSubmitting }}
                    disabled={shipItSubmitting}
                    onPress={() => handlePressShipIt(props.activeShipItCta!)}
                    className="flex-row items-center gap-1.5 rounded-full bg-amber-400 px-4 py-2 active:opacity-85 disabled:opacity-60"
                    style={{
                      shadowColor: "#f59e0b",
                      shadowOpacity: 0.55,
                      shadowRadius: 12,
                      shadowOffset: { width: 0, height: 0 },
                      elevation: 6,
                    }}
                  >
                    <IconRocket size={14} color="#451a03" strokeWidth={2.2} />
                    <Text className="font-t3-bold text-xs text-amber-950">
                      {props.activeShipItCta.label}
                    </Text>
                  </Pressable>
                  {props.activeShipItCta.summary ? (
                    <Text
                      numberOfLines={1}
                      className="max-w-44 px-1 text-xs text-neutral-600 dark:text-neutral-300"
                    >
                      {props.activeShipItCta.summary}
                    </Text>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Dismiss ${props.activeShipItCta.label}`}
                    onPress={() => props.onDismissShipItCta?.(props.activeShipItCta!.ctaId)}
                    hitSlop={8}
                    className="h-7 w-7 items-center justify-center rounded-full active:opacity-60"
                  >
                    <SymbolView name="xmark" size={12} tintColor="#737373" type="monochrome" />
                  </Pressable>
                </View>
              </View>
            ) : null}

            <ThreadComposer
              editorRef={composerEditorRef}
              draftMessage={props.draftMessage}
              draftAttachments={props.draftAttachments}
              placeholder="Ask the repo agent, or run a command…"
              contentMaxWidth={contentMaxWidth}
              connectionState={props.connectionStateLabel}
              connectionError={props.connectionError}
              environmentLabel={props.environmentLabel}
              threadSyncPhase={visibleThreadSyncPhase}
              selectedThread={props.selectedThread}
              serverConfig={props.serverConfig}
              queueCount={props.selectedThreadQueueCount}
              hasQueuedSendNow={props.hasQueuedSendNow}
              isPromotingQueuedMessages={props.isPromotingQueuedMessages}
              activeThreadBusy={props.activeThreadBusy}
              canResumeOnEmpty={
                props.selectedThreadFeed.some((entry) => entry.type === "message") ||
                props.selectedThread.latestTurn !== null
              }
              environmentId={props.environmentId}
              projectCwd={props.projectWorkspaceRoot}
              bottomInset={composerBottomInset}
              onChangeDraftMessage={props.onChangeDraftMessage}
              onPickDraftImages={props.onPickDraftImages}
              onNativePasteImages={props.onNativePasteImages}
              onRemoveDraftImage={props.onRemoveDraftImage}
              onStopThread={props.onStopThread}
              onSendMessage={handleSendMessage}
              onPromoteQueuedMessages={props.onPromoteQueuedMessages}
              onReconnectEnvironment={props.onReconnectEnvironment}
              onUpdateModelSelection={props.onUpdateThreadModelSelection}
              onUpdateRuntimeMode={props.onUpdateThreadRuntimeMode}
              onUpdateInteractionMode={props.onUpdateThreadInteractionMode}
              onExpandedChange={setComposerExpanded}
            />
          </View>
        </KeyboardStickyView>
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
        targetModelName={props.pendingUsageLockedSwitch?.targetModelName ?? ""}
        threads={props.pendingUsageLockedSwitch?.threads ?? []}
        mode={props.pendingUsageLockedSwitch?.mode ?? "before-switch"}
        onConfirm={(threadIds) => void props.onConfirmUsageLockedSwitch?.(threadIds)}
        onClose={() => props.onCancelUsageLockedSwitch?.()}
      />
    </View>
  );
});
