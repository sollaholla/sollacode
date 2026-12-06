import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { normalizeEditedUserMessageText } from "@t3tools/client-runtime/state/composer-drafts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationThread,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { buildQuotedPrompt, truncateReplyQuote } from "@t3tools/shared/composerQuote";
import {
  backgroundHeldMessageId,
  type BackgroundSendInterruption,
} from "@t3tools/shared/heldMessages";
import { formatEditedMessagePrompt, makeEditedMessageId } from "@t3tools/shared/messageEdit";
import { noSlopRequestMessage, parseNoSlopSlashCommand } from "@t3tools/shared/noSlop";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import {
  parseSideChatSlashCommand,
  sideChatRequestMessage,
} from "@t3tools/shared/sollaFeatureMentions";
import { useCallback } from "react";
import { Alert } from "react-native";

import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import {
  convertPastedImagesToAttachments,
  pasteComposerClipboard,
  pickComposerImages,
} from "../../lib/composerImages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { requestComposerFocus } from "../composer-focus-requests";
import { enqueueThreadOutboxMessage } from "../thread-outbox";
import {
  appendComposerDraftAttachments,
  appendComposerDraftText,
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  setComposerDraftText,
  updateComposerDraftSettings,
  type ComposerDraft,
} from "../use-composer-drafts";
import { setPendingConnectionError } from "../use-remote-environment-registry";

