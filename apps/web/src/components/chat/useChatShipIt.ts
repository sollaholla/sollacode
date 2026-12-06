import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  backgroundHeldMessageId,
  type backgroundSendInterruption,
} from "@t3tools/shared/heldMessages";
import {
  advanceAutoShipCelebrationTracker,
  createAutoShipCelebrationTracker,
  deriveActiveShipItCta,
  makeShipItMessageId,
  type ShipItCtaItem,
} from "@t3tools/shared/shipIt";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { newMessageId } from "~/lib/utils";
import type { ThreadSyncPhase } from "../../threadSync";
import type { ChatMessage, Thread } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { formatOutgoingPrompt } from "./chatViewHelpers";
import type { ShipItRocketLaunch } from "./ShipItRocketOverlay";
import { useLatestRef } from "~/hooks/useLatestRef";

const DISMISSED_SHIP_IT_STORAGE_KEY = "t3code:dismissed-ship-it-ctas:v1";

export interface UseChatShipItInput {
  readonly environmentId: EnvironmentId;
  readonly activeThread: Thread | null | undefined;
  readonly activeThreadKey: string | null;
  readonly activeThreadKeyRef: RefObject<string | null>;
  readonly isServerThread: boolean;
  readonly threadSyncPhase: ThreadSyncPhase | null;
  readonly threadActivities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly recoveredSendMessages: ReadonlyArray<ChatMessage>;
  readonly activeProviderAuthenticationPaused: boolean;
  readonly isSendBusy: boolean;
  readonly isConnecting: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly canQueueLocalMessage: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly sendInFlightRef: RefObject<boolean>;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly backgroundInterruptionFor: (
    modelSelection: ModelSelection,
    outgoingText: string,
  ) => ReturnType<typeof backgroundSendInterruption>;
  readonly prepareTimelineForSend: (messageId: MessageId) => void;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  readonly startThreadTurn: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly commandId?: CommandId;
      readonly threadId: ThreadId;
      readonly message: {
        readonly messageId: MessageId;
        readonly role: "user";
        readonly text: string;
        readonly attachments: [];
      };
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly createdAt: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}

export interface ChatShipItState {
  readonly activeShipItCta: ShipItCtaItem | null;
  readonly shipItRocketLaunch: ShipItRocketLaunch | null;
  readonly dismissShipItCta: (ctaId: string) => void;
  readonly onConfirmShipIt: (cta: ShipItCtaItem, originX: number | null) => Promise<boolean>;
  readonly handleShipItRocketComplete: (launchId: number) => void;
}

/**
 * Manages "Ship it" CTA derivation, bounded localStorage dismissal persistence,
 * turn dispatch, and auto-ship rocket celebration tracking for the active chat.
 */
