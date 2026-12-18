import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, OrchestrationThreadShell } from "@t3tools/contracts";
import {
  CHAT_LOAD_EXPIRATION_MS,
  CHAT_LOAD_FADE_IN_MS,
  CHAT_LOAD_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_DELAY_MS,
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  initialChatLoadPhase,
  transitionChatLoadPhase,
  type ChatLoadTransitionPhase,
} from "@t3tools/shared/chatLoadOverlay";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import type { ThreadFeedEntry } from "../../../lib/threadActivity";
import type { ThreadContentPresentation } from "../threadContentPresentation";
import type { ThreadDetailFeedSnapshot, ThreadDetailSyncPhase } from "./types";

/**
 * The raw sync status enters "synchronizing" on every full fetch, cached or
 * not. Whether messages are already on screen decides the pill label: no data
 * yet -> "Loading messages", cached data reconciling -> "Syncing".
 */
export function deriveThreadSyncPhase(
  threadSyncStatus: EnvironmentThreadStatus | undefined,
  contentPresentationKind: ThreadContentPresentation["kind"],
): ThreadDetailSyncPhase {
  switch (threadSyncStatus) {
    case "empty":
    case "cached":
    case "synchronizing":
      if (contentPresentationKind === "ready") {
        return "syncing";
      }
      return contentPresentationKind === "loading" ? "loading" : null;
    default:
      return null;
  }
}

export interface UseThreadDetailLoadTransitionInput {
  readonly selectedThreadKey: string;
  readonly environmentId: EnvironmentId;
  readonly selectedThread: OrchestrationThreadShell;
  readonly threadCwd: string | null;
  readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly contentPresentation: ThreadContentPresentation;
  readonly activeWorkStartedAt: string | null;
  readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
  readonly hasOlderHistory: boolean;
  readonly olderHistoryMessageCount: number;
  readonly olderHistoryLoading: boolean;
  readonly threadSyncStatus: EnvironmentThreadStatus | undefined;
  readonly connectionStateLabel: EnvironmentConnectionPhase;
  readonly threadSyncPhase: ThreadDetailSyncPhase;
}

interface ChatLoadState {
  readonly threadKey: string;
  readonly phase: ChatLoadTransitionPhase;
  readonly expired: boolean;
  readonly transitionId: number;
  readonly exitingSnapshot: ThreadDetailFeedSnapshot | null;
  readonly lastVisibleSnapshot: ThreadDetailFeedSnapshot;
}

export function useThreadDetailLoadTransition(input: UseThreadDetailLoadTransitionInput) {
  const reducedMotion = useReducedMotion();
  const contentPresentationKind = input.contentPresentation.kind;
  const { selectedThreadKey } = input;

  const [chatLoadState, setChatLoadState] = useState<ChatLoadState>(() => ({
    threadKey: selectedThreadKey,
    phase: initialChatLoadPhase(contentPresentationKind !== "unavailable"),
    expired: false,
    transitionId: 1,
    exitingSnapshot: null,
    lastVisibleSnapshot: {
      threadKey: selectedThreadKey,
      environmentId: input.environmentId,
      selectedThread: input.selectedThread,
      threadCwd: input.threadCwd,
      feed: input.selectedThreadFeed,
      contentPresentation: input.contentPresentation,
      activeWorkStartedAt: input.activeWorkStartedAt,
      backgroundWork: input.backgroundWork,
      hasOlderHistory: input.hasOlderHistory,
      olderHistoryMessageCount: input.olderHistoryMessageCount,
      olderHistoryLoading: input.olderHistoryLoading,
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
        prev.selectedThread === input.selectedThread &&
        prev.feed === input.selectedThreadFeed &&
        prev.contentPresentation === input.contentPresentation
      ) {
        return current;
      }
      return {
        ...current,
        lastVisibleSnapshot: {
          threadKey: selectedThreadKey,
          environmentId: input.environmentId,
          selectedThread: input.selectedThread,
          threadCwd: input.threadCwd,
          feed: input.selectedThreadFeed,
          contentPresentation: input.contentPresentation,
          activeWorkStartedAt: input.activeWorkStartedAt,
          backgroundWork: input.backgroundWork,
          hasOlderHistory: input.hasOlderHistory,
          olderHistoryMessageCount: input.olderHistoryMessageCount,
          olderHistoryLoading: input.olderHistoryLoading,
        },
      };
    });
  }, [
    activeChatLoadState.phase,
    activeChatLoadState.threadKey,
    input.activeWorkStartedAt,
    input.backgroundWork,
    input.contentPresentation,
    input.environmentId,
    input.hasOlderHistory,
    input.olderHistoryLoading,
    input.olderHistoryMessageCount,
    input.selectedThread,
    input.selectedThreadFeed,
    input.threadCwd,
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

  const displayedFeedSource: ThreadDetailFeedSnapshot =
    activeChatLoadState.phase === "fading-out" && activeChatLoadState.exitingSnapshot !== null
      ? activeChatLoadState.exitingSnapshot
      : {
          threadKey: selectedThreadKey,
          environmentId: input.environmentId,
          selectedThread: input.selectedThread,
          threadCwd: input.threadCwd,
          feed: input.selectedThreadFeed,
          contentPresentation: input.contentPresentation,
          activeWorkStartedAt: input.activeWorkStartedAt,
          backgroundWork: input.backgroundWork,
          hasOlderHistory: input.hasOlderHistory,
          olderHistoryMessageCount: input.olderHistoryMessageCount,
          olderHistoryLoading: input.olderHistoryLoading,
        };

  const canSettleMobileChatLoad =
    (activeChatLoadState.phase === "blank" || activeChatLoadState.phase === "loading-indicator") &&
    displayedFeedSource.contentPresentation.kind === "ready" &&
    (input.threadSyncStatus === undefined ||
      input.threadSyncStatus === "live" ||
      input.threadSyncStatus === "deleted" ||
      input.connectionStateLabel === "available" ||
      input.connectionStateLabel === "offline" ||
      input.connectionStateLabel === "error");

  const visibleThreadSyncPhase: ThreadDetailSyncPhase =
    activeChatLoadState.phase !== "visible" || activeChatLoadState.expired
      ? null
      : input.threadSyncPhase;

  return {
    chatLoadTransitionActive,
    showLoadIndicator: activeChatLoadState.phase === "loading-indicator",
    feedAnimatedStyle,
    handleFeedInitialSettle,
    displayedFeedSource,
    canSettleMobileChatLoad,
    visibleThreadSyncPhase,
  };
}
