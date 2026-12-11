import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { Button } from "../ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";

export function ProviderAccountSwitchConfirmation(props: {
  readonly open: boolean;
  readonly environmentLabel: string | null;
  readonly displayName: string;
  readonly providerName?: string;
  readonly authenticationPaused: boolean;
  readonly mode?: "switch" | "repair";
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const isRepair = props.mode === "repair";
  const host = props.environmentLabel
    ? notificationDisplayText(props.environmentLabel)
    : "the host machine";
  return (
    <AlertDialog open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isRepair ? "Repair provider sign-in?" : "Sign out and switch provider account?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isRepair ? (
              <>
                This replaces the saved credential for <strong>{props.displayName}</strong> on{" "}
                <strong>{host}</strong> and starts a fresh sign-in.{" "}
              </>
            ) : (
              <>
                This signs out <strong>{props.displayName}</strong> on <strong>{host}</strong>.{" "}
              </>
            )}
            {props.providerName && props.providerName !== props.displayName
              ? `This instance uses ${props.providerName}. `
              : null}
            {!isRepair ? "You’ll need to sign in again to use this provider instance. " : null}
            {props.authenticationPaused
              ? "This chat will resume automatically after successful sign-in."
              : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button variant="destructive" onClick={props.onConfirm}>
            {isRepair ? "Repair and sign in" : "Sign out and continue"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
