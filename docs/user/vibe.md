# Vibe boards on a phone

For licensed suites, see [optional attested CI evidence](vibe-attested-ci.md).

Open **Vibe** in the sidebar. When space is tight, the project count, token total and computer storage controls move below the title. Refresh stays in the header.

The logos beside the agent count show the providers in use. When a project is idle, they show the selected providers. Hover over the logos for the full list.

Select a project to open its board. On phones, the board header stays on a single row with navigation, project name, a tappable status indicator light (tap to open a compact status details popover), and a top-right three-dots (**Board menu**) button containing primary actions, board settings, project tools, and host status. Scroll the board vertically to reach its notices, column tabs, and items.

On phones, each board reopens on the column you last chose, even after you close the app. If that was **Needs you** and nothing needs you now, it shows **Queue** until something does. At the top of any Vibe chat, on a phone or a computer, select **‹ Vibe** to go back to its board.

On the dashboard, **Queue** shows ready items on the left and items that need your attention in yellow on the right. For example, **5 • 2** means five are queued and two need you. When nothing is ready to start, Queue shows only how many items need your attention. Scheduled and routing items appear separately.

The **Working** count on the dashboard and **In progress** on the board show active items first and waiting items second. For example, **3 • 2** means three active and two waiting for a resource, another item, a chat or a time, five in total. When nothing is waiting, you see a single count. This is not a limit: hover over the count to see the total and how many agent slots are in use. Reviews, merges, and some items that need you use slots too, so that number can differ from the active count.

### Quick actions on a project

Touch and hold a project on the dashboard, right-click it, or select its three-dots (**Quick actions**) button to open a menu without opening the board. With a keyboard, move to the three-dots button and press Enter.

