# Provider updates

Use **Settings > Providers > Update** to update a provider CLI on its environment's
host. The same host operation runs when updating from the provider update notification.
Updates that use the same package manager wait for one another.

If an update request is interrupted while waiting, running, or verifying the result,
its status changes to **Update interrupted. Try again.** You can retry from Settings.
An interrupted install behaves the same way. Interrupting a waiting update does not
stop another provider's update that is already running.

This behavior applies to OpenCode and the other providers with one-click maintenance,
including when using Solla Code remotely. A completed update is still checked against
the detected CLI version before Solla reports success.

## Installing a provider

When a provider CLI is not detected, **Settings > Providers** offers **Install** on its
card (for providers with a supported installer on that host). After the install command
finishes, Solla automatically enables the provider if it was disabled and verifies that
the CLI is detected. If the CLI does not appear right away, Solla checks automatically
for about a minute and flips the card to ready as soon as it is detected.

## Uninstalling a provider CLI vs. removing an account

- **Remove account** (on additional accounts such as a second Claude login) removes only that
  account entry from Solla Code settings. The provider's CLI and your other accounts stay intact.
- **Uninstall CLI** removes the provider's CLI from that computer. Open a provider under
  **Settings > Providers** and choose **Uninstall CLI…** at the bottom of its settings. Solla
  shows exactly what it will do on that computer, either the command it will run or the files it
  will remove, and warns when multiple accounts share that CLI before you confirm. Nothing happens
  before that.

Uninstalling removes the provider's CLI. Its sign-ins, settings and chats are kept, so installing it
again picks up where you left off. Every login of that provider on the computer uses the same CLI,
so they all stop working until it is installed again. **Install** is offered on the same card
afterwards.

How it is removed depends on how it was installed:

- **Through a package manager** (npm, bun, pnpm, or a Homebrew formula or cask): that package manager
  uninstalls it. For npm, Solla names the folder the package is really in, so a second copy of npm
  on your PATH can't make it miss.
- **By the vendor's own installer**, where Solla knows what that installer leaves: only those program
  files are removed. This covers Codex's standalone install, Kimi and Antigravity's install script.
- **Any other way**, including Grok's, Muse's and Cursor's installers, Claude's native installer and a
  CLI you built or placed yourself: Solla doesn't remove it. The card says where the CLI is so you
  can remove it the way you installed it. Solla never guesses at files.

Solla refuses to uninstall while a chat is working with that provider, and names the chats. Stop
them or wait, then try again.

Afterwards Solla looks for the CLI again. If it is still found, for example because there was a
second copy, the card says so and where, instead of reporting success.

Uninstalling is available in the web and desktop apps. The phone app has no provider install or
uninstall controls.
