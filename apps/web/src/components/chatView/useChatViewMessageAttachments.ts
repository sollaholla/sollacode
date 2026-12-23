import { type MessageId, type OrchestrationThreadActivity } from "@t3tools/contracts";
import { isHeldMessageId, removedHeldMessageIds } from "@t3tools/shared/heldMessages";
import { useCallback, useEffect, useMemo } from "react";

import { displayAssetThumbnailUrl, useAssetUrlStates } from "../../assets/assetUrls";
import {
  derivePromotedQueuedMessageIds,
  deriveSteeredQueuedMessageIds,
  deriveWithdrawnPromptIds,
  expandDeliveredMessageIds,
} from "../../messageDelivery";
import { type ChatMessage } from "../../types";
import { buildVoiceTranscriptConversationContext } from "../../voiceTranscriptCorrection";
import { acknowledgeableSendCommandIds } from "../chat/pendingSends";
import {
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
  wasHeldMessageDelivered,
} from "../ChatView.logic";
import { NO_PENDING_MESSAGE_IDS } from "./chatViewTypes";
import type { ChatViewThreadState } from "./useChatViewThreadState";

export interface UseChatViewMessageAttachmentsOptions {
  readonly receiptedMessageIds: ReadonlySet<string>;
  readonly threadActivities: ReadonlyArray<OrchestrationThreadActivity>;
}

/**
 * Resolves server attachment URLs, smooth blob-to-server image preview
 * handoffs, outbox acknowledgements, and the merged timeline message list
 * along with pending/delivered message ID sets.
 */
