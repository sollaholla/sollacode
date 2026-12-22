# Managing projects

**Settings → Projects** lists every project in your connected environments with what it takes on
disk and how many tokens its chats have used. Rename and remove projects from here, on the web,
desktop, and phone apps.

Other ways in:

- The command palette's **Manage projects** action.
- **Usage and storage** in a project's settings dialog (the project's **⋯** button in the
  sidebar, or **Project settings** in a project's quick actions on the Vibe dashboard), or
  **Usage and Storage** in the classic sidebar's right-click menu. All of them open that
  project's page directly.
- Searching Settings for "remove project", "storage", "folder size", "token spend", and similar.

## The list

Four totals sit at the top: projects, storage, tokens in the last 30 days, and what those tokens
would cost at API rates. Directly below them, **Usage analytics** breaks down token consumption
over the last 30 days or all time:

- **By project**, **By provider**, and **By category** segmented bars show how spend splits across
  your projects, providers (Claude, Codex, Antigravity, Cursor, Grok, OpenCode, and others), custom
  agents, orchestrator, side chats, and automated turns. Use the provider selector buttons—or select
  a provider slice—to filter projects, categories, cache hit rates, and ADE prompt injections to a
  single provider, then select **All providers** to return to the combined view.
- **Cache usage** shows your prompt-cache hit rate (overall and per provider) and separates direct
  provider-reported cache reads and writes from estimates made for turns whose provider did not
  report usage.
- **ADE prompt injections** estimates how many input tokens went to Solla's own session rules and
  policies, agent and side-chat context, host-tools hints, and automated follow-up prompts, overall
  or for a specific provider.

Each row in the project list shows the project's folder, its chats, when it was last active,
its storage (with a bar sized against your largest project), and its tokens over the last 30
days. In a narrow browser window, such as a phone's, rows keep storage and leave out tokens;
open the project to see them.

Filter by name or folder, and sort by recent activity, name, storage, or tokens. If you use more
than one environment, each row names the environment it belongs to.

Only your own projects are listed. Below them, **Agents** shows each agent's storage, counting its
chats and its own folder. The Orchestrator and Storage cleanup aren't projects, so they don't appear
here or in the thread list, but the total storage still counts them and a note says how much they
use. Reach a cleanup chat from **Open last cleanup thread** beside the storage reading, or in Settings
on the phone. On the phone, the thread list keeps its Agents group.

The **⋯** menu on a row renames the project in place or removes it. Refresh (↻, or pull down on
the phone) re-reads the numbers and measures the folders again; what is on screen stays put until
the new numbers arrive.

## A project's page

Select a project to see:

- **Chats, turns, storage, and tokens** at a glance.
- **Token usage**: the last 30 days and all time, a bar per day (hover or tap a day for its
  count), what the tokens were (fresh input, cached input, cache writes, output), and a
  breakdown by provider, using the names you gave your provider instances.
- **Storage**: the folder on disk, chat history, attachments, and artifacts, with how much each
  takes and when the folder was last measured.
- **Chats**: the largest ones (up to 50, or 10 on the phone), with their turns, storage, and
  tokens. On the web and desktop apps, select one to open it.

Rename the project with the pencil beside its name (Enter saves, Escape cancels). On the phone,
edit the **Name** field and tap **Save**.

## Browse files and review cache cleanup

In **Settings → Projects**, choose the environment and project, then **Browse files**.
Confirm that your screen is private. This works on desktop, web and mobile with a connected
server that supports project storage and grants terminal access. All paths and disk readings
belong to the selected computer.

Folders appear largest first by file length. **On disk** counts allocated blocks where
available, including directory overhead. **In files** counts logical lengths, counting a
hard-linked file once. The overview may reflect an earlier scan. Cache size is an estimate
based on known folder and file names, including agent scratch folders. It can include files
you should keep. Select a folder to measure it, use **Up** to return, or open a file for
its size, modification time and up to 4 KiB of plain text. Some private, binary and shared
files have no preview. Previews can still contain sensitive information.

**Cancel scan** stops further requests. **Refresh** starts a new scan. Partial totals may
omit links, unreadable folders, other volumes and paths beyond scan limits. Open smaller
folders if the scan reaches 250,000 entries, 10,000 direct children or 10,000 cache
candidates. The cache limit disables cleanup while file browsing and size accounting continue.
Use **Previous** and **Next** to page through long listings. Idle scans expire in five minutes.

1. Choose **Review cache** to see possible savings, age and why each file can be regenerated.
   This initial list is provisional. Only recognized TypeScript incremental state and ESLint
   caches in supported project locations can pass the dry run. The server checks file contents,
   ownership, Git ignore rules, tracking, locks, open handles and active project work.
   Nested Git repositories and worktrees are protected. Unsupported formats, unexpected
   fields and lint results with diagnostics stay on disk.
