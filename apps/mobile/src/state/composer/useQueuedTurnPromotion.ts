import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { CommandId, MessageId, type OrchestrationThread } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { uuidv4 } from "../../lib/uuid";
import type { QueuedThreadMessage } from "../thread-outbox-model";
import {
  clearQueuedTurnPromotionRequest,
  collectDeliveredMessageIds,
  hasQueuedTurnSendNow,
  nextQueuedMessageToPromote,
  orderedQueuedTurnPromotionMessageIds,
  queuedMessageAutoPromoteDelayMs,
  queuedTurnMessageIds,
  queuedTurnPromotionOutcome,
  queuedTurnPromotionRequestsAtom,
  requestQueuedTurnPromotion,
} from "../thread-queued-turn-promotion";
import { setPendingConnectionError } from "../use-remote-environment-registry";

export function useQueuedTurnPromotion(input: {
  readonly selectedThreadShell: EnvironmentThreadShell | null;
  readonly selectedThreadDetail: OrchestrationThread | null;
  readonly selectedThreadKey: string | null;
  readonly selectedThreadQueuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly activeWorkStartedAt: string | null;
  readonly activeThreadBusy: boolean;
}) {
  const {
    activeThreadBusy,
    activeWorkStartedAt,
    selectedThreadDetail,
    selectedThreadKey,
    selectedThreadQueuedMessages,
    selectedThreadShell,
  } = input;
  const queuedTurnPromotionRequests = useAtomValue(queuedTurnPromotionRequestsAtom);
  const selectedThread = selectedThreadDetail ?? selectedThreadShell;

  const serverQueuedMessageIds = useMemo(
    () =>
      selectedThreadDetail
        ? queuedTurnMessageIds({
            messages: selectedThreadDetail.messages,
            activities: selectedThreadDetail.activities,
            activeWorkStartedAt,
          })
        : [],
    [activeWorkStartedAt, selectedThreadDetail],
  );
  const localQueuedMessageIds = useMemo(
    () => selectedThreadQueuedMessages.map((message) => message.messageId),
    [selectedThreadQueuedMessages],
  );
  const serverProjectedMessageIds = useMemo(
    () => selectedThreadDetail?.messages.map((message) => message.id) ?? [],
    [selectedThreadDetail],
  );
  const hasQueuedSendNow = hasQueuedTurnSendNow({
    activeThreadBusy,
    providerName: selectedThread?.session?.providerName,
    localQueueCount: selectedThreadQueuedMessages.length,
    serverQueuedCount: serverQueuedMessageIds.length,
  });
  const queuedSendNowMessageIds = useMemo(
    () =>
      orderedQueuedTurnPromotionMessageIds({
        localMessages: selectedThreadQueuedMessages,
        serverMessages: selectedThreadDetail?.messages ?? [],
        serverQueuedMessageIds,
      }),
    [selectedThreadDetail, selectedThreadQueuedMessages, serverQueuedMessageIds],
  );
  const queuedTurnPromotionState =
    selectedThreadKey !== null ? queuedTurnPromotionRequests[selectedThreadKey] : undefined;
  const queuedMessagePromotionInFlight = queuedTurnPromotionState !== undefined;
  const deliveredQueuedMessageIds = useMemo(
    () => collectDeliveredMessageIds(selectedThreadDetail?.activities ?? []),
    [selectedThreadDetail],
  );
  const awaitingQueuedDeliveryIdsRef = useRef<string[]>([]);
  const [queuedGrokDrainActive, setQueuedGrokDrainActive] = useState(false);
  const isPromotingQueuedMessages =
    queuedMessagePromotionInFlight || (queuedGrokDrainActive && hasQueuedSendNow);

  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = [];
    setQueuedGrokDrainActive(false);
  }, [selectedThreadKey]);

  useEffect(() => {
    if (!selectedThreadShell || !selectedThreadDetail || !queuedTurnPromotionState) {
      return;
    }
    const outcome = queuedTurnPromotionOutcome({
      state: queuedTurnPromotionState,
      projectedMessageIds: serverProjectedMessageIds,
      activities: selectedThreadDetail.activities,
    });
    if (outcome === null) return;
    clearQueuedTurnPromotionRequest(queuedTurnPromotionState);
    if (outcome.status === "failed") {
      setQueuedGrokDrainActive(false);
      awaitingQueuedDeliveryIdsRef.current = [];
      setPendingConnectionError(outcome.detail);
    }
  }, [
    queuedTurnPromotionState,
    selectedThreadDetail,
    selectedThreadShell,
    serverProjectedMessageIds,
  ]);

  const onPromoteQueuedMessages = useCallback(() => {
    if (!selectedThreadShell || !hasQueuedSendNow) return;
    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedSendNowMessageIds,
      deliveredMessageIds: deliveredQueuedMessageIds,
      promotionInFlight: queuedMessagePromotionInFlight,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return;
    awaitingQueuedDeliveryIdsRef.current = [nextMessageId];
    setQueuedGrokDrainActive(true);
    requestQueuedTurnPromotion({
      commandId: CommandId.make(uuidv4()),
      environmentId: selectedThreadShell.environmentId,
      messageIds: [MessageId.make(nextMessageId)],
      serverProjectionRequiredMessageIds: localQueuedMessageIds.some(
        (messageId) => messageId === nextMessageId,
      )
        ? [MessageId.make(nextMessageId)]
        : [],
      threadId: selectedThreadShell.id,
    });
  }, [
    deliveredQueuedMessageIds,
    hasQueuedSendNow,
    localQueuedMessageIds,
    queuedMessagePromotionInFlight,
    queuedSendNowMessageIds,
    selectedThreadShell,
  ]);

  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = awaitingQueuedDeliveryIdsRef.current.filter(
      (messageId) => !deliveredQueuedMessageIds.has(messageId),
    );
    if (!hasQueuedSendNow && awaitingQueuedDeliveryIdsRef.current.length === 0) {
      if (queuedGrokDrainActive) setQueuedGrokDrainActive(false);
      return;
    }
    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedSendNowMessageIds,
      deliveredMessageIds: deliveredQueuedMessageIds,
      promotionInFlight: queuedMessagePromotionInFlight,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return;
    const delayMs = queuedMessageAutoPromoteDelayMs(queuedGrokDrainActive);
    const timer = setTimeout(() => {
      onPromoteQueuedMessages();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    deliveredQueuedMessageIds,
    hasQueuedSendNow,
    onPromoteQueuedMessages,
    queuedGrokDrainActive,
    queuedMessagePromotionInFlight,
    queuedSendNowMessageIds,
  ]);

  return {
    serverQueuedMessageCount: serverQueuedMessageIds.length,
    hasQueuedSendNow,
    isPromotingQueuedMessages,
    onPromoteQueuedMessages,
  };
}
