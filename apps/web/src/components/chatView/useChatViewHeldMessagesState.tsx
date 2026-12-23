import {
  type EnvironmentId,
  MessageId,
  type OrchestrationThreadActivity,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import {
  isBackgroundHeldMessageId,
  isHeldMessageId,
  removedHeldMessageIds,
} from "@t3tools/shared/heldMessages";
import {
  LoaderCircleIcon,
  PencilIcon,
  RotateCcwIcon,
  SendHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { AssetUrlState } from "../../assets/assetUrls";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  derivePromotedQueuedMessageIds,
  deriveSteeredQueuedMessageIds,
  deriveUnsentMessage,
} from "../../messageDelivery";
import type { ChatMessage, SessionPhase, ThreadShell } from "../../types";
import { heldMessageQueue } from "../chat/heldMessageQueue";
import { QueuedMessagesChip } from "../chat/QueuedMessagesChip";
import { queuedSendNowStore } from "../chat/queuedSendNowState";
import {
  deriveQueuedGrokMessageIds,
  describeQueuedMessageActionError,
  expireStaleQueuedMessagePromotion,
  isHeldMessageStillQueued,
  QUEUED_MESSAGE_PROMOTION_STALE_MS,
  settleQueuedMessagePromotion,
} from "../ChatView.logic";
import { Button } from "../ui/button";
import type { ChatViewThreadState } from "./useChatViewThreadState";

export interface UseChatViewHeldMessagesStateOptions {
  readonly phase: SessionPhase;
  readonly threadActivities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly receiptedMessageIds: ReadonlySet<string>;
  readonly steerTargetTurnId: TurnId | null;
  readonly serverMessages: ReadonlyArray<ChatMessage> | undefined;
  readonly serverAttachmentStateById: ReadonlyMap<string, AssetUrlState>;
  readonly timelineMessages: ReadonlyArray<ChatMessage>;
  readonly pendingMessageIds: ReadonlySet<string>;
  readonly deliveredMessageIds: ReadonlySet<string>;
  readonly withdrawnPromptIds: ReadonlySet<string>;
  readonly newestUserMessageId: MessageId | null;
  readonly isWorking: boolean;
  readonly activeWorkStartedAt: string | null;
  readonly serverPendingWork: ThreadShell["pendingWork"] | undefined;
  readonly hasRunningBackgroundTask: boolean;
  readonly setThreadError: (targetThreadId: ThreadId | null, error: string | null) => void;
}

/**
 * Manages held/queued composer messages, force-send / edit / cancel actions,
 * queued Grok drain tracking, unsent message detection, and the QueuedMessages
 * popover chip.
 */
export function useChatViewHeldMessagesState(
  threadState: ChatViewThreadState,
  options: UseChatViewHeldMessagesStateOptions,
) {
  const {
    phase,
    threadActivities,
    receiptedMessageIds,
    steerTargetTurnId,
    serverMessages,
    serverAttachmentStateById,
    timelineMessages,
    pendingMessageIds,
    deliveredMessageIds,
    withdrawnPromptIds,
    newestUserMessageId,
    isWorking,
    activeWorkStartedAt,
    serverPendingWork,
    hasRunningBackgroundTask,
    setThreadError,
  } = options;
  const {
    environmentId,
    threadId,
    removeQueuedMessage,
    sendQueuedMessageNow,
    queuedMessagePromotionPhasesRef,
    setQueuedMessagePromotionPhases,
    setComposerDraftPrompt,
    addComposerDraftImages,
    isPhonePortraitViewport,
    activeThread,
    activeThreadKey,
    activeQueuedMessagePromotionState,
    queuedMessagePromotionInFlight,
    activeThreadRef,
    activeSessionProviderDriver,
  } = threadState;

  const heldMessages = heldMessageQueue.store((state) => state.messages);
  const removedQueueIds = removedHeldMessageIds(threadActivities);
  const sentQueueIds = new Set([
    ...receiptedMessageIds,
    ...derivePromotedQueuedMessageIds(threadActivities),
    // Handed to the running turn: it shows as sent in the chat (one check
    // until the agent reads it), as it already does after a reload.
    ...deriveSteeredQueuedMessageIds(threadActivities, steerTargetTurnId),
  ]);
  const serverHeldMessages = (serverMessages ?? []).filter(
    (message) =>
      isHeldMessageId(message.id) &&
      isHeldMessageStillQueued({
        message,
        removedMessageIds: removedQueueIds,
        settledMessageIds: sentQueueIds,
      }),
  );
  const threadHeldMessages = [
    ...heldMessages.filter((message) => message.threadKey === activeThreadKey),
    ...serverHeldMessages.map((message) => ({
      id: message.id,
      text: message.text,
      attachmentCount: message.attachments?.length ?? 0,
      status: "queued" as const,
      error: undefined,
    })),
  ];
  // Show the sender where a queued message went without opening the popover
  // in every chat a storage cleanup request was sent to.
  const queuedCount = threadHeldMessages.filter(
    (message) => !isProjectStorageCleanupMessageId(message.id),
  ).length;
  const queuedSeenRef = useRef({ threadKey: activeThreadKey, count: queuedCount });
  const [queuedReveal, setQueuedReveal] = useState<{
    readonly threadKey: string | null;
    readonly seq: number;
  }>({ threadKey: null, seq: 0 });
  useEffect(() => {
    const seen = queuedSeenRef.current;
    queuedSeenRef.current = { threadKey: activeThreadKey, count: queuedCount };
    if (seen.threadKey !== activeThreadKey) {
      setQueuedReveal({ threadKey: null, seq: 0 });
      return;
    }
    if (queuedCount <= seen.count) return;
    setQueuedReveal((current) => ({
      threadKey: activeThreadKey,
      seq: current.threadKey === activeThreadKey ? current.seq + 1 : 1,
    }));
  }, [activeThreadKey, queuedCount]);

  const removeHeldMessage = async (id: string, edit = false) => {
    const message = serverHeldMessages.find((entry) => entry.id === id);
    if (!message) return edit ? heldMessageQueue.edit(id) : heldMessageQueue.remove(id);
    // Edit gathers what it needs, asks the server to take the message back, and
    // only then fills the composer. Filling it first left the words both in the
    // composer and with the agent whenever the server had already handed the
    // message to the running turn and refused.
    const restoredImages: Array<{ readonly previewUrl: string }> = [];
    try {
      const images =
        edit && activeThreadRef
          ? await Promise.all(
              (message.attachments ?? []).map(async (attachment) => {
                const state = serverAttachmentStateById.get(attachment.id);
                if (state?._tag === "Failure") {
                  throw new Error(
                    "Could not restore attachment. The queued message is still saved.",
                  );
                }
                const url = state?._tag === "Success" ? state.url : null;
                if (!url) throw new Error("Attachment is still loading. Please try again.");
                const response = await fetch(url);
                if (!response.ok)
                  throw new Error(
                    "Could not restore attachment. The queued message is still saved.",
                  );
                const blob = await response.blob();
                const image = {
                  ...attachment,
                  previewUrl: URL.createObjectURL(blob),
                  file: new File([blob], attachment.name, { type: attachment.mimeType }),
                };
                restoredImages.push(image);
                return image;
              }),
            )
          : [];
      const result = await removeQueuedMessage({
        environmentId,
        input: { threadId, messageId: message.id },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      if (edit && activeThreadRef) {
        const current = useComposerDraftStore.getState().getComposerDraft(activeThreadRef);
        setComposerDraftPrompt(
          activeThreadRef,
          [current?.prompt, message.text].filter(Boolean).join("\n\n"),
        );
        addComposerDraftImages(activeThreadRef, images);
      }
      queuedSendNowStore.clear(id);
      // A cancel that worked retires whatever the last one said, so a failure
      // from before this one succeeded stops sitting on the thread.
      setThreadError(threadId, null);
    } catch (error) {
      for (const image of restoredImages) URL.revokeObjectURL(image.previewUrl);
      setThreadError(threadId, describeQueuedMessageActionError(error));
    }
  };

  // Ids whose force-send / send-again request is in flight. Survives popover
  // close, rerenders, and thread switches until the message leaves the queue
  // (or the stale timeout fires), preventing rapid repeat clicks while showing
  // a live loading indicator.
  const queuedSendNowEntries = queuedSendNowStore.store((state) => state.entries);
  const sendingNowIdSet = useMemo(() => {
    const ids = new Set<string>();
    if (activeThreadKey === null) return ids;
    for (const entry of Object.values(queuedSendNowEntries)) {
      if (entry.threadKey === activeThreadKey) ids.add(entry.messageId);
    }
    return ids;
  }, [activeThreadKey, queuedSendNowEntries]);

  const sendHeldMessageNow = async (
    id: string,
    failureMessage = "Could not send the queued message now.",
    timeoutMessage = "Queued message didn't send in time. Try Send now again, or press Stop first.",
    target?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly threadKey: string;
    },
  ) => {
    const resolvedEnvironmentId = target?.environmentId ?? environmentId;
    const resolvedThreadId = target?.threadId ?? threadId;
    const resolvedThreadKey = target?.threadKey ?? activeThreadKey;
    if ((!target && !activeThread) || resolvedThreadKey === null) return;
    const localHeld =
      resolvedThreadKey === activeThreadKey
        ? heldMessages.find((entry) => entry.id === id)
        : undefined;
    if (localHeld) {
      if (localHeld.status === "failed") heldMessageQueue.retry(id);
      return;
    }
    if (
      !queuedSendNowStore.begin({
        threadKey: resolvedThreadKey,
        messageId: id,
        timeoutMessage,
      })
    ) {
      return;
    }
    try {
      const result = await sendQueuedMessageNow({
        environmentId: resolvedEnvironmentId,
        input: { threadId: resolvedThreadId, messageId: MessageId.make(id) },
      });
      if (result._tag === "Failure") {
        queuedSendNowStore.clear(id);
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }
      setThreadError(resolvedThreadId, null);
      queuedSendNowStore.markAwaitingDelivery(id);
    } catch (error) {
      queuedSendNowStore.clear(id);
      setThreadError(resolvedThreadId, error instanceof Error ? error.message : failureMessage);
    }
  };

  const sendingNowQueuedCount = threadHeldMessages.filter(
    (message) => message.status === "sending" || sendingNowIdSet.has(message.id),
  ).length;

  const queuedMessagesChip =
    activeThreadKey === null || threadHeldMessages.length === 0 ? null : (
      <QueuedMessagesChip
        key={activeThreadKey}
        revealSeq={queuedReveal.threadKey === activeThreadKey ? queuedReveal.seq : 0}
        count={threadHeldMessages.length}
        failedCount={threadHeldMessages.filter((message) => message.status === "failed").length}
        sendingCount={sendingNowQueuedCount}
        status={
          sendingNowQueuedCount > 0
            ? phase === "running"
              ? "Stopping current work to send…"
              : "Sending queued message…"
            : hasRunningBackgroundTask &&
                threadHeldMessages.some((message) => isBackgroundHeldMessageId(message.id))
              ? "Waiting for background work"
              : queuedCount === 0
                ? "Waiting to deliver cleanup"
                : phase === "running"
                  ? "Joining the running turn"
                  : "Sends when the current work finishes"
        }
      >
        {(closeQueuedMessages) => (
          <>
            {threadHeldMessages.map((message, index) => {
              const isSendingNow = message.status === "sending" || sendingNowIdSet.has(message.id);
              return (
                <div
                  key={message.id}
                  className="group flex items-start gap-2 rounded-lg border border-border/60 bg-card/60 p-2"
                  role="status"
                >
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-muted text-[10px] tabular-nums text-muted-foreground">
                    {index + 1}
                  </span>
                  <span className="sr-only">
                    {isSendingNow
                      ? "Sending"
                      : message.status === "failed"
                        ? "Send failed"
                        : "Queued"}
                  </span>
                  <span
                    className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-relaxed line-clamp-3"
                    title={message.error ?? message.text}
                  >
                    {message.error ?? (message.text || "Attachment")}
                  </span>
                  {message.attachmentCount > 0 && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {message.attachmentCount} attachment{message.attachmentCount === 1 ? "" : "s"}
                    </span>
                  )}
                  {message.status === "failed" && (
                    <Button
                      variant="ghost"
                      size="xs"
                      className={isPhonePortraitViewport ? "px-1.5" : undefined}
                      onClick={() => heldMessageQueue.retry(message.id)}
                      title="Retry"
                    >
                      {isPhonePortraitViewport ? (
                        <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                      ) : null}
                      <span className={isPhonePortraitViewport ? "sr-only" : undefined}>Retry</span>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    className={isPhonePortraitViewport ? "px-1.5" : undefined}
                    disabled={isSendingNow}
                    aria-busy={isSendingNow || undefined}
                    onClick={() => void sendHeldMessageNow(message.id)}
                    title="Interrupt current work and send queued messages in order. Earlier messages go first."
                  >
                    {isSendingNow ? (
                      <LoaderCircleIcon
                        className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : isPhonePortraitViewport ? (
                      <SendHorizontalIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : null}
                    <span className={isPhonePortraitViewport ? "sr-only" : undefined}>
                      {isSendingNow ? "Sending…" : "Send now"}
                    </span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    className={isPhonePortraitViewport ? "px-1.5" : undefined}
                    disabled={isSendingNow}
                    onClick={() => {
                      // Edit moves the message into the composer, so the popup gets
                      // out of the way of where it went.
                      closeQueuedMessages();
                      void removeHeldMessage(message.id, true);
                    }}
                    title="Edit"
                  >
                    {isPhonePortraitViewport ? (
                      <PencilIcon className="size-3.5" aria-hidden="true" />
                    ) : null}
                    <span className={isPhonePortraitViewport ? "sr-only" : undefined}>Edit</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    className={isPhonePortraitViewport ? "px-1.5" : undefined}
                    disabled={message.status === "sending"}
                    onClick={() => void removeHeldMessage(message.id)}
                    title="Cancel"
                  >
                    {isPhonePortraitViewport ? (
                      <XIcon className="size-3.5" aria-hidden="true" />
                    ) : null}
                    <span className={isPhonePortraitViewport ? "sr-only" : undefined}>Cancel</span>
                  </Button>
                </div>
              );
            })}
          </>
        )}
      </QueuedMessagesChip>
    );

  const promotedQueuedGrokMessageIds = useMemo(
    () => derivePromotedQueuedMessageIds(threadActivities),
    [threadActivities],
  );
  const queuedGrokMessageIds = useMemo(
    () =>
      deriveQueuedGrokMessageIds({
        activeSessionProviderDriver,
        phase,
        messages: timelineMessages,
        activeWorkStartedAt,
        promotedMessageIds: promotedQueuedGrokMessageIds,
        pendingMessageIds,
        deliveredMessageIds,
      }),
    [
      activeSessionProviderDriver,
      activeWorkStartedAt,
      deliveredMessageIds,
      pendingMessageIds,
      phase,
      promotedQueuedGrokMessageIds,
      timelineMessages,
    ],
  );
  const hasQueuedGrokMessages = queuedGrokMessageIds.length > 0;
  const queuedGrokMessageIdsRef = useRef(queuedGrokMessageIds);
  const deliveredMessageIdsRef = useRef(deliveredMessageIds);
  useLayoutEffect(() => {
    queuedGrokMessageIdsRef.current = queuedGrokMessageIds;
    deliveredMessageIdsRef.current = deliveredMessageIds;
  }, [deliveredMessageIds, queuedGrokMessageIds]);
  const awaitingQueuedDeliveryIdsRef = useRef<string[]>([]);
  const [queuedGrokDrainActive, setQueuedGrokDrainActive] = useState(false);
  const isPromotingQueuedMessages =
    queuedMessagePromotionInFlight || (queuedGrokDrainActive && hasQueuedGrokMessages);
  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = [];
    setQueuedGrokDrainActive(false);
  }, [activeThreadKey]);

  // A turn-start that failed for good leaves the newest message persisted but
  // never sent; the row says so and offers Send again instead of "Queued".
  const unsentMessage = useMemo(() => {
    const index = timelineMessages.findLastIndex((message) => message.id === newestUserMessageId);
    const message = timelineMessages[index];
    return deriveUnsentMessage({
      activities: threadActivities,
      newestUserMessage: message,
      delivered: deliveredMessageIds,
      withdrawn: withdrawnPromptIds,
      deliveryInFlight:
        isWorking ||
        (serverPendingWork ?? null) !== null ||
        (message !== undefined && pendingMessageIds.has(message.id)),
      answeredAfter: timelineMessages.slice(index + 1).some((entry) => entry.role === "assistant"),
    });
  }, [
    deliveredMessageIds,
    isWorking,
    newestUserMessageId,
    pendingMessageIds,
    serverPendingWork,
    threadActivities,
    timelineMessages,
    withdrawnPromptIds,
  ]);
  // The timeline's row context is memoized; a fresh callback every render
  // would re-render every row.
  const sendHeldMessageNowRef = useRef(sendHeldMessageNow);
  useLayoutEffect(() => {
    sendHeldMessageNowRef.current = sendHeldMessageNow;
  }, [sendHeldMessageNow]);
  const sendUnsentMessageAgain = useCallback(
    (
      messageId: MessageId,
      target?: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly threadKey: string;
      },
    ) =>
      void sendHeldMessageNowRef.current(
        messageId,
        "Could not send the message again.",
        "Message didn't start sending in time. Try Send again.",
        target,
      ),
    [],
  );

  useEffect(() => {
    if (activeThreadKey === null || serverMessages === undefined) return;
    const stillPendingIds = new Set<string>();
    for (const message of serverHeldMessages) stillPendingIds.add(message.id);
    if (unsentMessage !== null) stillPendingIds.add(unsentMessage.messageId);
    queuedSendNowStore.reconcile(activeThreadKey, stillPendingIds);
  }, [activeThreadKey, queuedSendNowEntries, serverHeldMessages, serverMessages, unsentMessage]);

  useEffect(() => {
    if (!activeThread || activeThreadKey === null) return;
    const delayMs = queuedSendNowStore.nextExpiryDelayMs(activeThreadKey, Date.now());
    if (delayMs === null) return;
    const targetThreadId = activeThread.id;
    const targetThreadKey = activeThreadKey;
    const timer = window.setTimeout(() => {
      const expired = queuedSendNowStore.expireStale(targetThreadKey, Date.now());
      const message = expired[0]?.timeoutMessage;
      if (message) setThreadError(targetThreadId, message);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [activeThread, activeThreadKey, queuedSendNowEntries, setThreadError]);

  useEffect(() => {
    if (
      !activeThread ||
      !activeThreadKey ||
      activeQueuedMessagePromotionState?.phase !== "awaiting-projection"
    ) {
      return;
    }
    const outcome = settleQueuedMessagePromotion({
      phasesRef: queuedMessagePromotionPhasesRef,
      setPhases: setQueuedMessagePromotionPhases,
      threadKey: activeThreadKey,
      activities: threadActivities,
    });
    if (outcome?.status === "failed") {
      setQueuedGrokDrainActive(false);
      awaitingQueuedDeliveryIdsRef.current = [];
      setThreadError(activeThread.id, outcome.detail);
    }
  }, [
    activeQueuedMessagePromotionState?.phase,
    activeThread,
    activeThreadKey,
    queuedMessagePromotionPhasesRef,
    setQueuedMessagePromotionPhases,
    setThreadError,
    threadActivities,
  ]);

  useEffect(() => {
    if (!activeThread || !activeThreadKey || activeQueuedMessagePromotionState === undefined) {
      return;
    }
    const remainingMs =
      QUEUED_MESSAGE_PROMOTION_STALE_MS -
      (Date.now() - activeQueuedMessagePromotionState.startedAtMs);
    const timer = window.setTimeout(
      () => {
        const outcome = expireStaleQueuedMessagePromotion({
          phasesRef: queuedMessagePromotionPhasesRef,
          setPhases: setQueuedMessagePromotionPhases,
          threadKey: activeThreadKey,
          nowMs: Date.now(),
        });
        if (outcome?.status === "failed") {
          setQueuedGrokDrainActive(false);
          awaitingQueuedDeliveryIdsRef.current = [];
          setThreadError(activeThread.id, outcome.detail);
        }
      },
      Math.max(0, remainingMs),
    );
    return () => window.clearTimeout(timer);
  }, [
    activeQueuedMessagePromotionState,
    activeThread,
    activeThreadKey,
    queuedMessagePromotionPhasesRef,
    setQueuedMessagePromotionPhases,
    setThreadError,
  ]);

  return {
    heldMessages,
    removedQueueIds,
    sentQueueIds,
    serverHeldMessages,
    threadHeldMessages,
    queuedCount,
    queuedSeenRef,
    queuedReveal,
    setQueuedReveal,
    removeHeldMessage,
    queuedSendNowEntries,
    sendingNowIdSet,
    sendHeldMessageNow,
    sendingNowQueuedCount,
    queuedMessagesChip,
    promotedQueuedGrokMessageIds,
    queuedGrokMessageIds,
    hasQueuedGrokMessages,
    queuedGrokMessageIdsRef,
    deliveredMessageIdsRef,
    awaitingQueuedDeliveryIdsRef,
    queuedGrokDrainActive,
    setQueuedGrokDrainActive,
    isPromotingQueuedMessages,
    unsentMessage,
    sendHeldMessageNowRef,
    sendUnsentMessageAgain,
  };
}