2. Set the minimum age in days and how many newest candidates to keep in this scan. Enter
   part of a relative path to exclude matches, ignoring case. Changing a filter clears
   selections. **Previous caches** and **Next caches** preserve selections. Retention
   applies across all pages, newest first. These controls apply to this visit and never schedule automatic deletion.
3. Select up to 20 files and choose **Dry run**. Check the exact paths and estimated space.
   A blocked dry run lists the paths and reasons and deselects only those files. Run it
   again to review the remaining selection. Cancel or confirm permanent deletion within one minute. The server checks again and skips
   files it can no longer verify. Refresh after cleanup to see the new totals.
4. Check the failure list and measured gain in free space. Other disk activity, snapshots
   and delayed block release can change this number, even when removal succeeds.

Cleanup requires a physical Git working directory with a commit, Git, Python 3 and lsof
on a supported Unix host. If a safety check is unavailable the file stays in place.
There is no recursive delete. Shared or overlapping projects, source, tracked changes,
live data and final deliverables are outside this cleanup flow.

Agents follow existing project conventions, including Unity, Unreal, Godot, Minecraft mod
and web tooling. For projects without a convention, look under the ignored
`.solla-cache/<task>/` folder for disposable caches, builds, logs, captures and temporary
work. Final outputs belong in the agreed delivery folder. Inspect scratch data before
asking its owner to clean up anything outside the supported cache formats.

## Removing a project

**Remove project…** removes the project from Solla Code. Nothing in its folder is deleted unless
you ask: the confirmation says so first, with the folder's size, so a project rooted at your home
folder is no risk to your files. Tick **Also move the folder to the Trash** to send the folder there
too (the Recycle Bin on Windows). It stays recoverable until the Trash is emptied, which is also
when the disk space comes back. Solla Code never deletes it outright, and if the Trash can't take
it, the folder stays where it is and you're told. The box is off for a folder that holds more than
this project: a drive, a home folder, a standard folder like Documents, a system folder, Solla
Code's own data, or a folder another project also uses. It says why. It then lists what goes: the number of chats (including archived ones), the
history, attachments, and artifacts they hold, and any chat that is working right now and will be
stopped. Removing deletes the project and every one of its chats.

The orchestrator's and agents' projects can't be renamed or removed. Delete or archive their chats
instead.

## What the numbers cover

**Tokens** are counted per turn, as reported by the provider, starting with the first turn that
finishes after you update to the release that added this page. Turns from before then weren't
measured, so they never appear. The page notes the date tracking began.

Claude, Codex, and Antigravity report per-turn usage directly. A Claude turn includes everything
the session used during it, sub-agents included. For providers or historical turns that do not
report native usage, **Usage analytics** estimates input, output, and prompt-cache reuse from
persisted turn history and clearly labels those quantities as estimated.

**Cost** is the price the provider reports at API rates. A Claude subscription may cover the work,
in which case you weren't billed this amount. Codex doesn't report a price, so its tokens show
without a cost.

**Storage** is the project's folder on disk plus what Solla Code keeps for its chats:

- **Folder on disk**: everything under the project folder, as the disk counts it (like `du`), on
  the folder's own volume. Hard-linked files count once and symbolic links aren't followed.
- **Chat history**: messages and activity, measured as stored.
- **Attachments**: images and files attached to its chats that are still on disk. The attachment
  retention setting clears these over time.
- **Artifacts**: files the project's chats published as artifacts.

Git worktrees made for its chats live outside the folder and aren't counted. The page says how
many there are.

A large folder, such as a home folder, takes a while to walk, so the environment measures folders
in the background, one at a time, and keeps each result for six hours. Opening the page measures
the folders not measured recently and shows **Measuring…** until each one lands; refresh measures
again now. A folder that holds other projects' folders counts their fresh totals rather than
walking them twice, and the page's total counts each folder once.

On a Mac without Full Disk Access for Solla Code, the measurement leaves out the folders macOS asks
about before an app reads them (Desktop, Documents, Downloads, Movies, Music, Pictures, and other
apps' and cloud drives' data under Library), so it never makes macOS show a permission prompt. A
folder you already work in, because a project lives inside it, is still counted. The page names
what was left out. Folders that couldn't be read are counted as such, so the size is a minimum.

The first start after updating measures existing chat history once, which can make that start
take a little longer on a large install.

## When checkpoints can't be taken

After each turn, Solla Code saves a checkpoint of the project folder so you can see the turn's diff
and restore it. This needs the folder to be a git repository that git will use. A folder that isn't
a repository just goes without checkpoints.

Git refuses a repository owned by another account. On Windows that includes any folder an
administrator, or an elevated process, created. Solla Code then says "Git won't use this folder
because it is owned by …" and gives the command that allows it:

```
git config --global --add safe.directory C:/path/to/project
```

The message appears once per chat, not after every turn, and again only if the reason changes.
