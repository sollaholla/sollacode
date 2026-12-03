# Agent replies to your messages

An agent can answer one particular message of yours, linked to it. It does this when several of
your messages are waiting and it answers one, when it answers something you asked earlier, or
when it answers a question right away while it keeps working.

- The reply is posted as its own agent message, with a **Replying to "…"** line above it that
  quotes the start of your message, so you can see what it refers to.
- Under your message, a **1 reply** (or **N replies**) button shows how many replies it has. Click
  or tap it to read them in place. Scroll inside the popup to read the full reply and its timestamp.
- The agent's usual answer at the end of its turn still follows. The reply is extra, not a
  replacement.

The web app, the desktop app, the phone app and Spark show both; in Spark, tap the reply count under your message to read the replies in a sheet. A linked reply is never counted as a
turn's final answer, so Agent mode, notifications about finished turns and Spark summaries treat
the turn's own reply as before.

## How the agent picks your message

The agent uses the `reply_to_message` tool and names your message by its id or by quoting it. A
quote is matched only against messages you wrote, never against app prompts or messages from
other chats:

- A short quote such as "no" or "do it" must be your whole message. It is never matched inside
  longer messages, where it would hit words like "know" or "not".
- A longer quote must appear in your message as whole words. Case, spacing and curly quotes don't
  matter.
- When a quote fits more than one of your messages (you said "no" twice), nothing is posted. The
  agent gets the matching messages back, each with the agent message it followed, and has to name
  the right one.
