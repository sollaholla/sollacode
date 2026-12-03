import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";

import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/**
 * Confirms deleting one message for good. Says plainly what goes (this chat,
 * Solla's history, the provider transcripts on the computer that runs the
 * chat) and what cannot: whatever the model provider already received.
 */
export function DeleteMessageDialog(props: {
  readonly messageId: MessageId | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
}) {
  const eraseMessage = useAtomCommand(threadEnvironment.eraseMessage, { reportFailure: false });
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (deleting) return;
    setError(null);
    props.onClose();
  };

  const confirm = async () => {
    if (props.messageId === null || deleting) return;
    setDeleting(true);
    setError(null);
    const result = await eraseMessage({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, messageId: props.messageId },
    });
    setDeleting(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : "The message could not be deleted.");
      return;
    }
    toastManager.add({
      type: "success",
      title: "Message deleted",
      description: "Its copies on the computer are being cleared now.",
    });
    props.onClose();
  };

  return (
    <AlertDialog
      open={props.messageId !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <AlertDialogPopup data-delete-message-confirmation="true">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this message for good?</AlertDialogTitle>
          <AlertDialogDescription>
            If this chat is running or about to send, it stops automatically. The message is removed
            from this chat and from Solla's saved history, and blanked out of the Claude and Codex
            transcripts on the computer this chat runs on. This can't be undone.
          </AlertDialogDescription>
          <AlertDialogDescription>
            On your next message, the session restarts from the cleaned transcript, which
            invalidates the provider's prompt cache from this message onward (so those tokens are
            re-processed). Solla can't recall or clear anything already sent to or cached on the
            model provider's servers — if it held a password, change that password.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <p role="alert" className="px-6 text-sm text-destructive-foreground">
            {error}
          </p>
        ) : null}
        <AlertDialogFooter>
          <Button variant="outline" disabled={deleting} onClick={close}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={deleting} onClick={() => void confirm()}>
            {deleting ? "Deleting…" : "Delete message"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
