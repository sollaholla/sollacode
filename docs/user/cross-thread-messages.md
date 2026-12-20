# Messages between chats

Any chat can message another chat or a custom agent, and get the reply back. Messages delivered by another chat, an agent, or the orchestrator appear on the AI side of the conversation, with the sender’s name and a muted “Sent by another thread” label. Select the name to open its source conversation, including side chats and agent threads, in the same environment.

## Sending a message

Agents send these messages with the `workspace_consult` tool, which every chat has, including agent CLIs started in a Solla terminal:

- `list_threads` and `list_projects` show what exists. Agent chats are marked, so a chat can find an agent to talk to. `agent_collaboration` `list_agents` lists the agents too.
- `ask` with a thread sends the question into that chat and waits for its reply, a minute by default and at most two. With `waitMs` 0 it sends without waiting — and if the target chat is currently waiting on your answer, `waitMs` 0 delivers your reply straight to its live wait without looping or interrupting it.
- A paused chat or unavailable provider can refuse an ask before it is saved. For a saved question, `queued` means the provider has not confirmed receipt. `accepted` means it has. Check `read_thread` with the returned `threadId` and `messageId` for later failures or an answer. Include the same `environmentId` on another computer. For an existing chat, reuse a `retryKey` with the same question across retries, including after a restart. Choose a different key to intentionally repeat the question.
- `read_thread` reads a conversation's recent messages (default up to 16,000 characters per message, `maxChars` up to 120,000). When a long reply is truncated, the result includes its `messageId` (or `answerMessageId` on `ask`) and `nextCharOffset`, so passing `messageId` + `charOffset` to `read_thread` reads the full message cleanly.
- `ask` with a project opens a new chat there for the question. When an agent asks, the new chat uses that agent’s browser profile; otherwise it uses the project’s. It is marked with who created it (see below).

The sender is the asking chat’s title, or the agent’s name when an agent, one of its side chats, or one of its delegated workers asks.

The receiving model is told who sent each message: a line naming the sending chat and its thread id
sits above the message in what the provider reads. The same line tells it that the sender doesn't see
what it writes in its own chat, except an answer that arrives while the sender is still waiting on its
question (two minutes at most). It also says how to message the sender back. Replying is the
receiver's choice; it does so when the sender should be told. It is never stored or shown, so the message keeps
the text as written and the sender appears only as the name above it. Agents therefore start with the
point instead of introducing themselves. Messages written before 0.1.898 often open with "From the …
chat:", "Heads-up from the … chat." or "Ada, from the … chat on the Windows PC."; the web app, desktop,
phone app and Spark hide that opening clause and keep the rest. Your own messages and texts relayed
from Messages are never rewritten.

A question that lands while the other chat is busy joins its running turn, and that turn’s reply counts as the answer. Kimi, Deep Code and Antigravity can’t take a message in the middle of a turn, so on those a question stops the running turn and runs as the next one, the same as a message you type mid-turn.

