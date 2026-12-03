# Deleting a message

Every message in a chat has a **Delete** button beside **Copy**, on the web, on the desktop and on the
phone. It is for a message that should not have been sent, such as a password typed into the wrong
box. Messages Solla wrote for you, folded into chips, have it too once you open the chip.

After you confirm:

- If the chat is working or about to send a message, deleting stops it automatically before
  removing the message.
- The message leaves the chat on every device.
- Solla's saved history keeps no copy of its text. For an answer to a sign-in or approval card,
  what you typed on the card is cleared as well. Where later rows of the same chat repeat that text,
  such as an agent's browser action that typed it into a page, a reply that echoed it, or a quote of
  it, it is masked with `*`.
- Its text is blanked out (overwritten with `*`) in the Claude Code and Codex transcripts on the
  computer the chat runs on. That includes side chats forked after it and Solla's own background
  sessions that read the chat, such as follow-up suggestions.
- The chat's session stops, so the agent's next turn starts from the cleaned transcript instead of
  remembering the message. Because the transcript changes from that message onward, the next turn
  misses (invalidates) the provider's prompt cache from that point forward and re-processes those
  tokens.

What deleting cannot do:

- Anything already sent to the model provider (Anthropic, OpenAI, Google, and so on) has left your
  computer and cannot be recalled. Solla cannot remotely flush or clear a provider's server-side
  prompt/token cache either; any cached prefix on the provider's servers stays there until it
  expires on its own. If the message held a password, change that password.
- Other providers keep their own records, which Solla cannot reach.
- Keys an agent pressed one at a time (a browser key press per character) are not the text itself,
  so they cannot be matched and stay in the chat's record of what it did.

The cleanup runs in the background and finishes after a restart if one interrupts it.
