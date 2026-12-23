# Sidebar

## Thread rows and sections

A thread row leads with the project's favicon (or a monogram badge showing the project's first
letter) beside the thread title with ellipsis truncation, followed by a second line showing the most
recent tool call text and trailing icons for remote environments, Git branch status, and the
provider. Hovering the branch icon shows the configured branch name and Git working-tree or
ahead/behind stats. A third line appears only when a pull request badge or change counts are shown.

Hovering a thread shows its full title, project name, environment, branch, and model. When side
chats belonging to that thread are actively working, the hover overlay also lists up to the 3 most
recent working side-chat requests with each side chat's provider icon (automatically replacing older
entries as newer ones run).

The **Agents** and **Threads** headings fold their sections, and the **Threads** heading stays
pinned above the list as you scroll. Each expanded dropdown—including **Working**, **Finished**,
**Idle**, **Snoozed**, and **Settled**—shares the available height evenly when filled and scrolls
inside its own localized scroll region. Your view mode and every dropdown's open or closed state are
remembered across restarts.

A chat marked **Waiting for slot**, with a still hourglass, has work ready but Solla is already
running as many turns as it starts at once. It needs nothing from you: open it to see which limit
it hit and which chats use the slots. In the grouped view it sits under **Working**. See
[Composer](./composer.md) for which work waits this way.

Use the parameters button beside the **Threads** `+` button (or **Settings › Thread list**) to
switch between **Simple** (one chronological inbox list) and **Grouped** (**Working**, **Finished**,
and **Idle** dropdowns). When you focus a **Finished** chat and clear its green checkmark, it stays
in **Finished** while focused and moves to **Idle** once you switch away.

## Settling a thread

Settle moves a completed thread out of the active list and into the **Settled** section. Solla Code
asks for confirmation before settling from a row, a context menu, or a multi-thread selection.
Canceling the dialog leaves the thread and the current selection unchanged. A settled thread can be
returned to the active list with **Un-settle**.

Dedicated agent, Orchestrator, and Agent Builder chats stay active permanently. They do not settle
after inactivity, on a closed or merged pull request, or through a Settle action.
This also applies to older Agent Creator chats. Any old settled classification
is ignored when opening these persistent chats.

Side chats stay active the same way until you promote them. A promoted side chat is a main chat and
settles like any other thread.

Archive, unarchive, settle, and un-settle remain available while a remote computer is offline.
Solla Code stores the latest choice for each thread and sends it when that environment reconnects;
reversing the choice before reconnect replaces the pending action instead of replaying both.

## Read and unread

Opening a chat marks its current activity as read. A completion or snooze wake while the chat is
open also clears its indicator. Streaming text does not repeatedly mark it read, so **Mark unread**
stays in effect until you reopen the chat, it starts or finishes another turn, or it wakes again.

Right-click a sidebar chat or agent—or press and hold it on a touch screen—to open its menu.
**Mark as read** appears when that chat or agent has a green completion checkmark, and **Mark all
as read** appears whenever any chat or agent in the sidebar has one.

## Reopening long chats

Web, desktop, and mobile save a recent window of each chat for reopening. Older messages stay on
the environment that owns the chat and load as you scroll back while connected. Saving the recent
window does not remove messages you are already reading. Offline, only the saved window is available.

After the cache format update, the first open needs a connection to refresh older saved copies.
Your conversation history on the owning environment is unchanged.

If the desktop app cannot open its local cache, it loads the chat list and conversations from the
connected environment. Cached views and the durable command queue are unavailable until the local
database can open again.
