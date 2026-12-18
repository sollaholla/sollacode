import { LockKeyholeIcon } from "lucide-react";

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

export const ACCOUNTS_CONFIRM_TITLE = "Open Accounts?";
export const ACCOUNTS_CONFIRM_DESCRIPTION =
  "This page displays signed-in account details and saved login information in plain text. Make sure no one is viewing or recording your screen before continuing.";
export const ACCOUNTS_CONFIRM_ACTION = "Open Accounts";

let accountsPageAccessGranted = false;

/** Marks the current navigation into Settings → Accounts as explicitly confirmed. */
export function grantAccountsPageAccess(): void {
  accountsPageAccessGranted = true;
}

/** Whether the user already confirmed opening Accounts for this visit. */
export function isAccountsPageAccessGranted(): boolean {
  return accountsPageAccessGranted;
}

/** Clears the confirmation when leaving Settings → Accounts so the next visit asks again. */
export function revokeAccountsPageAccess(): void {
  accountsPageAccessGranted = false;
}

export function AccountsAccessConfirmDialog(props: {
  readonly open: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <AlertDialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) props.onCancel();
      }}
    >
      <AlertDialogPopup data-testid="accounts-access-confirm-dialog">
        <AlertDialogHeader>
          <div className="mb-1 inline-flex size-10 items-center justify-center rounded-xl border border-[var(--gold-line)] bg-[var(--gold-tint)] text-gold-600 dark:text-gold-400 max-sm:mx-auto">
            <LockKeyholeIcon className="size-5" aria-hidden />
          </div>
          <AlertDialogTitle>{ACCOUNTS_CONFIRM_TITLE}</AlertDialogTitle>
          <AlertDialogDescription>{ACCOUNTS_CONFIRM_DESCRIPTION}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose
            render={
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                onClick={props.onCancel}
              />
            }
          >
            Cancel
          </AlertDialogClose>
          <Button
            type="button"
            className="max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={props.onConfirm}
          >
            {ACCOUNTS_CONFIRM_ACTION}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
