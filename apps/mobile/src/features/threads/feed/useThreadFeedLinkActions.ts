import { CommonActions, useNavigation } from "@react-navigation/native";
import { resolveChatNavigation } from "@t3tools/client-runtime/state/chat-navigation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isExecutableInspectionUnavailable,
  isExecutableInspectionWorkspaceRestricted,
} from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ExecutableInspection,
  MessageId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { resolveMarkdownLinkPresentation } from "@t3tools/mobile-markdown-text/links";
import { parseComposerReferenceHref } from "@t3tools/shared/composerReferences";
import { hasExecutableFileName } from "@t3tools/shared/fileView";
import * as Haptics from "expo-haptics";
import { useCallback, useState } from "react";

import { showConfirmDialog } from "../../../components/ConfirmDialogHost";
import { readThreadShell } from "../../../state/entities";
import { shellEnvironment } from "../../../state/shell";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { resolveWorkspaceRelativeFilePath } from "../../files/filePath";
import { useThreadFileOpener } from "../../files/useThreadFileOpener";
import { useThreadUrlOpener } from "../../preview/useThreadUrlOpener";

export function useThreadFeedLinkActions(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot?: string | null;
}) {
  const { environmentId, threadId, workspaceRoot } = input;
  const navigation = useNavigation();
  const openThreadUrl = useThreadUrlOpener(environmentId, threadId);
  const {
    openFile: openFileFromHost,
    failure: openFileFailure,
    dismissFailure: dismissOpenFileFailure,
  } = useThreadFileOpener(environmentId, threadId);
  const inspectExecutable = useAtomCommand(shellEnvironment.inspectExecutable, {
    reportFailure: false,
  });
  const eraseMessage = useAtomCommand(threadEnvironment.eraseMessage, { reportFailure: false });
  const [executable, setExecutable] = useState<Exclude<
    ExecutableInspection,
    { kind: "ordinary" }
  > | null>(null);
  const [fileInspectionFailure, setFileInspectionFailure] = useState<string | null>(null);

  const openChatTarget = useCallback(
    (target: ScopedThreadRef) => {
      const resolved = resolveChatNavigation({
        targetRef: target,
        getThread: readThreadShell,
      });
      navigation.dispatch(
        CommonActions.navigate("Thread", {
          environmentId: String(resolved.owningRef.environmentId),
          threadId: resolved.owningRef.threadId,
          sideChatId: resolved.sideChat ? resolved.sideChat.threadId : undefined,
        }),
      );
    },
    [navigation],
  );

  const onMarkdownLinkPress = useCallback(
    (href: string) => {
      const reference = parseComposerReferenceHref(href);
      if (reference) {
        if (reference.kind === "chat") {
          void Haptics.selectionAsync();
          openChatTarget({
            environmentId: (reference.environmentId ?? environmentId) as EnvironmentId,
            threadId: reference.id as ThreadId,
          });
        } else if (
          reference.threadId &&
          (reference.kind === "artifact" || reference.kind === "tab")
        ) {
          const targetEnvironmentId = reference.environmentId ?? environmentId;
          void Haptics.selectionAsync();
          if (reference.kind === "artifact") {
            navigation.navigate("ThreadArtifact", {
              environmentId: targetEnvironmentId,
              threadId: reference.threadId,
              artifactId: reference.id,
            });
          } else {
            navigation.navigate("ThreadBrowser", {
              environmentId: targetEnvironmentId,
              threadId: reference.threadId,
              tabId: reference.id,
            });
          }
        }
        return;
      }

      const presentation = resolveMarkdownLinkPresentation(href);
      if (presentation.kind === "file") {
        const relativePath = resolveWorkspaceRelativeFilePath(workspaceRoot, presentation.path);
        void Haptics.selectionAsync();
        const hostPath =
          relativePath && workspaceRoot
            ? `${workspaceRoot.replace(/[\\/]+$/u, "")}/${relativePath}`
            : presentation.path;
        void (async () => {
          setFileInspectionFailure(null);
          const result = await inspectExecutable({
            environmentId,
            input: { path: hostPath, threadId },
          });
          if (result._tag === "Failure") {
            if (isAtomCommandInterrupted(result)) return;
            const failure = squashAtomCommandFailure(result);
            const olderHost = isExecutableInspectionUnavailable(failure);
            const workspaceRestricted = isExecutableInspectionWorkspaceRestricted(failure);
            if (!(olderHost || workspaceRestricted) || hasExecutableFileName(hostPath)) {
              setFileInspectionFailure(
                olderHost || workspaceRestricted
                  ? "Update the host to open this executable."
                  : "Unable to check file type on the host.",
              );
              return;
            }
          }
          if (result._tag === "Success" && result.value.kind !== "ordinary") {
            setExecutable(result.value);
          } else if (relativePath) {
            navigation.navigate("ThreadFile", {
              environmentId: String(environmentId),
              threadId: String(threadId),
              path: relativePath.split("/").filter((segment) => segment.length > 0),
              ...(presentation.line ? { line: String(presentation.line) } : {}),
            });
          } else {
            openFileFromHost(presentation.path);
          }
        })();
        return;
      }

      if (presentation.href) {
        openThreadUrl(presentation.href);
      }
    },
    [
      environmentId,
      threadId,
      workspaceRoot,
      navigation,
      inspectExecutable,
      openChatTarget,
      openFileFromHost,
      openThreadUrl,
    ],
  );

  const onDeleteMessage = useCallback(
    (messageId: MessageId) => {
      showConfirmDialog({
        title: "Delete this message for good?",
        message:
          "Stops the chat if it is working, removes the message from Solla's history, and blanks it out of the Claude and Codex transcripts on this computer. Your next message restarts the session and invalidates the provider's prompt cache from that point onward. Solla can't recall or clear anything already sent to or cached on the provider's servers — if it held a password, change that password.",
        confirmText: "Delete",
        destructive: true,
        onConfirm: () => {
          void eraseMessage({
            environmentId,
            input: { threadId, messageId },
          }).then((result) => {
            if (result._tag === "Success") return;
            const cause = squashAtomCommandFailure(result);
            showConfirmDialog({
              title: "Couldn't delete the message",
              message: cause instanceof Error ? cause.message : "Try again.",
              confirmText: "OK",
              onConfirm: () => undefined,
            });
          });
        },
      });
    },
    [eraseMessage, environmentId, threadId],
  );

  const clearExecutable = useCallback(() => {
    setExecutable(null);
  }, []);

  const dismissFileErrorBanner = useCallback(() => {
    setFileInspectionFailure(null);
    dismissOpenFileFailure();
  }, [dismissOpenFileFailure]);

  const hasFileError = openFileFailure !== null || fileInspectionFailure !== null;
  const fileErrorMessage = fileInspectionFailure ?? openFileFailure ?? "";

  return {
    navigation,
    executable,
    clearExecutable,
    hasFileError,
    fileErrorMessage,
    dismissFileErrorBanner,
    openChatTarget,
    onMarkdownLinkPress,
    onDeleteMessage,
  };
}