To have the person called, a chat asks an agent this way to use `call_user`; see [When an agent calls you](./custom-agents.md#when-an-agent-calls-you). The call’s conversation happens in that agent’s chat.

Only the orchestrator can post into another chat as if the person had typed it, or interrupt its turn other than in the case above, with `workspace_orchestration` `send_to_thread` and `interrupt_thread`. Every chat can look across threads and terminals with `workspace_orchestration` `list_threads`, `describe_thread`, `list_terminals`, and `read_terminal`, check provider accounts with `provider_usage` and move another chat's next-turn model and effort with `set_thread_model` (see [provider usage](./provider-usage.md#agents-can-read-usage-and-move-chats)), and can list, read and type into any live terminal pane with `thread_terminals`. See [the orchestrator](./orchestrator.md#what-stays-with-the-orchestrator).

## Handing a task to a new chat

`ask` is for questions: the asker waits up to two minutes and then has to check back. For a piece of work, an agent uses `project_chat` instead, which every chat has.

- `start` with a project and a task opens a new chat there, gives it the task, and returns straight away. The task arrives in the new chat as a message from the chat that started it.
- `list` shows the chats this chat started that are still open, and what each is doing.

The agent doesn't poll. Solla watches the new chat and, once it has been quiet for a couple of seconds, writes one message into the chat that started it when the new chat:

- **finishes its turn.** The message quotes its last reply, up to 1,500 characters, and says whether it will go on. A chat that isn't in Agent mode does one turn and stops until it is sent a message. A chat in Agent mode is reported once it ends its run, not after each turn. A turn that a follow-up message replaced, or that is being retried, isn't reported: the chat is still working.
- **stops to wait** for an approval, an answer to a question, or a plan to be approved. Those are answered in that chat, so the starting chat is told it may want to let you know.
- **fails**, or never starts.

The message appears in the starting chat as a folded chip, such as **Chat finished: Fix the login test**. Open it to read what the agent was told. The agent decides what to do with it: often nothing, sometimes a follow-up with `ask`, sometimes a word to you. It starts a turn in the starting chat, like any message from another chat.

Each state is reported once. A chat that waits, is answered, and waits again is reported again. If the starting chat follows up with a waiting `ask` and gets the reply back as that tool's result, it isn't also sent a "finished" message for the same turn. Restarting Solla doesn't repeat a message or report a chat as finished because the restart interrupted it.

Kimi, Deep Code and Antigravity can't take a message in the middle of a turn. When the starting chat is on one of those and busy, the message waits until its turn ends instead of cutting it off. A stopped agent's chat isn't woken either: it gets the message when it next runs.

What the new chat gets:

- **Model.** The project's default model. The tool doesn't choose one.
- **Access.** Auto, or the starting chat's own access when that is lower. A chat in Full access doesn't hand Full access on; you can raise it in the new chat yourself.
- **Mode.** Default, or Plan. Agent mode only when the starting chat is in Agent mode.
- **Browser.** The starting chat's browser profile, as with `ask`.

It is marked in the sidebar with who created it (see [Chats opened by another chat](#chats-opened-by-another-chat)). Nothing is reported while either chat is archived; restoring them resumes it.

Spark shows the message as one from the new chat, in full. The phone app shows it the same way until its next build, which folds it into the chip.

Limits: a chat started this way can't start others, delegated workers can't use the tool, the agents and orchestrator projects aren't valid targets, and the 10 open chats a chat may have created count `ask` and `project_chat` together. It works on this computer only.

## Chats on connected computers

An agent can read and message chats on the computers this one's desktop app is connected to, the same way it does chats here. `list_threads` and `list_projects` cover this computer and every connected one. A row on another computer carries that computer's name and an `environmentId`; pass it to `read_thread` or `ask`, or to a list to see only that computer. A thread id alone works too, since one not found here is looked for on the connected computers. The result's `computers` field says which computers answered, so one that is switched off isn't mistaken for one with no chats.

The message arrives with the sender's name and computer, such as “Scout (Studio Mac)”. Select the name to open the source chat, if the device you're on is connected to that computer too. Otherwise the name stays plain text.

Every limit below applies across computers, enforced by the computer receiving the message. A message from another computer always counts as another chat, even one the orchestrator sent, so in Agent mode that chat asks you before consequential actions.

Some things to know:

- It works in one direction per connection. A chat on the Mac can reach a chat on the Windows machine because the Mac added it, and that chat's reply comes back. For a chat on the Windows machine to start a conversation with the Mac, add the Mac on the Windows machine as well.
- The other computer must be running a version with this feature. Until it is, it's listed in `computers` as needing an update.
- Only the host computer's desktop app shares its connections, and only while it runs, so a server on its own has no connected computers.
- Turning off **Share with connected devices and agents** under **Settings → Connections** stops this, along with sharing to your other devices.
- `workspace_consult` is the only tool that crosses computers. `workspace_orchestration`, `thread_terminals` and `agent_collaboration` stay on this computer.

## Having another computer's orchestrator act

The orchestrator can create and configure custom agents on its own computer, the same as an Agent
Builder chat. For anything on another connected computer, it asks that computer's orchestrator, so
"make me an agent on the Windows PC" works from either machine. The agent is created and runs on that
computer, with its folders, sign-ins and models. The other orchestrator can also report on, message
and stop the chats and terminals there.

This route is open to the orchestrator and to chats that can use `agent_builder`, and only across
computers: other chats still can't message an orchestrator, and a chat can't reach the orchestrator on
its own computer. Both computers need a version with this feature. A computer that can't be reached is
reported as unreachable rather than left out silently.

A request from another computer's orchestrator is not the person typing there. If the work it starts
needs your approval, it still asks you, and it stays that way for the chats it passes the work to.
Creating, changing and deleting agents doesn't ask, as in Agent Builder.

## Limits

Chats asking chats can loop, so the server refuses an `ask` that would:

- reach the asking chat’s own family: the chat itself, its main chat, and every side chat of that main chat (for an agent’s side chats and workers, the agent’s own chat too). Those talk through `thread_collaboration` instead: `query_related_chat` reads one, and `message_related_chat` sends it a message without waiting for a reply, up to 20 in 10 minutes. A stopped agent's chat refuses those messages too.
- reach the orchestrator, the Agent Builder, or a delegated worker’s chat. The one exception is [another computer's orchestrator](#having-another-computers-orchestrator-act).
- reach a chat that is still waiting on this one's answer, directly or further up the chain (A asks B while answering a question from B). Once the asker's wait has returned — it got its reply, sent without waiting (`waitMs` 0), or its wait timed out — messaging it back is an ordinary message again.
- leave more than three chats blocked waiting along one chain: you ask A and wait, A asks B and waits, B asks C and waits, and C has to answer itself. Only live waits count, so a send-only message or an ask already answered doesn't deepen the chain, and a long-running chat nobody is waiting on can always ask. A message from you or the orchestrator starts a new chain.
- reach a stopped agent’s chat. An agent under your control still receives it, since you see it.
- go past 20 asks from one chat in 10 minutes.
- open a new chat when the asking chat already created 10 that aren’t archived (with `ask` or `project_chat`), or when it is a delegated worker. A worker can still message existing chats.

## Approvals

A chat in Agent mode approves its own `request_action_approval` calls, whoever started the work: you, the orchestrator, another chat's message, or delegated work. The server decides this, so it does not depend on the chat being open in an app, and it does not call or notify you. A chat in any other mode shows the approval card and waits for you. Vibe Builder, Reviewer and Advisor chats are the exception: their action requests always wait for the owner, in any mode or access level.

Tasks an agent adds, or whose title, prompt, criteria or schedule it changes, in such a turn are saved as drafts that wait for your approval; see [Scheduling and approval](./custom-agents.md#scheduling-and-approval).

## Chats opened by another chat

A chat opened by another chat shows a small icon in the sidebar on web, desktop, and the phone app. Its tooltip, or the row’s accessibility label on the phone, names the creator: the agent’s name when an agent or one of its side chats or workers opened it, “Created by the Orchestrator” when the orchestrator itself opened it, the creating chat’s title (a side chat of the orchestrator included), or “Created by another chat” when that chat is gone or not loaded.

## How the message is shown

Sender attribution is recorded by the server from the sending tool’s thread identity. It survives reloads and works independently of the selected provider. The receiving provider still receives the message through its existing input path. Older messages without recorded sender information are not relabelled by guessing from their text.

This presentation is shared by the web/desktop and native mobile clients. Deleted source threads follow the app’s existing missing-thread navigation behavior.

Sender messages use a subtle blue tint. The sender name is a chip, and the attribution stays inside the bubble. Opening a sender collapses any visible side-chat panel on the current or destination thread without closing its tabs or stopping its work.

The timestamp, copy control, and delivery receipt stay inside the sender bubble, below its attribution.