- **Open board** opens the project's board.
- **New request** opens the board with the new request form ready.
- **Project settings** opens the project's settings over the dashboard: its name, grouping rule, usage and storage, and **Remove project**. For the board's models and limits, open the board and use its own settings button.
- **Pause** or **Resume** switches the board on or off right away. Pausing also stops the work in progress, including reviews, merges and deployments. See [Pausing a board](#pausing-a-board).
- **Snooze** hides the project until the time you pick.

If the project's computer is not connected, Pause, Resume and Snooze are unavailable until it is back. You can still open the board and **Project settings**. Snooze appears only when that computer runs a version of Solla that supports it.

### Snoozing a project

A snoozed project moves out of the main grid into **Snoozed** at the bottom of the dashboard, on every device you use. Select **Snoozed** to show or hide those projects. Each one shows when it wakes, soonest first, and returns to the grid by itself at that time. To bring it back sooner, select **Unsnooze** on its card or in its menu. Right after snoozing you can also select **Undo** in the message that appears.

Snoozing only tidies the dashboard. The board keeps working, still notifies you, and still counts in the totals at the top. To stop the work, use **Pause**.

### Reading a board

Tap a column tab to see its items, or tap a card to open the full item. Long branch names wrap in the **Ready to merge** banner inside item details, and wide Markdown tables and unwrapped code scroll inside the item.

Long columns load only the cards near the part you are looking at, so a board with hundreds of items scrolls smoothly on a phone. Your browser's **Find in page** therefore only finds cards near the screen.

For visual work, keep the item open to watch **Verification screenshots** update as agents generate images or share previews in chat. Tap a thumbnail to open the gallery. **Attachments** stays reserved for images you supply at intake or via **Add image**, paste, or drop.

### Searching a lane

Every lane has a search bar at the top. Type in it to search only that lane. The board shows the matching tickets with the best match first, marks what matched in their titles, and counts them, such as **4 of 82**.

- The search covers titles, descriptions, tags, type, priority and ticket IDs. Type several words in any order to narrow it down: `high login` finds high-priority tickets about login.
- Small typos and shortened words still match, such as `serach` or `srch` for "search". In descriptions, only typos are forgiven.
- In **Staged**, the search also looks through the merged archive and opens it for you.
- Select **×** or press Escape to clear the search. In an empty search bar, Escape leaves the bar. When nothing matches, **Clear search** brings the whole lane back. Each lane keeps its own search until you open another board.
- A ticket whose steer box is open, or holds a note you haven't sent, stays at the end of the list, so the note isn't lost.

While **Queue** is searched, cards can't be dragged, because the order on screen is not the queue's order. **Start** still works, and on a phone the card's menu still has **Move to top** and **Move to bottom**, which count the whole queue.

### Reading a board from a chat

An agent reads a board with the `vibe_board` tool. `get_board` returns a short overview, never more than 32 KB however big the board is:

- the board's settings and how many items are open and finished;
- one short row per item: its ID, title, status, type, priority, tags, position and what it is waiting on.

Open items come first, then the 20 that finished most recently. When there are more, the reply says how many and gives a `nextOffset` to pass as `offset` for the next page. To check for a duplicate, pass a few title words as `query`: it searches open and finished items alike. `get_item_detail` has one item's brief, reviews and notes.

## Starting with a new project

When you open a board with permission to run work, enable pickup or queue a task, Vibe prepares Git in the project folder. If the folder has no repository, Vibe creates one locally. If it has no first commit yet, Vibe takes an initial snapshot on the configured branch. Nothing is pushed. Opening the dashboard or viewing a board with read-only access leaves Git alone.

The snapshot includes ordinary project files. It skips staged and ignored files, nested repositories (including bare mirrors), symlinks, files over 100 MiB, common caches and recognizable secret filenames. Files with Git filter attributes stay local so the snapshot can run without invoking those filters. Vibe identifies secrets by filename alone. Add private paths to your ignore rules before opening the board. Vibe leaves existing commits and your staging area intact.

## When the board's computer is hard to reach

A board loads from the computer that runs the project. If that computer is unreachable, the page shows **Reconnecting to _computer_…** instead of **Loading Vibe board…**. It appears when the connection has been down for 3 seconds, or when the link dropped and the board still has not arrived 10 seconds after you opened it. A computer that has stopped retrying shows **Couldn't connect** at once. If the computer stays connected but has not sent the board after 10 seconds, the page says **Still waiting for _computer_** instead. **Retry** asks for the board again and reconnects only if the link is down, so it never cuts a working connection. **Connections** opens the connection settings. The message stays until the board arrives, so it does not flicker while the link comes and goes.

A board that has already loaded stays on screen when the connection drops. After 3 seconds an amber **Out of date** chip appears beside the board status (an icon-only chip on phones). Tap it for details and **Retry**. Reconnecting alone does not clear it. It changes to **Up to date** when the computer sends the next board, then disappears after 4 seconds.

The **Vibe** overview behaves the same way for each computer. A line under the header names the computer and offers **Retry**. Cards show **Reconnecting** instead of **Loading**, and a small amber icon marks statuses that may be out of date.

## What the builder checks before review

For standard items, the builder records what should happen, what might break, how it checked and what it observed. You can follow the findings on the board. For motion work, look in the builder chat for marked frames from the player camera. The observation must name the affected behavior and describe what happened. A passing build or score alone cannot clear a defect.

When the title, or a line of the brief above its acceptance criteria, asks for visible motion, footage becomes the default for every check on that item. Lines that only protect something, such as "Leave the walk animation unchanged" or a list under **Out of scope**, do not count. The builder can see which line it was. If nothing visible changes for one of those checks, the builder can give other evidence and say specifically why. The reviewer checks that reason against the diff. A check that itself names visible motion, or that already has a motion record, always needs footage unless you waive it.

After a failure the builder keeps the evidence, changes the work, repeats the failing steps and checks a nearby working case. A repeated failure calls for a different fix. If work stops, the builder can reuse checks that still match the revision. Missing or stale checks hold hand-in. To waive a check, pick the option on the builder's question card that says it waives that check, such as "Waives C2." or "Waives the part of C2 about icon taps." Your answer is saved on the item and is enough on its own: you never need to repeat it in **Steer**. You can also waive a check without being asked by naming its ID or the specific test in your instructions, for example "Waive C2". A waiver covers only the check, and the part of it, that it names; the builder still has to prove the rest. It ends if the check is reworded, or if you later say the check must hold. A feature that skips a step does not waive verification. Human decisions stay separate.

The reviewer records an independent observation before seeing the builder’s account. To resolve a discrepancy, the reviewer must identify the affected criterion, link the original evidence to a fresh passing retest of that criterion and explain the outcome. Fast mode keeps its shorter workflow.

### Solla typechecks the hand-in

When a builder hands in, Solla commits anything left over and runs the project's own typecheck on that commit, for the packages the item changed. No model is involved. New errors go straight back to the builder in the same turn, with file, line and message, so a type error does not cost a review round. Errors that were already there when the item branched off are counted and left alone.

A package is checked when its `package.json` has a `typecheck`, `type-check` or `check-types` script and the item changed one of its TypeScript, Astro, Vue or Svelte files, its `tsconfig` or its `package.json`. The root script of a workspace is never run, because it checks the whole repository. Packages that only depend on a changed one are not checked, so the reviewer still looks at those.

If the check cannot run, the hand-in goes through and the board says why. That happens when:

- the dependencies are not installed, or belong to another lockfile
- the board does not run in **Full access**
- the computer is low on memory, or other work has reserved it
- one run takes more than 5 minutes, or the whole check more than 10

The check reserves about 4 GB from the board's **Memory** resource while it runs, if you set one up, and takes turns with the reviewers' runner checks.

If a builder keeps signing off with the same errors, Solla returns the work twice and then lets the review decide. Items in Fast mode, items that work in the project folder and projects without such a script are handed in as before.

## What a card tells you

A card in **Needs you** starts with one plain sentence that says what you have to do, for example **Unsaved changes in the target folder block this merge, so stash them and retry.** The banner above the board, notifications, voice calls and the item's details say the same. If Solla does not know why an item stopped, it says so and points you to the item's chat.

Open the card for the rest:

- **The button that answers it comes first**, for example **Stash local changes & retry**, **Open Builder chat** or **Choose model**. The other choices follow in a quieter style.
- **Technical note** holds the full original message. It is folded in under the sentence. Open it to read it, or select **Copy** to pass it on. Email addresses and private network addresses are hidden in both.
- **Checks have a name.** Where a note mentions an acceptance check such as `C3`, the start of its text stands beside it. The number is the brief's own, or the check's position if the brief does not give every check a different number; see [How criteria are found and numbered](#how-criteria-are-found-and-numbered).

When a Builder is stuck on a check, it can write the sentence itself. Solla uses it if it is short and plain. Otherwise you see the standard sentence, and the Builder's words are in the technical note. Notifications always show the standard sentence, even when the card shows the Builder's own.

The card has a **Retry** button only where retrying helps. If the item needs a decision first, open the card.

A card in **In progress** or **In review** says what the item is doing now, or shows the agent's latest update. Messages about Solla closing the processes of an ended session are not shown on the card. They stay in the item's activity. A Builder that was stopped, or an agent that keeps getting interrupted, still shows on the card.

The item that holds the board has a red tag, first in its row of tags and beside its status at the top of its details: **Merge blocker** for a [priority merge](#finish-a-priority-merge), or **Deploy blocker** for a [failed-deploy recovery](#decide-on-a-recovery-hold). The banner above the board uses the same words. Other work on the board waits for that item, and it goes [ahead of everything else](#blockers-go-first). The tag shows whatever the item is doing, beside its normal status, and goes away when the hold ends. It has nothing to do with the item's own priority, even if that is **Blocker**.

## When all workers are busy

Automatic pickup counts items in progress, in review, and merging. A pending reviewer edit decision or blocked review or merge commit also holds a slot. A worktree item that only [waits for a busy computer](./vibe-review-pauses.md#when-the-computer-is-too-busy-to-check-a-review) does not. At or above the board or host limit, queued items keep their order and use no provider retries. One free slot admits one eligible item. Switching builder models can also resume a paused item once a slot is available.

**The builder exhausted its provider retries** means the provider never confirmed a turn for that prompt. Open the builder chat to check the delivery error. The warning alone does not identify the cause.

See [What a card tells you](#what-a-card-tells-you) for how to answer an item in **Needs you**. A builder that resumes after a temporary interruption returns to **In progress** with its resource reservations.

If the builder folder disappears, retry the item from Vibe. Vibe keeps the chat, restores the missing worktree from the surviving branch or recorded base, and asks the builder to reconstruct lost edits from thread history. Uncommitted edits may be unrecoverable. If the checkout is locked or ownership is uncertain, the item pauses for inspection.

If a previously working builder exhausts two consecutive prompts without a reply, **Retry now** and **Move to end of queue** can start a fresh builder chat at the next pickup. Both respect the queue and worker limits. Vibe checks for pending work and late delivery first. The new chat gets the same checkout, unfinished changes, item brief, attachments and open review findings. The earlier chat keeps its history. If the fresh builder also fails, check its delivery error and the selected account and model before retrying.

## When boards can fill the automatic turn limit

Each computer runs a limited number of [automatic turns](./composer.md#automatic-turn-limits) per provider at once, 6 unless you change it. Prompts from Vibe start regardless, but when a Builder, Reviewer, Advisor or Merge chat carries on by itself afterwards, that turn takes one of those places. If the boards on a computer can run as many agents as the limit, they can take every place on a provider, and scheduled agent tasks then wait or miss their run.

A warning in the board's settings says so, names the boards and shows how many agents each may run, for example **Acme Web (4), Acme API (2)**. On a computer it is at the top of **Models and board settings**. On a phone it is there too, and in the **Board menu** under the agent count.

- It counts the **Concurrent agents** setting of every running board on that computer. Paused boards and boards of removed projects do not count. Snoozed ones do, because they keep working.
- It appears when the boards together reach the limit per provider, even if they use different providers, and goes away as soon as they are below it.
- To clear it, lower **Concurrent agents** on a board, pause a board, or select **Change the limit**. For a board on another computer, change the limit in Settings on that computer.

It is only a warning. The boards keep working as before.

## When an agent takes time to start

The board keeps an item in progress while its chat is starting or waiting for an automatic retry. Previously, Vibe treated a missing provider turn ID as a lost prompt after two minutes, even when the server was still delivering it. Vibe now checks delivery for that specific message before resending it.

**Queued for Codex** means the server has the prompt. Vibe prompts start as soon as the chat is free: they no longer wait behind other long-running turns on the same provider (before this, six long Vibe turns on one provider kept every new Builder, Reviewer, Advisor and Merge chat on **Queued** for minutes). Builder, Reviewer, Advisor and Merge chats run only while their item holds one of the board's **Max concurrent agents** slots, so that setting is what limits their prompts. A turn one of these chats starts by itself afterwards also needs a free [automatic turn](#when-boards-can-fill-the-automatic-turn-limit). While a fresh builder waits for its first turn, the timeline keeps the queue label and hides **Working**. If the server temporarily cannot read the builder chat, it retries the same delivery up to eight total attempts. Stopping the chat cancels the delivery. A model change alone cannot restart a stopped prompt.

If a resumed prompt says **Not sent**, open **Needs you** in Vibe and choose **Retry now**. Vibe checks for a late provider acknowledgement before sending another prompt. You can keep working in the same checkout without deleting any messages. Deleted messages stay deleted.

A message you type in a Builder, Reviewer or Advisor chat only runs while the board has work for that chat. Stopping a Reviewer before it submits grades ends its review round and returns the item to **Queue**, where a [new review comes next](#when-a-review-is-cancelled). Later messages in that chat say **Not sent** with the reason. Hover the label to read it. When the item needs you, the message shows **Retry item**, which does the same as **Retry now** on the board. Otherwise it explains what the chat is waiting for, such as the Builder's next hand-in, and offers no **Send again**, because sending again cannot work until the board changes.

If a local builder worker times out and closes before accepting the prompt, Solla automatically retries once with the same message.

If the builder cannot start after recovery ends, open the item under **Needs you**, check its chat for the provider error, and retry the item. The startup warning clears when the board confirms recovery, including after reconnecting.

## When a ticket runs out of usage

A ticket whose Builder, Reviewer, Advisor or Merge Agent ran out of usage stops under **Needs you**, and its card says which one it was. Vibe never picks another model by itself.

**Switch model** on the card, or **Switch model or account…** in its details, gets it going again in one step. Pick an account, a model and an effort, and choose what to use them for:

- **Only this ticket** saves the choice as the ticket's own model for the role that stopped. The board's settings stay as they are.
- **All 5 tickets out of usage on `<account>`** does the same for every ticket on the board that stopped on that account, each for its own role. It lists them first.
- **The board's `<role>` setting** changes the default for every ticket without its own model, now and later. It is not offered for a ticket that has its own, because the board's setting doesn't reach it.

To switch only some of them, [select them](#changing-several-tickets-at-once) under **Needs you** and use **Switch model or account…** in the bar.

The list of accounts shows how much usage each one has left. Accounts that are known to be out of usage come last, and picking one asks for a second look. **Usage unknown** means the account has not reported any yet.

There is no separate **Retry**. Switched tickets go on as slots allow, ahead of the rest of the queue and in the order you see them, also with **Manual dequeue** on. A Reviewer or Merge Agent starts its check again. **Retry** is still there for when the same account has usage again.

If a ticket can't be switched, the others still are, and it is listed with the reason. For example, it already went on, or its board is paused.

While a ticket is stopped on a usage limit, Vibe doesn't start tickets on that board that would use the same account and model, since they would stop too. Tickets on another account or model go on.

## Ask fewer questions

Auto-route checks the selected provider before sending a new or edited request. Quick retry keeps a usable assignment. If it is unavailable, retry can use the replacement you chose for this project. With no usable selection the request and images stay available while you choose a provider. Shared mode uses the configured shared account for that provider.

Board steering, Auto-route, and the Deploy Agent each reuse a single project-scoped chat (**Steering chat**, **Auto-route chat**, and **Deploy chat**) across sequential runs instead of creating a new thread every time, rotating cleanly to a fresh chat only if the previous one is archived, deleted, or reaches its turn cap. The Auto-route chat is the exception on archiving: Solla archives it whenever routing finishes, and the next request reopens that same chat until it reaches its turn cap. If another Auto-route request arrives while one is still running, it queues in order onto the same Auto-route chat.

Vibe roles check the brief, project conventions and existing receipts before asking for help. A shared reviewer can independently reassess earlier work unless the brief requires separate people.

Turn on **Ask fewer questions** on a regular Codex or Claude question card. The choice applies to the connected environment. The web and desktop apps carry an existing opt-in over to each connected environment that has no saved choice. An explicit opt-out on another computer stays off. Turn it off on the same kind of card to stop adding the guidance to future turns.

With this setting on, steering and recovery briefs tell builders to finish authorized, reversible preparation and summarize their work. Preparing an isolated release candidate still leaves live changes and publishing behind their own approval steps. Builders can reuse a recorded selection on an identical scoped Solla question in the same chat. Changing the target, revision or choices requires a fresh decision. An open card stays pending.

The switch adds a note to your answer. Solla also sends the current preference to Vibe Builders across providers when they start or resume work. If generated exports are missing from a worktree, Builders are asked to check compatible files in the same project's primary checkout read-only before asking you to stage anything. Writes stay in the assigned worktree or a folder the Builder creates in the OS temp dir.

This guides the agent’s decisions. It grants no access and leaves approval prompts, sandbox rules and Agent mode answers unchanged. If permitted alternatives fail, the Builder should ask once and name the access or decision it still needs.

## What agents do without asking

While the Builder is working, type directly in its chat and press Enter to steer it. The other chats dedicated to that item are read-only, even when you focus them. When the assignment changes, the new chat accepts messages and your drafts stay in their original chats.

Vibe runs Builder, Reviewer and Advisor chats in Full access, so routine work inside the item never shows an approval card: editing files, writing scratch, and running the project's own test, lint, typecheck and build commands. Their prompts tell them to pick sensible defaults for minor choices and mention them, and to ask you only when they are truly blocked on something only you can decide: accepting or pausing the item, a credential or sign-in, an external send, publish, push or purchase, live user data, or a scope choice the brief leaves open.

Scratch and temp files never need your permission:

- **Builders** put scratch files and temporary verification screenshots under `.solla-cache/<task>/`, `$SOLLA_SCRATCH_DIR`, or a folder they create in the OS temp dir, share visual proof via `display_image`, and delete scratch when done. Vibe never commits `.solla-cache/` (see [Storage, worktrees & cleanup](#storage-worktrees--cleanup)). Any other untracked file is committed at hand-in, and unrequested newly-added verification screenshots in repo docs folders block hand-in and merge (existing intentional user-facing docs and dashboards stay intact).
- **Reviewers** write freely in their disposable review worktree (or OS temp / `$SOLLA_SCRATCH_DIR` without one), share captures via `display_image`, and flag unrequested verification screenshots committed to repo docs.
- **Advisors** use the OS temp dir only. The checkout belongs to the Builder, and anything they left in it would be committed with the Builder's work.
- **Merge agents** use `.solla-cache/`, `$SOLLA_SCRATCH_DIR`, or the OS temp dir, and reject unrequested verification screenshots committed to repo docs unless explicitly requested as deliverables. Changing any other file in the checkout pauses the item for you.

Solla keeps a chat's `$SOLLA_SCRATCH_DIR` while the chat is working, has background work, or has an open session. Storage cleanup can remove the folder after that, and a reused chat gets it back empty when it starts again.

What still needs you: an action request (`request_action_approval`) from a Builder, Reviewer or Advisor always waits for you on the board, even though those chats run in Full access and Agent mode. Merge and Deploy chats carry out the board's own workflow and are not asked again. The other rails stay in place: Vibe refuses a project or worktree inside Solla's live userdata, never commits `.solla-cache/`, refuses to hand in untracked archives or unrequested repo docs verification screenshots outside it, and lets Reviewer, Advisor and Merge chats only inspect the board. Builders are told never to push, rebase or merge outside the Vibe flow.

## When an agent asks you

When a Builder, Reviewer or Advisor asks you something, the item stays in its lane (**In progress** or **In review**). It keeps its slot, never moves to **Needs you**, and is never treated as stalled or retried while it waits. Only the turn that asked waits on the card. A Builder waiting on you does not hand in: no review round starts while its question is open.

The exception is a question a Reviewer asks [after its grades are in](#a-question-asked-after-grading).

### Answered automatically

With **Agent mode answers for you** on (Settings › General › Threads), Agent mode can answer a role's question the way it answers any Agent-mode chat: after its 30-second countdown it picks the option the agent marked **(Recommended)**. Agent mode can't read the brief itself, so for Vibe roles it answers only when all of these hold:

- the role marked every question **(In brief)**, saying the brief and acceptance criteria already settle it. A product or scope choice the brief leaves open is never guessed;
- every question has a distinct ID and exactly one recommended option, and the card is complete;
- nothing in the card, including its options, names a place or a sensitive change. That means a folder, directory, cache, scratch area, drive, path, machine, server or any absolute path, or something "instead of" the checkout. It also means deleting, clearing, replacing, resetting or overwriting, live userdata, databases or production, and pushing, publishing, deploying, merging, spending, sending messages, or accounts. Keys, vaults, tokens, secrets, passwords or sign-ins count too (sign-ins keep their own cards), and so do your own decisions: `[owner]` or other acceptance criteria, scope, waivers, deferring, approving, or reversing something you decided.

A marked card that names any of these still waits for you: the marker is only the agent's own claim. Action-approval cards from Vibe roles are never approved for you either, whatever the chat's access mode. Every automatic answer is written to the item's activity as "Answered automatically" with the question and the answer, and the role is told it was automatic and not your decision. If it was wrong, open the role's chat and select **Change answer** on it, which saves your choice as your decision on the item, or **Steer** the role. A question the role marks as one only you may answer always waits for you. Turn the setting off and every question waits for you on the board.

### The Question tag

A question that waits for you shows a **Question** tag on the item's card. The board header shows a **Questions** count; select it to see only items with an open question, and again to show everything (on the phone layout it is in the board menu). A question Agent mode is about to answer shows a muted tag.

Open the item to read the question in full: who asked, each question, its choices and why it waits for you. Pick a choice or type your own answer and choose **Answer**. This answers the same card in the role's chat, so answering in either place clears both, and an answer that lands second is ignored. Pointing at or typing in the card holds Agent mode's countdown. Sign-in cards, and cards too large for the board, are answered in the chat. Replying directly in the chat, or with **Steer**, also counts as the answer. Steer goes to the Reviewer or Advisor that asked, so it never abandons a review. If the question closes another way (cancelled, or its turn ends), the tag goes away.

### A question asked after grading

Once a Reviewer has saved its grades, a question it asks can't change them. If that question is all its chat is waiting for, the item moves on as the grades say: to Merge, or back to the Builder. It gives up its slot as usual.

Some questions come from the provider's own question tool, which keeps the Reviewer's turn running. The item then moves on once that chat has shown no other activity for ten minutes. That gives a command running beside the question time to finish; one that stays silent for longer is stopped.

The question stays open. The item keeps a muted **Question** tag in whatever lane it reaches, including **Done**, and the item's panel says "Asked after round 1 was graded. This ticket isn't waiting for it." Answer it there or in the chat that asked: your answer goes to that Reviewer, while **Steer** reaches the Builder again. The Reviewer can finish the conversation with you, but it can't change its grades or the item's files. Your answer is still saved on the item as your decision, so a later Builder or Reviewer sees it.

If the item is reviewed again while the question is open, or after you answered it, the next round runs in a new Reviewer chat, so it never mixes with the old question. On a board that keeps one Reviewer chat per item, the new chat still grades the disciplines from round 1, and later rounds continue there.

The item still waits when the Reviewer asked before its grades were saved, when it is still working on something else, and when the card is a sign-in or an action to approve.

### Your answer is the decision

Answering the card is enough. Solla saves the question and your answer on the item as an owner decision, which you can see in the item's activity. It survives restarts, retries and a fresh builder chat, and the Reviewer and Merge agents see it and follow it the way they follow **Steer**. An agent should never ask you to type a set phrase or repeat your choice somewhere else.

If the option you pick says it waives a check, the agent can cite that card instead of the evidence for exactly what the option names. A typed answer is saved word for word, and waives a check only if it says so plainly, such as "Waive C2". These never waive anything:

- an answer Agent mode gave for you, or one another chat gave;
- a card that was cancelled or replaced before you answered;
- an option that does not name the check and say it is waived, or that adds a condition;
- a card about another item, or about an earlier wording of the check.

`[owner]` checks are still yours to verify, and an action that needs approval still asks for it separately. Changed your mind? Say so in the chat or with **Steer** and name the check, for example "C2 must hold after all". "Forget the waiver" works too. Confirming a waiver or asking about it doesn't end it. Your latest instruction wins.

Items that an earlier version parked under **Needs you** with a question move back to their lane on their own, with the tag if the question is still open.

## Quick Start, Stop & Reordering

- **Start / Swap any queued item**: Every queued card (and its detail panel) offers a compact **Start** button even when **Auto** dequeue is enabled. When an agent slot is open, **Start** launches the item immediately; when all concurrency slots are busy, **Start** (or dragging a queued card onto **In progress**) lets you atomically swap with an active **In progress** or **In review** item, pausing and returning it to the front of the queue without having to drag items to the top first. To pause nothing, choose **Add a slot and start** below the list: it raises **Concurrent agents** by one, for example from 1 to 2, and starts that item in the new slot. The higher number stays until you lower it. If the item cannot start, the number does not change and the board says why. The choice is off when the board already allows 32 agents, or runs more agents than its setting allows, and is not offered on a board without worktrees, which runs one item at a time. An item swapped out of review [goes back to review](#when-a-review-is-cancelled) when it starts again.
- **Board-level Steer**: Use the **Steer** button in the Vibe board bar (or inside the top-right **Board menu** on phones) to submit board-wide operational requests such as cleaning up outdated tickets, merging duplicates, or reprioritizing queued work. On phones, tap the field to start typing; the keyboard stays down until you do. Submitting launches a dedicated project-scoped steering chat with full `vibe_board` management access and displays a live **Steering** status bar with a clickable **Steering chat** link and **Stop** control (which asks for confirmation before interrupting the run) across connected clients and reloads. When steering ends, select **Steer** and then **Open steering chat** to continue the conversation.
- **Inline Steer on any active or queued ticket**: Active, `Needs you`, and `Queue` ticket cards (and their detail panel headers) include a compact **Steer** button that opens an inline steering composer directly on the board without navigating away to the chat. On items with a running or paused worker chat (`In progress`, `In review`, `Needs you`), submitting delivers the steering instruction directly to the item's builder thread (steering the active turn or starting a follow-up turn just like in-chat steering). On **Queue** items (or items waiting on initial Advisor guidance before the builder starts), submitting saves the steering note onto the item so the builder receives it when work starts. Completed, `Ready to merge`, `Merging`, cancelled, and checkout-paused items hide **Steer** so approved or frozen checkouts are not mutated unexpectedly. Press **Enter** (or **Cmd/Ctrl+Enter**) to send, **Shift+Enter** for a newline, and **Escape** to cancel.
- **Stop without racing Auto**: Every **In progress** and **In review** card offers a compact **Stop** button (alongside **Return to queue** in item details and dragging back to **Queue**). When **Auto** dequeue is on, stopping an active item switches dequeue to **Manual** while keeping the board running so Auto does not immediately launch an unwanted item from the top of the queue, with a one-click **Re-enable Auto** toast action whenever you are ready to resume automatic dequeue.
- **A stop inside a chat returns the item to Queue**: If a Builder or Reviewer chat is stopped from the chat itself, its item goes to the back of **Queue** instead of waiting under **Needs you**. It keeps its branch and files. A stopped Builder is told to check the chat for newer instructions first, and a stopped review [comes next again](#when-a-review-is-cancelled). With **Auto** on it starts again when its turn comes, which is straight away if nothing else is queued. To keep it from starting again, use **Stop** on the card or pause the board. A Builder chat that ended without anyone asking for a stop [is told to carry on](#when-a-builder-stops-too-early).
- **Smooth drag-and-drop**: Dragging a card floats its preview in a top-level overlay above all board columns and headers, and queue reorders apply immediately without snapping back while the server update finishes.
- **Card action menu**: On a phone, tap a card's drag handle to open its action menu (reorder, **Start now** or swap, **Stop & return to queue**, **Accept as Staged…**, wait and unblock actions, and merge actions). On a computer, right-click the card's drag handle to open the exact same menu.
- **Active Auto-route visibility**: In-flight **Auto-route** intake chats appear at the top of the **Queue** column with live routing status, a direct **Open chat** link to jump into the triage thread, and a **Cancel** action to interrupt the request cleanly. Cards clear automatically once routing finishes or is cancelled, without affecting regular queue ordering or counts. A request you cancel is never reported as failed. One that ends on its own without creating or matching an item still shows **Auto-route failed** with **Retry**. Once every waiting request is done, the Auto-route chat moves to the archive so it doesn't stay in your sidebar. It stays put while it is still working or is waiting for your answer or approval. **Open chat** on a failed card still opens it from the archive.

### Changing several tickets at once

The checklist button at the left of the **Queue**, **Needs you** and **Staged** headers (labelled **Select** on wider phones) starts selecting in that lane. Every card gets a checkbox, and a click or tap anywhere on a card selects it instead of opening it. Shift-click selects everything in between. **Select all** takes the tickets the lane shows, so with a filter on, only the matching ones.

The bar under the header changes all selected tickets together:

- **Queue**: move to the top or bottom, priority, type, tags, Fast mode, allocation, schedule, reset and delete.
- **Needs you**: [switch model or account](#when-a-ticket-runs-out-of-usage), requeue, priority, type, tags, Fast mode, allocation, schedule and delete.
- **Staged**: priority, type, tags and delete.

Under **Tags…**, a dash marks a tag only some of the tickets have. It stays that way unless you select it. **Reset…** and **Delete…** list the tickets and ask first. A label such as **Requeue 2 of 3** means the action fits only two of the selected tickets, and the third is left as it is. A ticket whose merge is running, or that holds a failed deploy, can't be deleted here.

If some tickets fail, the rest still go through. The failed ones stay selected with the reason, so you can try again. Leave with **Done**, the button in the header, or **Escape**. Showing another lane on a phone or opening another board also ends the selection. Cards in that lane can't be dragged while you select.

### Ending Manual dequeue at a set time

With **Manual dequeue** on, ordinary queued tickets and untouched **Goes first** tickets in **Queue** wait until you press **Start** (only a runnable **Merge blocker** or **Deploy blocker** [starts by itself](#blockers-go-first), and tickets paused for it or for [priority resource allocation](#priority-resource-allocation) resume by themselves). If you only want that for a while, select **Until…** beside the **Manual dequeue** toggle and choose when Auto-dequeue comes back: in an hour, this evening, tomorrow, next week, or a date and time of your own. The board then shows the time, for example **Until tomorrow 9:00 AM**, and the phone's **Board menu** shows it too.

- When the time comes, the board returns to **Auto-dequeue** once and starts picking up queued items straight away.
- The time is saved with the board, so it survives restarts. If Solla was closed at that moment, Auto-dequeue comes back the next time it starts.
- Select the time again to change it, or choose **Clear time and stay on Manual**. Switching to **Auto-dequeue** yourself clears it as well.
- A paused board stays paused. Only the dequeue setting changes, so items start once you resume the board.
- Agents can set, change or clear it with `vibe_board` (`action: "update_board"`, `autoDequeueResumesAt` as a future ISO time, or `null` to clear). It is refused while Auto-dequeue is on, unless the same call also sets `autoDequeue: false`.

### Pausing a board

**Pause** stops the whole board at once. Everything **In progress**, **In review**, **Merging**, or waiting for a device resource or another merge goes back to the front of **Queue** in the same order, ahead of what was already queued. Each item keeps its branch, its files and any steering you gave it. One that [waits for a chat or a time](#waiting-for-a-chat-or-a-time) keeps waiting there. Finished, staged and **Needs you** items stay where they are.

- **Reviews** in progress are cancelled, and the item [goes straight back to review](#when-a-review-is-cancelled) when it starts again.
- **Merges** that have not landed are cancelled and the target branch is left alone. The item goes through review and merge again, so on a manual-merge board you approve and merge it again. A **Merge blocker** or **Deploy blocker** keeps its approval. If a merge lands just as you pause, the item is marked done and is not deployed automatically.
- **Deployments** that are queued or running are cancelled, not marked as failed, and no recovery item is created. The Deploy Agent is told to stop, but anything it already changed stays changed. Deploy the merge again from **Merge → Deploy** when you are ready.
- **Device resources** held by the board go to the next board in line. If a stopped job is still shutting down, its resource is released when that job exits.

**Resume** picks the queue up again once the stopped chats have finished stopping.

Tap **Filter** to narrow the board by type, priority, or tag. The pencil beside a label opens its editor, where you can also merge a legacy tag into one of the board's curated tags. Saving a new name for an active tag keeps that filter selected. Close the editor to return to the filter sheet.

### When a review is cancelled

Pausing the board, stopping the Reviewer in its chat, choosing **Stop**, returning an **In review** item to **Queue** and swapping it out with **Start** all cancel its review. The item waits in **Queue** with a **Review next** tag. When it starts again, a new review opens on the same work without another Builder turn. It uses a slot like any other item, continues in the same Reviewer chat if the board reuses chats, and the cancelled round does not count against the review limit. Grades that arrive late from the cancelled review are ignored. The tag survives a restart.

The Builder gets the item first when something changed after it handed the work in:

- a file in its checkout changed
- you steered it or sent a message in its Builder chat
- you edited its title or description, or added or removed an attachment, including during the review

It also goes to the Builder when Vibe cannot compare the files, such as in a folder without Git. The item's notes say why. If the cancelled Reviewer has not stopped five minutes after the item starts, the item moves to **Needs you**. Stop that chat and choose **Retry now** to carry on with the review.

The same applies when a Reviewer finishes without submitting grades even after a reminder, or its chat is archived or deleted during the review. The item moves to **Needs you**, and **Retry now** reviews the same work again. The Builder only gets it first when something changed. Switching the Reviewer's model or account restarts its chat, and Vibe waits for that chat to carry on instead of counting the pause as finished.

An item that had not been handed in yet carries on with its Builder, as before.

## Curated agent tags

Vibe agents (Auto intake, Auto-tag, and `vibe_board` MCP calls) pick tags strictly from the board's curated tag list, which defaults to `ui`, `ux`, `mobile`, `backend`, `api`, `auth`, `data`, `infra`, `testing`, and `security` (separate from **Type** and **Priority**). Open **Manage** in the tag filter bar or **Manage tags** in board settings to customize the allowed tags for domain-specific projects, promote legacy tags into the curated list, or consolidate legacy tags with AI. Existing items with legacy tags continue to render, filter, and edit normally.

On phones, all board actions (**New item**, **Pause/Resume**, **Merge**, **Steer board**, **Filter**, and **Auto-tag**), board settings (**Concurrent agents**, **Target grade**, **Auto-dequeue**, and **Models & settings**), project tools, and host status are consolidated into the top-right three-dots (**Board menu**) popover, keeping the mobile header to a single row beside the tappable status light. The **Queue** lane also has its own **New item** button, opposite the **Auto-dequeue** / **Manual dequeue** toggle, so you can add an item there without opening the menu. On phones, **Models & settings** opens full screen below the header in place of the board columns, with a **Hide** button pinned at its top that returns you to the board where you left it.

On desktop, the top header stays focused on project identity, status, host vitals, project tools, and primary workflow actions (**Merge**, **Pause/Resume**, **New item**), while the compact configuration and utility bar below groups **Models**, **Concurrent agents**, **Target grade**, and live provider usage on the left with **Steer**, **Auto-tag**, and **Filter** on the right (keeping both settings—including the **Worktrees** / **Shared folder** workspace mode indicator—and tag filter drawers collapsed by default and surfacing a slim active-filter chip strip with one-click **Clear** whenever filters are active).

In **Models and board settings**, choose **Codex** to preview GPT-6.3 Astra on the Standard service tier for all five roles. Advisor uses high reasoning effort. Builder, Reviewer, Merge and Deploy use medium. Deploy keeps its own selection if you change Merge later. If Astra is unavailable, Vibe uses a fallback from the Codex catalog. Choose **Apply all** to save the changes or **Revert** to keep your current settings.

## Review rounds & automatic merges

Automated reviewers work in the background with **Full access** inside their own disposable detached review worktree checked out at the exact reviewed commit (automatically deleted when the review completes). Reviewers can run any tests, linters, builds, scripts, or remote/SSH checks needed inside their disposable review worktree and have access to standard Solla MCP tools (including read-only `vibe_board` inspection, read-only `thread_artifact`, history, collaboration, terminals, and preview), while workflow guardrails prevent mutating board/merge settings, self-approving/merging items, or modifying builder artifacts. If a reviewer modifies the **Builder's** worktree instead of its own disposable review worktree, Vibe immediately pauses execution for user review. All providers (Codex, Claude, Antigravity, Cursor, OpenCode) run reviewers natively without requiring a separate Codex virtual environment.

A reviewer works in the background and never takes over your desktop. Reviewer, Advisor, Merge, and Deploy threads can inspect board state and merge history through read-only `vibe_board` actions, but cannot mutate board settings, items, or merges. Use **Stop** to halt the review itself.

**First check.** In a standard review, the Reviewer checks one high-risk outcome before the prompt reveals the Builder’s report. It records what it expected, what it observed and where to find the evidence. This happens once per revision within the existing review round. A passing verdict that contradicts the first observation must explain what changed. The one thing the prompt shows earlier is any reason the Builder gave for passing a check without motion footage, marked as unverified, so that the Reviewer checks it against the diff. Fast reviews and tickets with only inspection or owner checks skip this step.

A reviewer must independently check every acceptance criterion on the current revision and record the steps, result and artifact reference. Use a **## Acceptance** section with one criterion per line; [How criteria are found and numbered](#how-criteria-are-found-and-numbered) has the details. A failed, skipped, missing or unavailable check blocks approval. Review notes identify what to retest. If a folder has no verifiable Git snapshot, even a passing grade stops at **Needs you**. Choose **Retry** to prepare Git and run a fresh review in a separate checkout. If setup is blocked, check the project folder and Git permissions. You can also inspect the files and choose **Accept** to finish manually. A changed checkout needs fresh verification, even after you choose **Resume anyway**.

**Change-scoped verification.** Every stage — Builder, Advisor, Reviewer, Merge audit, and Deploy — selects its checks before running anything, from the change it is verifying and that change's plausible impact (changed files and behavior, direct consumers, dependencies, configuration, generated outputs, and shared contracts), and runs the smallest set that proves the affected behavior and credible shared regressions. Conditional project instructions ("when touching X, do Y") apply only when the change actually touches X; no stage treats them as blanket mandates, schedules unrelated suites, or stages inputs for unrelated features. A [merge resolution](#finish-a-priority-merge) checks only the files it resolved and their direct dependants, never what the target brought in; the Merge audit scopes to the candidate merge diff against the target branch; a Deploy scopes to the complete delta from the last deployed version to the pinned candidate, every carried merge included. Explicit brief requirements, mandatory project checks that genuinely cover the change, required runner commands, and real build/install/migration/safety/smoke gates still apply. A pre-existing failure that already reproduces without the change is noted once as a candidate follow-up item instead of being fixed, re-reported, or allowed to block the stage; anything the change introduced or made worse still counts in full. Explicit owner waivers (in the brief or steering) bind every stage: queued and builder steering is kept in the item's notes and surfaced to Reviewer and Merge prompts, so waivers survive handoffs and apply to existing items from their next round after an upgrade. A reviewer records a conditional criterion whose trigger is absent from the change as a passing inspection citing the diff, and an owner-waived criterion as **Waived** citing the owner's waiver — a waiver still cannot stand while attested CI is configured for the project or another check failed, and an unconditional requirement written into a stored brief stays binding until the brief is edited or the owner waives it.

**Inspection or execution.** The reviewer runs execution checks (`kind: "execution"`) for behavior, test, build, or runtime criteria and uses `kind: "inspection"` only for genuinely static checks (docs, diffs, code structure). Prefix a criterion with `[execution]` (or `[runtime]`) to make execution server-enforced on that line, or `[inspection]` to mark a static check explicitly; Solla does not guess requirements from English prose keywords.

Reading a diff, matching blob IDs or reading someone else's test log is **inspection**. Review cards and notes show each reported kind, source and status. Older checks with no kind count at most as inspection. Runtime criteria (`[execution]`) pass when the reviewer runs the check directly in its disposable review worktree (`source: "reviewer"`, `kind: "execution"`, `status: "passed"` with exact command, observed output, and commit/log reference — labeled **Execution (reviewer)**), or with a matching [attested CI receipt](vibe-attested-ci.md) or `source: "runner"` verification receipt when configured. Builder reports (`source: "builder"`) never count. Report unavailable checks with a below-target grade and retest steps. Manual acceptance remains a separate decision.

**Owner-attested criteria.** When a check can only be run by you outside the sandbox—for example a visual pass in a licensed GPU engine—mark that criterion line explicitly with `[owner]` or `[owner-attested]` (such as `- [owner] Run the level in the engine and verify no holes`). Vibe never infers `owner` from wording or from a parent heading, and `[owner]` takes priority over `[execution]`. During review, the reviewer still grades the code by inspection and checks any `execution` criteria from receipts as usual, leaves `[owner]` criteria out of every grade (including **Testing**), and lists them as **awaiting owner attestation**. No reviewer, verification runner, or attested CI check can satisfy an `[owner]` criterion: citing any check against one is rejected with a specific reason at both review submission and merge. An item whose criteria are all `[owner]` still gets a full code review, and owner attestation never stands in for review findings.

When every non-owner criterion meets the target grade and only `[owner]` criteria remain, the item moves to **Needs you** once (**Awaiting attestation**), without starting another Builder or Review round. Open the item for the list of outstanding criteria, verify each one yourself, and attest it with a short note explaining what you ran and the result (or choose **Send back to Builder** or **Accept**). Solla records who attested, when, the reviewed commit (or checkout fingerprint for folder items), and your note in the review evidence and shows it on the review card. Attesting the last outstanding criterion resumes the item from its passed review straight to Merge or **Staged** without running another agent round. Each attestation is bound to that reviewed commit and the criterion wording: a re-review of the same commit keeps it, while a new Builder commit or reworded criterion clears it so the new revision must be attested again. Vibe worker, reviewer, advisor, and merge chats cannot attest criteria—a worker filing a follow-up item may mark criteria `[owner]`, which simply routes the item to you sooner. A regular (non-Vibe) chat can relay your attestation via `vibe_board` `attest_criterion` when you tell it what you ran and observed.

**Unavailable-environment waiver.** When all code checks pass at or above the target grade with zero code defects, zero failed checks, and every locally runnable check passing, a reviewer may waive a criterion that genuinely requires an OS, physical device/hardware, or external environment unavailable from the host server (with no reachable SSH host, runner, or attested CI), submitting `source: "reviewer"`, `status: "waived"` with the unavailability reason and local proof citations. `[owner]` criteria, required `vibe-verification.json` runner commands, and servers with attested CI configured can never be waived, and review cards label waived checks transparently as **Waived**.

When the change affects what someone sees or the brief requires a visual check, the reviewer independently captures and inspects rendered output (including matched before/after comparisons for visual quality improvements) and records captures in `evidence.checks` (and optionally `evidence.graphics`). Non-visual code that merely mentions words like `mesh`, `3D`, or `texture` is never forced through graphics capture gates. Builder screenshots alone cannot pass. The full evidence is available in the board tool's item detail.

If the reviewer cannot start, Vibe waits for pending delivery and checks for a late start. For a temporary failure, it retries up to twice in the same review round, keeping the checkout and prior findings. A late start clears the warning without sending another prompt. If the reviewer is refused by the provider, needs sign-in or runs out of retries, **Needs you** explains what to fix. Choose **Retry now** to continue the same round. The reviewer keeps its folder and the files in it. If the folder is missing, Vibe rebuilds it at the reviewed commit and tells the reviewer that its earlier files are gone.

If a shared provider ends without a reply for the reviewer, Vibe can send one reminder in the same review after checking for a stop, newer work, or submitted grades. If the reply is still missing, the item moves to **Needs you**.

If a reviewer is interrupted before submitting grades, Vibe waits for the chat to settle. When it can verify the interrupted prompt and finds no stop request or conflicting work, it can resume the same review up to twice. A stop request pauses the review. If Vibe cannot safely resume or runs out of retries, open **Needs you**, check the reviewer chat, and choose **Retry now**. The review then starts again on the same work, or the Builder gets the item first [if something changed](#when-a-review-is-cancelled).

Review rounds run up to the board's **Max review rounds** limit (`reviewRoundLimit`). If an item hits the limit, or fails solely on unavailable/unattested verification evidence on a host without attestation or on an unchanged commit, Vibe pauses it in **Needs you** instead of looping indefinitely; choose **Retry** to grant additional rounds or **Accept** to merge an eligible reviewed snapshot as-is. A finding counts as verification-only only when the reviewer tags it `[Blocker - verification only]` (or `[Major - verification only]`) at the start of a line and cites criteria, such as `C2`, whose execution checks are marked unavailable. The reviewer prompt asks for exactly this form. Untagged prose never stops the loop, however it is worded, and neither does a tag without a criterion, a failed check, any plain `[Blocker]` or `[Major]`, or a below-target grade with no blocker; the round limit is the backstop for those. The tag cannot make anything pass: the cited checks stay unavailable, so approval stays blocked. A host counts as having a runner path whenever `vibe_verification` can run there, including ad-hoc sandboxed runs with no configured commands, and attested CI counts once the server is configured for it, even before its first receipt. **Accept** is hidden when it does not apply (queued, already merging or staged/completed, staged in Merge, merge-blocked other than a **Retest before merge** pause, setup/low-disk errors, or paused for a reviewer-edit decision) and disabled with a reason while a board-level blocker or interrupt hold is active. Review snapshots from before or at a merge conflict, failed deploy or failed merge check cannot be accepted; once a new review round completes after the fix, that newer review can be accepted normally. Clicking **Accept** always opens a confirmation explaining the exact snapshot or worktree action, whether the item will queue for **Auto-merge** or stage in **Merge**, and confirming that active merges, deployments, and other queued items will not be interrupted. On reused reviewer chats, Round 2+ keeps the initial discipline list locked and checks prior findings and the revision diff, then verifies the full acceptance list again.

Boards default to **Auto-merge** (`releaseApproval: "auto"`), so passed worktree items enter the Merge workflow automatically (switch a board to **Manual merge** anytime to hold passed items on their worktrees until you approve and merge them). Under **Auto-merge** (and for owner-accepted items), if the target branch has not moved since the reviewed or accepted commit on the same base branch, Vibe fast-forwards directly without running an extra Merge Agent audit pass. If a reviewed worktree has no net changes against the target branch (already merged or identical tree), Vibe marks the item complete, cancels the empty merge, and skips deployment cleanly. Whenever the target branch has moved, the item targets a different branch, or you merge manually, the full Merge Agent audit still runs. Unless you supply an explicit **Version** override, Vibe gives the Merge Agent the latest merged version on that repository and branch and enforces monotonic version advancement so consecutive merges do not reuse an already-merged version label. Versions used by deploy repairs count too. If a repair lands while another item is held, and takes the version Vibe had given that item, the held item moves to the next version when it lands. A version you entered yourself is kept.

**Every build change gets a version.** Whichever way a merge lands (a Merge Agent pass, a zero-drift fast-forward, a direct merge with the merge audit off, or a Retry that finds the merge already landed), Vibe gives it the next patch after the newest version on that repository and branch, without a model call. The first merge on a branch with no earlier version starts at `v0.0.1`. A merge whose landed changes touch only documentation (files in a root `docs/` folder, or prose and metadata files such as `README.md`, `CHANGELOG.md` and `LICENSE` at the repository root; prose elsewhere may ship in the product, so it counts as a build change) deliberately gets no version, and its Deploy and History cards say **No build changes**. Vibe does not deploy a merge without a version: it is never queued for an automatic deploy, never shown as **Ready to deploy**, never listed under active deployments, and has no **Deploy** button. The next versioned deploy carries its commits. A deploy repair is always versioned, even when it only changes prose such as a deploy runbook, so it still redeploys. To deploy the current checkout anyway, use **Deploy workspace**. When Vibe cannot read what landed, it versions the merge. Landings are recorded one at a time, so two merges that land together never share a version. An item that turns out to have nothing left to merge gets no version. This label lives in Merge History; Vibe does not edit `package.json` or other version manifests. Merges recorded before this rule show **No version recorded** and are not deployed either; a queued deploy of one that an earlier version left behind is dropped.

If the Merge Agent sends an item back for changes, approving it again for the same repository and branch reuses its open merge. Omit the version or enter the same one. A conflicting version leaves the batch staged. Cancelling the automatic deploy stays in effect. Merge History keeps older duplicate entries and their attempts. A queued duplicate shows which newer merge superseded it, even if that newer deploy fails.

### How criteria are found and numbered

Every line of the **## Acceptance** (or **## Acceptance criteria**) section is a criterion, whether it is a list item or plain text, with these exceptions:

- **Headings** inside the section group checks. The heading is shown in front of each criterion below it.
- **A line that ends in a colon directly above a list**, such as "From this ticket:", is a label for that list and works like a heading. A list item can lead a list too, if that list is indented below it. A line with its own number or marker always stays a criterion.
- **An indented line below a list item** continues that item. An indented line that starts with a number or marker is a criterion of its own.
- **Code blocks** and empty list items are skipped.

Without an acceptance section Vibe uses every description line, or falls back to the item title for a long description, keeping any explicit `[owner]` criteria. Labels and continued lines are not read there.

Each criterion has an ID, `C1` to `C999`, that waivers, attestations, receipts and reviews refer to. You can number the criteria yourself, in any order:

```markdown
## Acceptance criteria

From this ticket:

- C2: Drafts save
- C1: Drafts load
  even when offline

From support:

- C7: [owner] Drafts look right on the phone
```

- `C2: …`, `C2. …`, `C2) …`, `C2 - …`, `[C2] …`, `(C2) …` and `**C2** …` all work. A marker such as `[owner]` can stand before or after the number.
- Vibe uses your numbers only if **every** criterion has one and no two are the same. Otherwise it numbers all of them by position, `C1`, `C2` and so on from the top, and shows your text as you wrote it. A label you wrote can then differ from the ID, as in `C2 C1: Drafts load`; the ID in front is the one that counts.
- Unnumbered items indented under a numbered one are criteria too, so they switch the whole list to positions. Number them as well, or write them into the line above.

Tickets that had already run or been steered when Solla got these rules keep the earlier numbering for good, recurring tickets included. So does a ticket that had not started if its brief waived a check by name, or mentioned a criterion by ID (such as "Skip C3") without numbering every criterion itself. On these tickets every line is one criterion, numbered by position. Their waivers, attestations, reviews and receipts keep naming the same checks. Create a new ticket to use your own numbers.

## Verification runner

In addition to running commands directly inside its disposable review worktree, a reviewer can use the verification runner (`vibe_verification`) to run commands in an isolated sandbox on the exact commit under review (without touching the item's worktree). On **Windows** (Codex MXC sandbox) and **macOS** (Codex Seatbelt sandbox), boards running in **Full access** mode automatically support ad-hoc reviewer verification checks via `vibe_verification` (`argv`) with no `vibe-verification.json` required—Solla discovers and hashes the host's `codex` and `git` binaries outside the checkout, links repository `node_modules` read-only with workspace packages rewritten into the exact reviewed snapshot, bans shells/script hosts, and issues Solla-attested receipts. You can also define explicit pinned commands in `vibe-verification.json` (which still takes precedence and allows `required: true`, custom `readRoots`, or `unsupported` entries).

[Solla's typecheck at hand-in](#solla-typechecks-the-hand-in) leaves a receipt here too. When it passed, the reviewer can cite it instead of running the same check again: `vibe_verification` with `run`, its `receiptId` and the `criteria` it proves. The reviewer decides which criteria those are. A receipt that failed, or that belongs to another commit, cannot be cited.

To configure explicit commands, create `vibe-verification.json` in the Solla state directory (`~/.solla-code/userdata` for the desktop app, `%USERPROFILE%\.solla-code\userdata` on Windows). `sha256` pins accept uppercase or lowercase hex, and `resultFiles` is optional (defaults to `[]`). Example for a Windows project:

```json
{
  "version": 1,
  "projects": [
    {
      "repositoryRoot": "D:/Projects/Example",
      "codex": {
        "path": "C:/Users/me/.codex/packages/standalone/current/codex.exe",
        "sha256": "<sha256 of that file>"
      },
      "git": {
        "path": "C:/Program Files/Git/mingw64/bin/git.exe",
        "sha256": "<sha256 of that file>"
      },
      "readRoots": ["C:/ProgramData/miniconda3"],
      "commands": [
        {
          "id": "planner-tests",
          "argv": [
            "C:/ProgramData/miniconda3/python.exe",
            "-I",
            "-B",
            "-m",
            "unittest",
            "discover",
            "-s",
            "Tools/Tests"
          ],
          "includeRoots": ["Tools"],
          "timeoutSeconds": 900,
          "resultFiles": [],
          "captureStdout": true,
          "summary": "python-unittest",
          "criteria": ["C1"],
          "required": true
        },
        {
          "id": "editor-playmode",
          "argv": ["D:/Editor/Example/Editor.exe"],
          "timeoutSeconds": 60,
          "unsupported": "Needs a licensed GPU editor"
        }
      ]
    }
  ]
}
```

Fields, and whether each is required:

| Field                                                            | Required | Notes                                                                                       |
| ---------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------- |
| `version`                                                        | Required | Always `1`.                                                                                 |
| `projects`                                                       | Required | Up to 32 entries.                                                                           |
| `repositoryRoot`                                                 | Required | Absolute path to the repository (with a drive letter on Windows).                           |
| `codex.path`, `codex.sha256`                                     | Required | The pinned Codex executable.                                                                |
| `git.path`, `git.sha256`                                         | Required | The pinned Git executable.                                                                  |
| `readRoots`                                                      | Optional | Up to 16 absolute folders.                                                                  |
| `env`                                                            | Optional | Up to 32 variables.                                                                         |
| `limits`                                                         | Optional | Each limit is optional too.                                                                 |
| `commands`                                                       | Required | 1 to 32 entries.                                                                            |
| `commands[].id`                                                  | Required | Lowercase letters, digits and `-`, unique per project.                                      |
| `commands[].argv`                                                | Required | 1 to 64 arguments.                                                                          |
| `commands[].timeoutSeconds`                                      | Required | 1 to 14,400.                                                                                |
| `commands[].includeRoots`                                        | Optional | Absent copies the whole tree.                                                               |
| `commands[].watchPaths`                                          | Optional | Up to 64 unique repo-relative paths whose blob changes invalidate carried-forward receipts. |
| `commands[].resultFiles`                                         | Optional | Absent means `[]`, and counts as the same command as `[]`, so earlier receipts stay valid.  |
| `commands[].criteria`                                            | Optional | Acceptance criterion IDs (such as `C1`) a passed receipt proves; absent proves none.        |
| `commands[].scope`                                               | Optional | `"item"` (default per-branch check) or `"whole-system"` (post-merge Deploy gate).           |
| `commands[].costTier`                                            | Optional | `"fast"`, `"medium"` or `"heavy"`; absent means heavy for whole-system, fast for item.      |
| `commands[].entrypointRoots`                                     | Optional | Up to 64 unique repo-relative paths where the suite starts, used for `STALE` audits.        |
| `commands[].captureStdout`, `summary`, `required`, `unsupported` | Optional |                                                                                             |

Any other key makes the file invalid.

- `codex.path` must be the native Codex executable (not an npm `.cmd` shim). `sha256` pins it; a different binary makes runs **unsupported**. Get the hash with `certutil -hashfile <path> SHA256` or `(Get-FileHash <path>).Hash` in PowerShell on Windows, or `shasum -a 256 <path>` on macOS. Pins are accepted in uppercase or lowercase and treated the same.
- `git.path` is the native Git 2.44 or newer that reads the repository's objects, also pinned by `sha256`. On Windows use `mingw64/bin/git.exe` in the Git install, not the `cmd/git.exe` launcher. Both run on the host before the sandbox exists, so neither may be installed inside the reviewed repository or an item's checkout; such a layout blocks approvals. Solla never runs a git found on `PATH` for the runner, and runs never read the repository's own Git config, hooks or refs. (The settings check below reads `HEAD` and its ref, but no config.)
- `argv[0]` must be an absolute program. Shells and script hosts (`cmd`, PowerShell, `sh`, `bash`, `.bat`, `.ps1`, …) are refused. `{output}` and `{tmp}` (whole arguments, or followed by `/name`) become the run's output and temp directories. Result files are read from `{output}`.
- `includeRoots` copies only those repository folders, and the receipt says the snapshot is **partial**. Without it the whole committed tree is copied. Limits (`maxFiles`, `maxSnapshotBytes`, `diskReserveBytes`, `memoryReserveBytes`, `maxOutputBytes`, `maxResultBytes`) are checked before anything is written. Planning also stops after twice `maxFiles` tree entries, directories included.
- `watchPaths` lists up to 64 additional unique repo-relative files or folders (such as fixtures, harness templates, or CI configs) that must be included in the command's content-hashed input fingerprint even when they are not statically imported by the test target. Omitting `watchPaths` keeps existing configs and their `commandHash` unchanged.
- `readRoots` are folders commands may read, such as an interpreter. `env` sets the only extra environment variables commands get; your own environment, tokens and credentials are not passed. It cannot set, in any letter case, the variables the runner sets itself: `PATH`, `SystemRoot`, `windir`, `SystemDrive`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `TMPDIR`, `CODEX_HOME` and `LOCALAPPDATA`.
- `required: true` blocks per-branch approval until a passed receipt for that `item`-scoped command exists (or carries forward with an unchanged `inputHash`) at the reviewed commit. A reviewer's description can never replace it.
- `scope` selects which Vibe stage owns the command: `"item"` (the default when omitted, keeping existing configs unchanged) runs per branch during Builder, Reviewer, and Merge and blocks per-branch review/merge when `required: true`; `"whole-system"` marks an expensive post-merge whole-system gate owned by Deploy on `targetBranch`, excluding it from per-branch required blockers (so Reviewers and Merge Agents do not bounce branches to re-run it unless an item brief explicitly asks) while evaluating it once on `targetBranch` / pinned `deployedCommit` at Deploy. Changing or omitting `scope` does not change `commandHash`, so existing passing receipts stay valid.
- `costTier` (`"fast"`, `"medium"`, or `"heavy"`) classifies a command's runtime cost so fast checks and multi-minute simulation gates get tailored `STALE` guidance. When omitted, `"whole-system"` defaults to `"heavy"` and `"item"` defaults to `"fast"`. Changing or omitting `costTier` does not change `commandHash`.
- `entrypointRoots` lists up to 64 unique repo-relative files or folders naming the suite's execution entrypoints (such as simulation runners). It is surfaced on `STALE` diagnostics alongside bounded git diff hunk headers so Deploy (and Reviewer/Merge where applicable) can audit call-site reachability before launching a `STALE` heavy suite. Changing or omitting `entrypointRoots` does not change `commandHash` or loosen `inputHash`.
- `criteria` lists the acceptance criteria, by ID (such as `C1`), that a passed receipt of the command proves. See [Criterion binding](#criterion-binding).
- `unsupported` declares a command that cannot run in the sandbox, such as one needing a licensed GPU editor. It always reports **unsupported**.

### Criterion binding

A runner receipt proves only the criteria its command is bound to, the way an attested CI receipt names its criterion. A reviewer citing a passed lint receipt against "a saved draft survives a power cycle" is refused, at submission and again at merge, with the receipt, its command, the criteria it is bound to and the criterion it was cited for.

- **Owner commands** are bound by `criteria` in `vibe-verification.json`. A command without `criteria` proves no criterion: its receipts still satisfy `required`, but a reviewer cannot cite them. Configurations written before binding existed need `criteria` added before their receipts count as evidence again. The binding is read when Solla checks the review, so adding or changing `criteria` does not invalidate existing receipts or need a rerun.
- **Ad-hoc checks** take `criteria` with `argv`, fixed when the run starts and recorded in its receipt. A receipt is reused only for the same command and criteria; a run for other criteria is a separate run. Ad-hoc receipts from before binding prove no criterion. The reviewer still chooses an ad-hoc command and its criteria, so this binding makes the claim explicit and per criterion; it does not show the command tests what the criterion describes. When that matters, configure owner commands with `criteria`.
- `vibe-verification.json` applies to every item in a repository, while each item has its own criteria. `"criteria": ["C1"]` binds the command to the criterion each brief calls C1, or to the first one where Vibe [numbers by position](#how-criteria-are-found-and-numbered). Bind a command to an ID only when it proves that criterion in every item, for example when your briefs always call "The test suite passes" C1 and list it first.

### Check your runner settings

Ask a chat you own (not a Vibe worker or reviewer chat) to run `vibe_board` with `action: "check_verification_config"`. It reads `vibe-verification.json` and reports, for each project:

- whether the file parses. An invalid file names the failing setting and what it expects, for example `projects[0].commands[0].resultFiles: expected a list` or `projects[0].codex.sha256: expected a sha256 of 64 hex digits`. The same reason appears in the approval blocker and in the reviewer's `vibe_verification` listing. Reasons never quote the file's values. Only Solla's own setting names are spelled out; an unknown key or an `env` variable name shows as `[…]`.
- whether `repositoryRoot` resolves to a folder, and whether Solla's state folder is inside it.
- whether the pinned Codex and Git exist, match their `sha256`, sit outside the repository, and report a version. A mismatched hash shows the file's actual hash, so you can update the pin.
- for each command, whether `argv[0]` exists and is an accepted program, its stage `scope` (`item` vs `whole-system`), its `costTier` (`fast` / `medium` / `heavy`), and whether each `includeRoots`, `watchPaths`, and `entrypointRoots` entry exists at the repository's current HEAD.
- whether this host can run sandboxed verification commands at all (Windows with MXC or macOS with Seatbelt).

The slow steps, hashing the pinned tools and reading each repository's object store, share a limit of 45 seconds so the answer arrives before the chat stops waiting for it. On a busy computer you may get a partial result: the summary and the `notChecked` list name every check that was cut off. Those checks show as **skipped**, never as a problem. Run it again when the computer is quieter. The server log records how long each slow step took.

The check runs nothing in a sandbox and starts no command. The only programs it starts are `codex --version` and Git's version, each only after its hash matched, the same way a run starts them. It reads the repository's HEAD from `.git` without running Git and never reads the repository's config.

Each run copies the commit from Git objects (never your working tree). Git reads only the repository's `.git/objects` store, never its config, hooks or refs, and an object store containing links or alternate stores is refused. Git's memory is capped while it reads objects, so a repository may need `git repack` if a small file is stored as a change to a much larger one. The store is checked before every run and listing; one holding more than 500,000 files needs `git gc` first. Every commit, tree and file is checked against its object id. The run refuses links, submodules and unsafe or colliding names (including names that differ only in case and `~1`-style short names), then proves the sandbox before running: the command can read and write its own directory but not a canary outside it or the shared temp folder, and has no network. Commands run on **Windows** in Codex's unelevated MXC sandbox (kill-on-close job without breakaway) and on **macOS** in Codex's Seatbelt sandbox (with no network and writes confined to the run directory). Each run gets its own empty `LOCALAPPDATA` (Windows), temp and home folders; your profile is never used. The sandbox refuses writes outside the run directory and has no network, and the snapshot holds only the committed files you include (plus read-only projected `node_modules` for ad-hoc checks). Tests that need network or host writes fail there whatever the code does, so cover those with other evidence. There is no elevated fallback. The command runs with a time limit and bounded output, and anything it started is stopped when it ends. Disk is guarded on all hosts (default 8 GiB reserve); free-memory reserve (default 2 GiB) applies on Windows by default (macOS counts reclaimable cache as used memory) and can be configured via `limits.memoryReserveBytes`. Neither Codex's sandbox nor Solla limits how much memory or how many processes a command uses before that.

The runner treats everything stored in the repository, and everything a command does inside the sandbox, as hostile. It does not defend against another program already running as your user on the host, which could change Solla's own state directly. If Solla's state folder is inside the reviewed repository or an item's checkout (for example a development server started there), approvals for that repository wait, because nothing in that folder can be trusted. Result files may not be named `stdout.txt` or `stderr.txt`, or differ only in letter case.

The receipt records the commit and tree, snapshot kind, sandbox version and hash, the program's hash, the self-test, exit status, unit test counts, content-hashed input fingerprint (`inputHash` and `inputScope`), and a hash of every result file. A receipt only counts with exit 0 and intact artifacts; skipped, failing or uncounted unit tests do not count. Solla also records passing receipts in a bounded verification ledger keyed by `(repositoryRoot, checkId, inputHash)` computed strictly from verified Git blobs (tracing static imports/includes for Dart, TypeScript/JS, C/C++/HLSL/Unity, and Python plus manifests, `includeRoots`, `watchPaths`, and the command/tool identity, and failing closed to `include-roots` or `full-tree` hashing whenever a check cannot be statically traced), along with a dedicated deploy-stage baseline pointer for post-merge whole-system checks. When a newer commit or resolution-only merge changes only unrelated files so `inputHash` is identical and the prior receipt's artifacts are still intact, `vibe_verification`, the review/merge gate, and resolution-only merge carry-over reuse that passing receipt instead of rerunning or forcing a full re-review (`[owner]` criteria and `attested-ci` receipts remain strictly commit-bound). Before dispatching Builder revision/merge-resolution, Reviewer initial/follow-up, Merge Agent, and Deploy Agent turns, Solla evaluates commit checks (with a short bounded timeout that degrades cleanly if unavailable) and injects a **Verification Ledger Status** section naming `VALID` carried-forward checks (do not re-run), `STALE` checks with exact changed input paths, bounded git-object diff hunk headers, `costTier`, and configured `entrypointRoots`, and `whole-system` deploy-gated suites. For `STALE` heavy/whole-system checks that already have a prior pass, Deploy (and Reviewer/Merge where applicable) runs a fail-closed pre-launch hunk and call-site reachability audit from the suite's entrypoints before launching: only when every changed hunk is provably unreachable or a no-op on that suite's execution path may it skip re-running with a documented semantic carry-forward citing the prior passing commit/receipt, changed hunks, and call-site proof (failing closed and running the suite whenever reachability is ambiguous). Both machine-verified `VALID` ledger passes and audited unreachable-hunk semantic carry-forwards satisfy conditional test or simulation gates in custom deploy instructions unless explicitly marked unconditional, while required build, install, migration, safety, smoke, and publish steps still run as written. Merge Agents get read-only `vibe_verification` (`list`/`get`) access, while Deploy Agents can inspect the ledger and run owner-configured commands by `commandId` to reuse intact passes or record new deploy-stage baselines. Runs in progress when Solla stops are marked **interrupted**. A reviewer can ask to wait up to 240 seconds for a run to finish (`waitSeconds`), on a new run or on an existing receipt, and gets the finished result in the same call. If the run needs longer, the reply says it is still running and gives the receipt to ask about next. Other providers may allow a call less time than Claude does. Reviewers are told to run each check once per revision, and to repeat one only after a failure, a changed input or an unreliable result. After every run Solla keeps the newest 500 finished receipts and at most 2 GiB of their result files, prunes ledger entries accordingly, and removes older ones. Runs in progress are never removed.

## Active deployments

The top of **Staged** shows how many deployments are queued or running, even when the board is paused or filters hide all cards. For each deployment directory and branch that is at most two: the deploy that is running and the newest merge waiting after it (see [Choose a deploy queue](#choose-a-deploy-queue)). Select **Open deployments** to go straight to **Merge → Deploy**. Active deployments appear first, including retries of older merges. The banner disappears automatically when the last deployment succeeds, fails, or is cancelled. [Pausing the board](#pausing-a-board) cancels its queued and running deployments. On worktree boards, the **Staged** header also includes direct **Auto-merge** / **Manual merge** and **Auto-deploy** / **Manual deploy** toggle chips alongside the target branch, matching the **Queue** header's **Auto-dequeue** / **Manual dequeue** toggle chip.

When the board uses **manual deploy** mode with deployment configured and a newer merge lands, the top of **Staged** also shows a compact **Ready to deploy** card with the merge version and a direct **Deploy** button (or **Approve deploy** when approval is required). Selecting it queues that merge's Deploy Agent directly and transitions into the active deployment status once started.

### Deploy paused on a usage limit

When a Deploy Agent hits a provider usage limit (or runs out of credits), Vibe pauses that deployment in place instead of failing it:

- **Work stays intact**: the deploy does not move to **Deploy failed**, no deploy-resolution blocker item is created, no active board items are paused, and older queued deploys are not held.
- **Queue claim stays intact**: the paused deploy keeps its place and Deploy chat while any queued deploys behind it remain waiting in line under the board's normal queue rules.
- **No automatic model switching**: Vibe never switches models or providers on its own. The pause notice shows the reason (and lists available providers with headroom when known) and asks you to pick a model or account with headroom.
- **Resume in the same chat**: switch the Deploy chat's model or account directly, change the board's effective Deploy Agent model (`Deploy → Merge → Reviewer → Builder → project default`) in **Merge → Deploy**, or select **Resume deploy** once the same account's quota recovers. Vibe resumes the **same** Deploy chat with the deploy job restated and instructs the agent to verify what already completed (pushed commits, CI runs, finished test or verification gates) and continue from there without redoing finished gates. Resuming does not use up reminder or retry budgets.
- **Visibility and ways out**: paused deploys appear as **Deploy paused** (not **Deploying…** and not **Deploy failed**) in **Merge → Deploy**, **Merge → History**, board banners, the Vibe overview, `vibe_board` `release_history`, and notifications (matching usage-limit item alerts). From **Merge → Deploy** or **Merge → History** (on desktop, web, and phone width), you can open the Deploy chat, **Resume deploy**, **Mark failed** (ends the attempt as **Deploy failed** so you can **Retry Deploy** or clear the alert later, without spawning a source-defect recovery hold), or **Abandon deploy** (records it as **Deploy abandoned** with no red alert and no redeploy). Stopping or abandoning a paused deploy unblocks any queued deploys waiting behind it.

On phones, project actions, Git, Pause or Resume, and **New** sit beside the project title. Board status and host vitals stay together below it. **Merge**, **Filter**, board settings, and **Auto-tag** move together to another row when space is tight.

## Failed deployments

Only a failure the Deploy Agent reports can hold the board. When it reports that a code or rollout deploy failed (`build`, `tests`, `artifact`, `rollout`, `verification`, or `other`), Vibe adds a recovery item that holds the board and starts it right away. A turn that crashes is [resumed instead](#when-a-deploy-agent-turn-crashes).

- **When slots are full, Vibe pauses one running item to start the recovery immediately.** On a running worktree board, with **Manual dequeue** on or off, Vibe pauses the lowest-priority, newest safely pausable running item (ordinary items before **Goes first** ones, **In progress** before **In review**) and returns it to the front of **Queue** so it resumes automatically once capacity opens (even on **Manual dequeue** boards). Other running items carry on: an item that hands in is still reviewed, one that passes waits in **Merging** without taking an agent slot, and a Merge Agent that is already checking a merge finishes too, keeping its slot until the check ends. Protected items—merges, release audits, other board holds, items already touched by release, and folder-mode work—are never paused.
- **New starts and merges wait** until the recovery finishes or you [decide on the hold](#decide-on-a-recovery-hold). Only the recovery can land on the target branch. The one exception is a landing Git had already begun when the deploy failed, which still finishes.
- **Nothing new merges meanwhile**, so no new deploys follow. A deploy that was already queued still runs, and you can still use **Retry Deploy**.
- **The recovery goes [ahead of everything else](#blockers-go-first)**, for agent slots, device resources and merges. If board slots are full, it pauses a safely pausable item on its own board; if only the host limit is full, it can pause one on another running worktree board, even one with a hold or a usage pause of its own. The board never runs more agents than its limit, so when no running item can safely be paused the recovery waits in **Queue** for the next free agent slot, and **Escalate** remains available.
- **Once the repair lands**, waiting merges land on top of it. An item may need one more merge with the target branch first.

The queue-hold banner names the recovery, says [what it is doing or waiting for](#blockers-go-first), and says how many other running items carry on beside it once it is running or waiting for you. The recovery's own run stops only when it now needs you, for example after a merge that contained nothing but recovery work failed.

An item that pauses during the hold and keeps its slot, such as a Builder stopped by a provider error, still resumes by itself. **Retry** on it is refused until the hold ends; move it back to **Queue** to free its slot for the recovery. A running item that starts waiting for a host resource or for another item's merge gives up its slot and resumes after the recovery. A Merge Agent that hangs during its check keeps its slot. Stop its chat to free the slot for the recovery.

Refusals from MCP and board actions (starting, retrying, merging, or sending back another item) name the holding item and how to release the hold; for a deploy recovery or a priority merge they list [Escalate, Cancel blocker and Veto hold](#decide-on-a-recovery-hold). When the Merge Agent requests changes on a merge member, the item returns to **In progress** as a [priority merge](#finish-a-priority-merge) and its open merge changes from **Merging…** to **Changes requested** until the member resumes merging (returning to **Merging…**) or you cancel the blocker (settling its merge membership as cancelled). Moving it back to **Queue** keeps the hold and the merge. Items that are already **Merging** or fixing a merge-priority blocker cannot be accepted as-is (nor can their prior review rounds) until the fix passes review and finishes merging. Accepting another item while a priority merge holds the board still succeeds and queues that item's merge automatically behind the holding item, naming the holding item in its activity note and MCP response. If a provider stop cannot be confirmed, the hold banner links the affected chat(s) and offers **Confirm stopped & release hold** once you have verified they stopped. Check **Activity** on a paused item for the reason.

One scheduler on each computer advances every board on it, one step at a time. If a step is still running after 15 minutes, every board on that computer and the Vibe overview show a red **Vibe has been stuck** banner. It says since when and what the step was working on: an item on this board by its title, a deploy of this board, an item or deploy on another board, reading the boards, queued starts, Needs you checks or chat tidying. While it shows, nothing on that computer moves: hand-ins wait for review, queued items wait for a slot, and merges and deploys wait. The banner clears by itself once the step finishes. If it stays, restart Solla on that computer; a fresh start picks up where the boards left off. The server log repeats a `vibe.scheduler.stalled` warning every 10 minutes while it lasts.

A configuration failure creates a high-priority, non-blocking recovery item under **Needs you** without holding the board or interrupting unrelated work. Because it does not hold the board, retrying it uses a normal board slot and respects **Manual dequeue** (only a recovery marked **Deploy blocker**, which holds the board, auto-dequeues on Manual). The Builder checks the failed stage, preserves verified installs and submits any safe repair for review. The Builder never deploys or publishes anything itself; the deploy after the repair merges follows the board's deploy mode, as described below. Authentication and permission failures also go to **Needs you** without holding the board. A successful retry clears the corresponding hold.

A board-holding recovery item targets the branch used by the failed deploy. Vibe starts a runnable one automatically while the board is running, even with **Manual dequeue** on or every slot busy. Use **Stop** or **Return to queue** to park it while you decide on **Cancel blocker** or **Veto hold**. Once the repair lands, ordinary queued items stay under the board's usual dequeue setting.

When the deploy directory uses **Auto-deploy**, merging the repair also deploys the failed merge again with the merged fix. This happens once, however the repair was merged, and still happens if Solla restarts in between. If the recovery covers several failed merges of the same target, only the newest is deployed. A failed merge is left alone when a newer merge is already deployed, deploying or queued, and the item's activity says which one. With **Manual deploy**, nothing deploys by itself: the item is done, the red deploy alert clears automatically for every failed merge the repair covers, and the board shows a calm **Fix merged. Deploy when you're ready.** bar with the **Deploy** action until a newer deploy of that target is queued. Retrying the failed merge deploys the current tip of the target branch (or workspace HEAD when branchless), including the merged fix—not the failed commit. If your deploy workflow already published a tag for that version label, deploy a newer merge or use **Deploy workspace** instead.

If the new deploy cannot start, for example because the board is paused or has no deploy instructions, the item goes to **Needs you** with the reason. Its fix stays merged, it no longer holds the board, it takes no agent slot, and the red deploy alert stays until the deploy succeeds, is superseded, or is cleared. Fix the cause and select **Retry deploy** on the item, which only queues the deploy and starts no Builder. A successful **Retry Deploy** from **Merge History** also finishes the item.

The brief states the structured failure reason and identifies the latest failed attempt handled by that item. Select **Open Merge History** to jump directly to the matching merge's full error details and **Retry Deploy**, or select **Open Deploy chat** when a deploy chat exists. If **Retry Deploy** succeeds while that merge's hold is active, Vibe automatically clears that merge's hold (without clearing holds for any other unresolved merges). If you retry the deploy after a recovery item finishes and it fails, Vibe reopens that item for another repair. If the automatic deploy of the merged fix fails, the item reopens in **Needs you** instead, so the same repair is not repeated without you. A deployment that includes unrelated changes gets its own recovery item.

A merge containing only recovery work escalates to **Needs you** after a failed deploy. Inspect the latest result and choose **Retry recovery** if you want another repair pass, or run **Retry Deploy** from **Merge History** to clear the hold automatically on success. If that release is already live, [mark it as deployed](#mark-a-live-release-as-deployed) instead. If you handle the failure separately, release the hold with **Cancel blocker** or **Abandon deploy & delete** (see [Stop or abandon a failed deploy](#stop-or-abandon-a-failed-deploy)). A plain **Delete** of an item that holds a failed deploy is refused, vetoed or not, and the refusal names the merge and the way out. Otherwise the hold clears once a later deploy of that merge succeeds or the recovery item finishes. At the 500-item limit, Vibe uses one shared manual hold for additional failures; select **View unresolved merges** to inspect every held merge (including older failures beyond the 20 most recent merges). Once every held merge succeeds on retry, the shared hold clears automatically, or you can cancel or abandon the hold after handling any remaining failures separately.

### Mark a live release as deployed

A deploy can be marked failed although its release went live, for example when the Deploy Agent stops after the install but before it reports the result. Deploying again would then be wasted, or fail because that version is already published. Check that the release is live, then select **Mark as deployed** on the failed deploy. The button is in **Merge → Deploy**, in **Merge → History** and on the recovery item under **Deploy recovery**.

The confirmation names the version and the commit. A deploy is tied to one commit only when the deploy queue is set to **Newest only**. Otherwise the confirmation lists the commits that landed and says that the exact deployed commit wasn't recorded. You can add a short note, such as how you know the release is live.

Confirming deploys nothing and starts no agent. It has the same effect as a successful **Retry Deploy**: the alert clears, the hold is released and the recovery item is marked done, which stops an agent still working on that repair. Older failed deploys of the same target count as replaced. **History** shows when the deploy was first marked failed and with which error, then that it was recorded as deployed, when, and by whom. You can still deploy that merge again.

**Mark as deployed** is not offered, or is refused with the reason, when:

- another deploy of the same target is queued or running, including a retry of the same merge
- a newer merge of the same target has already deployed
- the deploy was abandoned
- the failure on your screen is no longer the latest attempt

A shared hold at the 500-item limit covers several merges, so its item only offers **View unresolved merges**. Mark each live merge there.

If the Deploy Agent reports success after Solla itself marked its deploy failed, Vibe accepts that and shows it as recorded by the Deploy Agent. This works only for that same attempt, and only until another deploy of the target starts. An agent can't take back a failure it reported itself, or one you recorded. Once a deploy is marked failed, its chat can't start another turn. The refusal points to **Mark as deployed** and **Retry Deploy**.

From `vibe_board`, a chat you are steering can pass on your decision with `mark_release_deployed`. It needs `releaseId`, `deployCompletedAt` and `deployThreadId` of the failure you decided on, as `release_history` lists them, and takes an optional `deployNote`. Vibe's own Builder, Reviewer, Advisor, Merge and Deploy chats can't call it.

### When a Deploy Agent turn crashes

A Deploy Agent turn can end with a provider error, or be lost, before it reports a result. That says nothing about the deploy, so Vibe picks it up again before calling it failed:

- **Vibe resumes the same chat.** About two minutes after the error, it sends one message to the same Deploy chat, on the model that chat uses. The message restates the job and tells the agent to check what is already pushed, built, installed or published, and to do only what is missing. This also covers a turn that another chat or you started there.
- **Nothing else changes meanwhile.** The deploy keeps showing **Deploying…**. No recovery item is added, no running item is paused, and queued deploys keep waiting in line.
- **Each error gets one resume, up to three per deploy.** Another error is resumed only if a turn finished normally in between. A restart of Solla doesn't reset the count. **Retry Deploy** does.
- **If the resume doesn't help, the deploy fails without holding the board.** It shows **Deploy failed** with the red alert and **Retry Deploy**, and your other items carry on. The same goes for a deploy that Vibe itself ends, for example because its chat could not start or finished without reporting a result.

Vibe doesn't resume a chat that you stopped, a deploy that was superseded or cancelled, or one whose approved settings or directory no longer match. It doesn't resume while the board is paused. It never switches the model or provider for you, and a usage limit still [pauses the deploy](#deploy-paused-on-a-usage-limit) instead.

### Stop or abandon a failed deploy

Acknowledging a failure in **Merge History** only clears the alert. The recovery item keeps holding the board until a deploy of that merge succeeds, you [mark it as deployed](#mark-a-live-release-as-deployed), or you release the hold. Two actions release it without a deployed merge, and they differ in what happens to the item and the failure:

- **Cancel blocker** keeps the work. The item becomes ordinary (a capacity hold is removed instead), the hold is dropped, and the failure stays unresolved in **Merge History** for you to retry or acknowledge later. Use it when the repair is still worth finishing or you will fix the deploy another way. It is offered while the item holds the board or its hold is vetoed.
- **Abandon deploy & delete** gives up on the deploy. Use it when that merge will never be deployed: open the recovery item and choose it. The confirmation names the failed merges. Confirming deletes the item, releases its board hold, and marks each held failure **Deploy abandoned** in **Merge History**, with the time and the reason. Nothing is retried or redeployed. If **Keep worktree** is on, the worktree and branch stay. Otherwise they are removed, including commits that never merged. To keep a repair, merge it first or turn on **Keep worktree** before deleting. A deploy that is queued or running cannot be abandoned until it finishes. From `vibe_board`, call `delete_item` with `abandonDeploy: true`. Without it, deleting an item that holds a failed deploy is refused, and the refusal names the merge. It is the only way to delete a non-blocking deploy alert that still holds a failure.
- **Cancel a merge.** While an item shows **Merging…**, the bottom of its drawer offers **Cancel merge**. It stops the merge before it lands and moves the item to **Needs you**. The target branch is left untouched, and the worktree and its commits are kept. **Retry merge** resumes the same approved merge after a fresh merge audit. A merge already landing when you cancel still finishes, and the item shows as merged. From `vibe_board`, call `cancel_merge`. The message says who stopped it: you, or the chat by its name. To make a merge wait instead of stopping it, [hold it](#holding-a-merge-on-purpose). A merging item cannot be deleted until its merge is cancelled.
- **A stopped merge check resumes only on its own.** Items on a project share one Merge Agent chat. If an item's check was stopped, the item stays in **Needs you** while the chat checks another item, and that verdict applies only to the other item. The stopped item goes back to **Merging…** by itself only when its own check starts working again. Otherwise, use **Retry** to check it again.
- **A merge that cannot proceed says why.** When a merging item waits for more than a minute, its card notes the reason. The reasons are: another merge into the same repository, its own earlier merge step still running, the shared Merge Agent chat held by another item (named), a priority item that must finish first, interrupted chats that have not confirmed they stopped, or a project folder that cannot be opened. After 30 minutes waiting on the merge lock, its own earlier step or the folder, the item moves to **Needs you** with **Retry merge**. So does a merge step still running after 12 minutes, or three failed merge steps in a row, with the error shown. Waiting behind a priority item, an interrupt hold or another item's merge audit does not time out, because each of those has its own limit or control. The item holding the board waits for the shared Merge Agent chat only while another item's check is running in it. Once that check stops, the holding item is checked there, and the other item gets a fresh check after it lands, even if it was already approved.
- **A merge that landed before it stopped is not merged again.** A merge step can move the target branch and then stop before Vibe records it, for example when the step times out, fails or the app restarts. **Retry** on that item checks the target branch first. If a commit made on the item's branch is already there, the item is recorded as merged with its landed commit and shows under **Ready to deploy**. A branch that was only fast-forwarded to the target, with no commits of its own, still finishes as no changes and skips deployment. It does not go back to **Merging…**, and the merge audit and merge do not run again. Nothing merges until Git answers: if it cannot, the item stays in **Needs you** with the reason and **Retry**. The scheduler applies the same check to a merging item before it audits or merges it.

### Blockers go first

A **Merge blocker** or **Deploy blocker** holds up everything else on its board, so nothing that can wait goes before it. It is first in line for agent slots, device resources and merges on the whole computer, ahead of every other ticket, including **Goes first** ones with priority **Blocker**, and ahead of a deploy that is only waiting. This comes from holding the board. You switch nothing on, its own priority stays as it is, and it ends as soon as the item lands, is stopped by you, or its hold is cancelled or vetoed.

When what it needs is in use, Vibe makes room for it, with **Manual dequeue** on or off, for its Builder and its Reviewer:

- **Every agent slot is busy**: Vibe pauses one running ticket.
- **A device resource is in use**: Vibe pauses the fewest tickets that free enough of it, on any board on that computer, and hands it over once their programs have stopped. If pausing them would still not free enough, it pauses nothing.
- **The computer is short of memory**: the blocker takes the place of a running ticket, so no more tickets run than before.
- **Another ticket is paused on a usage limit**: the blocker starts anyway, unless its own next chat needs that same account and model.
- **Chats elsewhere on the board are still stopping**: it waits only for the ones whose slot, worktree or resource it needs.

Tickets that don't go first are paused before those that do, then the lowest priority first. A paused ticket keeps its chat, worktree and reviews, returns to the front of **Queue** and resumes by itself. Vibe never pauses merging items, release audits, other blockers, or tickets that work directly in the project folder.

These can still hold a blocker up, and the banner above the board says which:

- your own choices: a paused board, **Stop**, **Cancel blocker**, **Veto hold**, a merge you hold on purpose, or a question waiting for your answer
- a merge, a merge check or a deploy that is already running, which finishes first
- programs of a paused ticket that are still closing
- work that can't be paused, such as another blocker that asked first
- a ticket under **Needs you** that still has the slot or resource. Vibe doesn't pause it, because a paused ticket goes on by itself and this one waits for you
- a full disk
- its own provider, when it is out of usage or signed out
- a recovery that cannot run: a capacity hold, or a deploy with no Git target

The banner names what it waits for and what Vibe is doing about it, for example "Waiting for CPU. Pausing 1 ticket to free it." In the **Device pool** lists the item has the same red **Merge blocker** or **Deploy blocker** tag, whether it is waiting or holding.

Blockers on different boards are equal. They never pause each other or take anything from each other: the one that asked for a resource first gets it, and the older hold gets the next agent slot.

### Decide on a recovery hold

A deploy-recovery item that holds the board stops every other item from starting, being accepted or merging until it lands. Its card and details show **Deploy blocker**. While it is runnable, it [goes first](#blockers-go-first): Vibe starts it and pauses a running item when all slots are busy, and other running items carry on. When it cannot start right away (for example in **Needs you**, when you explicitly stopped it, or when no running item can safely be paused), running items carry on and **Escalate** lets you choose a running item to pause yourself. When it is waiting in **Queue** or **Needs you**, you decide what happens to it. The queue-hold banner and the item's **Deploy recovery** section (on desktop, web and the phone layout) offer three actions, and `vibe_board` offers the same as `action: "decide_hold"` with `holdDecision` and the item's `deployRecovery.failedAt` as `expectedFailedAt`. Each asks you to confirm and says what will happen. If a newer deploy failure updated the hold since you looked, the decision is refused so you can review that failure first. A running recovery has to go back to **Queue** before you decide; using **Stop** or **Return to queue** keeps it parked in **Queue** (still holding the board) without restarting on its own until you **Start** or **Escalate** it, or release the hold.

- **Escalate** starts the recovery now, ahead of everything else. When every agent slot is busy, choose a running item to pause; it returns to the front of the queue and the other running items carry on. New starts and merges still wait until the recovery finishes. A recovery that stopped at its review limit gets more review rounds. If it cannot start (the board is paused, another item holds the board first, or no slot can be freed), nothing changes and you are told why.
- **Cancel blocker** stops treating the item as a deploy recovery. It becomes an ordinary item at the end of the queue with its worktree, chat and reviews intact, and leaves any merge it belonged to, so no merge stays **Merging…** for it. Delete it afterwards if you do not want it to run. On a capacity hold, Cancel blocker removes the hold.
- **Veto hold** keeps the item on the board, marked **Hold vetoed**, but lets new items start, accept and merge beside the running ones. Use it when the failure needs a fix you cannot make yet and it should not stop everything else. Nothing starts a vetoed item on its own; **Escalate** runs it, and **Reinstate hold** puts the hold back: new starts and merges wait again, and running items carry on.

None of these change the failed deploy itself. It stays in **Merge History** until a retry succeeds, you acknowledge it, or you abandon it. Vibe never vetoes a hold for you. A newer failure of the same deploy brings the hold back on the same item, even after a veto or a cancel; after a veto it waits for you in **Needs you** rather than starting on its own. Each decision is recorded in the item's activity with who made it. Vibe worker, reviewer, advisor, merge and deploy chats cannot make these decisions.

### Finish a priority merge

When the Merge Agent sends an item back before it lands, the item holds the board: nothing else starts until it lands. Its card and details show **Merge blocker**. The hold stays whatever stops the item on the way, including a provider error, a usage or sign-in pause, a crash, a review limit or a failed merge step. The queue-hold banner names the item, says why it stopped, and offers the same **Escalate**, **Cancel blocker** and **Veto hold** (then **Reinstate hold**) as a [recovery hold](#decide-on-a-recovery-hold); the item's **Merge resolution** section offers them too. Only these release the hold: the merge lands, you cancel the blocker, you veto the hold, or you delete the item. From `vibe_board`, pass the item's `mergeResolution.since` as `expectedFailedAt`.

A runnable blocker in **Queue** starts on its own and [goes ahead of everything else](#blockers-go-first), with **Manual dequeue** on or off. You do not need to press **Start** or escalate it, unless you explicitly stopped it and returned it to **Queue**: then it stays parked there until you **Start** or **Escalate** it, or decide on its hold. If no running item can safely be paused for it (for example, every slot holds a release audit, another hold, or folder-mode work), it waits for the next free agent slot and **Escalate** stays available. Items already **Merging** wait behind it with **Waiting to merge**, and because they run no agent while they wait, they do not take a slot. If a Merge Agent was already checking one, that merge keeps its slot until the check ends. A board whose slots seem full of waiting merges still starts its blocker, and once the blocker lands the waiting merges land too. A waiting merge may first be checked again by the Merge Agent, because the target branch has moved. The banner says what the blocker is doing or waiting for, or what you must do when it cannot move: resume a paused board, start or escalate a blocker you explicitly stopped, escalate it or switch a model when it needs an account that is out of usage, or open a stopped blocker to retry it or decide on its hold. A deploy recovery that cannot run (a capacity hold, or a deploy with no Git target in Merge History) says so and names the hold decisions that still work. The board status light and agent counts leave the waiting merges out, so a running blocker reads as one agent, not one over the limit. The waiting merges' activity says the same when the blocker stops and needs you. A blocker that finishes, lands or is deleted releases the hold by itself.

The item has already passed review, so the only work left is to land it. Every Builder turn it gets is a narrow merge brief, whether it came from the Merge Agent, a merge conflict, **Retry**, **Move to end of queue**, or moving it from **In progress** back to **Queue**: resolve the conflict or failure against the current target branch, keep the reviewed intent, and do not re-implement or extend the item. It keeps its review rounds and consults no Advisor. When it stopped because a checkout commit failed, it still keeps its hold, and its next hand-in gets a full review. The Builder typechecks and lints only the files it resolved, and runs tests only when a resolved hunk combines logic from both sides, and then only the tests that cover those files.

When the Builder hands in and its only changes since the passed review are merges of the target branch, with hand edits only inside each merge's conflicting files, Vibe skips the full re-review. The Merge Agent is told which files were resolved by hand and audits exactly those hunks before anything lands. The check is per file: a hand edit anywhere in a conflicting file counts as part of the resolution. Any other change, such as a fix outside the conflicts, gets a normal review round. So does a hand-in that changes nothing after the Merge Agent asked for changes, and a resolution whose passed review relied on proof that covers only its own commit (an `[owner]` criterion or attestation, runner receipts, required runner commands or attested CI), and boards that merge without the Merge Agent always review the resolution. A priority merge cannot wait on another item with `vibe_merge_wait`, because its hold would stop that item from ever starting.

**Cancel blocker** turns it back into an ordinary item at the end of the queue: the Merge Agent's verdict no longer applies, so its next turn is a normal build round. An item that is only finishing a merge conflict without holding the board offers the same way out as **Back to a build round** in its **Merge resolution** section once it is queued or stopped.

## Choose a deploy queue

Under either queue, only the newest merge waits in line. When a newer merge in the same directory and branch is queued, every older queued merge there is retired at once and shows **Superseded by** that merge: the newer deploy runs later from the branch head, so it carries their commits. A retired merge never deploys, even if the newer deployment later fails; retry the newest merge instead.

In **Merge → Deploy**, choose a queue for the deployment directory. **Every merge** is the default. **Newest only** also retires a queued merge, including one still in its auto-deploy delay, as soon as a newer deployment in the same directory and branch starts or succeeds with all of that merge's commits. The merge shows **Superseded by** the newer version, no longer counts as queued, and never deploys, even after a restart or if that newer deployment later fails. Retry the newest merge instead. A queued merge whose commits the newer deployment does not contain waits its turn. If a newer deployment fails, Newest only holds such merges for explicit approval. A running deploy keeps going. Use **History** to approve an eligible held merge or retry the newest one. A newer success supersedes older merges without marking them successful.

Newest only applies if the deployment directory uses it now or the deploy was approved under it, so switching to it also retires deploys approved earlier. A newer deployment contains a merge's commits when each one is an ancestor of its pinned commit, or, for a deploy approved under Every merge, of that merge's own landed commits.

For **Newest only**, set **Auto-deploy delay** to 0–240 whole minutes and select **Save delay**. Each automatic deploy waits from its own merge time, including across restarts. Newer queued merges take priority. Lowering or clearing **Auto-deploy delay** (or switching to **Every merge**) immediately recalculates or clears the wait on already-queued merges in that directory, and selecting **Deploy now** on the newest waiting merge starts it immediately. Manual deploys have no delay.

At dispatch, **Newest only** pins the local target branch commit, or HEAD for a branchless Git workspace. If Vibe cannot resolve the commit, deployment fails. The Deploy Agent must verify that exact source before deploying. Its prompt lists the items of this merge and of every carried merge, with short advisory notes from their latest passing reviews; a [fast deploy](#fast-expedited-mode) leaves the notes out. History shows the pin for each attempt. **Carried by** identifies the successful deploy that included an older merge’s verified commits. Ancestry checks are bounded, so some superseded merges may have no attribution.

When a deploy fails under either queue, its recovery item lists the older merges that no successful deploy is known to contain. Before listing them, Vibe checks them against the latest successful deploy in that directory and branch. A merge is left out, and shows **Carried by** that deploy, when all its commits are in the deployed history, including when that history was rewritten and the commits have new IDs but identical content. Anything Vibe cannot prove stays listed, such as commits that were squashed, reordered, changed or deleted.

## Wait for running Vibe work before installing

If a deploy can disrupt active work on the same computer, or on [other computers it also installs on](#when-the-deploy-also-installs-on-other-computers)—for example, by restarting shared services, databases, or local runtimes—you can tell Vibe to wait for running Vibe jobs before starting the deploy. By default deploys start at once. Every deploy still records what Vibe work was running when it started, and the Deploy Agent's prompt carries that list. Vibe does not pause that work when the wait is off, and **History** shows no note about it. **History** adds a note only when a deploy waited, or when the running work could not be read.

The list covers Builder, Advisor and Reviewer chats of active items on that computer, including items waiting in **Needs you**:

- **Background tasks** the provider still reports as running, however quiet, and tasks heard from in the last 30 minutes, named by the task's own description. A stopped or failed chat's tasks are not listed.
- **Detached processes**: members of a chat's process job whose parent has exited, such as a batch build started with `Start-Process`, `nohup … &` or by a shell that has since ended. Vibe names them by executable and PID only, and **History** lists each one as a background process left running by its job. A chat's own CLI, its tools and its foreground commands are not listed. A daemon that a tool leaves behind (a Gradle daemon, MSBuild node, `adb` server or file monitor) is detached too. In the job of the item's current Builder, Advisor or running Reviewer chat, it keeps a wait going until it exits or the wait runs out.
- **Possibly orphaned processes**: detached processes in the job of a chat that is no longer the item's current Builder, Advisor or running Reviewer, such as a daemon left from a finished review round or a replaced chat. They never hold or extend a wait, never hold another project's deploy, and their chat is not told about the deploy. Their item gets no note when the wait runs out. The Deploy Agent's prompt and the install summary always list them as possibly orphaned, and the install summary leaves them out of its count of running Vibe jobs. **History** marks them **possibly orphaned** when it lists them for a deploy that waited.

To give that work time, set **Pre-install wait (minutes)** in **Merge → Deploy** to 1–120 and select **Save wait**. Before a deploy for that directory starts, Vibe then:

- holds the deploy while anything on the list is running, and starts no deploy for that project meanwhile. A deploy of another project on the same computer waits for it too, even with its own wait off, up to that drain's deadline;
- tells each listed chat once that a deploy is pending, with its deadline, so it can finish or park its run;
- starts the deploy as soon as nothing is left, or when the wait runs out. If the wait runs out while jobs are still running, the deploy records what was still running, each affected item gets a note naming it, and each chat is notified that the deploy is starting so it can check results and rerun any interrupted work.

If the running work cannot be read, the deploy starts at once and records the list as unavailable. **History** shows **Waiting for N running Vibe jobs** with the deadline while a deploy is held; N and the other History counts leave out possibly orphaned processes. The wait runs from when the first deploy started waiting: deploys queued meanwhile, and app restarts, never extend it. With **Newest only**, all of them deploy once, as the newest merge. Shortening the wait or setting it to 0 applies to a wait in progress. Vibe never waits on, stops or looks up a process by name; it reads the process IDs it already tracks.

### When the deploy also installs on other computers

A deploy script can restart Solla on more than the computer that runs it. The computers connected to that one are listed under **Also installs on** in **Merge → Deploy**. Tick each one this directory's deploy also restarts, up to eight. This tells Vibe where to look for running work; it does not change where your script installs. With none ticked, nothing changes. When no other computer is connected, or **Share connected computers** is off, the list shows only computers you already ticked, and is hidden if there are none.

The **Pre-install wait** then covers running Vibe work on every ticked computer, with the same rules and one shared deadline:

- The deploy is held while listed work runs on any of them. Possibly orphaned processes there never hold it either.
- Each affected chat on the other computer is told once that a deploy is pending, with its deadline. It is told again, and its item gets a note, if the deploy starts while its work is still running.
- **History** and the waiting text name the computer each job is on. Open a chat on another computer from that computer.
- Setting the wait to 0 starts the deploy without waiting further, as it does for local work. While the wait is 0, the other computers are not asked and their chats are not told.
- If another project's deploy is waiting for work on a computer both deploys install on, this deploy waits for it too, up to that deadline.

A computer that cannot be reached never blocks a deploy for good. If it has not answered at all, Vibe gives it two minutes. If it stops answering during the wait, Vibe keeps the last work it listed until it answers again or the wait runs out. A computer with an older Solla version, or one that refuses the request, does not hold the deploy. In each case **History** says that its work could not be read or may be out of date. A ticked computer that is no longer connected stays in the list as **not connected**, so you can untick it.

Processes started by a worker chat end with that chat's session job, detached or not. On Windows every Vibe chat runs inside a named job object, and stopping that job ends every member, including detached and orphaned descendants. A detached process may survive an app restart and then end when its item pauses, moves on or is deleted. Do not rely on it. Long jobs that must survive an app restart belong in a [durable verification job](#keep-a-verification-job-running-during-updates), which runs under its own supervisor outside Solla and is never on this list, or in the project's own supervisor outside Solla.

## Clear a failed deploy alert

When a newer deploy for the same project, workspace, and branch is pending, queued, running, or complete, Vibe removes the older alert from the board and its failure count. If the replacement fails, only its alert appears for that target. A retry takes over as soon as it queues, even when you retry an earlier eligible merge.

When a deploy-recovery item's repair merges on a **Manual deploy** board, Vibe also clears the red alert automatically for every failed merge that repair covers—removing it from the menu dot, the **Merge** button, the board status badge, the Merge dialog, the Vibe overview, failure toasts, and `vibe_board`'s failure count. Failures on another workspace or branch keep their own alert. Instead of a red alert, the board shows a calm **Fix merged. Deploy when you're ready.** bar with the **Deploy** action, which clears once a newer deploy of that target is queued. **History** keeps the original failed outcome (labelled **Deploy failed (fix merged)**), error, timestamps, and deploy chat, without marking it acknowledged by a person. Clearing is tied to that failed attempt: if the same merge or a newer merge fails afterwards, Vibe raises a fresh red alert. Ending a recovery without a merged repair (**Cancel blocker** or **Veto hold**), or pausing in **Needs you** because an automatic redeploy could not start, leaves the red alert in place.

**History** keeps the original outcome and logs. Clearing an alert by hand leaves recovery items and holds unchanged; to release a hold, [decide on it](#decide-on-a-recovery-hold), [mark the release as deployed](#mark-a-live-release-as-deployed) if it is live, or [abandon it](#stop-or-abandon-a-failed-deploy).

Open **Merge → Deploy** to find failures that still need attention, including older merges. Select **Clear deploy alert** to clear the alert for everyone on the board. The merge keeps its error, summary, timestamps, and deploy chat.

Open **History** and use **Older merges** to browse past merges. **Retry Deploy** starts a new attempt for the latest deployed merge or newer merges in the same repository/workspace and branch (deploying the current tip of the target branch, including any merged fixes); merges older than a deployed merge in that same workspace and branch are superseded and cannot be deployed or retried, though their historical status stays visible. Select **Previous deploy attempts** on that merge to see the earlier result. If the new attempt fails, Vibe raises a fresh alert.

## Interrupted jobs

When Solla quits, updates or crashes, every item that was being worked on or reviewed picks up again by itself when Solla opens. It keeps its chat and its agent slot, so queued items don't overtake it. An item you stopped before the restart stays stopped.

If an agent can't resume, its card moves to **Needs you** and says that Solla restarted while it was working. **Retry now** puts it ahead of queued work that hasn't started, whatever its priority. Merge-priority holds and a paused board still come first. Moving the item in the queue yourself, or to the end, gives up that place.

Deploys start immediately unless the board sets a [pre-install wait](#wait-for-running-vibe-work-before-installing). When Solla restarts, Vibe checks the processes it recorded for each local agent session. If a job survived, the item activity and the agent's next prompt identify it. The agent should wait for that job to finish before repeating any incomplete checks. An interruption does not count as a passing or failing result.

Pausing or retiring an item stops its owned processes, including detached tools that still carry the session identity. Windows tracks every process in the session's job. On macOS, a detached process that clears its environment is found only through a launcher or an intermediate process that Vibe recorded while it was running, so a tool started through a short-lived shell with a cleared environment may be missed. A deployment belongs to its merge, so pausing one member does not cancel a shared deployment. Vibe leaves original output files in place. For a dedicated checkout, it can also save the last 8 KiB of up to four recent logs or reports per interrupted session from the checkout root, `logs`, or `reports`. It skips links and replaced checkouts.

### When a Builder stops too early

A Builder sometimes ends its turn before it hands in, or its turn ends in a passing provider error. Vibe then sends it one short message in the same chat: finish and hand in, or say what is in the way. The item stays **In progress** and nobody is notified. The item's notes show each of these nudges and the reason.

Vibe nudges a Builder at most twice in a row. If it stops again, the item moves to **Needs you** and says that it was nudged and stopped again. The count starts over when the Builder hands in, or when you send the item on yourself: with **Retry now**, **Steer**, a reset, another Builder model, or a message in its waiting chat. Restarting Solla does not change the count.

Vibe asks you right away, without a nudge, when carrying on would not help or the stop was yours to decide:

- the Builder reached a usage limit. Its model is never switched for you
- its provider account needs a sign-in, or the provider turned down the model or the request
- the Builder is still stuck on a blocked check [it was already asked about](#waiting-for-a-chat-or-a-time)
- the board is on **Manual dequeue**

A Builder is also left alone when you stopped it, when the board is paused, and while it waits for your answer or for something else.

## Storage, worktrees & cleanup

- **Agent scratch stays out of commits**. Agents put disposable output under `.solla-cache/` or in the OS temp dir, which is outside the repository. When Vibe creates or restores an item worktree, and again before it snapshots or commits one, it adds `.solla-cache/` to the repository's local `.git/info/exclude`. Git then ignores those folders even when the project's `.gitignore` lacks the rule: the builder's own `git add -A`, the review snapshot, the leftover commit Vibe makes at hand-in and landing, and the clean checks all skip them. The rule lives in the shared Git directory, so `git status` in your main checkout skips them too. This matters because scratch can hold archives whose headers record local account names, and a commit keeps them in history after a later delete. Ignore rules only cover untracked files, so anything already tracked under `.solla-cache/` is still committed. So is anything a builder force-adds or staged before the rule existed.
- **Untracked binary archives outside `.solla-cache/` are never auto-committed**. Vibe refuses to hand in, accept, or auto-commit leftover untracked binary archives (`.tar`, `.zip`, `.tgz`, `.tar.gz`, `.7z`, `.rar`, `.gz`, `.bz2`, `.xz`, `.zst`, and similar) outside `.solla-cache/` without hiding them in `.git/info/exclude`. Instead, it surfaces the archive paths in **Needs you** (or rejects `vibe_submit_work`) so the builder can delete them, move scratch archives under `.solla-cache/` or the OS temp dir, or the owner can commit them deliberately. Modifying, deleting, or renaming an already-tracked archive (such as `apps/example/deps/*.tgz`) still commits normally.
- **Host storage indicator**: Both the Vibe overview header and each Vibe project board header display the connected host's free disk space (scoped to that board's or environment's machine) and open the interactive **Free up storage space** popover to start a cleanup thread or ask active project chats to clean up. When multiple Vibe-capable environments are connected on the Vibe overview, each host's indicator is labeled by machine so you can check and clean storage on the right computer.
- **Attachments**: Images attached to Vibe items or Auto intake stay protected for the lifetime of the item (they are never purged by the 48-hour transient attachment sweep) and are deleted automatically when you remove them or delete/clear the item, unless still referenced by another item.
- **Keep worktree** starts off. In **New item**, either Auto or Manual can save a checkout after completion or deletion. Changing the switch and submitting saves your choice for this project. Auto only applies it to new cards. **Use Settings default** clears the project preference. Set the fallback in **Settings → Storage → Keep Vibe worktrees by default**.
- Change an individual card’s switch without changing the project preference. After deleting the card, expand its row in **Storage & archive**. Turning preservation off immediately retries safe cleanup. Activity on a finished card includes the path, branch, merged commit and cleanup time. Merge History survives card removal.
- **Worktree storage**. Open **Storage** or **Clean up** in the Staged column. The **Storage & archive** dialog shows total **Folder sizes**, the **Removable** space you can win back, **Disk free**, and a breakdown bar by folder size. Each row is sorted by what removing it frees and shows that amount—with the full folder size underneath when files are shared with other copies—or **up to** the folder size when shared blocks can't be measured. Expand a row to see why it was kept, why removing it frees less than its folder size, review sample files or copy its path. Use **Refresh** to recheck the disk. Remove an individual clean checkout or remove all clean ones. Sizes and totals stay blank when unavailable. A measured zero appears as **0 B**.
- **Finished tickets still using space**. When a worktree drive has less than 20 GiB free, or a ticket waits for disk space, the board shows one line about its own finished tickets and what removing them frees, such as "3 finished tickets still have worktrees here. Removing them frees at least 11 GB." (or **up to** when shared blocks can't be measured). A ticket that waits for disk space shows the same line. The line leaves out tickets that finished in the last five minutes, and says when a size is still missing from the total. It goes away by itself once the folders are gone or at least 22 GiB is free. For a waiting ticket it also covers the backup drive, when the board uses one. It counts everything finished that still takes up room, including folders with **Keep worktree** on and folders of cleared tickets. It isn't a notification, and nothing is removed because of it.
- **Why a worktree is still there**. Choose **See why** on that line, then expand a row. It gives the reason and what to do:

  | Reason                                                        | What to do                                                          |
  | ------------------------------------------------------------- | ------------------------------------------------------------------- |
  | Changed or untracked files                                    | Save what you need, then discard the worktree.                      |
  | Commits added after the ticket landed                         | Merge or save them, then discard the worktree.                      |
  | Private files, such as `.env` or credentials                  | Copy the ones you need, then discard the worktree.                  |
  | Hidden Git settings, such as a sparse checkout or index flags | Check the files, then discard the worktree.                         |
  | Unfinished Git work, such as a merge or submodules            | Finish or save it, then discard the worktree.                       |
  | A Git lock                                                    | Unlock the worktree once no Git command is running in it.           |
  | A failed deploy still attached to the ticket                  | Open the ticket and delete it when you no longer need it.           |
  | Open in a chat                                                | Answer what the chat still asks, then archive it.                   |
  | Keep worktree is on                                           | Turn it off.                                                        |
  | No merge on record                                            | Check that the work landed, then discard the worktree.              |
  | A folder Git doesn't know                                     | Check the folder and delete it yourself.                            |
  | The drive or folder is missing                                | Reconnect the drive, then refresh.                                  |
  | Reason unknown                                                | Refresh. If it stays, look through the folder before you delete it. |

  Where the advice is to discard a worktree but the row has no **Discard worktree** button, delete the folder yourself after checking it. Rows that say they wait for a deploy, a background job or a chat to finish need nothing from you, and neither do rows that will be checked again. Cleanup returns to them and removes the folder if nothing else holds it. **Ready to remove** means the next cleanup takes it.

  A finished ticket's own chats close by themselves. If you write to one again, or it still waits for your answer or approval, it stays open until you archive it, and the row names it. **Open item** takes you to the ticket.

- **Targeted cleanup**. Below 20 GiB free, Solla watches for growth in actively used managed worktrees. If a single running chat owns a checkout that grows by at least 512 MiB during its turn, Solla asks that chat to check its outputs and reclaim verified disposable files. Idle chats, ambiguous workspaces and providers without live steering are skipped. Builders also receive routine cleanup instructions before starting work.
- **Project worktree folder**. Open a board's settings and set **Folder for new worktrees** to keep one project's worktrees on another drive. It applies to every worktree Vibe creates for the project: builders, reviewers and `vibe_verification` runs. Leave it empty for the default folder. Saving creates the folder and checks it the same way as the backup folder below: the drive must be mounted, writable and able to hold symbolic links and file permissions (so not ExFAT or FAT32). It can't be inside the project's own repository. Changing it needs terminal access. Existing worktrees stay where they are and keep building, merging and cleaning up from there.
- **When the project folder is missing**. If its drive is unplugged or the folder can't be used, queued items stay in the queue and reviews wait, each with the reason on its card. Vibe never uses the default or backup folder instead. Items start by themselves when the folder is back.
- **Space check before every checkout**. Before creating a builder or reviewer worktree, Vibe compares the free space on the target drive with the size of a checkout, a 256 MiB buffer and the reserve. The size is the larger of what Git records for the tracked files and what those files take up in the repository's checkout on disk. The second one includes Git LFS content, which Git's own numbers miss. If the checkout doesn't fit, nothing is created. The item stays in the queue (or its review waits) and the card shows how much is needed and how much is free. It starts by itself when there is room. A `vibe_verification` run gets the same check for its own checkout: one that doesn't fit is refused with both numbers, and the reviewer can run it again once there is room. On a board with **Manual dequeue**, starting by itself also goes for an item you started by hand, until Solla restarts; after that, click **Start** again. Cards and settings write GiB as GB, so their free space reads lower than the disk indicator in the board header, which counts in decimal GB.
- **Checkouts that start close together**. Free space is never promised twice. From the moment a worktree or a `vibe_verification` run passes the space check until its checkout is written, every other check on the same drive counts the part that is still to come as used. If only that part keeps a checkout from fitting, it waits or is refused as above, and the message says that another checkout needs the room and how much. If this computer's drive is too full and only another checkout is in the way on the backup drive, the numbers shown are the backup drive's. Tickets that merge together keep waiting for their combined checkout by themselves instead of moving to **Needs you**. The room is given back when the checkout is finished, fails, is stopped or times out, and nothing stays promised after Solla restarts. Drives are counted separately, going by where a folder really is, also through a link. What a run's command writes later isn't promised to it. Two things are not seen: another Solla server on the same computer, and other APFS volumes that share the same disk space.
- **When a review checkout fills the drive anyway**. The size is an estimate, so a drive can still run out during a checkout. Vibe then deletes the partial copy and the review waits, with the reason on its card. It isn't tried again on a timer. It starts by itself once about 1 GB more is free than before on the worktree drive or the repository's drive, or when new worktrees go to another folder. Restarting Solla also allows one new try.
- **Keep free**. The reserve is 5 GiB by default. **Keep free (GB)** in a board's settings raises it for that project's new worktrees and `vibe_verification` runs. It can't go below this computer's own minimum. Leave it empty for the minimum.
- **Who goes first when space is short**. Queued items that already have a worktree need no new checkout, so they start ahead of items that do. Priority holds, schedules and your order otherwise work as before.
- **Worktree sizes**. Cards and item details show what removing a queued, waiting or finished item's worktree frees, rather than promising the full folder size. On APFS (macOS), files copied as clones share disk blocks with other copies, and those blocks stay in use until every copy is gone—so deleting a 75 GB worktree can free far less. Because clones inside the same worktree also count as shared (even though removing the worktree frees both), **at least** is a lower bound from the last measurement. When the drive can't report shared blocks (such as on Windows, other file systems, an error or a timeout), Vibe says **up to** the folder size instead. Sizes are measured in the background and when you open **Storage & archive**, so a new worktree can take a while to show one. Nothing is shown while a size is unknown or an agent is working in the worktree. Space checks for a new checkout still reserve the full folder size, because a new checkout may need all of it.
- **Emergency reserve**. New checkouts need 5 GiB in reserve by default. Below 3 GiB, Solla requests a builder stop and preserves the workspace. Existing workspaces can resume at 5 GiB. Detached processes can still write to disk.
- **Backup worktrees folder**. In **Settings → Storage → Backup worktrees folder** you can choose a folder on another drive that takes new worktrees when this computer is low on space. Builders and reviewers follow the same rule, so a review can land on the backup drive while its builder stays here. A project with its own worktree folder never uses the backup.
  - **When it is used**. **Use when free space is below** takes a whole number of GB, from 1 to 16384. Left empty, the limit is 25 GB, or 2.5 times the space a board keeps free if that is more. A number you enter is used exactly as it is. Whatever the limit, a worktree that doesn't fit on this computer goes to the backup folder.
  - **Switching it off**. The switch stops new worktrees from going to the backup folder and keeps the path for later. Existing worktrees stay where they are, and their items carry on there.
  - **Per board**. In a board's settings, under **Worktree storage**, clear **Use the backup drive when this computer is low on space** to keep that project's new worktrees on this computer. Items then wait when there is no room. A chat can change the same choice with `vibe_board` `update_board` (`useBackupWorktrees`).
  - **What is checked**. **Save** checks the folder and creates it if needed. If it can't be used, Solla says why and keeps your old setting. The drive must be connected, writable and formatted as APFS, ext4 or NTFS. ExFAT and FAT32 don't work, because they can't hold links and file permissions. The folder can't be a system folder or overlap Solla's own worktrees folder.
  - **Is it connected?** The line below the fields says whether the folder is connected and how much is free, that its drive isn't connected, or why it can't be used. Use the button beside it to check again. Checking never creates the folder. While the drive is unplugged or full, new worktrees go to this computer if they fit.
  - **Changing the folder**. Nothing is moved or deleted. Solla remembers every backup folder it has used until no worktree is left in it, so cleanup still covers the old ones. If an old drive is unplugged, it stays on the list until it is back.
  - **Access**. Changing these settings needs terminal access. Other devices don't see the folder's path.
  - **No backup folder set**. If the repository is on another drive that still has room (often `D:` on Windows, with Solla on `C:`), the waiting message names a folder you can set for the board, usually `.solla-worktrees` beside the repository.
- **Verification sandboxes follow the repository's volume** unless the project has its own worktree folder, which then holds them. The reviewer's `vibe_verification` runner snapshots the exact commit into a private run folder (`vr` under the Solla home). For a repository on a different volume with more free space, runs are placed in a `.solla-worktrees\vr-…` sibling of the repository instead, so multi-GiB snapshots of a large repository never starve the OS drive. Run folders reuse a small pool of fixed per-repository slot names rather than a fresh random name per run, because build tools key external caches by absolute source path (a CMake hook writing ~1 GiB per distinct path into `%LOCALAPPDATA%` multiplies without bound against random paths, but stays at one cache entry per slot). Leftover processes a verification command abandons are force-stopped on Windows when the run ends, since they both outlive the command (failing the run) and hold the run folder open; startup and **Clean up** sweep orphaned run folders, end processes still holding them, and unlock and prune stale `initializing`-locked Git worktree registrations that an interrupted `git worktree add` left behind. Routine maintenance also clears such a registration for a reviewer worktree once its folder is gone. A worktree you locked yourself is never touched.
- **Worktree setup failures**. If Git refuses to create an item's worktree, the item moves to **Needs you**. Its **Technical note** gives the reason in plain words first, then what Git itself said (bounded, with credentials, addresses and your home folder redacted). Common causes name their fix: a folder already in the way, a branch that already exists or is checked out elsewhere, Windows paths longer than 260 characters, a full disk, Git LFS, folder ownership, or another Git process holding the index. On Windows, Solla turns on `core.longpaths` in the repository's own Git config before creating a worktree when it isn't set at all, because worktrees sit much deeper than the main checkout; a value you set, even `false`, is left alone. Before each attempt, and after a failed one, Vibe removes what an earlier attempt at the same item left: a registration Git left locked `initializing` by an interrupted checkout, a checkout of the item's branch exactly as a fresh add made it (no commits beyond the base and no changed, untracked or ignored files), a partial checkout at the item's path (one with no `.git`, or whose `.git` points at this repository's removed worktree entry), and the item's branch if it holds no commits. It never touches a checkout whose branch has commits (a kept checkout from an earlier run, say: **Needs you** suggests `git log <base>..<branch>`), one with any local file including ignored ones such as `.env`, one you locked, a folder registered to another branch, or one holding its own repository, and says which one is in the way. If a leftover can't be deleted (a program still holds its files), **Needs you** says so instead of retrying Git. Each failure is also logged on the server as `vibe.worktree.create_failed`.
- **Low disk**. An item that only waits for room or for its worktree folder stays in the queue, as described above. When a checkout can't be sized, the item moves to **Needs you** with an explanation. A running board automatically requeues the item after a successful check. A merge group stopped for disk space goes on by itself once its combined checkout fits in any folder it may use, including the backup worktrees folder. An ordinary item can return to the queue while a priority blocker runs. It waits there until the blocker clears and a slot is free.
- **Automatic cleanup**. Vibe automatically removes a managed worktree and its temporary `vibe/*` branch once its card merges, is superseded by a successful deploy retry/newer deploy, or is deleted/cleared—as long as **Keep worktree** is off. Queued and running deployments, deploy holds, active/staged cards, and open or running chats protect their checkouts. Maintenance starts 15 seconds after scheduler startup and repeats every 5 minutes, rotating through up to 24 finished or deleted checkouts per pass. A low-disk pause during setup can trigger an extra pass at most once a minute. Transient filesystem locks (such as Windows file handles held briefly by an exiting build tool or indexer) are retried with short backoff and deferred to the next maintenance pass if still busy. Turning off **Keep worktree** requests an immediate cleanup check. **Refresh** only reads the inventory. An idle advisor attached to the finished worker no longer keeps the checkout on disk after advice ends. Sensitive local files (such as `.env`, credentials, or private keys), post-merge unmerged commits added after landing, Git locks, active rebase/merge directories, initialized submodules, and hidden Git index flags prevent automatic removal. A deleted card leaves a cleanup record tied to the original checkout until removal succeeds. Missing or replaced checkouts leave the retry queue; temporary access errors keep the record for another pass. Automatic cleanup also keeps the entire checkout if its private Git directory contains an index backup, an active recovery directory (`rebase-merge`/`rebase-apply`), or unfamiliar metadata (harmless `FETCH_HEAD`, leftover `REBASE_HEAD` after a finished rebase, completed `AUTO_MERGE`/`MERGE_MSG`/`SQUASH_MSG`, `sharedindex.*`, and `fsmonitor--daemon` do not block cleanup). Inspect retained files before choosing to discard a worktree.
- **Linked folders on Windows**. Review checkouts and verification runs borrow the project's installed packages through folder links (junctions). Before removing any worktree on Windows, Solla detaches the links that lead out of it, so the folders behind them keep their files. If a link can't be detached, the worktree stays and Solla gives the reason with the cleanup result or in its log. Close the program using that folder and clean up again. Avoid running `git worktree remove` yourself on such a checkout: Git for Windows follows the links and empties the real folders.
- **Checkouts Git no longer lists**. A merged card's checkout can drop out of Git's worktree list, for example when `git worktree prune` ran while its drive was disconnected or its `.git` file went missing. Cleanup then compares the folder with the card's merged commit (and its branch tip, if the branch still exists) through a private Git index, without touching the repository's own index. When every file matches and no sensitive file is present, the folder and its merged branch are removed automatically; ignored build caches and deleted files do not count as differences. Otherwise the row says how many files or folders differ and offers **Discard worktree** after confirmation. Discarding removes the folder but keeps any branch whose commits are not on the target. A folder that holds a different Git repository shows **Manual cleanup** and is never removed or discarded. If a merged card's checkout folder is already gone, the next cleanup pass clears its record and removes its merged branch. A missing folder whose parent folder is also unavailable, such as a checkout on a disconnected drive, keeps its record until the drive returns.
- **Ownership**. Finishing a merge keeps the finished card. Compacting its review findings or closing its chats does not delete the card. **Orphaned** means Vibe recorded the card’s deletion and verified the remaining checkout. **Owner unknown** covers older directories without deletion evidence and checkouts that cannot be matched. Copy the path for inspection. An uncertain checkout is excluded from automatic cleanup and discard.
- **Local files**. Git reports tracked edits, untracked paths and ignored paths separately. **Ignored files only** counts Git entries, which can represent whole directories. For merged, superseded, and deleted Vibe worktrees with **Keep worktree** off, Vibe automatically removes expected ephemeral byproducts—including ignored build directories (such as `.dart_tool/`, `node_modules/`, `build/`, `dist/`, `.solla-cache/`), `.solla-cache` logs, and build-generated tracked edits—while preserving sensitive local files (`.env`, credentials, keys) and post-merge manual commits. Unmatched directories with unknown ownership stay conservative and only auto-reap when merged and containing recognized caches. Expand any retained row for details. A retained checkout is reconsidered on later passes. Explicitly discarding a verified worktree permanently removes its local files and can lose unmerged commits. Vibe checks each confirmation against the checkout, branch tip, merge status and Git status listing. If any of these change, Vibe skips that worktree and shows refreshed details for a new confirmation.
- **Staged cleanup & archive**: Use the single **Clean up** button in the **Staged** column to inspect and manage both leftover worktrees and finished items from one place. Opening **Clean up** inspects kept worktrees read-only: clean worktrees can be removed safely in one click, while worktrees kept due to uncommitted or unmerged changes explain _why_ they were kept (including sample modified/untracked files) with actions to open the item, copy its path, or explicitly discard finished worktrees after confirmation. From the same dialog (or `vibe_board` `clear_done`), you can clear finished items to reclaim board capacity (500-item limit), remove unreferenced attachments and clean worktrees, and archive idle chats. Cleanup never touches active merges, deployments, queued or in-progress worktrees, deploy-held items, Git commits, or Merge History.
- **Chat & history retention**: The Auto-route chat is archived as soon as routing finishes. If you restore it from the archive, it stays in your list until the next Auto-route request finishes. Settled `Auto-tag` chats from older versions auto-archive after 24 hours, and finished item chats auto-archive after 7 days (after preserving summaries on the item card). Shared Merge Agent chats rotate cleanly every 40 audits so history stays bounded without losing prompt-cache reuse, and finished Vibe chats can also be cleaned up in **Settings → Storage → Delete old chats**.

### Reset a queued item

**Reset…** throws away a queued item's worktree and starts it over from the current target branch. Use it to free the disk space of an item that waits in the queue, or when an earlier attempt went the wrong way. You find it in the item's details, next to **Start now**, in bulk selection for the Queue lane, and when you expand the item's row in **Storage & archive**. It only shows while the item is queued and has a worktree, and only you can use it; agents can't.

A confirmation first says how many uncommitted files and unmerged commits will be deleted for good, names any nested Git repositories or unresolved merge conflicts inside the checkout, says what removing the worktree frees when its last measurement is known (with the full folder size alongside it when files are shared with other copies, or **up to** the folder size when shared blocks are unknown), and warns if you had chosen to keep it. Opening the confirmation uses the last known measurement and never waits for a new scan. After the reset finishes, both the item's activity and the confirmation toast say about how much the drive's free space rose (**About … of disk space came back.**), or leave it out when the reading isn't meaningful because other work was writing to the drive at the same time.

- **Stays**: the title, description, attachments, your notes and answers, tags, priority, schedule, model and Fast mode choices, and the item's place in the queue. Messages you queued with **Steer** go to the next Builder.
- **Goes**: the worktree, its `vibe/*` branch, all uncommitted files (including ignored files such as `.env`, installed packages and build output), any nested Git repositories or unresolved conflicts inside the worktree, and any unmerged commits. Everything is deleted for good with no backup copy, and nothing from the worktree is written to the repository's Git object store. The next start gets a fresh checkout and a full set of review rounds. If **Keep worktree** was on, this worktree is removed anyway.
- **Chats**: the Builder, Reviewer and Advisor chats and their side chats move to the archive, where you can restore them. The item gets a new, empty chat and starts in it.
- **Reviews**: earlier rounds stay in the history but can no longer be accepted.

Any hidden `refs/vibe/reset/…` copies created by earlier versions of Solla Code stay untouched until their item is done or deleted, when cleanup drops them as before.

**When it says no.** Nothing changes, and the dialog gives the reason, when:

- the item has a failed deploy to settle, or a deploy or [durable verification job](#keep-a-verification-job-running-during-updates) still uses it;
- one of its chats is still running or waiting for an answer, or another chat works in the same folder;
- the worktree changes while the reset is running;
- Git can't remove the worktree safely (for example, it is locked, has an active merge or rebase, holds an initialized submodule, or has hidden index flags).

The item can't start or be deleted while it is being reset. Closing the dialog or the app's window doesn't stop a reset. If Solla restarts in the middle, the item either still has its old worktree or is already reset, and maintenance finishes the rest. An old worktree that can't be removed yet, for example because a program has a file open, is listed in **Storage & archive** as **Left by a reset**.

### Optional owner storage policy

Leave `T3CODE_VIBE_STORAGE` unset for the usual emergency reserve and cleanup. To opt in, set this JSON in the Solla server's launch environment outside the repository and restart the server. Replace the example key with the project's ID and use its absolute repository path. Board edits, item text, repository files and agent submissions cannot set these values.

```json
{
  "demo-project": {
    "reserveBytes": 15032385536,
    "sparse": {
      "repository": "D:\\Studio\\Game",
      "thresholdBytes": 10737418240,
      "drop": ["Assets/Source", "Art/Textures"]
    }
  }
}
```

This example reserves 14 GiB after checkout and a 256 MiB buffer. The host emergency minimum still applies if higher. Vibe sizes the tracked Git objects and rounds each file up to a 4 KiB allocation. When the same files take up more room in the repository's checkout on disk, for example because of Git LFS, Vibe uses that size instead. The estimate excludes future builds, so allow extra headroom for those. A missing estimate, submodule or truncated listing blocks creation. Check the reason under **Needs you** and choose **Retry** after correcting it. Running boards recheck disk space automatically.

Omit `sparse` for the budget alone. For sparse retention, first enable Git's `extensions.worktreeConfig` in the repository yourself, following your repository's configuration conventions. Vibe leaves shared Git configuration alone. Ordinary Done cleanup always runs first. A clean merged checkout is removed exactly as without a policy, even if the policy is wrong for that repository. Retention only applies to a checkout that cleanup keeps, for example because of untracked or ignored files. The example makes such checkouts of at least 10 GiB eligible. Supply up to 64 literal, slash-separated tracked file or directory names relative to the repository. Globs and traversal are rejected. Use **Keep worktree** to exempt a checkout. Locked, active, dirty, unmerged, linked and deploy-held checkouts stay untouched.

Vibe leaves local files and referenced evidence in place. It records the dropped paths, commit and operation state in a `vibe-sparse-*.json` journal under the server state directory. Keep these journals when changing policy. Maintenance checks for interrupted work on startup. Before resuming a retained checkout Vibe checks free space, disables sparse checkout and verifies the restored files. If a checkout has changed or a lock prevents recovery, inspect the checkout before retrying. Removing the policy prevents new sparse operations and still allows restoration on reuse. A retained checkout stays sparse on later passes, even after the files that kept it are gone. Reopen or retry the item to restore it, and Done cleanup can then remove it as usual. Before retaining, Vibe refuses a checkout that already has per-worktree Git settings. After a verified restore it removes the sparse settings Git leaves behind.

## Keep a verification job running during updates

> **Windows desktop needs Node.js.** Install Node.js 22.13 or newer system-wide in the standard Program Files location before you enable durable jobs. The supervisor runs on that Node.js instead of the installed app, so it never holds the app open during an update. Without it, launches are refused with an explanation. macOS, Linux and the standalone server need nothing extra.

Durable verification jobs are long commands, such as a test suite or a cold preparation, that keep running while Solla restarts for an update. They are separate from the reviewer's sandboxed `vibe_verification` runner. Durable jobs run in the item's checkout under the host account and never count as review evidence.

Open an item in the web or desktop board, expand **Durable verification jobs**, and choose **Enable**. The setting is off for every project until a person turns it on, and it requires a session with terminal access.

**Starting a job.** While the builder is working, either:

- enter a JSON array such as `["/usr/bin/make","test"]` and select **Start job**, or
- approve a builder's request. The builder can ask for a job with `vibe_board` `{"action":"durable_jobs","durableJobs":{"action":"request","jobId":"ui-suite","argv":["/usr/bin/make","test"]}}`. The request appears in the section with its exact command. **Approve and start** runs exactly that command, and **Dismiss** drops it. An agent can never start a job on its own, and the builder's chat should tell you when a request is waiting.

Give an absolute executable path followed by individual arguments. Review the code it will run, and keep secrets out of arguments and output.

**While it runs.** Each job runs under a small supervisor outside Solla's server: its own session on macOS and Linux, and a named job object on Windows. An update or orderly restart goes ahead at once. Afterwards, reopen the section to see the same job ID, re-attached by its secret marker, process ID and start time. A package update that replaces the runtime binary does not break that match. Up to four jobs per project can run or be paused at once.

**Controls.** **Pause**, **Resume** and **Cancel job…** act on the whole job tree. Cancel asks you to confirm, then ends every descendant. The builder can list, pause, resume and cancel its own jobs with the same `durable_jobs` action. Disabling the setting blocks new jobs and approvals, but existing jobs stay supervised until they finish or you cancel them. While a job is active, Solla keeps the item's checkout and will not delete the item.

**Results.** **Lost** means Solla could not verify the supervisor after a restart or crash, for example because the computer rebooted. Check the work before you start another job. A failed process scan is retried and never marks a job lost. **Passed** requires the supervisor itself to record exit code zero together with the output. The exit is recorded even if cleaning up leftover descendants fails, and the output then says so.

**Storage.** Solla keeps the last 64 KiB of combined output for the newest 32 jobs per project, and the records of the newest 200 finished jobs per project, in its own state directory outside every checkout. Job IDs cannot be reused while their record is kept. Item details show up to 12 jobs and the last 2 KiB of each retained capture. Files the command writes itself follow that tool's settings.

## When the computer is low on memory

Vibe starts no new queued work while its computer is short of memory, because one more build or test run could make the whole computer swap and every chat on it stall. Only the cards next in line for a free agent slot say so: tickets with [priority resource allocation](#priority-resource-allocation) first, then items cut short by a restart and then retried, then higher priority, then queue order. The other cards are waiting their turn.

Work starts automatically once enough memory is free, and one item can always run. Running work is never stopped to free memory, with one exception: a [**Merge blocker** or **Deploy blocker**](#blockers-go-first) takes the place of a running ticket, so it does not wait and no more tickets run than before. The paused ticket resumes once enough memory is free. If no running ticket can be paused, the blocker waits and the banner says so. A card in **Needs you** does not count as running. An item you start by hand starts anyway.

**On Windows**, Vibe also watches how much memory Windows can still promise to programs. That is physical memory plus the page file, minus what programs have already asked for. Windows refuses memory once it is used up, and then programs crash, even while Task Manager still shows free physical memory. New work waits when less than an eighth of the total is left, or less than 10 GB on computers with 80 GB or more in total. It starts again at one and a half times that amount.

| Physical memory plus page file | New work waits below | Starts again at |
| ------------------------------ | -------------------- | --------------- |
| 10 GB                          | 1.25 GB              | 1.9 GB          |
| 18 GB                          | 2.25 GB              | 3.4 GB          |
| 80 GB or more                  | 10 GB                | 15 GB           |

New reviews wait for this too, also for an item you started by hand. A card in **In progress** whose work is handed in says so until its review can start. A blocker's review takes the place of a running ticket here too. A shortage of physical memory alone does not hold reviews.

A page file that Windows can still enlarge counts at its present size. The desktop app takes this reading every 10 seconds, so a server you run on Windows without the desktop app only watches free physical memory.

**If the server runs out of memory anyway**, the Windows desktop app restarts it. A notice in that app, and in browsers connected to that computer, then says that Solla Code's server ran out of memory, when it stopped, and how much Windows could still give at the last reading. Chats with background tasks from before are told the reason once, above the list of [what became of each task](./provider-background-tasks.md#after-solla-code-restarts), and each task closed by the restart gives it too. A Vibe item's chat gets no list, so only its closed tasks give the reason. The desktop app's server log has it as well. If the server stops for another reason, the log keeps the exit code and does not guess.

A running job can still use up the memory by itself. If a board has a **Memory** resource, builders are told to reserve it before they start programs that use several gigabytes.

The board itself stays readable on a struggling computer. If a fresh copy takes a moment, Vibe first shows the last one it had and replaces it when the new one is ready. The number of kept worktrees is counted in the background, so it can appear or change slightly later than the rest of the board.

## Priority resource allocation

Turn on **Priority resource allocation** for a ticket that should never wait behind ordinary work. It goes ahead of ordinary tickets for agent slots, device resources and merges, from its first start until it is done. Only the item that [holds a board](#blockers-go-first) goes before it. Restarts, requeues, waits and review rounds do not change that.

**Turn it on** in **New Vibe request → Manual**, in a ticket's details, or for several tickets at once with **Allocation** in the bulk bar of **Queue** and **Needs you**. Through `vibe_board`, pass `priorityResourceAllocation: true` to `create_item` or `update_item`. A change applies at once. The card shows a **Goes first** chip, and so do the ticket's rows in the **Device pool** lists. Vibe Builder chats cannot turn it on for the follow-up tickets they file.

A due [priority schedule](#scheduled-and-recurring-tickets) grants it by itself. The card then keeps its **Priority** chip, and the ticket's details say **By schedule**.

**Who goes first**

- A [**Merge blocker** or **Deploy blocker**](#blockers-go-first) is ahead of everyone, with allocation or without. It can pause a ticket with allocation, whatever that ticket's priority.
- A ticket with allocation goes ahead of every other ticket without it, whatever their priorities. Several of them go by their own priority: Blocker, High, Medium, Low, and last the ones without a priority.
- **Agent slots**: it takes the next free slot. If the board or the computer is full, Vibe pauses one running ticket to make room. Tickets without allocation are paused first, then ones with allocation and a lower priority, never one of equal or higher priority. Among those, the lowest priority goes first, **In progress** before **In review**, then the most recently started.
- **Device resources**: it goes to the front of the line. If a resource is in use, Vibe pauses the fewest lower-ranked tickets that free enough of it, and hands it over once their programs have stopped. If pausing them would still not free enough, it pauses nothing and the ticket waits first in line.
- **Merges**: it goes ahead of other waiting merges. A merge that already has the Merge Agent finishes first.

**A paused ticket loses nothing.** It keeps its chat, worktree and review history, returns to the front of the queue and resumes automatically when a slot and its device resources are free—even on a board with **Manual dequeue** on (which still leaves all untouched queued tickets waiting for **Start**). That automatic resume survives restarts and is cleared if you move, stop, or reset the ticket or pause the board. Both tickets get a note that says why.

**What it never does**

- Pause a ticket that is merging, holds the board, is part of a merge batch or works directly in the project folder, or take a resource from a deploy.
- Pause anything while the ticket could not start anyway: the board is paused, held or out of usage, or the computer is short of memory.
- Auto-start an untouched queued ticket on a board with **Manual dequeue** on—you still press **Start** first. Once started (or waiting on a device resource or merge), it can preempt lower-ranked tickets on running worktree boards, including across **Manual** and **Auto** boards, and any displaced ticket on a **Manual** board resumes automatically once capacity is free.
- Pause a ticket in a project without Git (folder mode). A waiting ticket on a folder board with a free slot can still take a shared device resource from a lower-ranked ticket on another worktree board.
- Change reviews, grades or manual merge approval.

**To let other work go ahead again**, turn the switch off. Moving the ticket back to **Queue** is not enough, because it starts again as soon as it can. A priority schedule has its own **Priority** switch.

## Host resource leases

When several Vibe items need an exclusive or bounded heavy resource on the same computer—such as `CPU`, `GPU`, `Memory`, or a single game-engine editor slot that cannot run two instances at once—configure named **Host resources** so waiting Builders and Reviewers do not tie up board concurrency slots doing nothing.

Host resources are **opt-in per device**. Boards that do not configure any host resources behave identically to before, with no extra UI strip, worker/reviewer prompt text, or lease overhead.

**Configuring resources.** Open **Models and board settings** on the board and add each resource under **Host resources** with a name (for example `CPU`, `GPU`, `Memory`, or `game-engine`), a scheduling mode (`percentage` capped at 90% device-wide, or `count` from `1` up to `32` simultaneous slots). Leases are enforced **device-wide** across every board on that computer. You can also update `hostResources` via `vibe_board` (`action: "update_board"`).

**Builder and Reviewer MCP tool (`vibe_resource_lease`).** Once host resources are configured, both active **Builders** and active open **Reviewers** can call `vibe_resource_lease` with four actions: `request`, `release`, `status`, and `revise`. It provides no shell access, rejects closed, stale, or unrelated chats, and rejects any resource name outside the configured device pool (prompt instructions remain omitted when no resources are configured). If you turned a resource off, Builders and Reviewers can still release it, and a request for it is granted right away because it has no limit.

- **Pre-reservation on start**: Tickets with saved `requiredResources` reserve those resources when the Builder starts and again when a non-fast **Reviewer** starts (parking in `waiting-resource` without tying up a concurrency slot if busy). Static **Fast mode** reviews skip pre-reservation while still allowing the Reviewer to call `request` on demand if needed.
- **Immediate grant**: When capacity is available and nobody higher in line is waiting, `request` grants the lease immediately and binds it to the calling Builder or Reviewer thread's tracked process session.
- **Waiting state (`Waiting on <resource> (position N)`)**: When the resource is busy, `request` places the item in the device-wide priority queue and transitions it to **Waiting on `<resource>` (position N)**—staying in **In progress** for Builders and in **In review** (with its **Review chat** link accessible) for Reviewers. While waiting, the item **does not count against the board's concurrency limit**, so unrelated queued items can start immediately in the freed slot. The Builder or Reviewer ends its turn with `AGENT_STOP` and waits quietly without triggering `no-submit` or `review-not-submitted`.
- **Who is next**: A [**Merge blocker** or **Deploy blocker**](#blockers-go-first) is first, ahead of waiting deploys and every other ticket. Tickets with [priority resource allocation](#priority-resource-allocation) are ahead of the rest, whatever their priority. Both can take a resource from lower-ranked tickets, for Builder and Reviewer waits alike. After that, higher priority goes first, then the earlier request.
- **Automatic pickup and resume on grant**: When the lease is granted, the item takes the **next free concurrency slot ahead of queued items** and Vibe automatically resumes the waiting Builder chat (in **In progress**) or Reviewer chat (in **In review**) once its prior turn has wound down, confirming that it now holds the lease. If a waiting Reviewer releases its wait or saved reservations are turned off, Vibe returns cleanly to resuming the review rather than sending it back to the Builder.

**Board visibility & revocation.** Whenever device resources are configured, a compact **Device pool** strip appears above the columns showing each resource's usage, active holders (labeling Reviewer leases alongside Builder leases), and waiting queue (`#1`, `#2`, …). Select **Revoke** or **Cancel** on any holder or waiter (or call `vibe_board` `action: "revoke_resource_lease"`) to interrupt the Builder or Reviewer chat cleanly, wait for any unsettled tracked processes to exit, release the lease, and promote the next waiter in line.

**Turning a resource on or off.** You can change resources at any time without stopping work that is already running.

- **Off**: the resource no longer limits anything. Running chats continue in the same turn, and items or deploys that were waiting for it carry on when a slot is free. If an item needs several resources, the ones still on are reserved as usual. Solla hides the resource from the board but keeps track of who is using it.
- **On again**: work that is still using the resource counts toward its limit straight away on every board, even if that puts it over budget. Items that have not resumed yet go back to waiting in their original order, and new work starts only when it fits.
- Items you stopped, paused boards and pending approvals stay as they are.

**Automatic release & restart survival.** A lease is released automatically—with no idle-gap timer—whenever:

- the Builder or Reviewer calls `vibe_resource_lease` with `action: "release"`,
- the Builder hands work in via `vibe_submit_work` or the Reviewer submits grades via `vibe_submit_review`,
- the review is cancelled, invalidated, or abandoned,
- the holder's tracked job exits or an on-demand turn ends with no live tracked job,
- the item leaves active work/review (`working`, `reviewing`, or `waiting-resource`), or
- the owner revokes it.

Leases survive Solla restarts through the process registry (`vibe_process_sessions`). After a restart, Solla inspects each held lease's tracked process session: a live Builder or Reviewer holder keeps its lease until its job exits or it releases the lease, while a dead or orphaned holder's lease is released immediately and granted to the next waiter in line.

## Waiting on another item to merge

When an active Builder discovers that its work depends on another in-flight or queued item on the **same board** landing first—for example prerequisite refactors, shared schema/API changes, or overlapping edits—it can declare a merge-wait dependency instead of asking you to coordinate or holding a concurrency slot idle.

**Worker MCP tool (`vibe_merge_wait`).** Builders have a narrow `vibe_merge_wait` MCP tool with three actions (`wait`, `status`, and `clear`):

- **Declare a wait (`action: "wait"`)**: Pass the sibling item's `itemId` (from `vibe_board` `action: "get_board"`, with `query` to search titles) and an optional short `reason`. Solla validates that the target exists on the same board, is not the caller itself, is not already cancelled, and does not create a direct or transitive dependency cycle (`A -> B -> ... -> A`).
  - If the target item has **already merged** (is already Done), Solla does not park the caller; it returns `status: "already_merged"` with the merged commit and branch so the Builder can merge the target branch into its worktree and continue immediately.
  - Otherwise, the waiting item transitions to `waiting-merge`, **releases its board concurrency slot** (and any held host resource leases) so other items—including the dependency itself—can start and merge, and the Builder ends its turn cleanly with `AGENT_STOP`.
- **Inspect or clear (`action: "status"` / `action: "clear"`)**: A Builder can check its current wait status or clear its own wait if it no longer needs to wait.

**Automatic resume & restart survival.** Merge-wait relationships are persisted in SQLite (`vibe_merge_waits`) and survive Solla restarts.

- **On dependency merge**: As soon as the waited-on item lands on the target branch, Solla marks the waiting item ready to resume and schedules it **ahead of normal queued items** on the next free concurrency slot. The Builder automatically receives a resume prompt with the merged item's title, target branch, and commit SHA so it can merge the target branch into its worktree and continue.
- **On deletion or cancellation**: If the waited-on item is deleted or cancelled without merging, Solla does not leave the waiting item stranded silently—it clears the wait, records a note on the card, and wakes the waiting item on the next free slot with context explaining that the dependency was deleted or cancelled so work can recover.

**Board visibility.** Waiting cards stay visible in **In progress** with a **Waiting on `<target item>` to merge** badge, and the item detail panel displays the dependency and reason. As long as the other item can start and land by itself, there is nothing for you to do.

**When the wait needs you.** Sometimes the other item will not move on its own. The card then says which item needs you and why, such as **Waiting on Add shared schema · Needs Start**, and the detail panel spells it out: "Waiting on Add shared schema, which is queued and needs Start." This happens when that item:

- is an ordinary queued item on a board with **Manual dequeue**, or a **Merge blocker** or **Deploy blocker** you explicitly stopped and returned to **Queue** (an unstopped runnable one starts by itself)
- has a paused schedule
- stopped under **Needs you**, or is waiting for you to approve its merge
- is a board blocker whose hold was vetoed or needs your decision
- is paused on a usage limit
- cannot start because the board is paused

Vibe follows the whole chain. If the other item is ready to merge but is itself held behind a stopped priority item (or one whose hold needs a decision), the card names that priority item, because it is the one that needs you. An item held up while merging says the same.

- **Start `<item>`** starts the named item in the usual way. Vibe never starts ordinary queued items for you on a board with **Manual dequeue**. When it can't simply be started, for example because all slots are busy, the button is **Open `<item>`** and takes you to its details, where you can choose what to pause for it. The waiting item then resumes by itself once the other one lands.
- **Resume without it** ends the wait: the item goes ahead of queued work without the other item's changes. Agents managing the board can do the same with `vibe_board` (`action: "clear_merge_wait"`).
- Dragging a waiting card back to **Queue** parks it there instead.

## Waiting for a chat or a time

Sometimes an item is finished except for something that no person has to do: test results another chat is about to deliver, or an export that runs overnight. It can wait for that the same way it waits for another item. It does not move to **Needs you**, sends no notification, and uses no agent slot or device while it waits. **Needs you** stays for things you have to do.

**What an item can wait for:**

- **A chat**, on this computer or a connected one. The wait ends when that chat writes to the item's Builder chat.
- **A time**, up to 30 days ahead.
- **Another item** on the same board, as [described above](#waiting-on-another-item-to-merge).

**Who sets it.** The Builder sets it for its own item with `vibe_merge_wait`, giving `chatThreadId` or `until` and one plain sentence as `reason`. It can name the checks that need what is missing. You can also ask a chat that manages the board to set, change or end a wait, also on an item that is still queued. It uses `vibe_board` with `set_wait` (`waitForThreadId`, `waitUntil` or `waitForItemId`, plus `waitSentence`) and `clear_merge_wait`.

**What you see.** The card says what the item waits for and why, since when, and who set it, for example "Waiting for Test results chat: ten scans are still running". The details add the checks that need it and when Vibe stops waiting. An item in **Queue** keeps its place and shows the same lines. Vibe passes over it, so the items behind it start as usual.

**When the wait ends**, the item goes on by itself on the next free agent slot. The Builder gets the chat's message once, together with the reason it was waiting. This also works after Solla restarts.

**Other messages.** A message from any other chat does not end the wait. Vibe keeps it and gives it to the Builder when the item goes on. What you type in the Builder chat yourself reaches the Builder right away. So does what the orchestrator posts there for you, unless the item waits for the orchestrator: then its message ends the wait like any other chat's.

**Ending it yourself:**

- **End the wait** (**Resume without it** for a wait on another item) lets the item go on now. No check is skipped.
- **Continue anyway…** in the item's details goes on without the checks that need what is missing. It first lists the checks it will skip. They are recorded as skipped by you, and the Reviewer sees that. Only you can choose this, never an agent. If the wait or its checks changed in the meantime, nothing is skipped until you have seen the new ones.

**When a wait needs you.** No wait for a chat lasts unnoticed. The item moves to **Needs you**, says what it was waiting for and what you can do, when:

- the chat has not written by the latest time, which is 24 hours unless the wait names another one (30 days at most)
- the chat it waits for is deleted or archived. For a chat on a connected computer, Vibe only notices this at the latest time.

Items cannot wait for each other in a circle; Vibe refuses such a wait.

**When a Builder stops at a blocked check.** If it has not set a wait, Vibe asks it once whether a person has to do something or something else will bring what is missing. The item moves to **Needs you** only if a person is needed, or if the Builder stops again without setting a wait.

## Holding a merge on purpose

Sometimes an item is fine but should not land yet: another item has to go in first, or the change belongs to a launch next week. Hold its merge instead of cancelling it. The build and the review carry on as usual. Once only the merge is left, the item sits quietly in **Staged**, uses no agent slot, and is not listed under **Needs you**.

**Set a hold.** Choose **Merge after…** in the card's menu (the **…** button, right-clicking the card's drag handle on a computer, or tapping the drag handle on a phone) or under the actions in the item's details. Then pick one of:

- **After other tickets land**: one or more items on the same board. The merge waits for all of them. An item that already landed counts as met.
- **At a date and time**: not before a moment you pick in your own time zone. If that moment passes while Solla Code is closed or the computer is asleep, it still counts.
- **When someone releases it**: held until you, or a chat that manages the board, lifts it.

A short reason is optional and is shown on the card, for example **Merges after Add shared schema: needs the new field**, **Merges Mon 28 Dec, 09:00** or **Merge held until released**.

You can set a hold on any item that has not landed yet, including one that is queued, building, in review or already merging, and one whose merge was cancelled. Holding an item that is merging stops its merge check and puts it back in **Staged**; a merge already landing still finishes.

**Change or lift it.** The same menu then offers **Change merge hold…** and **Lift merge hold**, and the item's details have **Change** and **Lift hold**.

**Merge anyway.** When only the merge is left and you don't want to wait any longer, choose **Merge anyway** in the card's menu, in the item's details, or next to the item under **Held on purpose** in the merge window. A short confirmation shows what the item waits for and why, for example "Add new field waits for Add shared schema: needs the new field." Confirming ends the hold and starts the normal merge in one step.

- **Merge anyway** counts as your approval, also with **Manual merge**. **Lift hold** only ends the hold: an item you have not approved then waits in **Staged** for you.
- It skips the wait, never the checks. The review has already passed, the merge check still runs, and a failed check or a conflict is handled as for any other item.
- If the board is paused, or a priority item holds it, that comes first. The confirmation says so, and the merge follows by itself.
- If the hold was changed while the confirmation was open, nothing is merged until you have seen the new one.
- It is not offered while the item is still queued, being built or in review. Use **Lift hold** there.
- It is not offered for an item that is [contained in another one](#closing-an-item-with-the-item-that-contains-it) either. Undo that mark first.
- The item's history says that you merged it without waiting, and what it was waiting for.

**When the hold ends**, the item goes through its normal merge check and merges by itself. Its passed review stays valid, and the Builder is only woken for a conflict or a failed check. If the board is paused, the merge follows when the board runs again. If a priority item holds the board, the card names that item, as it does for an item that is merging.

A hold is not an approval. On a board with **Manual merge**, an item you have not approved goes back to waiting in **Staged** for you. To skip that step, tick **Merge by itself when the hold ends**, which approves the merge in advance. Boards with **Auto-merge** and items you already approved need nothing extra.

**Merging the rest.** Held items are left out when you merge everything that is staged. The merge window lists them under **Held on purpose** with what each one waits for, and the reply after merging names them too.

**When a hold needs you:**

- If an item it waits for is deleted or given up, the held item moves to **Needs you** and names that item. One that is still being built or reviewed carries on first, with a note on its card, and asks once only the merge is left. Choose **Retry merge** to merge without it, or change the hold.
- If the hold has ended but the merge keeps failing to start, the item moves to **Needs you** after 30 minutes with the reason. Choose **Retry merge** to try again.
- If the other item will not move by itself, the card says so in the same words as [a Builder's wait](#waiting-on-another-item-to-merge), such as **Needs Start**.

**What cannot be held.** Vibe refuses a circle, where items would end up waiting for each other, and counts the waits Builders set themselves. It also refuses a deploy recovery that is holding the board, because everything else waits for that one, and items that work directly in the project folder, because they have no separate merge.

**From a chat.** A chat that may manage the board can call `vibe_board` with `set_merge_after` and `lift_merge_after`. Give one condition: `mergeAfterItemIds`, `mergeNotBefore` (a time with its UTC offset, such as `2026-12-28T09:00:00-05:00`) or `mergeUntilReleased`. `mergeHoldReason` and `mergeWhenHoldEnds` are optional. The item's details say which chat set the hold. When you ask for it, the chat can also use `merge_anyway` with `expectedHoldSetAt`, the `mergeAfter.setAt` of the hold it told you about; the item's history then names that chat. Builder, Reviewer, Advisor, Merge and Deploy chats cannot hold another item's merge or merge a held one; a Builder keeps `vibe_merge_wait` for its own work.

## Closing an item with the item that contains it

Sometimes one item's branch already has all the work of another, for example because its Builder merged that branch in to build on it. The other item then has nothing left to land by itself. Mark it as contained, and it closes when the item that contains it lands.

**Set the mark.** Choose **Contained in…** in the card's menu (the **…** button, right-clicking the card's drag handle on a computer, or tapping the drag handle on a phone) or under the actions in the item's details, and pick the item that contains it. You can mark an item that is in **Queue**, in **Staged**, or stopped under **Needs you**. If an agent is working on it, move it back to **Queue** first.

**While it waits**, the item stays in **Queue** or **Staged** with a line such as **Contained in Add shared schema**. It uses no agent slot, is not listed under **Needs you**, and nothing starts, resets or merges it. If the other item will not move by itself, the card says so in the same words as [a Builder's wait](#waiting-on-another-item-to-merge).

**When the other item lands**, Vibe asks Git whether every commit of this item is on the target branch. If so, the item becomes **Done**, with a note that names the other item and the commit it landed at. No Builder, review, merge or deploy starts for it. Its worktree is cleaned up like that of any Done item, which may keep a branch whose commits arrived under other ids.

Git decides, not the mark. A commit that arrived under another id, after a squash or a cherry-pick, counts only if Git finds the same change on the target branch. When in doubt, it counts as missing. Work that landed and was reverted later still counts as landed.

**When it is not closed.** Nothing is closed or deleted, and the item moves to **Needs you** with the reason, if:

- part of its work did not come along;
- its worktree has work that is not committed;
- it has no commits of its own to look for;
- the other item landed on another branch, or finished without merging anything;
- the other item was deleted or given up.

From there, **Retry merge** merges an item that was in **Staged** as usual, so the rest of its work lands too. An item from the queue shows **Retry now** instead, which puts it back in the queue. You can also mark it as contained in another item, or delete it if you no longer need it.

If Git cannot answer, for example because the repository is out of reach, the item keeps waiting and Vibe checks again by itself, after a minute at first and then with pauses of up to 30 minutes. The card says **Git could not check it yet**.

**Change or undo it.** The same menu then offers **Change “Contained in”…** and **Undo “Contained in”**, and the item's details have **Change** and **Undo**. After undoing, an item in **Queue** waits its turn there, even if it was under **Needs you** before you marked it, and an item in **Staged** goes on as usual. **Merge anyway** is not offered while the mark is on, so undo it first if the item should merge by itself after all.

**What cannot be marked.** Vibe refuses a circle, where items would end up waiting for each other, and counts merge holds and Builders' own waits. It also refuses an item whose merge is held (lift the hold first), is under way, or belongs to a deploy recovery, an item in a [merge group](#merging-tickets-together) (undo the group first), an item with a schedule, items that work directly in the project folder, and two items that merge into different branches.

**From a chat.** A chat that may manage the board can call `vibe_board` with `set_contained_in` and `containedInItemId`, and undo it with `clear_contained_in`. There, the other item may also be one that has already landed, and Vibe then checks right away. Builder, Reviewer, Advisor, Merge and Deploy chats cannot set, change or undo the mark.

## Merging tickets together

Some changes only make sense side by side: a page and the new field it shows, or an API and the app that calls it. Mark them as **Merge together** and Vibe checks them as one combined result and lands all of them in one step, or none of them.

**Set a group.** Choose **Merge together…** in the card's menu (the **…** button, right-clicking the card's drag handle on a computer, or tapping the drag handle on a phone) or under the actions in the item's details. Tick the other items and, if you like, add a short reason. A group has two to eight items on the same board, with the same repository and target branch. Items can join at any point before they land, also while queued, building or in review.

**While they wait.** Each item is still built and reviewed on its own. One that passes first sits quietly in **Staged**, uses no agent slot, and is not listed under **Needs you**. Its card says who it waits for, for example **Merges together with Add shared schema**, and its details show which of the others are ready. If one of the others will not move by itself, the card says so, such as **Needs you** or **Needs Start**.

**When all have passed**, Vibe builds one combined result from the target branch and every item in the group, runs one merge check on it, and moves the target branch once. The items share one merge and one version. If the app closes in the middle, Vibe looks at the target branch when it starts again: either all of them are recorded as landed, or none is and it tries again.

A group is not an approval. With **Auto-merge** the group merges by itself. With **Manual merge** it waits in **Staged** until you choose **Merge together**.

**When the check fails,** nothing lands and the target branch stays as it was:

- If the merge check or a conflict points to one item, that item goes back to its Builder with the details. The others keep their passed reviews and wait for it.
- If two items conflict with each other, the one merged later is adjusted to fit the earlier one.
- If it is not clear which item is at fault, one card of the group moves to **Needs you** and says what failed. Choose **Retry merge** to check again, use **Send back** in the details of the item that needs work, or undo the group.
- If every item has passed but the merge keeps failing to start, one card moves to **Needs you** after 30 minutes with the reason.

**Merging one alone** is refused. The message names the others, so you can merge the whole group or undo it first. The merge window always selects a group as a whole, and lists groups that are not complete under **Waiting for their group**.

**Change or undo it.** The same menu then offers **Change merge group…** and **Undo merge group**, and the item's details have **Change** and **Undo group**. Undoing makes each one an ordinary item again: a passed one merges under the board's normal approval. If one item's branch already contains another's work, it waits for that one to land first, and its card says so. The same goes for an item you take out of a group. If two items contain each other's work, neither can go first, so one of them asks you. A landing that has already started cannot be changed.

**Holds and deleted items.** A [merge hold](#holding-a-merge-on-purpose) on one item holds the whole group. **Merge anyway** is not offered for an item in a group, because it would land without the others: lift the hold, or undo the group first. If an item in the group is deleted or given up, the others move to **Needs you** and name it; one still being built or reviewed carries on first and asks once it has passed. **Retry merge** goes on without the missing item. If an item's branch already took in the missing item's work, its card says that **Retry merge** lands that work too, so you can have the Builder take it out first.

**What cannot be grouped.** Vibe refuses items on different boards, repositories or target branches, items that already belong to another group, repairs of a failed deploy, items on a repeating schedule, items that work directly in the project folder, items marked as [contained in another item](#closing-an-item-with-the-item-that-contains-it) (undo that mark first), and a group whose items would wait for each other.

**From a chat.** A chat that may manage the board can call `vibe_board` with `set_merge_group` (`itemId`, `mergeWithItemIds` and an optional `mergeGroupReason`) and `clear_merge_group`. The item's details say which chat set the group. Builder, Reviewer, Advisor, Merge and Deploy chats cannot create, change or undo one.

## Scheduled and recurring tickets

You can defer a Vibe ticket to start at a future date and time or configure a recurring maintenance/audit schedule—without risking duplicate tickets flooding the queue.

- **One-time & recurring cadences**: When creating a ticket in **New Vibe request → Manual** (or editing any ticket under **Schedule** in item details, or via `vibe_board` `create_item` / `update_item`), choose **One-time**, **Interval** (every N minutes with quick presets like 15m/30m/1h/6h/12h/24h and an optional first run time), **Daily**, **Weekly** (selected weekdays at a local time), or a 5-field **Cron** expression with an explicit IANA timezone.
  The overview shows the ready queue count and a separate scheduled chip for future and paused items. Both remain in the board’s Queue column.

- **Future gating & manual controls**: Tickets scheduled in the future (or with a paused schedule) are visually distinguished in **Queue** with a dashed tint and next-run/recurrence badge, and are held out of automatic dequeue while unscheduled queued items behind them continue normally. You can **Start now** to run a scheduled ticket ahead of schedule, **Pause** / **Resume** its schedule, reschedule it, or **Clear** the schedule at any time.
- **Anti-flood non-duplication**: Scheduled and recurring tickets always stay a single item in place rather than spawning stacked copies. When a recurring ticket finishes a run, it stays visible in **Staged** (and is protected from bulk **Clear finished** / `clear_done` while active) until its next trigger arrives, when the server re-arms the same ticket in place. If a scheduled trigger fires while the ticket is already queued, in progress, in review, waiting, or in **Needs you**, Solla coalesces/skips the overlapping trigger and advances `nextRunAt` to the next future occurrence.
- **Priority schedules**: Turn on **Priority** under the schedule, or pass `priority: true` in the schedule through `vibe_board`, for work that should not wait its turn. Once a run is due, the ticket has [priority resource allocation](#priority-resource-allocation) until it is done. It is off by default, and separate from the ticket's own Low to Blocker priority. The card and the item details show a **Priority** chip next to the schedule.
  - Until a run is due, or while its schedule is paused, the ticket waits like any other scheduled ticket and goes ahead of nothing.
  - A recurring ticket stays a priority schedule for every run until you turn it off. Turning **Priority** on or off does not change the next run time. Vibe Builder chats cannot set it on the follow-up tickets they file.
- **Restart & downtime catch-up without bursts**: Schedule configuration and `nextRunAt` are persisted in SQLite and survive server restarts, respecting board **Paused** and **Manual dequeue** states. After server downtime, machine sleep, or resuming a paused board, missed triggers coalesce to at most one due run and advance cleanly to the next future slot without burst-firing a backlog.

## Per-ticket role model overrides

Every Vibe ticket card and its item detail panel includes a single compact **role model chip** showing the ticket's effective model (or active per-ticket overrides, including the account label when routed to a different provider account).

- **Configure per role**: Select the chip to open an inline popover on desktop (or a bottom sheet on mobile) and override the provider/account, model, or reasoning effort independently for **Builder**, **Reviewer**, **Advisor**, and **Merge Agent**. Stage one or more changes and select **Apply** (or **Revert** to discard unsaved edits) to commit them atomically.
- **Inheritance & reset**: Unset roles inherit the board's role default (and then the project default, or the ticket's effective Builder when Reviewer matches Builder). A Merge Agent without its own model follows the board's Merge Agent, then the board's Reviewer, then the board's Builder. Advisor can be enabled for a single ticket even when the board's Advisor is off. Use **Reset** on any role or **Reset all** and select **Apply** to return to inheriting board defaults.
- **Active, paused, and retried tickets**: Applying a change to the currently running role switches its active chat immediately (interrupting and continuing on the updated model or effort), while changes to other roles take effect on their next round. Applying a new model for the paused role on a `Needs you` ticket (for example [after a usage limit](#when-a-ticket-runs-out-of-usage)) resumes it automatically when the board is running, and manual retries keep saved per-ticket overrides intact.
- **Automation (`vibe_board`)**: `create_item` and `update_item` also accept `builderModel`, `reviewerModel`, and `advisorModel` (`{ instanceId, model, effort? }` or `null` to reset to the board default).

## Fast (expedited) mode

Fast mode trades empirical verification for speed on quick or low-risk work. It comes in three independent settings, all off by default.

- **Build & review mode (board default and per ticket)**: Set the board default under the board settings panel (**Standard** / **Fast**). Each ticket picks **Board default**, **Fast** or **Standard** when you create it (**New Vibe request → Manual**) or later under **Build & review mode** in its details; the board default option names what the board currently uses. Tickets that run fast show a compact **Fast** chip on their card, worded differently for an inherited and an explicit choice.
  - A fast Builder delivers a direct one-shot change. It does not run unit tests, test suites, browsers, simulators or visual checks; a quick typecheck or lint on touched files is still fine.
  - A fast Reviewer reviews the diff statically. It still grades every discipline (correctness, security, architecture, performance, accessibility, UX and code quality) against the target grade, gives concrete feedback on what it thinks is best, and submits one inspection check per acceptance criterion with the file and line it relied on. Required `vibe-verification.json` runner commands and `[execution]` markers do not block a fast round. `[owner]` criteria still wait for you, and below-target grades, blocking findings, stale evidence and missing criteria still fail the round.
  - Each review round keeps the mode it started with, so its instructions and its gate always agree. Changing a ticket's mode mid-review applies from the next round and to the Builder's next prompt; the ticket notes record each change.
- **Fast merge audit (board)**: In **Merge**, under **Merge Agent**, **Fast merge audit** has the Merge Agent read the candidate merge statically instead of running targeted tests. Conflicts, regressions and unresolved review findings still block the merge.
- **Fast deploy (per deploy directory)**: In the deploy settings, **Fast deploy** has the Deploy Agent run only the build, package, install and publish steps, skipping optional test suites, smoke tests, visual checks and extended post-deploy verification even where the workflow lists them. It still deploys the exact pinned commit and reports the real outcome of every step it ran. The setting is captured when a deploy is approved, like the other deploy settings, and the auto-deploy delay and pre-install wait are unchanged.
- **Automation (`vibe_board`)**: `update_board` accepts `fastMode`, `fastRelease` and `fastDeploy` (`true`/`false`; `null` leaves a setting unchanged). `create_item` and `update_item` accept `fastMode` (`true`/`false`, or `null` to inherit the board). `get_board` reports the board's settings and `get_item_detail` an item's own choice. Vibe Builder chats cannot set `fastMode` on the follow-up items they file, and Reviewer, Advisor, Merge and Deploy chats cannot change any of them.

## Skip review

Turn on **Skip review** for a ticket when you want the Builder's hand-in to bypass the Reviewer stage and move straight to **Staged** without waiting for review grades. It is off by default and independent of [Fast mode](#fast-expedited-mode): a ticket can run a full standard Builder pass (including hand-in typechecking) and skip review, or combine **Fast** with **Skip review**.

- **Turn it on** in **New Vibe request → Manual**, in a ticket's details (editable whenever the ticket is not merging or done), or for several tickets at once with **Skip review** in the bulk bar of **Queue** and **Needs you**. Open cards show a compact **Skip review** badge, and every toggle records an activity note on the ticket.
- **Straight to Staged, never silently auto-merged**:
  - On worktree boards, when the Builder hands in, Solla still runs hand-in hygiene (waiting on any open Builder question card, refusing untracked archives outside `.solla-cache/` or unrequested repo-docs screenshots, committing clean worktree leftovers, and running normal `fastMode`-governed hand-in typechecks), releases host resource leases and the worker slot, settles Builder/Advisor chats, and transitions directly to **Staged** (`ready-to-release`). Even when **Auto-merge** (`releaseApproval: "auto"`) is on, an unreviewed **Skip review** ticket stays staged until you explicitly approve and merge it (**Merge** dialog, `ship_release`, or **Merge anyway** on a held item).
  - On folder-mode (non-worktree) boards, hand-in moves the ticket straight to **Staged** (`done`) and settles its chats cleanly.
  - **Mid-review & Review next**: Turning **Skip review** on while a ticket is already **In review** lets the active review round finish (or be accepted manually) and applies to any subsequent hand-in. If a **Skip review** ticket is queued with **Review next** after a cancelled review and its brief and checkout have not changed since hand-in, starting it skips opening a new Reviewer round and moves straight to **Staged**.
- **Merge & rework**: Staged **Skip review** items clearly show that review was skipped (no Reviewer grades) in item details and the **Merge** dialog. Explicitly approving and merging one skips the missing-review merge blocker while still enforcing checkout integrity, untracked-archive, and unrequested-docs-screenshot checks at merge admission. When **Merge Agent** (`autoReleaseReview`) is enabled, unreviewed **Skip review** tickets always run the Merge Agent merge audit rather than taking the zero-drift fast-forward shortcut (or merge directly when `autoReleaseReview` is off). Sending a staged item back (**Send back** / `reject_release`) or receiving a Merge Agent change request returns it to the Builder cleanly; turn **Skip review** off if you want a Reviewer round on the rework.
- **Automation (`vibe_board`)**: `create_item` and `update_item` accept `skipReview: true | false`, and `get_board` and `get_item_detail` report it. Only the owner (UI or non-worker chats) can enable `skipReview`; Vibe Builder chats cannot set `skipReview: true` on follow-up tickets they file.
