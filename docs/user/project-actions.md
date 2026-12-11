# Project actions

Actions are a project's saved commands, such as starting the dev server or running the tests.
Run them from the **Actions** button in the top bar, or with a keyboard shortcut you give them.
On web and desktop, running an action opens it in the right-panel **Terminal** tab rather than
switching the main view to terminal mode; when the active sidebar shell is already busy, the action
starts in a new tab inside that **Terminal** panel.

## Adding an action

**Actions → Add action** opens a dialog with two tabs:

- **Manual**: fill in the name, icon, shortcut, command, preview URL and switches yourself.
- **AI**: describe what you want, for example "Make it so I can launch the docs site", and
  press **Ask agent**. The request goes to this chat as a message, and its agent looks at the
  project, works out the command, and saves the action. When the chat has open side chats, a
  **Chat** list lets you send the request to one of them instead. A chat that is still working
  answers once its current turn ends.
  A request to this chat uses the model, effort and mode chosen in the composer, like a typed
  message; a side chat keeps its own settings.

Typing `/action <what it should do>` in the composer sends the same request to the current chat.

When the agent saves the action, the chat shows **Action ready: <name>** and you get a notification: a toast in the open chat, a system notification when Solla Code is in the background, and a push notification on devices with Solla notifications turned on (they use the agent alerts setting).

The agent saves actions with the `project_actions` tool. It can list the project's actions,
add one, or change one, but never runs it. It sets the preview URL when the command serves a
page, and marks an action as the setup action or the check only when you ask. Keyboard shortcuts
stay yours to set in the dialog. A provider without Solla Code's tools replies with the name and
command for you to add by hand.

## Setup action and check

One action per project can run automatically when a new worktree is created, and one can be the
project's check, which the agent runs after editing files and keeps working until it passes. See
[Solla skills and project checks](./claude-skills-and-checks.md). Saving either role on another
action takes it from the action that held it.

## Agent chats

Agents share one project, so an action an agent saves belongs to that agent's chat alone.

## Choose a Vibe release repository

Open the project’s Vibe board and select **Release**. Under **Git repository / path**,
choose a suggested repository, browse directories on the project’s environment, or
enter a path. Relative paths start at the project folder. A path beginning with
`~/` starts at the environment user’s home directory. You can select a directory
inside a repository. Vibe shows the repository root and checked-out branch after
validating the path.

Select **Use project default** to restore detection from the project folder.
Existing worktrees stay with their original repository. If staged items belong
to a different repository, select that repository again to review and ship them.
Each repository remembers its merge target. A repository you link for the first
time uses its checked-out branch. Switching back restores the target you saved
there. If the board is set to auto-approve, reconnecting a repository also
queues its staged items for release.

On **Deploy**, choose the **Deployment directory** or select **Use Release
default** to follow the linked repository or project folder. You can choose a
folder outside Git. An explicitly selected deployment directory stays selected
when you change the Release repository. Workflow files are relative to the
deployment directory. Each directory
remembers its own workflow files, instructions, Deploy Agent model, and trigger
mode.

- **Deploy workspace** starts a standalone job in the selected deployment directory.
- **Deploy** on a shipped release uses that release’s repository and its deploy
  settings. **Auto** queues this job when a release ships. To configure it, set
  the deployment directory to the Release repository.

When you approve a release with **Auto** enabled, its deploy inputs are saved
while the release is still **Shipping**. Before it ships, select **Cancel auto
deploy** on the release in **Deploy** or **History**. Switching that directory
to **Manual**, or clearing all of its deployment instructions, disarms all
automatic deploys still waiting for releases to ship in that directory.
Once a deployment is queued, it keeps the directory, instructions, workflow
paths, and model approved for that job.

After an upgrade, older deployments without saved approvals can show **Deploy
approval required**. An already-running provider can report its result. If its
result is unknown, check the previous job and the deployment destination before
approving a new attempt.
