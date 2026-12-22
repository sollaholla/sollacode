# Side chats

A side chat is a temporary conversation fork that opens as its own right-panel surface. It keeps
the provider conversation available at the moment the side chat is created, so later work in the
main thread is not replayed into the side chat. The main thread can keep running while the side chat
is created and used.

On desktop and web, a newly opened side chat stays selected while its host's chat list catches
up. Closing or archiving it still removes the tab.

A blank side chat stays ready for your first message while its provider session is prepared.
Session setup alone does not show **Working** or replace Send with Stop. If Codex cannot copy
its native history because that history is unavailable or inconsistent, Solla starts an independent
session and tells the agent to query the parent before relying on earlier decisions. Other startup
failures show an error and leave the chat available for a new message.

Copying a long conversation can take a few seconds. A first message sent in that time, including
one sent by the chat that opened the side chat, waits for the copy and then starts from it. Before
version 0.1.651 that message could start without the copy. The copy then landed on the running turn
and marked it done, so the side chat looked finished while its agent kept working in the
background.

A side chat can tell its main chat something, and the reverse: ask it to "add this to the main chat" and it sends a message there, labelled with the side chat's name. If the main chat is working, the message joins the running turn. Before version 0.1.802 side chats could read the main chat but had no way to write to it.

Side-chat agents receive private concurrency guidance. They know they are working beside a main
conversation and avoid workspace changes that could interfere with it unless the user explicitly
asks for those changes in the side chat. The guidance exists because a side chat shares the main
thread's workspace while both run. For the same reason, a side chat opened from a side chat joins
the same main thread's panel instead of nesting under it.

A side chat is also told it is not the main chat. The conversation it was forked from, with any
work left unfinished in it, belongs to the main chat, which is still doing that work. The side chat
takes on only what was asked of it there: its first message, and what you ask it later. It
continues the main chat's work only when the main chat opened it to do exactly that, or when you
ask it to. Automatic messages don't change this: a resume after a restart or an update, or an
Agent-mode continue, comes with a reminder to carry on with the side chat's own task, or to say
it's done and stop. Before version 0.1.907 a side chat resumed this way could take up the main
chat's unfinished work, such as installing the main chat's build.

Opening a side chat from anywhere else, such as a notification or a link, opens
its main thread with the side chat's tab selected. Before 0.1.774 those links opened the side chat
full-screen as if it were a main thread. A promoted side chat is a main chat, so its links open it
on its own. Archived side chats, and side chats whose main thread is gone, also open on their own.

On a phone, the side chat's composer sits the same distance from the bottom of the screen as the main
chat's. Before 0.1.774 the home-indicator space was added twice, leaving an empty band and a lighter
strip under the composer.

Closing a side chat always asks for confirmation. Confirming closes its panel tab and archives the
backing conversation instead of deleting it, so it can be restored later from Archived. Closing
several tabs at once (**Close others**, **Close to the right**, **Close all**) asks one question for
all of them, archives the side chats together, and reports the result in one notice. Cancelling
leaves both the tab and conversation untouched. A side chat that is still running must be stopped
before it can be archived. Archiving or deleting a main chat also archives its open side chats.
If one is working, wait for it to finish or stop it first. In Archived, restore the main chat
before restoring its side chats individually. If the main chat was deleted, its side chats can
still be opened from Archived. In an ordinary project, promote a side chat to keep it as a normal thread;
promoted threads appear in the project sidebar and retain their independent provider conversation.
A promoted thread is a main chat in every way: it opens its own side chats, and its agent is told
on its next turn that the side-chat guidance no longer applies, so it edits files and runs commands
like any other thread. Before 0.1.725 that agent was never told, and kept treating itself as a
read-only helper of a conversation it no longer belonged to.
Promotion cannot be undone, so **Promote to thread** asks for confirmation first. Cancelling, Escape,
or clicking outside the dialog leaves the side chat where it was.
Side chats belonging to custom agents stay attached to their agent and cannot be promoted.
Previously promoted agent side chats are reattached to their original agent when the server starts,
preserving the existing conversation.

