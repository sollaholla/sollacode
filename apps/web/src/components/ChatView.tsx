import { markStartupChatMounted } from "~/startupSplash";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";

import {
  CHAT_LOAD_EXPIRATION_MS,
  CHAT_LOAD_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_DELAY_MS,
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  initialChatLoadPhase,
  transitionChatLoadPhase,
  type ChatLoadTransitionPhase,
} from "@t3tools/shared/chatLoadOverlay";
import { prefersReducedMotion } from "./chat/ChatLoadOverlay";
import type { ChatViewContentProps, ChatViewProps } from "./chatView/chatViewTypes";
import { useChatViewThreadState } from "./chatView/useChatViewThreadState";
import { useChatViewTimelineState } from "./chatView/useChatViewTimelineState";
import { useChatViewRightPanel } from "./chatView/useChatViewRightPanel";
import { useChatViewActions } from "./chatView/useChatViewActions";
import { ChatViewLayout } from "./chatView/ChatViewLayout";

function ChatViewContent(props: ChatViewContentProps) {
  const threadState = useChatViewThreadState(props);
  const timelineState = useChatViewTimelineState(props, threadState);
  const rightPanel = useChatViewRightPanel(props, threadState, timelineState);
  const actions = useChatViewActions(props, threadState, timelineState, rightPanel);

  return (
    <ChatViewLayout
      props={props}
      threadState={threadState}
      timelineState={timelineState}
      rightPanel={rightPanel}
      actions={actions}
      renderEmbeddedSideChat={({ environmentId, threadId, embeddedPanelMaximized }) => (
        <ChatViewWithTransition
          key={threadId}
          environmentId={environmentId}
          threadId={threadId}
          routeKind="server"
          reserveTitleBarControlInset={false}
          embeddedSideChat
          embeddedPanelMaximized={embeddedPanelMaximized}
        />
      )}
    />
  );
}

interface ChatSwitchState {
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly targetKey: string;
  readonly targetRouteKind: ChatViewProps["routeKind"];
  readonly exitingRef: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly key: string;
  } | null;
  readonly phase: ChatLoadTransitionPhase;
  readonly expired: boolean;
  readonly transitionId: number;
}

