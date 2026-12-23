# Composer

## Apply staged chat settings

Provider, model, effort, runtime mode (access level), and interaction mode picks stay staged
until you press **Apply changes**, send a message, or resume the conversation. Applying sends a
turn asking the agent to adopt the selected settings. The button stays labeled while an agent is
running; narrow composers show its icon. Choosing the original settings removes the pending change.
Hold **Apply changes** on a touch screen, or right-click it with a mouse, and choose
**Reset to defaults** to restore every staged setting to the chat's
currently saved configuration. Reverting does not send a message or alter the prompt and
attachments already in the composer.
A quick tap still applies changes. Releasing a hold does not apply them, and moving your finger
or starting a scroll cancels the hold.

With [Shared Backend](./shared-backend-mode.md) enabled, tap the provider icon to check the model and account for the next turn. Set effort in Settings. Turn off Shared Backend to return to each chat’s saved choices.

## Suggested follow-ups

When an agent finishes a reply and the composer is empty, Solla Code drafts the message you would
most likely send next and shows it above the editor. Press **Tab** with the cursor at the end of
your draft or tap **Use suggestion** to put the text in the composer. Edit it or press Enter to send.

- The draft is written in your style. It learns from messages you typed or dictated yourself in
  this chat and in your other recent chats, never from agents or other chats.
- Keep typing the same words and the rest stays visible; type something else and it disappears.
- There is no draft while an agent is working, waiting on an approval or a question, or offering a
  plan to implement.
- Each reply costs at most one call to a fast model from the chat's own provider when available
  (such as Gemini 3.8 Flash (Low) for Antigravity, Claude Haiku for Claude, or the fast OpenAI
  model for Codex — honoring your **Utility AI model** when it uses that same provider instance,
  and falling back to **Utility AI model** in Settings › Models otherwise), shared by every window
  and device. Switching chats and back does not ask again.
- Turn it off under **Settings › General › Threads › Suggest follow-ups**. Off means no drafts are
  requested at all.
- Safari's own grey word predictions inside the composer are turned off: they sat where the draft
  shows, and one could stay behind after a message was sent. The keyboard's suggestion bar still
  works.

## Add emoji

The top of the composer shows a single emoji button. Open it to reveal five shortcuts ranked by how
often and how recently they were used on that device, then choose **More emoji** (`…`) for the
searchable picker. Selecting emoji keeps the current drawer open and does not reorder its shortcuts;
the ranking refreshes the next time the shortcut drawer opens. The control fades when draft text
runs beneath it and returns to full opacity on hover or keyboard focus. When **Cut** is available, it
stays in a separate protected space beside the emoji controls.

## Move a draft to another chat

When the composer contains prompt text or image attachments, a **Cut** button appears in its
top-right corner. Cut copies the complete prompt and every attached image, then clears only those
contents from the source composer after the clipboard write succeeds.

Open another chat and paste normally to restore the text at the cursor and attach the copied
images. Provider, model, effort, permission, mode, compaction, and other thread settings are never
transferred or changed.

Attachment transfer is available between chats and same-origin Solla Code windows. Cut stages every
attachment in browser storage before clearing the source, so a route change or renderer reload does
not discard the images. Desktop builds atomically write and verify the prompt text, transfer marker,
and PNG representation before clearing the draft. If either staging or clipboard verification fails,
the source composer remains unchanged. Pasting into another application still provides the prompt
text and first image, but Solla-specific multi-image transfer remains inside Solla Code.

If you have prompts from the old stash, open **Saved prompts** to recover them into your draft.
The button disappears once you have cleared the saved list.

## Tag chats, projects, environments, and files (`@`)

Type `@` in the composer (web, desktop, or mobile) to tag another chat, a project, a connected environment (computer), or a workspace file or folder. Space-free queries such as `@StudioMac` still match multi-word names like `Studio Mac`, and typing a path (`src/`, `main.ts`) puts files first.

