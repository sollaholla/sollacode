# Keeping Solla Code in Sync

The Solla Code web or desktop app and the server it connects to work best when they use the same
version. If they do not match, Solla Code shows a warning with the right update option for that server.

## Distribution boundary

Packaged Solla desktop updates come from this fork's release artifacts. A server built from this repository must be rebuilt from the corresponding Solla source revision. The inherited npm self-update and copied `npx t3@<version>` commands target upstream T3 Code, not Solla Code. Do not use those commands to update a Solla source server. See [Fork identity](../reference/fork-identity.md).

The action table below describes the inherited capability UI; availability alone does not establish that a matching Solla package is published.

## Where to Find the Update

You may see the warning in either of these places:

- above the message box in the current conversation
- **Settings** → **Connections**, beside the affected connection

Dismissing the conversation warning only hides that reminder for those two versions. It does not
update the server, and the version difference remains visible in Connections.

## Before You Update

Let active agent work and terminal commands finish first. Updating restarts the server, so the
connection will disappear briefly and work that is still running may be interrupted.

The update does not remove saved threads, settings, or project files.

## Choose the Action You See

| Action                            | What to do                                                                                                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**                 | Select the button and leave Solla Code open. It prepares the matching version, restarts the server, and reconnects automatically. This can take several minutes.                             |
| **Update the desktop app**        | Open the Solla Code desktop app on the machine that runs the server and install the app update there. The installer relaunches that same app bundle; you should not have to open it by hand. |
| **Install or rebuild Solla Code** | Install the matching fork release, or rebuild the remote server from the corresponding Solla source revision. Preserve its existing startup options and state directory.                     |

The available action depends on how that server was started. Solla Code does not update connected
servers silently in the background.

## Updating the Desktop App from GitHub Releases

Solla Code Desktop checks this fork's GitHub releases about half a minute after launch and then every hour. Drafts and prereleases are never offered. Only the desktop app on the machine itself offers updates; a browser or phone connected to it does not.

When a newer release is out, Solla Code downloads the file for your platform in the background and checks it against its published SHA-256 checksum. Nothing is shown while that happens. Once it is ready, **Restart to update** appears at the bottom of the sidebar. Selecting it closes Solla Code, installs through the guarded installer, and reopens on the new version in about 15 seconds. Running chats resume.

macOS and Windows install this way. Linux and any build without an installer get a link to the release page instead, and nothing is downloaded.

The X on the notice hides that version until a newer one is published. **Settings → General → About → App updates** always shows the current state and download progress, and has **Check for updates**, **Cancel**, **Download**, and **Restart to update**. A cancelled version is not downloaded again unless you ask. A failed background download retries at the next check, and a failed restart shows the reason with **Try again**. Either way the app keeps running on its current version. On Windows, if the installer cannot replace the current version (for example, because one of its files is still in use), Solla Code reopens the version you had.

## Updating the Mobile App

Solla Code Mobile checks for over-the-air updates on launch, after an in-app update restart, and when returning to the foreground. Downloads run in the background without interrupting your current screen. Once an update or rollback is ready, a compact **Update ready** notice appears with a **Restart** button to apply it in place—no force-quit needed.

Dismissing the notice hides only that update until a newer one is published. **Settings → App → Version** always reflects the current state, shows **Update ready · Tap to restart** when a download is waiting (applying it directly without checking the network again), and lets you check for updates manually at any time.

## Updating the Desktop App Through an Agent

Agents running inside Solla Code Desktop can use the built-in `app_update` MCP tool with an
absolute installer path on the same machine. Solla Code verifies the artifact before presenting a
Yes/No confirmation. Choosing Yes schedules a guarded installer that closes the app, installs the
verified artifact, and relaunches **that installed app path** with `--auto-resume` so interrupted
agent work can continue. It does not look the app up by bundle id or by a PID from before the
swap - those change across the install and would restart the wrong process.

- macOS accepts a Solla Code `.app`, `.dmg`, or `.zip` containing the app.
- Windows accepts a Solla Code NSIS `.exe` installer.
- `force: true` skips the confirmation. It is intended only when the user has already explicitly
  authorized that exact artifact and restart.

The tool is available only from a desktop-managed server on macOS or Windows. Verification or
installer-launch failures leave the running installation unchanged. On macOS, if the new app's
server does not answer within about two minutes, the installer stops that launch and the backend
it started, then restores and relaunches the previous app, so only one copy is left running.
The health check asks the new launch's own server on whatever port it opened, so an app that was
running on a fallback port (for example after a crash) still updates. Before 0.1.777 it asked only
the old app's address and could roll back a healthy update. Installation diagnostics are written to `desktop-app-update.log` in the server logs directory.

The relaunch carries a `--solla-update-launch=<id>` marker on macOS and Windows. A database
compaction scheduled in Settings → Storage waits while that marker is present, so the health check
is never spent compacting; it runs at the next ordinary start. See
[Compacting the database](./storage.md#compacting-the-database).

For source-hosted servers, build the matching Solla revision on the host and restart the same launch command with the same state directory and connection options. The inherited systemd installer currently fetches upstream packages; see [Background services](./background-service.md).

## After the Update

Keep the web or desktop app open while the server restarts. When it reconnects with the matching
version, the warning and update action disappear. A browser that opens Solla Code while the server
is still starting sees a short "Solla Code is starting…" page that refreshes itself until the server
is ready.

If the web app fails to load part of a page and confirms that the host is serving a different
build, it can try a fresh app shell once while keeping the same route. If a route fails to load and
shows an error screen, use **Reload app** to fetch the current build. A connection error still
retries in place.

When a paired iPhone or iPad starts a new web app page, it reports how the browser started
the page and the previous page's most recent lifecycle events to the Solla Code host. This
helps support distinguish a Solla reload from a browser restart. The report includes
the app version, timing, and event categories. It contains no chat content, page URLs, or
error messages.

If the client reports a timeout, the server may still be finishing the update. Wait a minute, then
reconnect or open **Settings** → **Connections** again. If the warning remains:

1. Retry the offered action once.
2. Make sure you updated the machine named in the warning, not only the device you are using.
3. For a source-hosted Solla server, build the matching fork revision and restart its built entrypoint. Do not substitute an upstream npm package with a similar version number.

For remote connection setup and access troubleshooting, see [Remote Access](./remote-access.md).