Agents can close side chats too. Any chat, including another side chat and the orchestrator, can close any side chat, and a side chat can close itself. It works like your own close: the conversation is archived, not deleted, and you can restore it from Archived. A side chat that is still working can't be closed by another chat, so its work is never cut off. One that closes itself finishes its reply first, then closes when its turn ends. Only side chats can be closed this way, never main chats.

## Automatic archiving on reused scheduled threads

When a custom agent's recurring scheduled task reuses the agent's persistent parent chat, Solla tidies older completed side chats created by that same schedule (including ephemeral worker delegations). The five most recently completed eligible side chats stay visible by default, and older completed ones are archived reversibly without touching the parent chat or its history.

Side chats that are active, awaiting approval or user input, pinned, manually created, restored from Archive, uncertain in ownership or completion, or owned by another schedule or parent chat are preserved. Pin any side chat from its tab menu or pane header to keep it visible across future scheduled runs, and unpin it whenever you no longer need it protected. Archived side chats remain readable and restorable from **Settings → Archived** as well as the **Archived side chats** section in the parent chat's Overview panel; restoring a side chat brings it back and protects it from being auto-archived again.

If archiving reports a full database or disk, free space on the machine running Solla, then retry.
For a remote connection, this is the server's disk, not your phone's storage. A database-open error
also calls out folder permissions as a possible cause. A failed archive leaves the conversation
available and the confirmation open so you can retry.

The orchestrator can tell a side chat apart from an ordinary thread and will say so when it
describes one, naming the conversation it hangs off. It could not before: side chats carry the flag
in the data, but nothing surfaced it, so a side chat was described as a normal thread and you went
looking for it in the sidebar - the one place side chats never appear.

Right-clicking a side chat's tab offers **Copy chat ID**. That id is how the collaboration tools
address one side chat from another conversation, and the tab is the only place it is reachable:
side chats are deliberately kept out of the project sidebar, so the sidebar's own "Copy Thread ID"
never applies to them, and the tab's title is user-editable and says nothing about which chat it is.

Renaming a side chat's tab persists the new title to the server so every connected device updates
immediately instead of storing a device-local override. Renamed chats (both side chats and main
threads) keep their original title and recent previous aliases, surfaced in tooltips and to agents
through `thread_collaboration`, `workspace_consult`, and `workspace_orchestration` so renamed chats
remain easy to identify.

Type `@` and choose a chat to mention it in your draft. The chip appears where you typed the
mention, including in the iPhone and iPad web composer. Backspace into the chip to remove it.

Voice recording and model controls are owned by the composer where they were invoked. A side-chat
recording can only update and focus the side-chat draft, and side-chat model or trait selections do
not replace the main chat's selection or the default used for new threads.

Provider background tasks show in the centered row above the usage bar, beside the side-chat
chip. It counts running tasks; completed tasks clear themselves. Select it to list every task in a
popup with its own scroll area. Grok background commands use the same chip as Claude sub-agents,
agent mode waits for them to finish, and you can stop a running Grok command from its row without
leaving the chat.

## Desktop chat overview side-panel

On wide desktop windows, an ambient **Overview** side-panel sits in the empty right margin beside
the centered conversation column. It surfaces git status (branch, worktree tag, ahead/behind
counts, pull request link, changed-file totals, and top edited files), every active side chat with
a live status dot and preview of its last output, task or plan progress, artifacts, and running
workspace items (background tasks, terminals, local servers, and open browser tabs). Selecting a
side chat, changed file, diff, plan, artifact, terminal, server, or browser tab opens that surface
directly.

The overview panel hides automatically whenever the right panel is open or when the chat pane
becomes too narrow to fit the panel beside the messages without overlap—including portrait mobile,
tablet, and narrow desktop windows. Use the hide button in the panel header to fold it into a
small **Overview** restore pill and click the pill to bring it back.