function ChatViewWithTransition(props: ChatViewProps) {
  useLayoutEffect(() => {
    markStartupChatMounted();
  }, []);
  const incomingKey = scopedThreadKey(scopeThreadRef(props.environmentId, props.threadId));
  const [switchState, setSwitchState] = useState<ChatSwitchState>(() => ({
    targetEnvironmentId: props.environmentId,
    targetThreadId: props.threadId,
    targetKey: incomingKey,
    targetRouteKind: props.routeKind,
    exitingRef: null,
    phase: initialChatLoadPhase(
      props.routeKind === "server" && props.skipInitialLoadTransition !== true,
    ),
    expired: false,
    transitionId: 1,
  }));

  let activeSwitchState = switchState;
  if (incomingKey !== switchState.targetKey || props.routeKind !== switchState.targetRouteKind) {
    if (incomingKey === switchState.targetKey) {
      // Same thread promoting between draft and server keeps the visible timeline intact.
      activeSwitchState = {
        ...switchState,
        targetRouteKind: props.routeKind,
        exitingRef: null,
        phase: "visible",
        expired: false,
      };
    } else if (
      props.routeKind === "server" &&
      switchState.phase === "fading-out" &&
      switchState.exitingRef?.key === incomingKey
    ) {
      // Switching back to the thread currently fading out cancels the exit cleanly.
      activeSwitchState = {
        targetEnvironmentId: props.environmentId,
        targetThreadId: props.threadId,
        targetKey: incomingKey,
        targetRouteKind: "server",
        exitingRef: null,
        phase: "visible",
        expired: false,
        transitionId: switchState.transitionId + 1,
      };
    } else if (props.routeKind === "draft") {
      activeSwitchState = {
        targetEnvironmentId: props.environmentId,
        targetThreadId: props.threadId,
        targetKey: incomingKey,
        targetRouteKind: "draft",
        exitingRef: null,
        phase: "visible",
        expired: false,
        transitionId: switchState.transitionId + 1,
      };
    } else {
      const animateExit =
        switchState.targetRouteKind === "server" &&
        (switchState.phase === "visible" ||
          switchState.phase === "loading-indicator" ||
          switchState.phase === "indicator-fading-out") &&
        !prefersReducedMotion();
      const nextPhase = transitionChatLoadPhase(switchState.phase, {
        type: "switch",
        enabled: true,
        animateExit,
      });
      activeSwitchState = {
        targetEnvironmentId: props.environmentId,
        targetThreadId: props.threadId,
        targetKey: incomingKey,
        targetRouteKind: "server",
        exitingRef:
          nextPhase === "fading-out" && switchState.phase === "visible"
            ? {
                environmentId: switchState.targetEnvironmentId,
                threadId: switchState.targetThreadId,
                key: switchState.targetKey,
              }
            : null,
        phase: nextPhase,
        expired: false,
        transitionId: switchState.transitionId + 1,
      };
    }
    setSwitchState(activeSwitchState);
  }

  const awaitingBootstrap = props.routeKind === "server" && props.awaitingBootstrap === true;
  const transitionId = activeSwitchState.transitionId;
  const isFadingOut = activeSwitchState.phase === "fading-out";
  const isIndicatorFadingOut = activeSwitchState.phase === "indicator-fading-out";
  const fadeOutDurationMs =
    activeSwitchState.exitingRef !== null ? CHAT_LOAD_FADE_OUT_MS : CHAT_LOAD_INDICATOR_FADE_OUT_MS;
  const transitionActive =
    activeSwitchState.targetRouteKind === "server" && activeSwitchState.phase !== "visible";

  // Complete the brief fade-out of the previous chat or indicator before settling the next chat.
  useEffect(() => {
    if (!isFadingOut) return;
    const fadeOutTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId || current.phase !== "fading-out") {
          return current;
        }
        return {
          ...current,
          exitingRef: null,
          phase: transitionChatLoadPhase(current.phase, { type: "fade-out-complete" }),
        };
      });
    }, fadeOutDurationMs);
    return () => globalThis.clearTimeout(fadeOutTimer);
  }, [fadeOutDurationMs, isFadingOut, transitionId]);

  // Let "Loading chat" finish fading out to clean blank before fading the settled chat in.
  useEffect(() => {
    if (!isIndicatorFadingOut) return;
    const indicatorFadeOutTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId || current.phase !== "indicator-fading-out") {
          return current;
        }
        return {
          ...current,
          exitingRef: null,
          phase: transitionChatLoadPhase(current.phase, { type: "indicator-fade-out-complete" }),
        };
      });
    }, CHAT_LOAD_INDICATOR_FADE_OUT_MS);
    return () => globalThis.clearTimeout(indicatorFadeOutTimer);
  }, [isIndicatorFadingOut, transitionId]);

  // Run the 1s delayed indicator across the entire active transition.
  useEffect(() => {
    if (!transitionActive) return;
    const indicatorTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId) return current;
        const nextPhase = transitionChatLoadPhase(current.phase, {
          type: "indicator-delay-elapsed",
        });
        return nextPhase === current.phase ? current : { ...current, phase: nextPhase };
      });
    }, CHAT_LOAD_INDICATOR_DELAY_MS);
    return () => {
      globalThis.clearTimeout(indicatorTimer);
    };
  }, [transitionActive, transitionId]);

  // Run the 5s hard expiration only once the environment bootstrap snapshot has arrived,
  // so a slow initial connection does not prematurely drop to NoActiveThreadState.
  useEffect(() => {
    if (!transitionActive || awaitingBootstrap) return;
    const expirationTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId || current.phase === "visible") {
          return current;
        }
        return {
          ...current,
          exitingRef: null,
          phase: transitionChatLoadPhase(current.phase, {
            type: "expired",
            animateIndicatorExit: !prefersReducedMotion(),
          }),
          expired: true,
        };
      });
    }, CHAT_LOAD_EXPIRATION_MS);
    return () => {
      globalThis.clearTimeout(expirationTimer);
    };
  }, [awaitingBootstrap, transitionActive, transitionId]);

  const handleChatTransitionSettle = useCallback((settledThreadKey: string) => {
    setSwitchState((current) => {
      if (current.targetKey !== settledThreadKey) {
        return current;
      }
      const nextPhase = transitionChatLoadPhase(current.phase, {
        type: "settled",
        animateIndicatorExit: !prefersReducedMotion(),
      });
      if (nextPhase === current.phase) {
        return current;
      }
      return {
        ...current,
        exitingRef: null,
        phase: nextPhase,
        expired: false,
      };
    });
  }, []);

  let displayedProps: ChatViewProps = props;
  if (
    activeSwitchState.phase === "fading-out" &&
    activeSwitchState.exitingRef !== null &&
    props.routeKind === "server"
  ) {
    const { artifactId: _artifactId, ...exitingBaseProps } = props;
    displayedProps = {
      ...exitingBaseProps,
      environmentId: activeSwitchState.exitingRef.environmentId,
      threadId: activeSwitchState.exitingRef.threadId,
      routeKind: "server",
      threadSyncPhase: null,
      awaitingBootstrap: false,
    };
  }

  return (
    <ChatViewContent
      {...displayedProps}
      chatTransitionPhase={activeSwitchState.phase}
      chatTransitionExpired={activeSwitchState.expired}
      onChatTransitionSettle={handleChatTransitionSettle}
    />
  );
}

export default function ChatView(props: ChatViewProps) {
  return (
    <DiffWorkerPoolProvider>
      <ChatViewWithTransition {...props} />
    </DiffWorkerPoolProvider>
  );
}
