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
  readonly instanceId: string;
  readonly authenticationPaused: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <AlertDialog open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Sign out and switch provider account?</AlertDialogTitle>
          <AlertDialogDescription>
            This signs out <strong>{props.displayName}</strong> (<code>{props.instanceId}</code>) on{" "}
            <strong>{props.environmentLabel || "the host machine"}</strong>.{" "}
            {props.providerName && props.providerName !== props.displayName
              ? `This instance uses ${props.providerName}. `
              : null}
            You’ll need to sign in again to use this provider instance.{" "}
            {props.authenticationPaused
              ? "This chat will resume automatically after successful sign-in."
              : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button variant="destructive" onClick={props.onConfirm}>
            Sign out and continue
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
