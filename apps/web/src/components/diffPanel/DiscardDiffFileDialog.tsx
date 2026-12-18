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
import type { PendingDiscardTarget } from "./styles";

export function DiscardDiffFileDialog(props: {
  readonly pendingDiscardTarget: PendingDiscardTarget | null;
  readonly discardingFilePath: string | null;
  readonly onDismiss: () => void;
  readonly onConfirm: () => void;
}) {
  const { pendingDiscardTarget, discardingFilePath, onDismiss, onConfirm } = props;
  return (
    <AlertDialog
      open={pendingDiscardTarget !== null}
      onOpenChange={(open) => {
        if (!open && discardingFilePath === null) {
          onDismiss();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {pendingDiscardTarget?.fileType === "new"
              ? "Delete new file?"
              : "Discard file changes?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {pendingDiscardTarget?.fileType === "new" ? (
              <>
                New file{" "}
                <code className="font-mono text-xs text-foreground">
                  {pendingDiscardTarget.filePath}
                </code>{" "}
                will be permanently deleted from disk.
              </>
            ) : pendingDiscardTarget?.previousPath &&
              (pendingDiscardTarget.fileType === "rename-pure" ||
                pendingDiscardTarget.fileType === "rename-changed") ? (
              <>
                Rename from{" "}
                <code className="font-mono text-xs text-foreground">
                  {pendingDiscardTarget.previousPath}
                </code>{" "}
                to{" "}
                <code className="font-mono text-xs text-foreground">
                  {pendingDiscardTarget.filePath}
                </code>{" "}
                will be reverted, restoring{" "}
                <code className="font-mono text-xs text-foreground">
                  {pendingDiscardTarget.previousPath}
                </code>{" "}
                and removing{" "}
                <code className="font-mono text-xs text-foreground">
                  {pendingDiscardTarget.filePath}
                </code>
                .
              </>
            ) : pendingDiscardTarget?.fileType === "deleted" ? (
              <>
                Deleted file{" "}
                <code className="font-mono text-xs text-foreground">
                  {pendingDiscardTarget.filePath}
                </code>{" "}
                will be restored from HEAD.
              </>
            ) : (
              <>
                Uncommitted changes to{" "}
                <code className="font-mono text-xs text-foreground">
                  {pendingDiscardTarget?.filePath ?? ""}
                </code>{" "}
                will be permanently reverted.
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose
            render={<Button variant="outline" disabled={discardingFilePath !== null} />}
          >
            Cancel
          </AlertDialogClose>
          <Button variant="destructive" disabled={discardingFilePath !== null} onClick={onConfirm}>
            {discardingFilePath !== null
              ? "Discarding…"
              : pendingDiscardTarget?.fileType === "new"
                ? "Delete file"
                : "Discard changes"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