Selecting an entry inserts an inline chip that resolves to a `solla://` reference for the agent:

- **Chats** (`solla://chat/<id>`) let the agent read or message that thread with `workspace_consult`.
- **Projects** (`solla://project/<id>`) point the agent at that workspace and let it start a chat there.
- **Environments** (`solla://environment/<id>`) target a specific computer (local or connected remote) so the agent can inspect its projects and chats or delegate work to that computer's Orchestrator.
- **Files and folders** reference paths inside the current workspace.
- **Browser tabs** can be previewed by hovering a result with a desktop pointer. Click the row to insert the reference.

## Reference Solla features

Type `@sidechat`, `@browser`, or `@action` to find the feature in the composer. The picker describes each
feature, and on web and desktop you can hover or focus the chip to see its description again.
Use the reference in a request such as “Use @browser to check the sign-in page”, “Create a @sidechat to review the API design”, or
“Create an @action to run the unit tests.” The agent receives the feature description and
guidance for using it in the current chat.

At the start of a message, `/sidechat <task>` asks the agent to start a
[side chat](./side-chats.md) for that task.

## Reference local files

In the desktop app, drag a file onto the conversation or composer, or copy it in Finder or File
Explorer and paste it into the composer. Images remain uploaded attachments. Videos, documents, and
other file types appear as file-reference chips and are sent to the agent as their exact local path;
their bytes are not uploaded.

Path references are available only when the chat runs in the desktop app's primary, same-computer
environment. A remote, SSH, relay, browser, mobile, or WSL-backed agent cannot read the desktop
client's path namespace, so the composer rejects that reference visibly instead of sending an
unusable path.

After a message is sent, HTTP and HTTPS links open through the app's system-browser integration.
File references open in the owning environment: previewable workspace files use the file panel,
while local videos, audio, documents, and archives can be revealed in Finder or File Explorer.
Tapping an executable that the owning host can run opens a confirmation. Select and copy the
filename if you prefer, then type or paste it exactly. For a remote chat, the program opens on the
host. The direct file viewer limits text to 1 MiB. The workspace preview shows a capped excerpt for
larger text files.

## Provider slash commands

