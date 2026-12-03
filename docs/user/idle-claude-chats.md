# Idle Claude chats

Claude keeps a conversation cheap to re-read for a while after its last request: about an hour on
a subscription, five minutes on an API key. While that cached copy is warm, each message costs a
small fraction of the price of the history. Once it expires, the next message re-sends the whole
history at full price. On Claude Fable 5.2 a 500,000-token chat costs about $5 for that first
message instead of about 10 cents, and it pays that again after every long pause.

Solla Code can compact such a chat instead. Compaction replaces what Claude holds of the earlier
conversation with a summary. The transcript you see is never shortened, and Claude is told it can
still look up any earlier message in the stored history.

This only applies to chats over 200,000 tokens. Below that a cold re-read is cheap and compacting
would mostly lose detail.

## The setting

**Settings → Providers → Idle Claude chats** on web and desktop, and **Settings → Idle Claude
chats** on the phone (one row per computer; tap to change).

| Choice                               | What happens                                                                                                                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Compact when I return** (default)  | Nothing happens while the chat is idle. The next message after the cache has expired compacts the history first, then is delivered.                                                                                                                          |
| **Compact before the cache expires** | A few minutes before an hour-long cache expires, Solla compacts the idle chat while reading it back is still cheap. If that did not happen (the app was restarted, or the cache only lasts five minutes), the chat is compacted on the next message instead. |
| **Never**                            | Chats keep their full history and pay the full price after a pause.                                                                                                                                                                                          |

The two compacting choices differ in what they save. Compacting when you return still pays for one
full read of the history, to write the summary, but every message after that runs on the summary,
and so does every later pause. Compacting before the cache expires avoids that full read as well.
It also compacts chats you never come back to, which costs a little and saves nothing.

## When you come back

On web and desktop, a chat that will be compacted shows a **Compact** chip with the history's size
beside Send. Sending compacts first: the chat shows that it is compacting, a row says "Context
compacted before sending: its cached copy had expired", and then your message is delivered as part
of the same turn.

Click the chip to open a menu with both choices, the current one ticked: **Compact first** or
**Keep full history**. A chat set to keep its history keeps it after every pause until you choose
**Compact first** again. The choice is stored on the computer that runs the chat. On a narrow
window or a phone browser the chip is the icon alone; the menu shows which choice is on.

The phone app has no chip. It follows the setting, and the chats you marked Keep elsewhere.

The same rule applies to every message, not only ones you type: a scheduled task of a custom
agent, a message from another chat, or the orchestrator waking a chat after hours all compact a
large, expired history first. Scheduled agents with long chats are where this saves most.

Details:

- A message you send while the chat is still compacting waits and is delivered right after the
  first one, in order.
- Pressing **Stop** while it compacts cancels the compaction and ends the turn. The message was
  not delivered; send it again when you are ready.
- A message that is itself a command, such as `/compact` or `/clear`, is sent as it is.
- If compaction fails, the message is delivered anyway.

## Before the cache expires

With that choice, an idle chat is compacted between turns. No message is added to the
conversation, the chat does not show as working, and Agent mode is not woken by it. Afterwards a
row says "Context compacted while idle, before its cached copy expired".

Solla leaves a chat alone when something is running or waiting on it: a turn, an approval or
question, a background task, or a queued message. Timers are kept in memory, so restarting the app
drops the ones that were waiting.

## Other providers

Idle compaction is for Claude only. Other providers either compact on their own schedule or do not
report how long their cache lasts.
