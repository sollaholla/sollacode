import { CommandId, type ThreadId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useCallback, useLayoutEffect, useState } from "react";

import { type ComposerImageAttachment, useComposerDraftStore } from "../../composerDraftStore";
import { randomUUID } from "~/lib/utils";
import { sanitizeThreadErrorMessage } from "~/rpc/transportError";
import { chatActionErrorMessage } from "../chat/chatViewHelpers";
import { shouldWriteThreadErrorToCurrentServerThread } from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { type LocalThreadErrorEntry } from "./chatViewTypes";
import type { ChatViewThreadState } from "./useChatViewThreadState";

/**
 * Manages thread-scoped error state, session reset, host repair triggers, and
 * offline outbox message removal/edit restoration.
 */
export function useChatViewThreadRecoveryActions(threadState: ChatViewThreadState) {
  const {
    environmentId,
    threadId,
    draftId,
    routeThreadRef,
    routeThreadKey,
    startHostRepair,
    stopThreadSession,
    activeServerThread,
    setComposerDraftPrompt,
    addComposerDraftImages,
    setLocalDraftErrorsByDraftId,
    setLocalServerErrorsByThreadKey,
    setDismissedServerErrorsByThreadKey,
    setHostRepairStartingErrorKey,
    setHostRepairStartedErrorKey,
    setThreadErrorRef,
    isServerThread,
    activeThread,
    hostRepairErrorKey,
    activeThreadId,
    activeThreadRef,
    updateOutboxMessage,
    setRemovedOutboxIds,
  } = threadState;

  const setThreadError = useCallback(
    (targetThreadId: ThreadId | null, error: string | null) => {
      if (!targetThreadId) return;
      const nextError = sanitizeThreadErrorMessage(error);
      const nextEntry: LocalThreadErrorEntry = { message: nextError, at: Date.now() };
      if (
        shouldWriteThreadErrorToCurrentServerThread({
          activeServerThread,
          routeThreadRef,
          targetThreadId,
        })
      ) {
        setLocalServerErrorsByThreadKey((existing) => {
          if (nextError === null) {
            if (existing[routeThreadKey] === undefined) return existing;
            const next = { ...existing };
            delete next[routeThreadKey];
            return next;
          }
          if ((existing[routeThreadKey]?.message ?? null) === nextError) {
            return existing;
          }
          return {
            ...existing,
            [routeThreadKey]: nextEntry,
          };
        });
        return;
      }
      const localDraftErrorKey = draftId ?? targetThreadId;
      setLocalDraftErrorsByDraftId((existing) => {
        if (nextError === null) {
          if (existing[localDraftErrorKey] === undefined) return existing;
          const next = { ...existing };
          delete next[localDraftErrorKey];
          return next;
        }
        if ((existing[localDraftErrorKey]?.message ?? null) === nextError) {
          return existing;
        }
        return {
          ...existing,
          [localDraftErrorKey]: nextEntry,
        };
      });
    },
    [
      activeServerThread,
      draftId,
      routeThreadKey,
      routeThreadRef,
      setLocalDraftErrorsByDraftId,
      setLocalServerErrorsByThreadKey,
    ],
  );

  useLayoutEffect(() => {
    setThreadErrorRef.current = setThreadError;
  }, [setThreadError, setThreadErrorRef]);

  const dismissThreadError = useCallback(() => {
    if (!activeThread) return;
    setThreadError(activeThread.id, null);
    const persistedError = activeServerThread?.session?.lastError;
    if (persistedError) {
      setDismissedServerErrorsByThreadKey((existing) =>
        existing[routeThreadKey] === persistedError
          ? existing
          : { ...existing, [routeThreadKey]: persistedError },
      );
    }
  }, [
    activeServerThread?.session?.lastError,
    activeThread,
    routeThreadKey,
    setDismissedServerErrorsByThreadKey,
    setThreadError,
  ]);

  const [resettingSessionThreadKey, setResettingSessionThreadKey] = useState<string | null>(null);
  const resetFailedThreadSession = useCallback(async () => {
    if (!isServerThread || !activeThreadId || resettingSessionThreadKey !== null) return;
    setResettingSessionThreadKey(routeThreadKey);
    try {
      const result = await stopThreadSession({
        environmentId,
        input: { threadId: activeThreadId },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }
      dismissThreadError();
      toastManager.add({
        type: "success",
        title: "Provider session reset",
        description: "Your conversation is saved. Send a message to continue.",
      });
    } catch (error) {
      setThreadError(
        activeThreadId,
        error instanceof Error ? error.message : "Could not reset the provider session.",
      );
    } finally {
      setResettingSessionThreadKey(null);
    }
  }, [
    activeThreadId,
    dismissThreadError,
    environmentId,
    isServerThread,
    resettingSessionThreadKey,
    routeThreadKey,
    setThreadError,
    stopThreadSession,
  ]);

  const startHostRepairForThreadError = useCallback(async () => {
    if (!activeServerThread || !hostRepairErrorKey) return;
    setHostRepairStartingErrorKey(hostRepairErrorKey);
    try {
      const result = await startHostRepair({
        environmentId: activeServerThread.environmentId,
        input: { sourceThreadId: activeServerThread.id },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start computer repair",
            description: chatActionErrorMessage(error),
          }),
        );
        return;
      }
      setHostRepairStartedErrorKey(hostRepairErrorKey);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Repair agent started",
          description: `Working in ${result.value.workspaceRoot} under approval-required access.`,
        }),
      );
    } finally {
      setHostRepairStartingErrorKey((current) => (current === hostRepairErrorKey ? null : current));
    }
  }, [
    activeServerThread,
    hostRepairErrorKey,
    setHostRepairStartedErrorKey,
    setHostRepairStartingErrorKey,
    startHostRepair,
  ]);

  const removeOutboxMessage = async (commandId: string, edit: boolean) => {
    const forget = () =>
      setRemovedOutboxIds((current) => {
        const next = new Set(current);
        next.delete(commandId);
        return next;
      });
    setRemovedOutboxIds((current) => new Set(current).add(commandId));
    const result = await updateOutboxMessage({
      environmentId,
      input: { threadId, commandId: CommandId.make(commandId), action: "remove" },
    });
    if (result._tag === "Failure") {
      forget();
      if (!isAtomCommandInterrupted(result)) {
        setThreadError(threadId, "Couldn't change the saved message. It's still saved.");
      }
      return;
    }
    const outcome = result.value;
    if (outcome._tag !== "Removed") {
      forget();
      setThreadError(
        threadId,
        outcome._tag === "AlreadySent"
          ? "That message already went out, so it can't be changed here."
          : "That message may already have reached the chat, so it can't be changed until the connection says.",
      );
      return;
    }
    setThreadError(threadId, null);
    if (!edit || !activeThreadRef) return;
    // The saved copy carries its files as data URLs, so nothing needs the network.
    const images = await Promise.all(
      outcome.message.attachments.map(async (attachment): Promise<ComposerImageAttachment> => {
        const blob = await (await fetch(attachment.dataUrl)).blob();
        const file = new File([blob], attachment.name, { type: attachment.mimeType });
        const base = {
          id: randomUUID(),
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          previewUrl: URL.createObjectURL(blob),
          file,
        };
        return attachment.type === "audio"
          ? { ...base, type: "audio", durationMs: attachment.durationMs }
          : { ...base, type: "image" };
      }),
    );
    const current = useComposerDraftStore.getState().getComposerDraft(activeThreadRef);
    setComposerDraftPrompt(
      activeThreadRef,
      [current?.prompt, outcome.message.text].filter(Boolean).join("\n\n"),
    );
    if (images.length > 0) addComposerDraftImages(activeThreadRef, images);
  };

  return {
    setThreadError,
    dismissThreadError,
    resettingSessionThreadKey,
    setResettingSessionThreadKey,
    resetFailedThreadSession,
    startHostRepairForThreadError,
    removeOutboxMessage,
  };
}
