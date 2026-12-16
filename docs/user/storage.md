# Storage and conversation cleanup

Solla Code keeps active conversation history, tool activity, browser state, artifacts, and chat
attachments in the environment that owns the thread.

For individual folders and cache files, use [Settings → Projects](projects.md#browse-files-and-review-cache-cleanup).

## Start a storage cleanup thread

Tap the free-space number beside the disk icon in the thread header, the Vibe overview or project
board header, or the phone browser's top bar. The chip is also available in the desktop app on the
host itself. The popup shows the machine's free and total space and a **Create cleanup thread**
button.

The button starts a dedicated thread in a **Storage cleanup** workspace on the machine whose
storage is displayed. The host creates and checks its own maintenance folder and uses its
configured Utility AI model, independently of your current project. Missing project folders
and offline projects on other devices cannot redirect the cleanup. Your conversation and draft
stay intact.

Cleanup threads show **Storage cleanup** as their project name in the sidebar thread list, on a
computer and on a phone. Their header names the workspace as plain text: there is no
"New thread in…" link, and no scripts, editor or git controls, because the workspace is
Solla Code's own, not one of your projects.

New cleanup threads start in **Auto** approval mode, including their first turn. An AI reviewer
approves routine actions; actions that need your approval still ask. You can change the approval
mode from the cleanup thread’s composer.

The button is disabled while that host is disconnected. The app opens the cleanup thread only
after the host accepts the request and this device receives the new project and thread. The
popup shows **Opening thread…** while those updates arrive, so a slow connection cannot send
you to an unrelated new draft. Closing the popup does not cancel opening the created thread.
Retrying a failed connection uses the same request to avoid duplicate threads. If the maintenance
folder has been removed, the host recreates it.

The cleanup request asks the agent to inspect disk usage, remove only confirmed disposable
files, and report the space recovered. It explicitly preserves login cookies, signed-in sessions,
saved credentials, personal files, source code, active work, and live Solla Code databases.
Opening the popup alone does not start a cleanup.

**Ask project chats to clean up** sends a request to the existing project chats on that machine.
The storage control shows how many requests the host accepted, and each chat shows an expandable
**Project storage cleanup** chip. In the native mobile app, the same action is under
**Settings → Automatic storage cleanup**.

Each chat keeps its provider, model, effort, and approval settings. Cleanup can join a busy chat
when its provider accepts input into the running turn, even while sub-agents are working. If
delivery would require stopping the turn, cleanup waits for it to finish. Archived, snoozed,
manually settled, and chats waiting for your input or a plan decision are skipped. Agents can clear
confirmed inactive, reproducible files from their own work and report what they reclaimed. Files
that another chat may still need are left in place.

## Loading long conversations

Opening a conversation loads its newest 300 messages first. The server also returns the total
message and activity counts plus opaque cursors, so the client can show how much older history
exists without transferring or rendering its contents. Scrolling near the top or using **Load
earlier messages** fetches the next bounded page. Provider context and **Export chat** still use the
complete durable conversation; this windowing changes only what an interactive client loads.

## Deleted conversations

Deleting a conversation removes its projected messages, activities, plans, sessions, browser
state, runtime state, work obligations, checkpoint diffs, and event payload history from the
database. A minimal deletion marker remains so connected and reconnecting clients can agree that
the conversation was deleted. Thread artifacts, terminal history, and recorded attachment files
are removed by the same deletion workflow.

A long conversation's history is removed a batch at a time, so deleting one doesn't hold up
other threads. If Solla Code quits or restarts before a deletion finishes, it finishes that
deletion the next time it starts.

Database pages freed by deletion are reused by SQLite. On a database that has never been
compacted, the file never shrinks on its own. Solla Code does not compact it automatically during
startup, because compacting a large database blocks launch for minutes and temporarily needs a
second copy's worth of free disk. You can ask for it instead; see
[Compacting the database](#compacting-the-database). After one compaction, free space is returned
while Solla Code runs; see [Reclaiming space without a restart](#reclaiming-space-without-a-restart).

## Delete old chat history

In **Settings → Storage → Chat history**, enter how many days of inactivity to keep
(30 by default) and choose **Preview cleanup**. The preview shows the number of eligible
chats, how much space deleting their saved images could free, and how much database
space compaction could recover. The estimate is approximate and excludes terminal logs.
A preview with no eligible chats shows **0 B**.

The cutoff applies to each chat's most recent activity. Older messages in a recently
active chat stay with that chat. Cleanup keeps chats with work in progress, pending
questions or approvals, saved artifacts, or dependent side chats. It also keeps system
and dedicated agent chats. Workspaces, browser caches, and provider configuration are
outside this cleanup.

Choose **Delete chats…** and confirm to permanently remove the reviewed chats and their
recorded attachments. If a chat changes before its deletion, the server keeps it and
reports it as skipped. Deletion frees reusable database space, which can be returned
to the disk by scheduling compaction separately.

## Compacting the database

**Settings → General → Storage → Database** shows how large the environment's `state.sqlite` is
(including its write-ahead log when that is over 1 MB) and how much of it is free space: pages left
by deleted chats and history that SQLite reuses but does not return to the disk on its own. On a
long-used install that can be more than half the file.

**Compact database…** asks for an in-app confirmation, then schedules a compaction for the next
time that environment's server starts. The row then says it is scheduled and offers **Cancel**; on
the desktop app it also offers **Restart now**, which restarts Solla Code so the compaction runs
immediately. Phones and remote browsers act on the environment they are connected to (the
mobile app lists each connected computer); they cannot restart it, so the compaction runs the next
time Solla Code starts on that computer.

At that start, before anything else opens the database, the server:

1. Checks the database is not open anywhere else and that the disk has room for the copy. The
   copy is about the size of the live data; the check asks for 1.1 times that plus 512 MB.
2. Writes a compacted copy beside the database (`state.sqlite.compacting-<time>`) with SQLite's
   `VACUUM INTO`, while holding an exclusive lock on the original.
3. Requires the copy to pass `PRAGMA quick_check` and to match the original's schema, version
   numbers, and every table's row count and newest row.
4. Flushes the copy to disk and, still holding the lock, renames it over `state.sqlite` (on
   Windows, which cannot replace an open file, the lock is released just before the rename).

It takes from a few seconds to about 30 seconds per GB of live data, depending on how much of the
file the system has cached and how busy the disk is, followed by the ordinary start (which is
usually faster afterwards). Settings shows an estimate at the slow end. The desktop
splash says "Compacting the database…" and browsers that load the server meanwhile get a
"compacting its database" page instead of a hung connection; the mobile app shows its usual
reconnecting state until the server answers. The desktop gives such a start
up to 30 minutes before it logs a readiness warning.

The compacted database is written with SQLite's incremental auto-vacuum turned on, so from then on
free space can be returned without another restart (below).

Compaction removes only free space: every chat, message, and setting is kept. It is safe to stop:
the rename is the only step that changes which file `state.sqlite` is, so a crash or a forced quit
leaves either the original or the complete, checked copy. Anything left from an interrupted run is
removed at the next start. If the disk is too full, another process has the database open, or any
check fails, the original is kept untouched and the reason is shown.

A scheduled compaction runs once. The request is consumed before the work starts, so a run that
fails, is skipped, or is interrupted is never retried on its own; schedule it again after fixing the
reason. **Last compaction** shows when the last run finished, the size before and after, and the
reason when it did not compact.

Starts made by the app updater never compact: the updater checks that the new version answers
within about two minutes and restores the previous version if not, so a compaction scheduled before
an update waits for the next ordinary start (Settings says so). **Restart now** counts as an
ordinary start. Servers running under Bun cannot compact and report the request as skipped.

## Reclaiming space without a restart

On a database that has been compacted once, the Database row offers **Reclaim now…** instead of
**Compact database…**. After an in-app confirmation (on the phone, an alert naming the computer), the
server:

1. Returns free pages to the disk with SQLite's `incremental_vacuum`, in small batches sized to hold
   the write lock for about 25 ms each, with a pause between batches so chats keep saving. The run
   stops after one minute; the result says how much free space is left, and you can run it again.
2. Folds the write-ahead log into the database and truncates it to zero bytes
   (`wal_checkpoint(TRUNCATE)`). If a reader is still using it, the log is left for SQLite's own
   checkpoints to shrink and the result says so.

The work runs on a separate thread, so the app stays responsive. Each batch is an ordinary SQLite
transaction: quitting, a crash, or a power cut part way leaves a consistent database with every row,
and the next run carries on. Nothing is deleted; only empty pages are returned.

**Reclaim now…** is also offered on a database that was never compacted when its write-ahead log is
over 32 MB; there it only truncates the log, and the result suggests compacting once.

Every 10 minutes, whatever else is running, the server also returns up to 256 MB of free space on
its own, for at most 3 seconds, when more than 64 MB is free. It uses the same small batches. Databases
created by this version start with incremental auto-vacuum, so they never need a first compaction.
Servers running under Bun do not offer **Reclaim now…**. Older servers do not report incremental vacuum, so clients
show only compaction for them.

## Measuring what fills the database

`scripts/measure-state-db.ts` reports where a `state.sqlite` spends its space. It needs the
repository's Node version (24.13 or newer) and runs from a checkout of this repository:

```sh
node scripts/measure-state-db.ts /path/to/userdata/state.sqlite --snapshot-dir /a/volume/with/room
```

It reads only the page counters and the write-ahead log size from the file you name (free pages and
the log exist only there), then measures a `VACUUM INTO` snapshot, which is consistent even while
Solla Code is running. It refuses to start unless the snapshot's volume has the database's live size
plus 10% and 512 MB free, and deletes the snapshot when it finishes or is interrupted
(`--keep-snapshot` keeps it). While the snapshot is being written, the running server's write-ahead
log cannot be folded back into the database, so it may grow until the snapshot finishes. The report
lists:

- the file, write-ahead log, free-page, and live sizes, and the auto-vacuum mode;
- every table's and index's size from SQLite's `dbstat`, with row counts;
- the largest row groups: events by type and by chat, activities by kind, messages by role;
- event bytes per day for the last 14 days;
- bytes per turn for each history table, and event bytes per Vibe review round (builder and
  reviewer chats);
- large payloads (16 KB and over) stored more than once in the same table.

`--json` prints the same report as JSON, and `--top <n>` sets how many rows each list shows.

What a long-used install measured (2026-12-14, a 20.6 GB database): 53% of the file was free pages.
Of the live data, about 4 GB was the event store (`orchestration_events`, mostly
`thread.activity-appended`) and about 3 GB the activity projection, almost all of it completed tool
results; each tool result is in both, because the projection is rebuilt from the events. Command
receipts and their indexes took about 0.7 GB. In-progress tool updates added about 0.4 GB, nearly all
from before the newest day; in the newest 60,000 activities they took 20 MB against 54 MB of completed
results, so no table was writing the same large payload again each round. Reclaiming and compaction
return only free pages and never remove history. The only feature that deletes chats to save space
is [Delete old chat history](#delete-old-chat-history), which you start and confirm yourself.

## Archived chat retention

**Settings → Archive → Delete all archived chats** deletes the currently listed archives
across connected environments after one confirmation. Chats archived while cleanup is running
stay in Archive, including side chats archived with a main chat. Restoring and re-archiving a
chat also protects the new archive on updated servers. The cleanup notice reports deletions
and any chats the server skipped. Older servers receive a request for each confirmed chat
with its original archive time as a cutoff.

Enable **Settings → General → Auto-delete archived chats** to permanently delete chats
48 hours after they were archived. This setting is off by default and applies to the
primary environment, including chats archived from web, desktop, or mobile. Each environment
owns its own setting. Disabling it stops future automatic deletions.

Cleanup runs on server startup and once per minute while the server is running, using the
same deletion workflow as manual deletion. If the server is offline at the deadline, cleanup
runs after it starts again. Restoring a chat before cleanup keeps it; archiving it again starts
a new 48-hour period. Already deleted chats cannot be restored.

## Attachment retention

**Images you send stay until their chat is deleted.** Deleting the chat removes them, including when
an archived chat is deleted automatically.

**Settings → General → Attachment retention** controls how long everything else stays on disk:
browser snapshots, images an agent read, and voice notes. The default is **48 hours**. Cleanup runs
in the background at startup, whenever the retention value changes, and once per day. Files whose
modification time is at least the configured age are permanently removed; regular conversation text
remains until its thread is deleted.

The same limit used to apply to images you sent. Those already deleted can't be recovered, and show
as no longer available.

The attachment directory is walked incrementally so a large store does not have to be loaded into
memory. Closing or deleting a thread removes only the attachment paths recorded by that thread and
does not scan the complete attachment store.

## Automatic cache and update cleanup

**Settings → General → Automatic storage cleanup** is enabled by default. It applies to the
desktop host's primary environment and can be switched off from desktop, web (including a phone
browser), or native mobile Settings → Automatic storage cleanup. The desktop checks the saved
setting before each deletion; unreadable settings stop cleanup. This setting is separate from chat,
attachment, and browser-recording retention.

- **Browser caches:** one minute after launch and daily thereafter, clear inactive HTTP and compiled
  code caches older than 7 days, then the oldest eligible caches until their combined size is under
  2 GiB. Profiles used by an open browser view and caches modified within 24 hours are protected,
  so the budget is a soft limit. Legacy profiles on disk are included. Electron's cache-only APIs
  preserve cookies, saved logins, credentials, Local Storage, IndexedDB, Service Workers, and
  Session Storage. Cache files are downloaded or compiled again as needed.
- **Mac updates:** after the replacement app passes its health check, retain the newest five Solla
  installers per architecture and format in the installer directory, plus the installer just used.
  Older packages and their blockmaps must be at least 24 hours old and not open in any process.
  Temporary extraction copies are removed by the updater on exit. Unknown filenames, development
  builds, and other directories are left alone.
- **Mac Codex runtimes:** two minutes after launch and daily thereafter, retain the newest three
  standalone versions per platform plus the current, explicitly configured, and running versions.
  Cleanup stops while Codex's installer lock is open or a process inventory is unavailable. Recent
  versions, unknown builds, conversation logs, and provider configuration are preserved.

- **Server compile cache:** the desktop server keeps V8 bytecode for its own code in
  `<Solla home>/caches/node-compile-cache` so it starts faster. Only the server uses it: provider
  CLIs, terminals, Vibe commands, and anything else it starts run without `NODE_COMPILE_CACHE`.
  One minute after the server starts, it removes the folders left by other Node versions and wipes
  the current one if it holds more than 256 MiB; the next launch compiles it again. This bound is
  always on, independent of the setting above, and touches nothing outside that folder. The
  server log records what it removed.

The desktop log records cache/runtime cleanup results; the updater log records retired installers.
Both include the measured change in available disk space, which can also reflect concurrent work.
Desktop browser cache cleanup applies on macOS, Windows, and Linux; installer/runtime pruning
currently requires macOS. Remote servers and project asset-generation output are not swept.

## Browser recordings, screenshots, and downloads

The desktop app keeps preview-browser recordings, saved screenshots, and files an agent downloaded
without a save prompt in `browser-artifacts` inside its state directory. A background sweep runs a
minute after launch and hourly after that. It deletes files older than 7 days, then the oldest files
first until the folder is under 2 GiB. Files modified in the last 24 hours are never deleted, so a
download in progress or a recording an agent just reported stays put. Files a person allowed into a
project folder are not in this directory and are never swept.

## Preview snapshots in provider history

`preview_snapshot` returns the page's text, interactive elements, and a screenshot. The accessibility
tree it includes is limited to about 48 KB (nodes Chromium marks as ignored are dropped, and the
result says how many nodes were left out), and the page is sent once instead of twice. Providers keep
every tool result in their own history, so an unbounded snapshot repeated across hundreds of calls
used to grow a single provider session to hundreds of megabytes.

## Renders and other large page results

`preview_evaluate` hands at most 64 KB back to the agent. For anything bigger, such as a canvas render
or a file the page generated, the agent returns it whole and passes `saveTo` with a file path: the
host writes the file, up to 32 MB, and the agent gets back only the path and size. A data URL (from
`canvas.toDataURL()`, for example) is written as the picture's bytes. The path must be in the chat's
project folder, its agent folder, or the temp folder. Before this option, an agent that wanted a
render read it back a few kilobytes at a time, about forty tool calls per picture, and every piece
landed in the chat's work log and the database.

## Stored tool diagnostics

Solla Code limits individual strings in newly stored raw tool results to 16,384 characters,
including Claude SDK results and MCP output. This limits duplicated diagnostic data in the
conversation database; tool inputs, normal chat messages, and the results delivered to the
provider remain unchanged. Large raw result fields in the work log may be truncated. This
limit does not shrink an existing database file or delete files in agent workspaces.

## Export

**Export chat** writes the complete conversation to JSON. In the desktop app, Solla Code reveals
the exported file in Finder immediately. The web app downloads the same JSON through the browser.
Export no longer creates a persistent background-task record.

## Recovering from a stalled provider or full computer

When a thread fails because its provider did not start, the computer ran out of storage, or the
host ran out of memory, the error banner offers **Fix with AI**. This starts a background Agent-mode
thread in a dedicated project named after the computer, rooted directly in the user's home folder.
The current chat and workspace stay open.

The repair thread always uses approval-required access. Its operating instructions require it to
measure the computer first, distinguish an app retry defect from general host pressure, act only on
exactly identified orphan processes, and limit storage cleanup to measured reproducible caches.
It must not broadly kill processes or remove projects, documents, browser profiles, local models,
credentials, device images, archives, or the live Solla Code database. The thread finishes with
before-and-after measurements and an exact list of every process and path it changed.

A provider startup control timeout is terminal for that attempt: Solla Code closes the failed
worker and does not recreate it in a long retry loop. Explicit upstream retry signals retain their
normal bounded retry behavior.
