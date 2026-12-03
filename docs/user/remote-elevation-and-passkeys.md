# Remote elevation and passkey approvals

Solla Code can route privileged prompts and passkey verifications on a host computer
to an interactive approval card across all of your connected devices (desktop, web
browser, and phone) — even when Remote Control screen streaming is not open.

Both switches are **off by default** and live in **Settings → Connections → Remote
elevation & verification** (and under **Access** in mobile Settings).

## What each setting enables

- **Remote elevation & verification approvals** (`remoteElevationApproval`):
  - **Windows UAC & Remote Control elevated/secure-desktop input:** Works with the
    `SollaElevationService` (`LocalSystem`) installed on the Windows PC (managed from
    **Settings → Connections**, or updated automatically by the Windows SSH release
    installer). When running, Remote Control automatically routes clicks, drags, and
    typing through the service so you can click directly on Windows Security passkey /
    Windows Hello dialogs (`CredentialUIBroker.exe`), elevated apps (`Taskmgr.exe`, admin
    terminals), and `WinSta0\Winlogon` UAC/lock-screen prompts, and streams live
    `WinSta0\Winlogon` frames while a secure desktop is active. When **Remote elevation &
    verification approvals** is also enabled, UAC consent, administrator password, and
    Windows Hello PIN prompts additionally appear as interactive approval cards with a
    cropped capture of the dialog.
  - **macOS `sudo` in Solla terminals:** Injects an ephemeral, loopback-only
    `SUDO_ASKPASS` helper into Solla-managed terminals so `sudo -A` prompts open a
    masked password approval card on your connected devices instead of stalling in
    a background shell.
  - **macOS login keychain:** Choose a duration of 5, 15, 30, or 60 minutes.
    **Dismiss for …** hides Solla's keychain cards for that Mac until the chosen time.
    **Remember password** keeps it in the Mac desktop app's memory after a successful
    unlock and reuses it if the login keychain locks again and prompts before the
    duration runs out. The app clears it when the duration expires, an automatic
    unlock fails, you choose timed dismissal, or you turn off remote approvals.
  - **macOS privacy requests:** A system prompt such as Simulator asking to access
    Desktop files appears as a separate **macOS Privacy** card. Choose **Allow** or
    **Don't Allow** in the system dialog on the Mac. Dismissing the Solla card
    silences it while that dialog remains open.
- **Ask before using Solla passkeys** (`passkeyApprovalRequired`):
  - Pauses passkey sign-ins handled by Solla's browser passkey vault and shows an
    **Approve / Deny** verification card across your connected devices before
    asserting the passkey.

## Security and OS boundaries

If a native approval card times out while its system dialog is still open, it
moves to **Pending approvals** under the notification bell. Open it there to
review or dismiss it. macOS Privacy still takes your choice in the Mac's system
dialog. When the original dialog closes, its entry disappears. Terminal password
requests and interactive passkey verifications expire with the operation that
asked for them.

- Passwords and PINs entered in an approval card travel over your authenticated
  connection and are kept off disk and out of logs. Keychain password reuse is
  optional and limited to the duration you choose.
- Turning either switch off immediately cancels any open approval cards of that kind.
- **macOS Touch ID and iCloud Keychain limits:** Apple's Secure Enclave requires
  physical presence for Touch ID and seals iCloud Keychain passkeys from third-party
  apps. Solla cannot remotely tap Touch ID on a Mac; use the login keychain unlock
  fallback for Xcode signing or answer Touch ID sheets directly at the Mac.
