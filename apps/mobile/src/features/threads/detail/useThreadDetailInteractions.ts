import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { isThreadNotificationHighlightActive } from "@t3tools/client-runtime/state/thread-notifications";
import {
  VmAgentNotificationId,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  advanceAutoShipCelebrationTracker,
  createAutoShipCelebrationTracker,
  type ShipItActivityLike,
  type ShipItCtaItem,
} from "@t3tools/shared/shipIt";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import * as Haptics from "expo-haptics";
import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from "react";
import { Alert, type GestureResponderEvent } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import type { ComposerEditorHandle } from "../../../components/ComposerEditor";
import type { PendingUserInput, ThreadFeedEntry } from "../../../lib/threadActivity";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../../state/preferences";
import {
  mobileInboxNotificationsAtom,
  mobileNotificationHighlightAtom,
} from "../../../state/threadNotifications";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vmAgentEnvironment } from "../../../state/vmAgents";
import type { ThreadContentPresentation } from "../threadContentPresentation";
import type { ThreadDetailSyncPhase } from "./types";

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

export function useStreamingHaptics(threadId: ThreadId, feed: ReadonlyArray<ThreadFeedEntry>) {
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

export function useThreadNotificationHighlight(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly activePendingUserInput: PendingUserInput | null;
}) {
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
    selectedNotification.threadId === input.threadId &&
    selectedNotification.environmentId === input.environmentId;
  const highlightDismissed =
    selectedNotification !== null && Boolean(dismissed?.includes(selectedNotification.key));
  const highlightActive =
    highlightMatchesThread &&
    !highlightDismissed &&
    isThreadNotificationHighlightActive({
      selected: selectedNotification,
      liveNotifications,
      pendingInputRequestId: input.activePendingUserInput?.requestId ?? null,
    });

  useEffect(() => {
    if (!highlightMatchesThread || highlightDismissed || highlightActive) return;
    setSelectedNotification(null);
  }, [highlightActive, highlightDismissed, highlightMatchesThread, setSelectedNotification]);

  const highlight = highlightActive ? selectedNotification : null;
  const highlightedInput =
    highlight?.kind === "input" &&
    (highlight.requestId === undefined ||
      input.activePendingUserInput?.requestId === highlight.requestId)
      ? input.activePendingUserInput
      : null;
  const highlightPreview =
    highlightedInput?.responseApproval?.context ??
    highlightedInput?.questions[0]?.question ??
    highlight?.preview;

  const dismissHighlight = useCallback(async () => {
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
  }, [archiveNotification, highlight, registry, updatePreferences]);

  return {
    highlight,
    highlightedInput,
    highlightPreview,
    archivingNotification,
    dismissHighlight,
  };
}

export function useComposerFocusEffect(input: {
  readonly composerFocusRequest: number | null;
  readonly composerEditorRef: RefObject<ComposerEditorHandle | null>;
  readonly onConsumeComposerFocusRequest: () => void;
}) {
  const { composerEditorRef, composerFocusRequest, onConsumeComposerFocusRequest } = input;
  useEffect(() => {
    if (composerFocusRequest === null) return;
    let active = true;
    let frame = 0;
    const focusComposer = () => {
      if (!active) return;
      if (composerEditorRef.current) {
        composerEditorRef.current.focus();
        onConsumeComposerFocusRequest();
        return;
      }
      frame = requestAnimationFrame(focusComposer);
    };
    frame = requestAnimationFrame(focusComposer);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
    };
  }, [composerEditorRef, composerFocusRequest, onConsumeComposerFocusRequest]);
}

export function useAnchorMessageScroll(input: {
  readonly selectedThreadKey: string;
  readonly selectedThreadKeyRef: RefObject<string>;
  readonly contentPresentationKind: ThreadContentPresentation["kind"];
  readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly composerEditorRef: RefObject<ComposerEditorHandle | null>;
  readonly freeze: { readonly set: (value: boolean) => void };
  readonly scrollMessageToEnd: (options: {
    readonly animated: boolean;
    readonly closeKeyboard: boolean;
  }) => Promise<unknown> | void;
  readonly onSendMessage: (options?: {
    readonly allowEmptyResume?: boolean;
    readonly promptOverride?: string;
  }) => Promise<MessageId | null>;
}) {
  const lastScrolledAnchorMessageIdRef = useRef<MessageId | null>(null);
  const [anchorMessageId, setAnchorMessageId] = useState<MessageId | null>(null);
  const {
    composerEditorRef,
    contentPresentationKind,
    freeze,
    onSendMessage,
    scrollMessageToEnd,
    selectedThreadFeed,
    selectedThreadKey,
    selectedThreadKeyRef,
  } = input;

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
    contentPresentationKind,
    freeze,
    scrollMessageToEnd,
    selectedThreadFeed,
    selectedThreadKey,
    selectedThreadKeyRef,
  ]);

  const handleSendMessage = useCallback(
    async (options?: { readonly allowEmptyResume?: boolean; readonly promptOverride?: string }) => {
      const targetThreadKey = selectedThreadKey;
      const messageId = await onSendMessage(options);
      if (messageId === null || selectedThreadKeyRef.current !== targetThreadKey) {
        return messageId;
      }

      setAnchorMessageId(messageId);
      composerEditorRef.current?.blur();
      return messageId;
    },
    [composerEditorRef, onSendMessage, selectedThreadKey, selectedThreadKeyRef],
  );

  return {
    anchorMessageId,
    handleSendMessage,
  };
}

export function useFeedTapToCollapseComposer(
  composerEditorRef: RefObject<ComposerEditorHandle | null>,
) {
  const feedTouchStartRef = useRef<{ pageX: number; pageY: number } | null>(null);

  const collapseComposer = useCallback(() => {
    composerEditorRef.current?.blur();
  }, [composerEditorRef]);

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

  return {
    handleFeedTouchStart,
    handleFeedTouchMove,
    handleFeedTouchEnd,
    handleFeedTouchCancel,
  };
}

export function useThreadShipItCelebration(input: {
  readonly selectedThreadKey: string;
  readonly selectedThreadKeyRef: RefObject<string>;
  readonly contentPresentationKind: ThreadContentPresentation["kind"];
  readonly threadSyncPhase: ThreadDetailSyncPhase;
  readonly selectedThreadActivities: ReadonlyArray<ShipItActivityLike> | undefined;
  readonly onConfirmShipIt: ((cta: ShipItCtaItem) => Promise<boolean>) | undefined;
}) {
  const [shipItLaunchId, setShipItLaunchId] = useState<number | null>(null);
  const [shipItSubmitting, setShipItSubmitting] = useState(false);
  const shipItSubmittingRef = useRef(false);
  const shipItLaunchSeqRef = useRef(0);
  const autoShipTrackerRef = useRef(createAutoShipCelebrationTracker(input.selectedThreadKey));
  const {
    contentPresentationKind,
    onConfirmShipIt,
    selectedThreadActivities,
    selectedThreadKey,
    selectedThreadKeyRef,
    threadSyncPhase,
  } = input;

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
    [onConfirmShipIt, selectedThreadKeyRef],
  );

  return {
    shipItLaunchId,
    shipItSubmitting,
    handleShipItRocketComplete,
    handlePressShipIt,
  };
}