Typing `/` at the start of a line lists commands. Some belong to Solla Code (`/model`, `/plan`, `/default`, `/refresh-plan`, `/action <what it should do>`, which asks the agent to save a [project action](./project-actions.md), and `/perfect <request>`, which sends your request with an instruction to finish it to grade A: the agent picks the expert reviewer disciplines itself, starts a fresh perfectionist reviewer sub-agent for each review, and iterates on its own with visual and unit-test proof until every reviewer gives an A. A bare `/perfect` works on the chat's recent work. The sent prompt shows as a Perfect chip in the timeline). The rest belong to the provider, such as Claude's `/compact` or `/review`, and are sent straight to the model. A provider runs a command only when the message starts with it; anything you type after the command goes with it as its input.

When a message starts with a provider command, the command is link-coloured with a dotted underline, both in the composer and in the sent message. Tap or click it to see what it does and what input it takes. A `/word` anywhere else in the message, or one the provider does not recognise, stays plain text, because it will not run. This works in the web and desktop apps and in Safari on iPhone and iPad.

## Interaction and access

Build, Plan, Agent, and the access picker work for Claude, Codex, Cursor, and
Grok. New chats start in **Build**. They keep the current chat's model and
access level, not Agent or Plan. Changing provider or model while a turn is
running stops that turn and starts the next one on the new selection — you do
not have to press **Stop** first. Claude's in-session model switch is not used
for a live turn because it would keep talking on the previous model. Plan mode researches and proposes an approach
without implementing. Switch back to Build, or press **Implement** on the
proposed plan, to apply it. Agent mode keeps working until it finishes or hits
a blocker. Grok has no
separate AI reviewer, so **Auto** auto-accepts file edits the same way
**Auto-accept edits** does; commands still ask unless the chat is in
**Full access**.

## Proposed plans

A thread can propose any number of plans, and each one keeps its own state.
The thread waits on its **newest** plan until you either implement it or move
on; older plans are history and never come back as the plan to approve.

Every provider's Plan mode ends in a plan you can implement. Claude, Codex and
Cursor propose plans through their own plan tools; Grok, Muse, Deep Code,
OpenCode and Antigravity are asked to put the final plan in one
`<proposed_plan>` block, which becomes the plan card. The card shows the plan,
so the message that carried it no longer repeats it.

Codex can ask you a question in any mode, not only Plan mode. It shows as the same question card as other providers, with options to pick. Codex has two kinds of question. One stops and waits for you. The other keeps working while it waits: your answer is sent as a message, which joins the turn if it is still running, or starts a new one if not. A question with no options to pick stays as a plain message. Before version 0.1.805 Codex's questions could show up as a bulleted list instead.

When an answer appears as a chat message, it quotes the original question above the answer.
Select a shortened quote to read the full question.

- **Plan Ready** names the waiting plan above the composer, in any mode
  (Claude can switch itself into plan mode while you are in Build). Tap its
  title to open the plan. Pressing **Implement** — or sending an empty
  composer — implements exactly that plan; **Implement in a new thread** starts
  the work in a fresh chat. Agent mode stays Agent; Plan and Build implement in
  Build.
- In **Plan** mode, anything you type or attach is feedback that refines the
  plan, and slash commands still run. In **Build** or **Agent**, a message
  ("go ahead", or instructions to go with it) approves the plan: it is marked
  **Implemented** and the agent builds it. Switching the composer to Build or
  Agent and pressing **Apply** does the same.
- Each plan card in the chat shows what became of it: **Waiting for
  approval**, **Implemented**, **Superseded** (a newer plan replaced it), or
  **Closed** (you closed it, or implemented a different plan instead). Its
  menu can implement that exact plan, including an older one.
- **Close plan** stops the thread waiting on a plan without implementing it
  and without sending the agent anything, for a plan you will not answer, even
  in a thread that can no longer take messages. It is on the **Plan Ready**
  bar and in the plan card's menu; the orchestrator can also do it when you ask.
  **Reopen plan** in the card's menu undoes it.
- Reverting to before the message that answered a plan undoes the answer
  too: the plan is waiting again. A plan implemented in another thread stays
  implemented.
- Automatic turns — Agent-mode auto-continue, resumes after a restart, and the
  browser-tab cleanup reminder — wait while a plan is waiting, so nothing lands
  between you and the decision. Only you decide a plan: a Resume, a scheduled
  or delegated run, or another agent's question never marks it implemented.
  The orchestrator, relaying you, can.

The plan panel keeps the two things that used to share one list apart:
**Plan** is the proposal and its status; **Tasks** is the agent's progress
checklist (TodoWrite, Claude Tasks, Codex's plan tool), each with its own
time. Tasks from before the newest plan are not shown as its steps. The refresh
button, or `/refresh-plan`, rebuilds the task list from the conversation and
the current plan. An implementation thread keeps showing the plan it is
implementing.

## Approve external actions

Agents can pause before consequential external actions such as sending an email or message,
publishing content, making a purchase, or changing an account. The composer becomes an approval
surface containing the exact destination and proposed content. Choose **Approve** to let the agent
continue, or type corrections in the composer; the agent receives that feedback, revises the
proposal, and asks again. The approval covers only the proposal shown in the card.

In Agent mode these action-approval requests are approved automatically, including in delegated
work and turns another chat's message started. Questions the agent asks are answered with the
recommended option 30 seconds after they are asked: the card shows the countdown ("Answering with
the recommended choice in 0:27"), and it pauses while your pointer is over the card and for 15
seconds after you last click in it, press a key, or type an answer in the composer (on a phone,
after you last touch the card or type), as long as the window or app is in front. When you stop,
it picks up where it left off, never with less than 10 seconds. Answering yourself stops
it; switching the chat out of Agent mode or turning off **Settings › Agent mode answers for you**
cancels it and the question just waits. The server keeps the countdown, so it works with the chat
closed; after a restart, open questions get a fresh 30 seconds. A question that will be answered
this way still notifies you, since the countdown is your chance to answer, but never calls you; see [Messages between chats](./cross-thread-messages.md#approvals). Sign-in requests
still wait for you, and so do action requests from a Vibe Builder, Reviewer or Advisor, even
though Vibe runs those chats in Full access. Their questions are answered this way only inside Vibe's safety boundary;
the rest wait for you on the board (see
[Vibe: When an agent asks you](./vibe.md#when-an-agent-asks-you)). Other interaction modes keep the explicit approval step. Sending the request pauses the agent until you answer; a second
identical request reuses the same card instead of stacking another. Once you approve a proposal,
the agent asking for the same proposal again during the same work goes ahead without another card;
this holds even when other work started before you answered. That covers one
re-request: doing the same thing a second time (another identical email or purchase) asks you
again. New work asks again, as does a repeat after Solla Code restarts.

The agent is told when an answer was automatic: nobody replied, and it is not approval for anything
that can't be undone. In the chat the card shows **Answered automatically** with the question and
what was chosen. Select **Change answer** to send your own choice instead; it reaches the agent as a
new message, even while it is still working, and with several questions you only answer the ones you
want to change. You can change an answer more than once. Answers given before this existed show
without the button.

An agent can also mark a question as one only you may answer, for something that can't be undone, for
example. Such a card says so, has no countdown, can't be answered by another chat, and stays in your
waiting-on-you list until you answer it.

## Browser download approval

When a preview browser tries to save a file from a site that is not yet trusted, Solla Code holds
the bytes and asks you to **Allow once**, **Allow for this domain**, or **Deny**. The same answers
appear as a composer banner (reachable even if the browser is a floating thumbnail), as an overlay
on the browser pane, and as a desktop notification. The agent waits on your choice and does not
retry the download.

## Voice transcription while away

Hold the microphone to record. While it is held, text selection and other taps in the app are
blocked, including additional fingers. Releasing the microphone ends recording; if another finger
is still down, controls unlock after it lifts too. The release does not accidentally click another
control. Switching away from the window or closing the composer also releases the hold.

If dictation finishes after you leave the conversation, the stacked toast above the composer shows a
preview of the transcript, lets you expand the full text, and includes **Send**. Returning to the
conversation puts the transcript in the draft so you can edit it and send from the composer.

## iPhone and iPad keyboard dictation

The web composer uses Safari's native text field on iPhone and iPad, including when Solla Code is
opened through Tailscale. The iOS keyboard therefore owns dictation corrections, autocorrect,
double-tap word selection, drag-to-move-cursor, and the long-press copy/paste menu. Dictated text is
committed to the same per-thread draft as desktop input. A delayed draft update cannot replace the
newer text still held by Safari, and attached terminal contexts remain visible above the field while
you edit.

Touches inside the focused text field stay with the keyboard's native selection and scrolling. To dismiss
the composer with a downward swipe, first leave the text field unfocused. Then swipe down
on the frame or unfocused text field. A focused composer stays expanded, including while
moving selection handles; recording and transcription also keep it open.

## Responsive controls

The composer footer has three responsive layouts. Wide composers show icons and labels. Medium
widths keep every control directly available as an icon-only button with its accessible name and
tooltip. Only extremely narrow composers move secondary controls into the three-dot menu. The
provider/model icon remains directly available in both compact layouts.

## Correct a running turn immediately

Sending a new message while the selected provider is already working routes that message directly
to the exact live turn. Human input uses a priority lane, so it does not wait behind session resume,
reconfiguration, or ordinary queued work. If that native turn ends before the provider accepts the
message, Solla Code keeps the message queued for the next turn instead of sending it to a successor
under a false live-turn identity.

Provider switches and settings changes remain explicit turn replacements. Automated continuation
prompts do not use the human steering lane.

With Antigravity, a follow-up can interrupt the current turn and resume the conversation with your
new message. The work you were watching stays open while the turn that replaced it runs, on every
device and after a reload, and so does work that **Send now** cut short. When that work finishes,
both fold as usual: the earlier one under **Continued with your follow-up**, the later one under
**Worked for**. See [The work log](work-log.md) for reading a command's output, including while
it runs.

## Paste a chat's ID

Pasting a chat's ID into the composer inserts that chat as a mention, the same badge the **@** menu
adds, and the sent message shows it too. This works when the clipboard holds only the ID and the
chat is known to this computer or to exactly one connected computer; any other text pastes as
written.

## Send queued Grok messages

Pressing Enter while Grok is already working adds the message to Grok's native prompt queue without
stopping the active turn or its background commands. About a second after the last waiting message
lands, Solla Code sends those queued follow-ups on its own: one message, then its read receipt, then
the next. Sending the whole queue as one insert stalls Grok, so the drain never bulk-inserts.

The empty composer keeps the red **Stop** action while that drain runs. There is no **Send queued
now** button; Grok already auto-sends queued follow-ups. The blue send arrow is not used for an
empty queued composer. Press Enter on the empty composer to start the same one-at-a-time drain
without the idle delay, still without stopping the current session or its background work.

If the session stops, Grok rejects the promotion, or a receipt never arrives, the failure is shown
and remaining messages retry automatically. A completion from another request, thread, or
environment cannot clear the lock. Retrying after a reload, restart, or ambiguous connection
failure is safe: Solla Code reuses durable delivery evidence and asks Grok only about messages that
remain unconfirmed. Web and mobile clients use the same separate queue, Stop, and draft-send
actions.

## Stop a chat

**Stop** cancels the current turn, queued deliveries, and pending automatic continuation or recovery for that chat. It also releases a held-send action while leaving the unsent draft available to edit. Messages already in the conversation remain in its history.

Solla first requests a provider interrupt, then closes the provider session. Late provider status events cannot restart the chat, and startup recovery must respect an explicit Stop. Send a new message when you want work to resume. If the provider cannot be stopped, Solla reports that failure in the conversation rather than silently claiming the process exited.

Once a Codex provider session has stopped, its subagents leave the active task list and no longer hold up queued work. Unsent messages remain parked after **Stop**; use **Send now** to send them deliberately. Replacing a provider session preserves the normal queue behavior. A delivery receipt identifies the exact message accepted by the provider, so an interrupted send cannot consume the next queued message by mistake.

For Codex, a task's own stop button also works after its provider session has been replaced. Solla checks the native child thread's ownership and current status, then interrupts that child if it is running or clears its stale active entry if it already ended. Failed checks remain visible as errors.

## Queued sends and provider startup

Choosing a different provider instance or model selects **High** reasoning immediately when that
model supports it. This applies in the composer and model settings on web, desktop, and mobile.
You can then select another effort, including Max; sending or reconnecting preserves that choice.
Models without a High option keep their supported controls.

### Auto reasoning effort

Claude Fable 5.2, Fable 5.1 and Opus 5.5 offer **Auto** at the top of the Reasoning list. On Auto,
each message runs at a level chosen for it instead of one level for the whole chat, so a status
check does not cost what a debugging session does:

| Message                                                           | Level      |
| ----------------------------------------------------------------- | ---------- |
| A status check, "thanks", "wait", or a request for a quick answer | Low        |
| Ordinary work                                                     | Medium     |
| Debugging, design, audits, long messages, error traces, plan mode | High       |
| You ask for it in words ("think very hard", "take your time")     | Extra High |

Auto never goes above Extra High. Max and Ultracode run only when you pick them yourself, and the
agent's `set_effort` tool refuses them.

"Go ahead", "yes" and the prompts Solla writes to resume or continue a chat carry on at the level
of the work in hand. A status check is answered at Low without changing that level.

The agent is told the chat is on Auto and may hold a different level for the work in hand with its
`set_effort` tool, for example Extra High for a hard bug or Low for a mechanical batch. Its choice
ends when you bring new work. A level never changes in the middle of a turn: the provider only
accepts a change with the next message. A message you send into a running turn therefore runs at
that turn's level.

The choice is made by fixed rules on the server. It does not make a model call and your text is
not sent anywhere to decide it.

A level change is sent in the form that keeps the provider's cached copy of the conversation. If
Solla ever sees that a change discarded it anyway, or the installed Claude Code cannot carry a
level inside the conversation, it stops lowering the level while the cache is warm, and only
raises it when a message needs more.

Auto is not offered on other Claude models or other providers, where a level change would resend
the whole conversation at full price. Picking any other level turns Auto off.

A saved message is queued until the server admits its delivery. Web and desktop show
**Queued for Codex** (or the selected provider), then **Starting Codex** only when
startup has been admitted. A scheduled retry says **Waiting to retry Codex**.

Explicit user sends and Vibe board prompts do not wait for unrelated threads to finish
under the server's background concurrency limits. Sends within the same thread remain
serialized. Automatic continuations, scheduled agent tasks, and recovery work keep their
[limits](#automatic-turn-limits), and only they count towards them. Your own messages, Vibe's prompts and turns
resumed after a restart never use up a place, but a Vibe chat that carries on by itself after
a prompt does. When one of them is held because as many
automatic turns are already running as Solla starts at once, the chat says which limit it hit, such as **Waiting for a free Codex slot · limit
of 6 reached**, or **Waiting for a free slot · limit of 12 across all providers reached**.
Below that it names the chats using the slots; select one to open it. The wait clears by
itself when a slot frees and the turn starts. The desktop app and the web app, also on a phone, show the same. A
message you send while a scheduled task in the same chat is held
this way goes ahead of the task and is answered right away, and so does an incoming text or
a message from another chat. The task keeps its place and runs once when a slot is free.
Provider-side rate limits and connection failures can still delay a
response.

Claude API timeout diagnostics are failures, not completed assistant replies. Temporary upstream
failures remain under automatic retry supervision, including failures that occur before streaming
begins or after work is already underway. Recovery retains the original user message as its source;
a transient disconnect does not count as a newer message cancelling the retry. Retry status stays visible, and Stop cancels recovery. Claude's local proxy allows up to ten
minutes for upstream response headers; the CLI's default first-byte and request deadlines are longer
so a large-context request can get past the old five-minute cutoff. Explicit environment overrides
remain in effect. Authentication failures still require the account to be restored.

If recovery stops with a session error, the error banner offers **Resume** even when no
assistant response or turn record survived. Resume keeps your unsent draft and starts a
continuation using the thread's saved history. A delivered message whose turn state was lost
during a provider switch is marked for this explicit recovery rather than silently replayed.

### Automatic turn limits

By default, 6 automatic turns run at once on each provider and 12 across all providers
together. To see or change the limits, open **Settings › General › Threads**:

- **Automatic turns per provider** goes from 1 to 32, and never above the total.
- **Automatic turns in total** goes up to 64, and never below the number per provider. To raise
  the number per provider past the total, raise the total first.

A change takes effect right away, without a restart. A higher limit starts waiting work at once.
A lower one never stops a turn that is already running; it only holds new ones until enough have
finished. The reset arrow restores both defaults together. Each computer keeps its own
limits.

Vibe boards can use up these places too. See
[when boards can fill the automatic turn limit](./vibe.md#when-boards-can-fill-the-automatic-turn-limit).

## Messages written while offline

A message sent while the host is out of reach is saved on this device and appears in the
conversation straight away. If it is still waiting after a few seconds, a small **Waiting to send**
chip appears above the composer. On a weak connection, most messages go out before that, so the chip
does not flash on and off. Tap the chip to see each saved message, when it was saved, and its
attachments. Once everything has gone, the chip reads **Sent** for a few seconds before it leaves.

While a message waits, you can take it back:

- **Cancel** removes it, and it never reaches the chat.
- **Edit** removes it and puts its text and attachments back in the composer, after anything
  you have already typed there.

A message whose first try went out without an answer may already be in the chat, so it says so
instead of offering Cancel or Edit. That clears once the connection is back. If you take back the
last waiting message, the chip leaves without saying **Sent**.

If the host refuses a saved message for another reason, the chip turns red and reads **Not sent**
straight away. Tap it to see why and choose **Retry**, **Edit** or **Discard**.

## Work duration

Work labels use hours and minutes for long turns (for example, **Worked for 9h 29m**),
and days and hours after a day. Short turns retain seconds and milliseconds.

## Voice notes

Tap the microphone button to start recording and tap it again to add a playable voice attachment.
On a phone or tablet, recording takes over the screen with a live waveform of what the microphone
hears, the time so far (up to two minutes), **Done** to attach the note and **Cancel** to discard it.
The keyboard shortcut still records while held.
You can add text alongside the recording or remove the note before sending. Sending transcribes
it on the connected host; the message retains its player and an expandable **Transcribed** chip.
The AI receives the marked voice transcript and your additional text. Transcription errors keep
the note in the draft. A three-minute transcription deadline stops the owned speech process
before another note can start; a late result cannot send the timed-out recording.
See [voice input](keybindings.md#push-to-talk) for host support and limits.

## Quote and reply to messages

Select text in any message and choose **Quote** from the context menu, or click the **Reply** button underneath any non-self message (an agent reply or a message from another chat) to insert a truncated markdown blockquote (`...` when longer than 240 characters) into the composer and focus the text box on the blank line below it.

## Ship it deploy button

When an agent finishes preparing a deployment or release and asks whether you want to ship it, it can display a glowing **Ship it** button above the composer alongside an optional one-line summary.

- **Confirm before shipping:** Clicking or tapping **Ship it** opens a **Ready to ship?** confirmation dialog (_"Are you sure you want to ship this?"_) showing the summary and exact prompt before sending anything.
- **Launch celebration & collapsed chip:** Confirming launches a one-shot rocket takeoff animation upward off the screen (honoring reduced-motion settings) and sends `"Ship it"` to the chat without modifying any draft already in your composer. The sent message renders on your side as a compact rocket chip you can click or tap to expand, across web and desktop.
- **Dismissible:** Select the **×** button on the bar to dismiss the prompt; dismissals persist across reloads and restarts, and sending any newer message in the chat clears it automatically.
- **Agent mode auto-ships (on by default):** Under **Settings › General › Threads › Agent mode auto-ships**, Agent mode automatically approves Ship it deploy actions and plays the launch animation without pausing for confirmation. Turn it off if you want Agent mode to display the **Ship it** button and wait for you to confirm.

## Reference artifacts and browser tabs

Type `@` and search for a title to reference an artifact or browser tab from the current chat.
On desktop and web, highlight a browser tab to see a current thumbnail before inserting it. The mention points to the specific artifact or tab, even if its title changes.

On desktop and web, drop an image file or a displayed chat image into the composer to attach a copy.
When you drag a work-log thumbnail, Solla uses the full-size image when it can read the original.
The attachment appears immediately while the image loads. Use its remove button to cancel the drop.

## Suggested replies

On desktop and web, a suggested reply appears above your draft. Long suggestions scroll within
the card with a hidden scrollbar, independently of the draft. Choose **Use suggestion** or press
**Tab** with the caret at the end of your draft to insert the reply.