export function useChatViewMessageAttachments(
  threadState: ChatViewThreadState,
  options: UseChatViewMessageAttachmentsOptions,
) {
  const { receiptedMessageIds, threadActivities } = options;
  const {
    environmentId,
    threadId,
    optimisticUserMessages,
    optimisticUserMessagesRef,
    attachmentPreviewHandoffByMessageId,
    setAttachmentPreviewHandoffByMessageId,
    attachmentPreviewHandoffByMessageIdRef,
    attachmentPreviewPromotionInFlightByMessageIdRef,
    activeThread,
    pendingSends,
    recoveredSendMessages,
    updateOutboxMessage,
  } = threadState;

  useEffect(() => {
    attachmentPreviewHandoffByMessageIdRef.current = attachmentPreviewHandoffByMessageId;
  }, [attachmentPreviewHandoffByMessageId, attachmentPreviewHandoffByMessageIdRef]);

  const clearAttachmentPreviewHandoff = useCallback(
    (messageId: MessageId, previewUrls?: ReadonlyArray<string>) => {
      delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
      const currentPreviewUrls =
        previewUrls ?? attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
      setAttachmentPreviewHandoffByMessageId((existing) => {
        if (!(messageId in existing)) {
          return existing;
        }
        const next = { ...existing };
        delete next[messageId];
        attachmentPreviewHandoffByMessageIdRef.current = next;
        return next;
      });
      for (const previewUrl of currentPreviewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    },
    [
      attachmentPreviewHandoffByMessageIdRef,
      attachmentPreviewPromotionInFlightByMessageIdRef,
      setAttachmentPreviewHandoffByMessageId,
    ],
  );

  const clearAttachmentPreviewHandoffs = useCallback(() => {
    attachmentPreviewPromotionInFlightByMessageIdRef.current = {};
    for (const previewUrls of Object.values(attachmentPreviewHandoffByMessageIdRef.current)) {
      for (const previewUrl of previewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    attachmentPreviewHandoffByMessageIdRef.current = {};
    setAttachmentPreviewHandoffByMessageId({});
  }, [
    attachmentPreviewHandoffByMessageIdRef,
    attachmentPreviewPromotionInFlightByMessageIdRef,
    setAttachmentPreviewHandoffByMessageId,
  ]);

  useEffect(() => {
    return () => {
      clearAttachmentPreviewHandoffs();
      for (const message of optimisticUserMessagesRef.current) {
        revokeUserMessagePreviewUrls(message);
      }
    };
  }, [clearAttachmentPreviewHandoffs, optimisticUserMessagesRef]);

  const handoffAttachmentPreviews = useCallback(
    (messageId: MessageId, previewUrls: string[]) => {
      if (previewUrls.length === 0) return;

      const previousPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
      const nextPreviewUrlSet = new Set(previewUrls);
      for (const previewUrl of previousPreviewUrls) {
        if (!nextPreviewUrlSet.has(previewUrl)) {
          revokeBlobPreviewUrl(previewUrl);
        }
      }
      setAttachmentPreviewHandoffByMessageId((existing) => {
        const next = {
          ...existing,
          [messageId]: previewUrls,
        };
        attachmentPreviewHandoffByMessageIdRef.current = next;
        return next;
      });
    },
    [attachmentPreviewHandoffByMessageIdRef, setAttachmentPreviewHandoffByMessageId],
  );

  const serverMessages = activeThread?.messages;
  const serverAttachmentIds = useMemo(() => {
    const attachmentIds = new Set<string>();
    for (const message of serverMessages ?? []) {
      for (const attachment of message.attachments ?? []) {
        attachmentIds.add(attachment.id);
      }
    }
    return [...attachmentIds];
  }, [serverMessages]);
  const serverAttachmentResources = useMemo(
    () =>
      serverAttachmentIds.map((attachmentId) => ({
        _tag: "attachment" as const,
        attachmentId,
      })),
    [serverAttachmentIds],
  );
  const serverAttachmentStates = useAssetUrlStates(environmentId, serverAttachmentResources);
  const serverAttachmentStateById = useMemo(
    () =>
      new Map(
        serverAttachmentIds.flatMap((attachmentId, index) => {
          const state = serverAttachmentStates[index];
          return state ? [[attachmentId, state] as const] : [];
        }),
      ),
    [serverAttachmentIds, serverAttachmentStates],
  );
  // A queued message handed to a turn stays "sent" only while that turn runs.
  const steerTargetTurnId =
    activeThread?.session?.status === "running"
      ? (activeThread.session.activeTurnId ?? null)
      : null;
  const displayServerMessages = useMemo<ReadonlyArray<ChatMessage>>(() => {
    if (!serverMessages) return [];
    // A held (queued) message lives in the queue panel until its delivery is
    // receipted or promoted into a turn; rendering it in the timeline too made
    // it read as sent twice. Cancelled ones never reach the timeline at all.
    const deliveredHeld = new Set([
      ...receiptedMessageIds,
      ...derivePromotedQueuedMessageIds(threadActivities),
      ...deriveSteeredQueuedMessageIds(threadActivities, steerTargetTurnId),
    ]);
    return serverMessages
      .filter(
        (message) =>
          !isHeldMessageId(message.id) ||
          // A delivered held message belongs in the timeline like any other.
          // When this only consulted the receipt sets, one whose receipt aged
          // out of the activity window was shown in neither place and simply
          // vanished from the conversation.
          wasHeldMessageDelivered({ message, deliveredMessageIds: deliveredHeld }),
      )
      .map((message) => {
        if (!message.attachments || message.attachments.length === 0) {
          return message;
        }
        return {
          ...message,
          attachments: message.attachments.map((attachment) => {
            const state = serverAttachmentStateById.get(attachment.id);
            if (state?._tag === "Success") {
              return { ...attachment, previewUrl: state.url };
            }
            if (state?._tag === "Failure" && state.notFound && attachment.type === "image") {
              return { ...attachment, previewUnavailable: true };
            }
            return attachment;
          }),
        };
      });
  }, [
    serverAttachmentStateById,
    serverMessages,
    receiptedMessageIds,
    steerTargetTurnId,
    threadActivities,
  ]);
  const voiceTranscriptConversationContext = useMemo(
    () => buildVoiceTranscriptConversationContext(serverMessages ?? []),
    [serverMessages],
  );

  useEffect(() => {
    if (typeof Image === "undefined" || displayServerMessages.length === 0) {
      return;
    }

    const cleanups: Array<() => void> = [];
    const userMessagesById = new Map<string, ChatMessage>(
      displayServerMessages
        .filter((message) => message.role === "user")
        .map((message) => [String(message.id), message] as const),
    );

    for (const [messageId, handoffPreviewUrls] of Object.entries(
      attachmentPreviewHandoffByMessageId,
    )) {
      if (attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId]) {
        continue;
      }

      const serverMessage = userMessagesById.get(messageId);
      if (!serverMessage?.attachments || serverMessage.attachments.length === 0) {
        continue;
      }

      // The same smaller copy the message's tiles show, so it is fetched once.
      const serverPreviewUrls = serverMessage.attachments.flatMap((attachment) =>
        attachment.type === "image" && attachment.previewUrl
          ? [displayAssetThumbnailUrl(attachment.previewUrl, "bubble")]
          : [],
      );
      if (
        serverPreviewUrls.length === 0 ||
        serverPreviewUrls.length !== handoffPreviewUrls.length ||
        serverPreviewUrls.some((previewUrl) => previewUrl.startsWith("blob:"))
      ) {
        continue;
      }

      attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId] = true;

      let cancelled = false;
      const imageInstances: HTMLImageElement[] = [];

      const preloadServerPreviews = Promise.all(
        serverPreviewUrls.map(
          (previewUrl) =>
            new Promise<void>((resolve, reject) => {
              const image = new Image();
              imageInstances.push(image);
              const handleLoad = () => resolve();
              const handleError = () =>
                reject(new Error(`Failed to load server preview for ${messageId}.`));
              image.addEventListener("load", handleLoad, { once: true });
              image.addEventListener("error", handleError, { once: true });
              image.src = previewUrl;
            }),
        ),
      );

      void preloadServerPreviews
        .then(() => {
          if (cancelled) {
            return;
          }
          clearAttachmentPreviewHandoff(messageId as MessageId, handoffPreviewUrls);
        })
        .catch(() => {
          if (!cancelled) {
            delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
          }
        });

      cleanups.push(() => {
        cancelled = true;
        delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
        for (const image of imageInstances) {
          image.src = "";
        }
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [
    attachmentPreviewHandoffByMessageId,
    attachmentPreviewPromotionInFlightByMessageIdRef,
    clearAttachmentPreviewHandoff,
    displayServerMessages,
  ]);

  useEffect(() => {
    // A removal receipt also proves the server stored the message, and outlasts
    // the message window of a long thread.
    const storedMessageIds = new Set<string>([
      ...(serverMessages ?? []).map((message) => message.id),
      ...removedHeldMessageIds(threadActivities),
    ]);
    for (const commandId of acknowledgeableSendCommandIds(pendingSends, storedMessageIds)) {
      void updateOutboxMessage({
        environmentId,
        input: { threadId, commandId, action: "acknowledge" },
      });
    }
  }, [
    pendingSends,
    serverMessages,
    threadActivities,
    environmentId,
    threadId,
    updateOutboxMessage,
  ]);

  const timelineMessages = useMemo(() => {
    const messages = displayServerMessages;
    const serverMessagesWithPreviewHandoff =
      Object.keys(attachmentPreviewHandoffByMessageId).length === 0
        ? messages
        : // Spread only fires for the few messages that actually changed;
          // unchanged ones early-return their original reference.
          // In-place mutation would break React's immutable state contract.
          messages.map((message) => {
            if (
              message.role !== "user" ||
              !message.attachments ||
              message.attachments.length === 0
            ) {
              return message;
            }
            const handoffPreviewUrls = attachmentPreviewHandoffByMessageId[message.id];
            if (!handoffPreviewUrls || handoffPreviewUrls.length === 0) {
              return message;
            }

            let changed = false;
            let imageIndex = 0;
            const attachments = message.attachments.map((attachment) => {
              if (attachment.type !== "image") {
                return attachment;
              }
              const handoffPreviewUrl = handoffPreviewUrls[imageIndex];
              imageIndex += 1;
              if (!handoffPreviewUrl || attachment.previewUrl === handoffPreviewUrl) {
                return attachment;
              }
              changed = true;
              return {
                ...attachment,
                previewUrl: handoffPreviewUrl,
              };
            });

            return changed ? { ...message, attachments } : message;
          });

    const localMessages = [
      ...recoveredSendMessages,
      ...optimisticUserMessages.filter(
        (message) =>
          !pendingSends.some(
            (entry) =>
              entry.command.type === "thread.turn.start" &&
              entry.command.message.messageId === message.id,
          ),
      ),
    ];
    if (localMessages.length === 0) return serverMessagesWithPreviewHandoff;
    const serverIds = new Set(serverMessagesWithPreviewHandoff.map((message) => message.id));
    const pendingMessages = localMessages.filter((message) => !serverIds.has(message.id));
    if (pendingMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    return [...serverMessagesWithPreviewHandoff, ...pendingMessages];
  }, [
    attachmentPreviewHandoffByMessageId,
    displayServerMessages,
    optimisticUserMessages,
    recoveredSendMessages,
    pendingSends,
  ]);

  // Rows the server has not echoed back yet, so the delivery indicator can say
  // "sending" rather than claiming a message it has not stored was sent.
  const pendingMessageIds = useMemo((): ReadonlySet<string> => {
    // The common case while a turn streams: nothing local is waiting.
    if (recoveredSendMessages.length === 0 && optimisticUserMessages.length === 0) {
      return NO_PENDING_MESSAGE_IDS;
    }
    const serverIds = new Set(displayServerMessages.map((message) => message.id));
    return new Set(
      [...recoveredSendMessages, ...optimisticUserMessages]
        .filter((message) => !serverIds.has(message.id))
        .map((message) => message.id),
    );
  }, [displayServerMessages, optimisticUserMessages, recoveredSendMessages]);

  // Coalesced sends only receipt the newest message of the batch, so widen the
  // set by send order before anything reads it. See expandDeliveredMessageIds.
  const deliveredMessageIds = useMemo(
    () =>
      expandDeliveredMessageIds(
        timelineMessages
          .filter((message) => message.role === "user" && message.voiceTranscript !== true)
          .map((message) => message.id),
        receiptedMessageIds,
      ),
    [receiptedMessageIds, timelineMessages],
  );

  const withdrawnPromptIds = useMemo(
    () =>
      deriveWithdrawnPromptIds({
        activities: threadActivities,
        messages: timelineMessages,
        receipted: receiptedMessageIds,
      }),
    [receiptedMessageIds, threadActivities, timelineMessages],
  );

  const newestUserMessageId = useMemo(() => {
    for (let index = timelineMessages.length - 1; index >= 0; index -= 1) {
      const message = timelineMessages[index];
      // Voice-transcript rows never reach a provider; skipping them keeps the
      // delivery indicator on the newest genuinely dispatched message instead
      // of letting a spoken row suppress it.
      if (message?.role === "user" && message.voiceTranscript !== true) return message.id;
    }
    return null;
  }, [timelineMessages]);

  return {
    clearAttachmentPreviewHandoff,
    clearAttachmentPreviewHandoffs,
    handoffAttachmentPreviews,
    serverMessages,
    serverAttachmentIds,
    serverAttachmentResources,
    serverAttachmentStates,
    serverAttachmentStateById,
    steerTargetTurnId,
    displayServerMessages,
    voiceTranscriptConversationContext,
    timelineMessages,
    pendingMessageIds,
    deliveredMessageIds,
    withdrawnPromptIds,
    newestUserMessageId,
  };
}