export function useChatShipIt(input: UseChatShipItInput): ChatShipItState {
  const {
    environmentId,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    isServerThread,
    threadSyncPhase,
    threadActivities,
    recoveredSendMessages,
    activeProviderAuthenticationPaused,
    isSendBusy,
    isConnecting,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    runtimeMode,
    interactionMode,
    sendInFlightRef,
    composerRef,
    backgroundInterruptionFor,
    prepareTimelineForSend,
    setThreadError,
    startThreadTurn,
  } = input;

  // Dismissed "Ship it" CTA ids persisted in localStorage (bounded to 100 entries)
  // so dismissing a deploy CTA survives reload without resurfacing.
  const [dismissedShipItCtaIds, setDismissedShipItCtaIds] = useState<ReadonlySet<string>>(() => {
    try {
      const raw = window.localStorage.getItem(DISMISSED_SHIP_IT_STORAGE_KEY);
      if (!raw) return new Set<string>();
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? new Set(parsed.filter((entry): entry is string => typeof entry === "string").slice(-100))
        : new Set<string>();
    } catch {
      return new Set<string>();
    }
  });

  const [shipItRocketLaunch, setShipItRocketLaunch] = useState<ShipItRocketLaunch | null>(null);
  const shipItLaunchSeqRef = useRef(0);
  const autoShipTrackerRef = useRef(createAutoShipCelebrationTracker(null));

  useEffect(() => {
    setShipItRocketLaunch(null);
    autoShipTrackerRef.current = createAutoShipCelebrationTracker(activeThreadKey);
  }, [activeThreadKey]);

  useEffect(() => {
    const result = advanceAutoShipCelebrationTracker(autoShipTrackerRef.current, {
      threadKey: activeThreadKey,
      ready: Boolean(activeThread) && threadSyncPhase === null,
      activities: threadActivities,
    });
    autoShipTrackerRef.current = result.tracker;
    if (result.triggerCta !== null) {
      shipItLaunchSeqRef.current += 1;
      setShipItRocketLaunch({ id: shipItLaunchSeqRef.current, originX: null });
    }
  }, [activeThread, activeThreadKey, threadActivities, threadSyncPhase]);

  const dismissShipItCta = useCallback((ctaId: string) => {
    setDismissedShipItCtaIds((current) => {
      if (current.has(ctaId)) return current;
      let storedIds: string[] = [];
      try {
        const raw = window.localStorage.getItem(DISMISSED_SHIP_IT_STORAGE_KEY);
        if (raw) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            storedIds = parsed.filter((entry): entry is string => typeof entry === "string");
          }
        }
      } catch {
        // Ignore storage read errors.
      }
      const nextList = Array.from(new Set([...storedIds, ...current, ctaId])).slice(-100);
      try {
        window.localStorage.setItem(DISMISSED_SHIP_IT_STORAGE_KEY, JSON.stringify(nextList));
      } catch {
        // Best-effort persistence.
      }
      return new Set(nextList);
    });
  }, []);

  const activeShipItCta = useMemo(() => {
    if (!activeThread) return null;
    const serverMessageIds = new Set<string>(activeThread.messages.map((message) => message.id));
    const combinedMessages = [
      ...activeThread.messages,
      ...recoveredSendMessages.filter((message) => !serverMessageIds.has(message.id)),
    ];
    return deriveActiveShipItCta({
      activities: threadActivities,
      messages: combinedMessages,
      dismissedCtaIds: dismissedShipItCtaIds,
    });
  }, [activeThread, dismissedShipItCtaIds, recoveredSendMessages, threadActivities]);

  const onConfirmShipItImpl = async (
    cta: ShipItCtaItem,
    originX: number | null,
  ): Promise<boolean> => {
    const targetThreadKey = activeThreadKey;
    if (
      !activeThread ||
      !isServerThread ||
      activeProviderAuthenticationPaused ||
      isSendBusy ||
      isConnecting ||
      (activeEnvironmentUnavailable && !canQueueLocalMessage) ||
      sendInFlightRef.current
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Could not ship yet",
          description: "Wait for the current send or connection state to settle, then try again.",
        }),
      );
      return false;
    }
    const sendCtx = composerRef.current?.getSendContext();
    const shipModelSelection = sendCtx?.selectedModelSelection ?? activeThread.modelSelection;
    const outgoingText = sendCtx
      ? formatOutgoingPrompt({
          provider: sendCtx.selectedProvider,
          model: sendCtx.selectedModel,
          models: sendCtx.selectedProviderModels,
          effort: sendCtx.selectedPromptEffort,
          text: cta.prompt,
        })
      : cta.prompt;

    const shipInterruption = backgroundInterruptionFor(shipModelSelection, outgoingText);
    const holdShip = shipInterruption !== null;
    const baseShipMessageId = makeShipItMessageId(cta.ctaId, newMessageId());
    const shipMessageId = MessageId.make(
      shipInterruption
        ? backgroundHeldMessageId(baseShipMessageId, shipInterruption)
        : baseShipMessageId,
    );
    const createdAt = new Date().toISOString();
    sendInFlightRef.current = true;
    try {
      if (!holdShip) {
        prepareTimelineForSend(shipMessageId);
      }
      setThreadError(activeThread.id, null);
      const result = await startThreadTurn({
        environmentId,
        input: {
          ...(holdShip ? { commandId: CommandId.make(`queue:${shipMessageId}`) } : {}),
          threadId: activeThread.id,
          message: {
            messageId: shipMessageId,
            role: "user",
            text: outgoingText,
            attachments: [],
          },
          modelSelection: shipModelSelection,
          runtimeMode,
          interactionMode,
          createdAt,
        },
      });
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not send Ship it",
            description: error instanceof Error ? error.message : "Try again.",
          }),
        );
        return false;
      }
      dismissShipItCta(cta.ctaId);
      if (activeThreadKeyRef.current === targetThreadKey) {
        shipItLaunchSeqRef.current += 1;
        setShipItRocketLaunch({ id: shipItLaunchSeqRef.current, originX });
      }
      return true;
    } finally {
      sendInFlightRef.current = false;
    }
  };

  const onConfirmShipItImplRef = useLatestRef(onConfirmShipItImpl);
  const onConfirmShipIt = useCallback(
    (cta: ShipItCtaItem, originX: number | null) => onConfirmShipItImplRef.current(cta, originX),
    [],
  );

  const handleShipItRocketComplete = useCallback((launchId: number) => {
    setShipItRocketLaunch((current) => (current?.id === launchId ? null : current));
  }, []);

  return {
    activeShipItCta,
    shipItRocketLaunch,
    dismissShipItCta,
    onConfirmShipIt,
    handleShipItRocketComplete,
  };
}
