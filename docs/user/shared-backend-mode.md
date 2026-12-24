# Shared Backend

Turn on **Settings → General → Shared Backend** to apply one set of choices per provider to all new and existing chats. The settings apply to all devices connected to that environment.

When a shared chat is waiting or working, its timeline shows the current status and elapsed time, even after reconnecting. Progress updates also refresh the activity time on the Vibe board.

If a chat needs to resume more than once, follow-ups already delivered to the original turn won’t block recovery. A new message still takes priority.

## Choose an account, model and effort

Each provider starts with its main available account, its default model and **High** effort where supported. If there’s no main account or default model, Solla uses the first available one. You can change **Account**, **Model** and **Effort** directly in the provider’s section. Models without effort controls show **Not supported**.

Tap the provider icon in a chat to see the provider, model and account for the next turn. You can switch providers here when the chat allows it. Change shared choices in Settings. For example, changing the Codex model affects all Codex chats and leaves Claude chats alone.

## Progress during longer tasks

On desktop and web, the active status shows elapsed time when the turn start is known. The timer runs locally, even if the host loses its connection. Antigravity is asked to give a brief update after about a minute of silence when it can respond. A tool that is still running can delay that update.

## Vibe roles

In Shared Backend mode, choose a provider on the board, ticket, release or deployment. The model and account shown beside it come from Shared Backend settings. A role assigned to Antigravity still uses Antigravity, even if you also configured Codex. To move that role to Codex, change the provider and apply the change.

If a saved assignment no longer resolves, use **Choose provider** to select an available provider. The selection stays empty until you choose.

Submitting work and closing the chat request are separate steps. If a submission is recorded, the agent should send its final reply without resubmitting. Solla hides repeated identical progress updates for that request. Other chats can keep working.

## What gets shared

Each provider runs one conversation on the selected account. The agent sees the requests, files and context from all chats using that conversation. Use this mode only for work you trust together. The agent has **Full access** under your operating system account. Its starting directory is the filesystem root. Solla sends the working directory for each request and instructs the agent to work there.

Solla keeps separate transcripts. The agent addresses every status and reply to a particular chat and request. Attached images, including clipboard pastes, have a saved path on the host and a reference to their original message. The agent can use these paths even when several images have the same filename. Shared mode skips separate AI requests to name new chats and worktree branches.

Turning on Shared Backend moves running chats into the shared conversation, even when the model stays the same. Solla supplies context from each chat and asks the agent to verify completed work before continuing. Pending questions, approvals and background work can delay a move. Model restrictions still apply. Idle chats join when they next send a message.

Turn off Shared Backend to restore each chat’s saved account, model, effort and access controls. Shared choices stay in Settings for next time.

## Whose turn it is

Each account runs one agent. Your own messages join it right away, even while it works on something else. Work that Solla starts by itself takes turns, one job at a time: Vibe builds, reviews, releases and deploys, agents' scheduled tasks, and automatic continues in Agent mode. A job that waits for a long build or an answer lets the next one go.

This keeps the shared conversation short, which uses less of your plan, but a full Vibe board takes longer to work through on one account. To get more done at once, give Vibe roles different providers.

To start a job that is further back in the line right away, choose **Move to front** in its chat.

## Follow a request

- **Queued** means the provider hasn’t accepted the request. The chat shows its place in line. Providers without live steering, including Kimi and Deep Code, have to finish their current turn first, also for your own messages.
- **Paused to save usage** means Solla is keeping the rest of a usage window for your own chats. See [Saving usage for your chats](#saving-usage-for-your-chats).
- **Received** means the provider accepted the message. **Working** and **Waiting** come from the agent for this specific request.
- **Checking progress** means a progress check has gone unanswered for at least 30 seconds. When the provider supports reminders, Solla first checks quietly after 90 seconds of silence. If the agent replies only with Working or Waiting, Solla waits five minutes before checking again. A new written update restores the usual timing. Chats that are nearly due for a check are checked together, and Solla leaves a chat alone while the agent is running a command in its folder.
- A final reply clears the working indicator. If the connection closes or the agent cannot identify the destination of a reply after a reminder, Solla reports the problem instead of displaying unaddressed text.

Stopping a chat removes its pending request. When others are active Solla asks the agent to stop that request and keeps the conversation running. A tool call already underway may finish.

## How a chat keeps its place

Solla remembers what each chat asked for, your latest instructions, its folder and images, and which actions were recorded. If the provider shortens the conversation, restarts, or you change the account or model, the agent gets this back with its next prompt. Writing "continue" picks up where the chat left off. A new request starts clean.

If you write while the agent is finishing a reply, that reply appears but the chat stays open until your new message is answered. When a Vibe chat says its work was submitted and Solla has no record of it, Solla asks the agent to check once before the chat closes.

These checks cover what Solla sends and records. The agent can still misunderstand a request or get a fact wrong, so check important results.

## Saving usage for your chats

When 75% of a short usage window is used, such as a five-hour session limit, Solla stops starting work by itself on that account. For longer windows, such as a weekly limit, this happens at 90%. What is left is for the messages you send. Work that is already running carries on.

The paused chat says so once, and continues by itself when the window resets. For a weekly limit that can take days. To run something anyway, open its chat and choose **Start now**.

This needs a provider that reports how much is used: Claude, Codex, Antigravity, Grok or Kimi. Cursor, OpenCode, Muse and Deep Code don't report it in a way Solla can use here, so with them Solla only reacts once the provider refuses work.

## When the account runs out of usage

If the provider refuses work because of a usage limit, every chat on that account waits and says why, once. Solla sends the provider nothing during the wait. When the limit clears, the chats carry on by themselves, and submissions already recorded are not repeated. Messages you send in the meantime are kept and delivered then.

To try sooner, choose **Send now** on a queued message, or pick another model or account in Settings.

If the provider doesn't say when the limit clears, Solla tries again after 1, 5 and 15 minutes. A brief "too many requests" error passes this way, even when the account's usage is nearly full, or when a Claude plan is used up and extra usage is paying.

Solla only waits when the limit should clear within six hours. For a longer limit, or when it still applies after those tries, the chats stop with the provider's message and wait for you.
