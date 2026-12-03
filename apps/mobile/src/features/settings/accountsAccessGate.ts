import { Alert } from "react-native";

export const ACCOUNTS_CONFIRM_TITLE = "Open Accounts?";
export const ACCOUNTS_CONFIRM_DESCRIPTION =
  "This page displays signed-in account details and saved login information in plain text. Make sure no one is viewing or recording your screen before continuing.";
export const ACCOUNTS_CONFIRM_ACTION = "Open Accounts";

let accountsAccessGranted = false;

export function grantMobileAccountsAccess(): void {
  accountsAccessGranted = true;
}

export function isMobileAccountsAccessGranted(): boolean {
  return accountsAccessGranted;
}

export function revokeMobileAccountsAccess(): void {
  accountsAccessGranted = false;
}

export function promptMobileAccountsConfirmation(input: {
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
}): void {
  Alert.alert(
    ACCOUNTS_CONFIRM_TITLE,
    ACCOUNTS_CONFIRM_DESCRIPTION,
    [
      {
        text: "Cancel",
        style: "cancel",
        onPress: () => input.onCancel?.(),
      },
      {
        text: ACCOUNTS_CONFIRM_ACTION,
        onPress: () => input.onConfirm(),
      },
    ],
    {
      cancelable: true,
      onDismiss: () => input.onCancel?.(),
    },
  );
}
