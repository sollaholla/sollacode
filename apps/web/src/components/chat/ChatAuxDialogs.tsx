import type {
  EnvironmentId,
  MessageId,
  ScopedThreadRef,
  ThreadArtifactSummary,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect, useImperativeHandle, useState, type RefObject } from "react";

import { ThreadArtifactBulkDeleteDialog } from "../artifacts/ThreadArtifactBulkDelete";
import { ThreadArtifactRequestDialog } from "../artifacts/ThreadArtifactRequestDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import type { ImageMarkupAction } from "./ChatImageMarkup";
import { DeleteMessageDialog } from "./DeleteMessageDialog";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { expandedImagePreviewKey, type ExpandedImagePreview } from "./ExpandedImagePreview";

export interface ChatAuxDialogsHandle {
  readonly openExpandedImage: (preview: ExpandedImagePreview) => void;
  readonly closeExpandedImage: () => void;
  readonly openDeleteMessage: (messageId: MessageId) => void;
  readonly openBulkDeleteArtifacts: () => void;
  readonly openRequestArtifact: () => void;
  readonly openBranchRestoreConfirm: () => void;
}

export interface ChatAuxDialogsProps {
  readonly dialogsRef: RefObject<ChatAuxDialogsHandle | null>;
  readonly activeThreadKey: string | null;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadEnvironmentId: EnvironmentId;
  readonly activeThreadId: ThreadId;
  readonly isServerThread: boolean;
  readonly isPhonePortraitViewport: boolean;
  readonly branchRestoreTargetName: string | null;
  readonly onConfirmBranchRestore: () => void;
  readonly onApplyImageMarkup: (
    file: File,
    feedback: string,
    action: ImageMarkupAction,
  ) => Promise<void>;
  readonly onArtifactRequested: (summary: ThreadArtifactSummary) => void;
}

/**
 * Isolated dialog host for ChatView auxiliary modals (image lightbox, message
 * deletion, artifact bulk-delete/request, and branch-restore confirmation).
 * Owning these modal state slots behind an imperative handle ensures opening
 * or closing any dialog never re-renders `ChatViewContent` or `MessagesTimeline`.
 */
export function ChatAuxDialogs(props: ChatAuxDialogsProps) {
  const {
    dialogsRef,
    activeThreadKey,
    activeThreadRef,
    activeThreadEnvironmentId,
    activeThreadId,
    isServerThread,
    isPhonePortraitViewport,
    branchRestoreTargetName,
    onConfirmBranchRestore,
    onApplyImageMarkup,
    onArtifactRequested,
  } = props;

  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [deletingMessageId, setDeletingMessageId] = useState<MessageId | null>(null);
  const [bulkDeleteArtifactsOpen, setBulkDeleteArtifactsOpen] = useState(false);
  const [requestArtifactOpen, setRequestArtifactOpen] = useState(false);
  const [branchRestoreConfirmOpen, setBranchRestoreConfirmOpen] = useState(false);

  useEffect(() => {
    setExpandedImage(null);
    setBulkDeleteArtifactsOpen(false);
    setRequestArtifactOpen(false);
    setBranchRestoreConfirmOpen(false);
  }, [activeThreadKey]);

  useImperativeHandle(
    dialogsRef,
    () => ({
      openExpandedImage: (preview) => setExpandedImage(preview),
      closeExpandedImage: () => setExpandedImage(null),
      openDeleteMessage: (messageId) => setDeletingMessageId(messageId),
      openBulkDeleteArtifacts: () => setBulkDeleteArtifactsOpen(true),
      openRequestArtifact: () => setRequestArtifactOpen(true),
      openBranchRestoreConfirm: () => setBranchRestoreConfirmOpen(true),
    }),
    [],
  );

  return (
    <>
      <DeleteMessageDialog
        messageId={deletingMessageId}
        environmentId={activeThreadEnvironmentId}
        threadId={activeThreadId}
        onClose={() => setDeletingMessageId(null)}
      />

      <AlertDialog open={branchRestoreConfirmOpen} onOpenChange={setBranchRestoreConfirmOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Switch to <code className="font-medium">{branchRestoreTargetName ?? ""}</code>?
            </AlertDialogTitle>
            <AlertDialogDescription>
              You have uncommitted changes. They&apos;ll carry over to the other branch, or block
              the switch if they conflict.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              variant="default"
              onClick={() => {
                setBranchRestoreConfirmOpen(false);
                onConfirmBranchRestore();
              }}
            >
              Switch branch
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* Mounted only while open: its list is a live subscription. */}
      {activeThreadRef && isServerThread && bulkDeleteArtifactsOpen ? (
        <ThreadArtifactBulkDeleteDialog
          threadRef={activeThreadRef}
          open={bulkDeleteArtifactsOpen}
          onOpenChange={setBulkDeleteArtifactsOpen}
        />
      ) : null}

      {activeThreadRef && isServerThread ? (
        <ThreadArtifactRequestDialog
          mode="create"
          threadRef={activeThreadRef}
          open={requestArtifactOpen}
          onOpenChange={setRequestArtifactOpen}
          onRequested={onArtifactRequested}
        />
      ) : null}

      {expandedImage ? (
        <ExpandedImageDialog
          key={expandedImagePreviewKey(expandedImage)}
          preview={expandedImage}
          onClose={() => setExpandedImage(null)}
          onApplyMarkup={onApplyImageMarkup}
          fullScreenMobile={isPhonePortraitViewport}
        />
      ) : null}
    </>
  );
}