export function useComposerDraftActions(input: {
  readonly selectedThreadShell: EnvironmentThreadShell | null;
  readonly selectedThreadDetail: OrchestrationThread | null;
  readonly selectedThreadKey: string | null;
  readonly composerDrafts: Readonly<Record<string, ComposerDraft>>;
  readonly hasQueuedSendNow: boolean;
  readonly onPromoteQueuedMessages: () => void;
  readonly backgroundInterruptionFor: (
    selection: ModelSelection,
    text: string,
  ) => BackgroundSendInterruption | null;
}) {
  const {
    backgroundInterruptionFor,
    composerDrafts,
    hasQueuedSendNow,
    onPromoteQueuedMessages,
    selectedThreadDetail,
    selectedThreadKey,
    selectedThreadShell,
  } = input;

  const onSendMessage = useCallback(
    async (options?: { readonly allowEmptyResume?: boolean; readonly promptOverride?: string }) => {
      if (!selectedThreadShell) {
        return null;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      const draft = getComposerDraftSnapshot(threadKey);
      const thread = selectedThreadDetail ?? selectedThreadShell;
      const promptOverride = options?.promptOverride?.trim();
      const trimmedDraftText = draft.text.trim();
      const attachments = draft.attachments;
      const isEmptyDraft =
        !promptOverride && trimmedDraftText.length === 0 && attachments.length === 0;
      if (isEmptyDraft && hasQueuedSendNow) {
        onPromoteQueuedMessages();
        return null;
      }
      const hasThreadHistory =
        (selectedThreadDetail?.messages.length ?? 0) > 0 || selectedThreadShell.latestTurn !== null;
      if (isEmptyDraft && !(options?.allowEmptyResume === true && hasThreadHistory)) {
        return null;
      }
      const sideChatTask =
        promptOverride || isEmptyDraft ? null : parseSideChatSlashCommand(trimmedDraftText);
      if (sideChatTask === "") {
        Alert.alert("Give the side chat a task", "For example: /sidechat check the failing tests");
        return null;
      }
      const noSlopFields =
        promptOverride || isEmptyDraft ? null : parseNoSlopSlashCommand(trimmedDraftText);
      if (noSlopFields === "") {
        Alert.alert(
          "Say which field(s) to audit",
          "For example: /noslop UI/UX design, programming",
        );
        return null;
      }
      const text = promptOverride
        ? promptOverride
        : isEmptyDraft
          ? RESUME_PROMPT
          : sideChatTask !== null
            ? sideChatRequestMessage(sideChatTask)
            : noSlopFields !== null
              ? noSlopRequestMessage(noSlopFields)
              : trimmedDraftText;

      const metadata = makeQueuedMessageMetadata();
      const modelSelection = draft.modelSelection ?? thread.modelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, text);
      const messageId = MessageId.make(
        interruption
          ? backgroundHeldMessageId(metadata.messageId, interruption)
          : metadata.messageId,
      );
      try {
        await enqueueThreadOutboxMessage({
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          messageId,
          commandId: CommandId.make(metadata.commandId),
          text,
          attachments,
          modelSelection,
          runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
          interactionMode: draft.interactionMode ?? thread.interactionMode,
          createdAt: metadata.createdAt,
        });
        clearComposerDraftContent(threadKey);
        return messageId;
      } catch (error) {
        setPendingConnectionError(
          error instanceof Error ? error.message : "Failed to save the queued message.",
        );
        return null;
      }
    },
    [
      backgroundInterruptionFor,
      hasQueuedSendNow,
      onPromoteQueuedMessages,
      selectedThreadDetail,
      selectedThreadShell,
    ],
  );

  const onEditMessage = useCallback(
    async (editInput: {
      readonly messageId: MessageId;
      readonly originalText: string;
      readonly editedText: string;
    }): Promise<boolean> => {
      if (!selectedThreadShell) return false;
      const editedTrimmed = normalizeEditedUserMessageText(editInput);
      if (editedTrimmed === null) {
        return false;
      }
      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      const draft = getComposerDraftSnapshot(threadKey);
      const thread = selectedThreadDetail ?? selectedThreadShell;
      const metadata = makeQueuedMessageMetadata();
      const baseEditId = makeEditedMessageId(editInput.messageId, metadata.messageId);
      const prompt = formatEditedMessagePrompt({
        originalText: editInput.originalText,
        editedText: editedTrimmed,
      });
      const modelSelection = draft.modelSelection ?? thread.modelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, prompt);
      const editMessageId = MessageId.make(
        interruption ? backgroundHeldMessageId(baseEditId, interruption) : baseEditId,
      );
      try {
        await enqueueThreadOutboxMessage({
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          messageId: editMessageId,
          commandId: CommandId.make(metadata.commandId),
          text: prompt,
          attachments: [],
          modelSelection,
          runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
          interactionMode: draft.interactionMode ?? thread.interactionMode,
          createdAt: metadata.createdAt,
        });
        return true;
      } catch (error) {
        setPendingConnectionError(
          error instanceof Error ? error.message : "Failed to send the edited message.",
        );
        return false;
      }
    },
    [backgroundInterruptionFor, selectedThreadDetail, selectedThreadShell],
  );

  const onReplyToMessage = useCallback(
    (text: string) => {
      if (!selectedThreadKey) return;
      const quoted = truncateReplyQuote(text);
      if (quoted.length === 0) return;
      const current = getComposerDraftSnapshot(selectedThreadKey).text;
      const { prompt } = buildQuotedPrompt({ prompt: current, selection: quoted });
      if (prompt !== current) {
        setComposerDraftText(selectedThreadKey, prompt);
      }
      requestComposerFocus(selectedThreadKey);
    },
    [selectedThreadKey],
  );

  const onChangeDraftMessage = useCallback(
    (value: string) => {
      if (!selectedThreadShell) {
        return;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      setComposerDraftText(threadKey, value);
    },
    [selectedThreadShell],
  );

  const onPickDraftImages = useCallback(async () => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const result = await pickComposerImages({
      existingCount: composerDrafts[threadKey]?.attachments.length ?? 0,
    });
    if (result.images.length > 0) {
      appendComposerDraftAttachments(threadKey, result.images);
    }
    if (result.error) {
      setPendingConnectionError(result.error);
    }
  }, [composerDrafts, selectedThreadShell]);

  const onPasteIntoDraft = useCallback(async () => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const result = await pasteComposerClipboard({
      existingCount: composerDrafts[threadKey]?.attachments.length ?? 0,
    });
    if (result.images.length > 0) {
      appendComposerDraftAttachments(threadKey, result.images);
    }
    if (result.text) {
      appendComposerDraftText(threadKey, result.text);
    }
    if (result.error) {
      setPendingConnectionError(result.error);
    }
  }, [composerDrafts, selectedThreadShell]);

  const onNativePasteImages = useCallback(
    async (uris: ReadonlyArray<string>) => {
      if (!selectedThreadShell || uris.length === 0) {
        return;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      try {
        const images = await convertPastedImagesToAttachments({
          uris,
          existingCount: composerDrafts[threadKey]?.attachments.length ?? 0,
        });
        if (images.length > 0) {
          appendComposerDraftAttachments(threadKey, images);
        }
      } catch (error) {
        console.error("[native paste] error converting images", {
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          uriCount: uris.length,
          ...safeErrorLogAttributes(error),
        });
      }
    },
    [composerDrafts, selectedThreadShell],
  );

  const onRemoveDraftImage = useCallback(
    (imageId: string) => {
      if (!selectedThreadShell) {
        return;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      removeComposerDraftAttachment(threadKey, imageId);
    },
    [selectedThreadShell],
  );

  const onUpdateRuntimeMode = useCallback(
    (value: RuntimeMode) => {
      if (!selectedThreadKey) {
        return;
      }
      updateComposerDraftSettings(selectedThreadKey, { runtimeMode: value });
    },
    [selectedThreadKey],
  );

  const onUpdateInteractionMode = useCallback(
    (value: ProviderInteractionMode) => {
      if (!selectedThreadKey) {
        return;
      }
      updateComposerDraftSettings(selectedThreadKey, { interactionMode: value });
    },
    [selectedThreadKey],
  );

  return {
    onSendMessage,
    onEditMessage,
    onReplyToMessage,
    onChangeDraftMessage,
    onPickDraftImages,
    onPasteIntoDraft,
    onNativePasteImages,
    onRemoveDraftImage,
    onUpdateRuntimeMode,
    onUpdateInteractionMode,
  };
}
